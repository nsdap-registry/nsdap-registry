import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import process from 'node:process'
import { projectPath } from '@stacksjs/path'

/**
 * Handwritten-text recognition, for the cards Tesseract cannot read.
 *
 * Tesseract ships German models trained on print and Fraktur. The
 * Ortsgruppenkartei values are cursive, and no amount of DPI, cropping or
 * segmentation tuning makes a print model read them: measured on a real name
 * field, the best local Tesseract configuration returned `Sn` against an actual
 * value of `Gorsler Paul`. That is a model capability gap, not a preprocessing
 * one, so it needs a model trained on handwriting.
 *
 * Kraken is that model's runtime. It runs locally on CPU with no per-page API
 * cost and no card images leaving the host, which matters for a corpus naming
 * people whose descendants are alive.
 *
 * Kept out of the release entirely under `storage/htr` (shared across deploys).
 */

/** Where the venv lives. Outside the release, so a deploy does not replace it. */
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

/** Kraken's training CLI. Ships in the same venv as `kraken` itself. */
export function ketosPath(): string | null {
  const bin = `${htrRoot()}/venv/bin/ketos`
  return Bun.file(bin).size > 0 ? bin : null
}

/** Where ground-truth pairs are written for training. */
export function trainingDir(): string {
  return `${htrRoot()}/training`
}

/** Where trained models land. `krakenModel()` picks the best/newest from here. */
export function modelDir(): string {
  return `${htrRoot()}/models`
}

/**
 * The first useful evaluation checkpoint, not a claim that labelling is done.
 */
export const MIN_TRAINING_PAIRS = 500

/** Convert the human-facing validation percentage to ketos' training ratio. */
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

export function krakenPath(): string | null {
  const bin = `${htrRoot()}/venv/bin/kraken`
  return Bun.file(bin).size > 0 ? bin : null
}

/**
 * Strip printed NSDAP form furniture (`Vorname:`, `First name`, trailing
 * `Wohnung:`/`Wohn`/`Wo`, leading `me:`/`e:`) from a raw HTR line reading
 * while preserving German umlauts, `ß`, and nobiliary particles.
 */
export function cleanHtrNameReading(raw: string): string {
  return String(raw ?? '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:(?:na|a)?me|[a-zäöü]{1,2})\s*[:;,]+\s*/i, '')
    .replace(/\b(?:vorname|first\s+name)\s*[:.;,]?\s*/gi, ' ')
    .replace(/\s+(?:wohn(?:ung|un|u)?|ortsgr\.?|wo)\s*[:.;,]*$/i, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,:;-]+|[\s.,:;-]+$/g, '')
}

/**
 * The recognition model. Picks explicit `NSDAP_HTR_MODEL`, or scans `models/`
 * for Kraken 7 `.safetensors` and legacy `.mlmodel` weights (preferring
 * `*_best.*` checkpoints over numbered epoch files when mtimes tie, and
 * otherwise picking the newest file by mtime).
 */
