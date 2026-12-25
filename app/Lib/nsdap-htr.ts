import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import process from 'node:process'
import { projectPath } from '@stacksjs/path'
import { cleanFormName, OcrLexicon, OcrModel, ocrBinaryPath } from 'zig-ocr'

/**
 * Handwritten-text recognition powered natively by `zig-ocr` (in-process FFI
 * for inference + standalone `ocr` binary for training).
 *
 * Loads Kraken 7 `.safetensors`, legacy `.mlmodel`, and Tesseract `.traineddata`
 * models directly in native memory with zero Python, PyTorch, or Kraken venv
 * overhead, keeping all card images strictly local on CPU.
 */

/** Where HTR training pairs and trained models live (shared across deploys). */
export function htrRoot(): string {
  return process.env.NSDAP_HTR_ROOT || projectPath('storage/htr')
}

/** Where field crops are written, and the URL they are served from. */
export function cropDir(): string {
  return process.env.NSDAP_CROP_DIR || projectPath('public/htr/crops')
}

/** The public URL for a stored crop key such as `crops/1-p300-name.png`. */
export function cropUrl(cropKey: string): string {
  const name = String(cropKey ?? '').split('/').pop()?.trim() ?? ''
  if (!name || name === '.' || name === '..' || name.includes('\\'))
    return ''
  return `/htr/crops/${encodeURIComponent(name)}`
}

/** Locate the standalone native `ocr` CLI binary shipped by `zig-ocr`. */
export function ocrCliPath(): string | null {
  return ocrBinaryPath() ?? Bun.which('ocr') ?? null
}

/** Compatibility alias for `ocrCliPath()` (replaces `ketos`). */
export const ketosPath = ocrCliPath

/** Compatibility alias for `ocrCliPath()` (replaces `kraken`). */
export const krakenPath = ocrCliPath

/** Where ground-truth pairs are written for training. */
export function trainingDir(): string {
  return `${htrRoot()}/training`
}

/** Where trained models land. `htrModel()` picks the best/newest from here. */
export function modelDir(): string {
  return `${htrRoot()}/models`
}

/** The first useful evaluation checkpoint, not a claim that labelling is done. */
export const MIN_TRAINING_PAIRS = 500

/** Convert the human-facing validation percentage to a training ratio. */
export function krakenTrainingPartition(validationPercent: number): number | null {
  if (!Number.isFinite(validationPercent) || validationPercent < 5 || validationPercent > 40)
    return null

  return Number(((100 - validationPercent) / 100).toFixed(4))
}

export interface HtrTrainingSplit {
  training: string[]
  evaluation: string[]
}

/**
 * Assign each crop permanently to training or evaluation by its file name.
 *
 * Hash bucketing keeps an existing crop on the same side as labels are added,
 * making checkpoint metrics directly comparable across training runs.
 */
export function splitHtrTrainingPairs(paths: string[], validationPercent: number): HtrTrainingSplit | null {
  const trainingPartition = krakenTrainingPartition(validationPercent)

  if (trainingPartition === null)
    return null

  const evaluationShare = 1 - trainingPartition
  const training: string[] = []
  const evaluation: string[] = []

  for (const path of [...paths].sort()) {
    const digest = createHash('sha256').update(path.split('/').pop() ?? path).digest('hex')
    const score = Number.parseInt(digest.slice(0, 12), 16) / 0xFFFFFFFFFFFF
    ;(score < evaluationShare ? evaluation : training).push(path)
  }

  return training.length > 0 && evaluation.length > 0
    ? { training, evaluation }
    : null
}

/**
 * Strip printed NSDAP form furniture (`Vorname:`, `First name`, trailing
 * `Wohnung:`/`Wohn`/`Wo`, leading `me:`/`e:`) from a raw HTR line reading
 * via native `zig-ocr` while preserving German umlauts, `ß`, and particles.
 */
export function cleanHtrNameReading(raw: string): string {
  return cleanFormName(String(raw ?? ''))
}