export function krakenModel(): string | null {
  const explicit = process.env.NSDAP_HTR_MODEL
  if (explicit && Bun.file(explicit).size > 0)
    return explicit

  const candidates: Array<{ path: string, mtime: number, isBest: boolean }> = []

  try {
    for (const pattern of ['models/**/*.safetensors', 'models/**/*.mlmodel']) {
      for (const rel of new Bun.Glob(pattern).scanSync({ cwd: htrRoot() })) {
        const full = `${htrRoot()}/${rel}`
        try {
          const stat = statSync(full)
          if (stat.size > 0) {
            candidates.push({
              path: full,
              mtime: stat.mtimeMs,
              isBest: /(?:^|\/|_)best(?:[_.-][\d.]+)?\.(?:safetensors|mlmodel)$/i.test(rel),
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

  // Prefer the newest `_best.*` checkpoint if one exists; otherwise newest overall.
  const bestOnly = candidates.filter(c => c.isBest)
  const pool = bestOnly.length > 0 ? bestOnly : candidates
  pool.sort((a, b) => b.mtime - a.mtime)
  return pool[0]?.path ?? null
}

export interface HtrResult {
  text: string
  rawText?: string
  /** Integer percent, 0-100, from Kraken CTC character probabilities. */
  confidence: number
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

function htrReaderScript(): string {
  return projectPath('scripts/htr-read.py')
}

function htrVenvPython(): string | null {
  const bin = `${htrRoot()}/venv/bin/python`
  return Bun.file(bin).size > 0 ? bin : null
}

/**
 * Read a batch of cropped field images in a single Python/Kraken process.
 *
 * Loading the neural network once and skipping layout segmentation yields
 * ~10-50x higher throughput than spawning `kraken` per image, and returns
 * calibrated per-character CTC confidence scores instead of a placeholder.
 */
export async function readBatchWithKraken(
  items: HtrBatchItem[],
  options: { model?: string, preprocess?: boolean, rawText?: boolean } = {},
): Promise<HtrBatchResult[]> {
  if (items.length === 0)
    return []

  const python = htrVenvPython()
  const model = options.model || krakenModel()
  const script = htrReaderScript()

  if (!python || !model || !(await Bun.file(script).exists()))
    return items.map(item => ({ id: item.id, path: item.path, ok: false, text: '', confidence: 0, model: '', reason: 'kraken reader unavailable' }))

  const manifest = `${htrRoot()}/read-batch-${crypto.randomUUID().slice(0, 8)}.jsonl`
  await Bun.write(manifest, `${items.map(item => JSON.stringify(item)).join('\n')}\n`)

  try {
    const args = [python, script, '--model', model, '--batch', manifest]
    if (options.preprocess === false)
      args.push('--no-preprocess')
    if (options.rawText)
      args.push('--raw-text')

    const proc = Bun.spawn(args, {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, OMP_NUM_THREADS: process.env.OMP_NUM_THREADS || '4' },
    })

    const stdout = await new Response(proc.stdout).text()
    const code = await proc.exited
    if (code !== 0)
      return items.map(item => ({ id: item.id, path: item.path, ok: false, text: '', confidence: 0, model: model.split('/').pop() ?? 'kraken', reason: `reader exited ${code}` }))

    const parsed = JSON.parse(stdout.trim()) as { model?: string, results?: Array<Record<string, unknown>> }
    const modelName = parsed.model ?? (model.split('/').pop() ?? 'kraken')

    return (parsed.results ?? []).map(r => ({
      id: r.id as string | number | undefined,
      path: String(r.path ?? ''),
      ok: Boolean(r.ok),
      text: String(r.text ?? ''),
      rawText: String(r.raw_text ?? ''),
      confidence: Number(r.confidence ?? 0) || 0,
      model: modelName,
      ms: typeof r.ms === 'number' ? r.ms : undefined,
      reason: r.reason ? String(r.reason) : undefined,
    }))
  }
  finally {
    await Bun.file(manifest).delete().catch(() => {})
  }
}

/**
 * Read one already-cropped field image using the fast direct-line Kraken
 * reader (`scripts/htr-read.py`), falling back to the legacy CLI if absent.
 */
export async function readWithKraken(
  imagePath: string,
  options: { model?: string, preprocess?: boolean, field?: string } = {},
): Promise<HtrResult | null> {
  const model = options.model || krakenModel()
  if (!model)
    return null

  const python = htrVenvPython()
  const script = htrReaderScript()

  if (python && await Bun.file(script).exists()) {
    const [first] = await readBatchWithKraken(
      [{ path: imagePath, field: options.field ?? 'name' }],
      { model, preprocess: options.preprocess },
    )
    if (!first || !first.ok || !first.text)
      return null

    return {
      text: first.text,
      rawText: first.rawText,
      confidence: first.confidence,
      model: first.model,
      ms: first.ms,
    }
  }

  const kraken = krakenPath()
  if (!kraken)
    return null

  const out = `${imagePath.replace(/\.[a-z]+$/i, '')}.${crypto.randomUUID().slice(0, 8)}.htr.txt`

  try {
    const proc = Bun.spawn([kraken, '-i', imagePath, out, 'binarize', 'segment', 'ocr', '-m', model], {
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const code = await proc.exited
    if (code !== 0)
      return null

    const file = Bun.file(out)
    if (!(await file.exists()))
      return null

    const raw = (await file.text()).trim()
    const text = options.field === 'name' || !options.field ? cleanHtrNameReading(raw) : raw
    if (!text)
      return null

    return { text, rawText: raw, confidence: 60, model: model.split('/').pop() ?? 'kraken' }
  }
  finally {
    await Bun.file(out).delete().catch(() => {})
  }
}