/**
 * Resolve the active HTR model. Picks explicit `NSDAP_HTR_MODEL`, or scans
 * `models/` for `.safetensors`, `.mlmodel`, and `.traineddata` weights
 * (preferring `*_best.*` checkpoints over numbered epoch files).
 */
export function htrModel(): string | null {
  const explicit = process.env.NSDAP_HTR_MODEL
  if (explicit && Bun.file(explicit).size > 0)
    return explicit

  const candidates: Array<{ path: string, mtime: number, isBest: boolean }> = []

  try {
    for (const pattern of ['models/**/*.safetensors', 'models/**/*.mlmodel', 'models/**/*.traineddata']) {
      for (const rel of new Bun.Glob(pattern).scanSync({ cwd: htrRoot() })) {
        const full = `${htrRoot()}/${rel}`
        try {
          const stat = statSync(full)
          if (stat.size > 0) {
            candidates.push({
              path: full,
              mtime: stat.mtimeMs,
              isBest: /(?:^|\/|_)best(?:[_.-][\d.]+)?\.(?:safetensors|mlmodel|traineddata)$/i.test(rel),
            })
          }
        }
        catch {
          continue
        }
      }
    }
  }
  catch {
    return null
  }

  if (candidates.length === 0)
    return null

  const bestOnly = candidates.filter(c => c.isBest)
  const pool = bestOnly.length > 0 ? bestOnly : candidates
  pool.sort((a, b) => b.mtime - a.mtime)
  return pool[0]?.path ?? null
}

/** Compatibility alias for `htrModel()`. */
export const krakenModel = htrModel

export interface HtrResult {
  text: string
  rawText?: string
  /** Integer percent, 0-100, calibrated from CTC posteriors. */
  confidence: number
  /** Normalized per-frame Shannon entropy (0 = sharp, 1 = uncertain). */
  entropy?: number
  model: string
  ms?: number
}

export interface HtrBatchItem {
  id?: string | number
  path: string
  field?: string
}

export interface HtrBatchResult extends HtrResult {
  id?: string | number
  path: string
  ok: boolean
  reason?: string
}

const residentHtrModels = new Map<string, { model: OcrModel, mtimeMs: number }>()

/** Close and evict all cached HTR models (useful after training or in tests). */
export function clearResidentHtrModels(): void {
  for (const entry of residentHtrModels.values())
    entry.model.close()
  residentHtrModels.clear()
}

function getResidentHtrModel(modelPath: string, quantizeInt8 = false): OcrModel {
  const wantInt8 = quantizeInt8 || process.env.NSDAP_OCR_INT8 === '1' || process.env.NSDAP_OCR_INT8 === 'true'
  const mtimeMs = statSync(modelPath).mtimeMs
  const cached = residentHtrModels.get(modelPath)
  if (cached && cached.mtimeMs === mtimeMs) {
    if (wantInt8 && !cached.model.info().quantized)
      cached.model.quantizeInt8()
    return cached.model
  }
  if (cached)
    cached.model.close()
  const model = OcrModel.load(modelPath)
  if (wantInt8 && !model.info().quantized)
    model.quantizeInt8()
  residentHtrModels.set(modelPath, { model, mtimeMs })
  return model
}

/**
 * Build a resident frequency-weighted `OcrLexicon` from confirmed family
 * transcriptions (`word\tcount` TSV) for CTC prefix beam-search shallow fusion.
 */
export function buildFamilyLexicon(transcriptions: readonly string[]): OcrLexicon {
  const counts = new Map<string, number>()
  for (const line of transcriptions) {
    for (const rawWord of String(line ?? '').split(/\s+/)) {
      const word = rawWord.replace(/^[,.;:()[\]"]+|[.,;:()[\]"]+$/g, '').trim()
      if (word.length < 2)
        continue
      counts.set(word, (counts.get(word) ?? 0) + 1)
    }
  }
  const tsv = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([word, count]) => `${word}\t${count}`)
    .join('\n')
  return OcrLexicon.fromText(tsv)
}

/**
 * Read a batch of cropped field images in-process via resident `zig-ocr` FFI
 * (zero Python startup, zero subprocesses, calibrated confidence + entropy,
 * optional frequency-weighted lexicon shallow fusion).
 */
export async function readBatchWithZigOcr(
  items: HtrBatchItem[],
  options: {
    model?: string
    preprocess?: boolean
    rawText?: boolean
    beamWidth?: number
    lexicon?: OcrLexicon
    lexiconWeight?: number
    quantizeInt8?: boolean
  } = {},
): Promise<HtrBatchResult[]> {
  if (items.length === 0)
    return []

  const modelPath = options.model || htrModel()
  if (!modelPath) {
    return items.map(item => ({
      id: item.id,
      path: item.path,
      ok: false,
      text: '',
      confidence: 0,
      model: '',
      reason: 'zig-ocr model unavailable',
    }))
  }

  const modelName = modelPath.split('/').pop() ?? 'zig-ocr'
  let model: OcrModel
  try {
    model = getResidentHtrModel(modelPath, options.quantizeInt8 === true)
  }
  catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return items.map(item => ({
      id: item.id,
      path: item.path,
      ok: false,
      text: '',
      confidence: 0,
      model: modelName,
      reason,
    }))
  }

  const results: HtrBatchResult[] = []
  for (const item of items) {
    const t0 = performance.now()
    try {
      const reading = model.recognizeFile(item.path, {
        mode: 'line',
        preprocess: options.preprocess === false ? 'none' : 'cardStrip',
        cleanFormName: !options.rawText && (!item.field || item.field === 'name'),
        beamWidth: options.beamWidth ?? (options.lexicon ? 5 : 1),
        lexicon: options.lexicon,
        lexiconWeight: options.lexiconWeight,
      })
      const ms = Math.round(performance.now() - t0)

      if (reading.rejectedSliver) {
        results.push({
          id: item.id,
          path: item.path,
          ok: false,
          text: '',
          rawText: '',
          confidence: 0,
          entropy: 1,
          model: modelName,
          ms,
          reason: 'sliver',
        })
        continue
      }

      results.push({
        id: item.id,
        path: item.path,
        ok: true,
        text: reading.text,
        rawText: reading.rawText,
        confidence: reading.confidence,
        entropy: reading.entropy,
        model: modelName,
        ms,
      })
    }
    catch (err) {
      results.push({
        id: item.id,
        path: item.path,
        ok: false,
        text: '',
        confidence: 0,
        model: modelName,
        ms: Math.round(performance.now() - t0),
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return results
}

/** Compatibility alias for `readBatchWithZigOcr`. */
export const readBatchWithKraken = readBatchWithZigOcr

/** Read one cropped field image in-process via resident `zig-ocr` FFI. */
export async function readWithZigOcr(
  imagePath: string,
  options: {
    model?: string
    preprocess?: boolean
    field?: string
    beamWidth?: number
    lexicon?: OcrLexicon
    lexiconWeight?: number
    quantizeInt8?: boolean
  } = {},
): Promise<HtrResult | null> {
  const [first] = await readBatchWithZigOcr(
    [{ path: imagePath, field: options.field ?? 'name' }],
    {
      model: options.model,
      preprocess: options.preprocess,
      beamWidth: options.beamWidth,
      lexicon: options.lexicon,
      lexiconWeight: options.lexiconWeight,
      quantizeInt8: options.quantizeInt8,
    },
  )
  if (!first || !first.ok || !first.text)
    return null

  return {
    text: first.text,
    rawText: first.rawText,
    confidence: first.confidence,
    entropy: first.entropy,
    model: first.model,
    ms: first.ms,
  }
}

/** Compatibility alias for `readWithZigOcr`. */
export const readWithKraken = readWithZigOcr
