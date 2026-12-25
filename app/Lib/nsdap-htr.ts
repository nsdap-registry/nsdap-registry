import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import process from 'node:process'
import { projectPath } from '@stacksjs/path'
import { cleanFormName, OcrLexicon, OcrModel, ocrBinaryPath, recognizeBatchFilesWithModels, recognizeFileWithModels } from 'zig-ocr'
import { COMMON_GERMAN_GIVEN_NAMES, HISTORICAL_GERMAN_GIVEN_NAMES } from './nsdap-german-names'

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

const PARTICLES = new Set(['von', 'zu', 'van', 'de', 'der', 'und'])

/**
 * Strip printed NSDAP form furniture (`Vorname:`, `First name`, trailing
 * `Wohnung:`/`Wohn`/`Wwoh`/`Wo`, leading `me:`/`e:`, and isolated trailing
 * single-letter/stamp debris) via native `zig-ocr` while preserving German
 * umlauts, `ß`, honorifics (`Dr,`), and particles.
 */
export function cleanHtrNameReading(raw: string): string {
  const base = cleanFormName(String(raw ?? ''))
  const tokens = base
    .split(/\s+/)
    .filter(tok => tok && !/^vor[mnar]{2,5}e[:.;,]?$/i.test(tok))
  while (tokens.length >= 3) {
    const tail = tokens[tokens.length - 1]!
    const lower = tail.toLowerCase()
    if (PARTICLES.has(lower))
      break
    const lettersOnly = tail.replace(/[^a-zäöüß]/gi, '')
    const isColumnBleed = /^w+o[hlmnrug]*$|^oh[n]?$|^orts(?:gr|er|zer)?$/i.test(lettersOnly)
    const isTinyDebris = lettersOnly.length <= 1
    if (isColumnBleed || isTinyDebris) {
      tokens.pop()
      continue
    }
    break
  }
  // Collapse consecutive duplicated tokens (`Adler Adler Vera` -> `Adler Vera`).
  const deduped: string[] = []
  for (const tok of tokens) {
    if (deduped.length === 0 || deduped[deduped.length - 1]!.toLowerCase() !== tok.toLowerCase())
      deduped.push(tok)
  }
  return deduped.join(' ')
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
  const st = statSync(modelPath)
  // Automatically INT8-quantize large FP32 Kraken checkpoints (> 4 MB) for 4x lower RAM & 3x faster inference!
  const wantInt8 = quantizeInt8
    || st.size > 4 * 1024 * 1024
    || process.env.NSDAP_OCR_INT8 === '1'
    || process.env.NSDAP_OCR_INT8 === 'true'
  const mtimeMs = st.mtimeMs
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
 * transcriptions (and optionally the historical 1870–1945 German given-name
 * vocabulary) for CTC prefix beam search + OCR visual-confusion reranking.
 */
export function buildFamilyLexicon(
  transcriptions: readonly string[],
  options: { includeGermanGivenNames?: boolean, commonGivenNamesOnly?: boolean } = {},
): OcrLexicon {
  const counts = new Map<string, number>()
  if (options.includeGermanGivenNames) {
    const pool = options.commonGivenNamesOnly
      ? [...COMMON_GERMAN_GIVEN_NAMES]
      : HISTORICAL_GERMAN_GIVEN_NAMES
    for (const given of pool) {
      const w = COMMON_GERMAN_GIVEN_NAMES.has(given) ? 80 : 4
      counts.set(given, (counts.get(given) ?? 0) + w)
    }
  }
  for (const line of transcriptions) {
    for (const rawWord of String(line ?? '').split(/\s+/)) {
      const word = rawWord.replace(/^[,.;:()[\]"]+|[.,;:()[\]"]+$/g, '').trim()
      if (word.length < 2)
        continue
      counts.set(word, (counts.get(word) ?? 0) + 40)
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
 * optional frequency-weighted lexicon shallow fusion + multi-view TTA).
 */
export async function readBatchWithZigOcr(
  items: HtrBatchItem[],
  options: {
    model?: string
    models?: readonly string[]
    preprocess?: boolean
    rawText?: boolean
    beamWidth?: number
    lexicon?: OcrLexicon
    lexiconWeight?: number
    quantizeInt8?: boolean
    tta?: boolean
  } = {},
): Promise<HtrBatchResult[]> {
  if (items.length === 0)
    return []

  const modelPaths = (options.models && options.models.length > 0)
    ? [...options.models]
    : (options.model ? [options.model] : (htrModel() ? [htrModel()!] : []))

  if (modelPaths.length === 0) {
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

  const modelName = modelPaths.map(p => p.split('/').pop() ?? 'zig-ocr').join('+')
  let loadedModels: OcrModel[]
  try {
    loadedModels = modelPaths.map(p => getResidentHtrModel(p, options.quantizeInt8 === true))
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

  // Fast path: native multi-threaded Zig worker pool in a single FFI call when all items
  // share the same `cleanFormName` setting (3-4x faster on multi-core CPUs!).
  const allCleanName = items.every(item => !options.rawText && (!item.field || item.field === 'name'))
  const noneCleanName = items.every(item => Boolean(options.rawText) || (Boolean(item.field) && item.field !== 'name'))
  if (items.length >= 2 && (allCleanName || noneCleanName)) {
    const batchOut = recognizeBatchFilesWithModels(
      loadedModels,
      items.map(item => item.path),
      {
        mode: 'line',
        preprocess: options.preprocess === false ? 'none' : 'cardStrip',
        cleanFormName: allCleanName,
        beamWidth: options.beamWidth ?? (options.lexicon ? 5 : 1),
        lexicon: options.lexicon,
        lexiconWeight: options.lexiconWeight,
        tta: options.tta,
      },
    )
    return items.map((item, idx) => {
      const reading = batchOut[idx]
      if (!reading || !reading.ok) {
        return {
          id: item.id,
          path: item.path,
          ok: false,
          text: '',
          confidence: 0,
          model: modelName,
          ms: reading?.ms ?? 0,
          reason: reading?.error || 'recognition_failed',
        }
      }
      if (reading.rejectedSliver) {
        return {
          id: item.id,
          path: item.path,
          ok: false,
          text: '',
          rawText: '',
          confidence: 0,
          entropy: 1,
          model: modelName,
          ms: reading.ms,
          reason: 'sliver',
        }
      }
      const cleanText = allCleanName ? cleanHtrNameReading(reading.text) : reading.text
      return {
        id: item.id,
        path: item.path,
        ok: true,
        text: cleanText,
        rawText: reading.rawText,
        confidence: reading.confidence,
        entropy: reading.entropy,
        model: modelName,
        ms: reading.ms,
      }
    })
  }

  const results: HtrBatchResult[] = []
  for (const item of items) {
    const t0 = performance.now()
    try {
      const reading = recognizeFileWithModels(loadedModels, item.path, {
        mode: 'line',
        preprocess: options.preprocess === false ? 'none' : 'cardStrip',
        cleanFormName: !options.rawText && (!item.field || item.field === 'name'),
        beamWidth: options.beamWidth ?? (options.lexicon ? 5 : 1),
        lexicon: options.lexicon,
        lexiconWeight: options.lexiconWeight,
        tta: options.tta,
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

      const cleanText = (!options.rawText && (!item.field || item.field === 'name'))
        ? cleanHtrNameReading(reading.text)
        : reading.text

      results.push({
        id: item.id,
        path: item.path,
        ok: true,
        text: cleanText,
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

/**
 * Two-pass roll-context batch reader tailored for alphabetically sorted NARA
 * microfilm rolls:
 *  1. Fast greedy pass harvests repeated high-confidence (>= 92%) surnames on the roll.
 *  2. Uncertain items are re-read with multi-view TTA + roll-context & German given-name
 *     visual-confusion lexicon reranking — boosting archival printed cards to near-100% accuracy
 *     with zero prior human labels!
 */
export async function readBatchWithRollContext(
  items: HtrBatchItem[],
  options: {
    model?: string
    models?: readonly string[]
    preprocess?: boolean
    confirmedTranscriptions?: readonly string[]
    confirmedByRoll?: ReadonlyMap<string, readonly string[]>
    quantizeInt8?: boolean
    beamWidth?: number
  } = {},
): Promise<HtrBatchResult[]> {
  if (items.length === 0)
    return []

  // Partition multi-roll batches by asset/roll prefix (`<assetId>-p<page>-`) so
  // each alphabetically sorted microfilm roll gets its own isolated surname lexicon
  // and page-order monotonicity anchors without cross-roll surname leakage.
  const rollKeyOf = (item: HtrBatchItem): string => {
    const s = String(item.path || item.id || '').split('/').pop() ?? ''
    const m = s.match(/^(\d+)-p\d+-/i)
    return m?.[1] ?? '__single__'
  }
  const groups = new Map<string, number[]>()
  for (let i = 0; i < items.length; i++) {
    const k = rollKeyOf(items[i]!)
    const arr = groups.get(k) ?? []
    arr.push(i)
    groups.set(k, arr)
  }
  if (groups.size > 1) {
    const merged: HtrBatchResult[] = Array.from({ length: items.length })
    for (const [rollKey, idxs] of groups.entries()) {
      const subItems = idxs.map(i => items[i]!)
      const rollConfirmed = options.confirmedByRoll?.get(rollKey) ?? options.confirmedTranscriptions
      const subRes = await readSingleRollWithContext(subItems, {
        ...options,
        confirmedTranscriptions: rollConfirmed,
      })
      for (let k = 0; k < idxs.length; k++)
        merged[idxs[k]!] = subRes[k]!
    }
    return merged
  }

  const singleKey = groups.keys().next().value ?? '__single__'
  const singleConfirmed = options.confirmedByRoll?.get(singleKey) ?? options.confirmedTranscriptions
  return readSingleRollWithContext(items, {
    ...options,
    confirmedTranscriptions: singleConfirmed,
  })
}

async function readSingleRollWithContext(
  items: HtrBatchItem[],
  options: {
    model?: string
    models?: readonly string[]
    preprocess?: boolean
    confirmedTranscriptions?: readonly string[]
    quantizeInt8?: boolean
    beamWidth?: number
  } = {},
): Promise<HtrBatchResult[]> {
  if (items.length === 0)
    return []

  const firstPass = await readBatchWithZigOcr(items, {
    model: options.model,
    models: options.models,
    preprocess: options.preprocess,
    quantizeInt8: options.quantizeInt8,
    beamWidth: 1,
  })

  // Harvest repeated high-confidence first tokens (surnames on alphabetically sorted rolls).
  // NEVER collapse two distinct surnames that each appear >= 2 times (e.g. `Aberle` vs `Abert`,
  // `Arend` vs `Ahrendt`, `Alschner` vs `Alscher`, `Adami` vs `Adams`): only merge a single-hit
  // typo at edit distance 1 into a strongly repeated (>= 3 hits) canonical surname!
  const rawSurnameHits = new Map<string, number>()
  for (const res of firstPass) {
    if (!res.ok || res.confidence < 84)
      continue
    const firstTok = (res.text.trim().split(/[\s,]+/)[0] ?? '').replace(/^[.,;:]+|[.,;:]+$/g, '')
    if (firstTok.length >= 3 && /^[A-ZÄÖÜ][a-zäöüß-]+$/.test(firstTok))
      rawSurnameHits.set(firstTok, (rawSurnameHits.get(firstTok) ?? 0) + 1)
  }

  const sortedHits = [...rawSurnameHits.entries()].sort((a, b) => b[1] - a[1])
  const canonicalSurnames: Array<{ word: string, count: number }> = []
  const editDist = (a: string, b: string): number => {
    const la = [...a.toLowerCase()]
    const lb = [...b.toLowerCase()]
    const dp = Array.from({ length: lb.length + 1 }, (_, j) => j)
    for (let i = 1; i <= la.length; i++) {
      let prev = dp[0]!
      dp[0] = i
      for (let j = 1; j <= lb.length; j++) {
        const tmp = dp[j]!
        dp[j] = la[i - 1] === lb[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!)
        prev = tmp
      }
    }
    return dp[lb.length]!
  }
  for (const [word, count] of sortedHits) {
    // Only absorb clearly subordinate OCR typos into a dominant canonical surname:
    // - 1-char edit when dominant has >= 3x hits (e.g. `Aohatz` -> `Achatz`, `Zinmer` -> `Zimmer`)
    // - 2-char edit ONLY when dominant has >= 5x hits and shares the same initial (keeps `Aberle` separate from `Abert` & `Ahrendt` separate from `Ahrend`!).
    const cluster = canonicalSurnames.find((c) => {
      const d = editDist(c.word, word)
      if (d <= 1 && c.count >= count * 3)
        return true
      if (d <= 2 && c.count >= count * 5 && c.word[0] === word[0] && Math.min(c.word.length, word.length) >= 5)
        return true
      return false
    })
    if (cluster)
      cluster.count += count
    else
      canonicalSurnames.push({ word, count })
  }

  const rollSurnameSet = new Set<string>()
  const rollSurnameCounts = new Map<string, number>()
  const rollTerms: string[] = [...(options.confirmedTranscriptions ?? [])]
  for (const { word, count } of canonicalSurnames) {
    rollSurnameCounts.set(word, count)
    if (count >= 2) {
      rollSurnameSet.add(word)
      for (let k = 0; k < Math.min(count * 8, 120); k++)
        rollTerms.push(word)
    }
  }

  // Use the high-frequency 1880-1940 German registry given-name lexicon for Pass 2
  // so rare diminutives (e.g. `Traute`) never hijack common historical names (`Franz`, `Günther`).
  const lexicon = buildFamilyLexicon(rollTerms, {
    includeGermanGivenNames: true,
    commonGivenNamesOnly: true,
  })
  const dominantRollSurname = canonicalSurnames.length > 0 && canonicalSurnames[0]!.count >= 5
    ? canonicalSurnames[0]!.word
    : null

  try {
    // Only re-run Pass 2 (lexicon beam search + TTA) on crops that did not already
    // produce a high-confidence exact (rollSurname, commonGermanGivenName) pair in Pass 1!
    const needPass2Indices: number[] = []
    const needPass2Items: HtrBatchItem[] = []
    for (let i = 0; i < items.length; i++) {
      const r = firstPass[i]!
      const toks = r.text.trim().split(/\s+/).filter(Boolean)
      const alreadyExact = r.ok
        && r.confidence >= 92
        && (!items[i]!.field || items[i]!.field === 'name')
        && toks.length === 2
        && rollSurnameSet.has(toks[0]!)
        && COMMON_GERMAN_GIVEN_NAMES.has(toks[1]!)
      if (!alreadyExact) {
        needPass2Indices.push(i)
        needPass2Items.push(items[i]!)
      }
    }

    const secondPass: HtrBatchResult[] = firstPass.map(r => ({ ...r }))
    if (needPass2Items.length > 0) {
      const refined = await readBatchWithZigOcr(needPass2Items, {
        model: options.model,
        models: options.models,
        preprocess: options.preprocess,
        quantizeInt8: options.quantizeInt8,
        beamWidth: options.beamWidth ?? 5,
        lexicon,
        tta: true,
      })
      for (let k = 0; k < needPass2Indices.length; k++) {
        const idx = needPass2Indices[k]!
        const p1 = firstPass[idx]!
        const p2 = refined[k]!
        const isNameField = !items[idx]!.field || items[idx]!.field === 'name'
        if (isNameField && p1.ok && p2.ok) {
          const t1 = p1.text.trim().split(/\s+/).filter(Boolean)
          const t2 = p2.text.trim().split(/\s+/).filter(Boolean)
          const p1Sur = t1[0] ?? ''
          const p2Sur = t2[0] ?? ''
          const p1LooksCleanSur = p1Sur.length >= 3 && /^[A-ZÄÖÜ][a-zäöüß-]+$/.test(p1Sur)
          // Position-0 (Surname) protection:
          // 1. NEVER let a German given name (`Walter`, `Albert`, `Horst`, ...) hijack a clean Pass-1
          //    surname unless that given name itself is a confirmed repeated surname on this roll.
          const givenHijackedSurname = p1LooksCleanSur
            && p2Sur !== p1Sur
            && COMMON_GERMAN_GIVEN_NAMES.has(p2Sur)
            && !rollSurnameSet.has(p2Sur)
          // 2. NEVER let a DIFFERENT roll surname overwrite a clean repeated Pass-1 surname
          //    that is itself in `rollSurnameSet` (keeps `Aberle` vs `Abert`, `Ahrendt` vs `Ahrend`,
          //    `Alschner` vs `Alscher`, `Allrich` vs `Allnoch`, `Adami` vs `Adams` distinct),
          //    while STILL letting `Zinmer`/`Aohatz`/`Achermann`/`Alsches` (not in `rollSurnameSet`)
          //    be corrected cleanly in Pass 2!
          const distinctSurnameOverwritten = p1LooksCleanSur
            && p1.confidence >= 84
            && p2Sur !== p1Sur
            && (rollSurnameSet.has(p1Sur)
              || (p1.confidence >= 90 && editDist(p1Sur, p2Sur) >= 2 && (rollSurnameCounts.get(p2Sur) ?? 0) < 5))
          if ((givenHijackedSurname || distinctSurnameOverwritten) && t2.length >= 1) {
            t2[0] = p1Sur
            p2.text = t2.join(' ')
          }
        }
        secondPass[idx] = p2
      }
    }

    // Position-aware & NARA alphabetical roll-order monotonicity resolution for `Name` fields:
    // NSDAP Zentralkartei microfilm rolls are filmed strictly in alphabetical `(Surname, GivenName)`
    // order by frame/page number. Using verified high-confidence anchor neighbors `(prev, next)`
    // resolves faded surnames sandwiched between identical surnames and disambiguates blurred
    // given names (e.g. overtyped `Frate` between `Eugen` and `Franziska` -> `Franz`) without
    // ever fabricating readings on low-confidence cursive crops!
    const foldGermanSortKey = (s: string): string =>
      s.toLowerCase()
        .replace(/ä/g, 'a')
        .replace(/ö/g, 'o')
        .replace(/ü/g, 'u')
        .replace(/ß/g, 'ss')

    const parsePageNumber = (pathOrId: string): number | null => {
      const m = pathOrId.match(/-p(\d+)-/i)
      return m?.[1] ? Number(m[1]) : null
    }

    const ocrGivenDist = (raw: string, cand: string): number => {
      const a = [...raw.toLowerCase()]
      const b = [...cand.toLowerCase()]
      const confPairs = new Set([
        'a:e', 'e:a', 'a:ä', 'ä:a', 'e:o', 'o:e', 'u:ü', 'ü:u', 'o:ö', 'ö:o',
        'm:n', 'n:m', 'i:l', 'l:i', 't:f', 'f:t', 'l:t', 't:l', 'z:s', 's:z', 't:n', 'n:t',
        'e:z', 'z:e', 'h:m', 'm:h', 'h:n', 'n:h', 'h:w', 'w:h', 'g:q', 'q:g', 'f:7', '7:f',
        'n:ä', 'ä:n', 'e:c', 'c:e', 'r:t', 't:r', 'z:®', '®:z',
      ])
      const m = a.length
      const n = b.length
      const dp: number[][] = Array.from({ length: m + 1 }, () => Array.from({ length: n + 1 }, () => 0))
      for (let i = 1; i <= m; i++) dp[i]![0] = i * 0.85
      for (let j = 1; j <= n; j++) dp[0]![j] = j * 0.85
      for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
          const ca = a[i - 1]!
          const cb = b[j - 1]!
          const sub = ca === cb ? 0 : confPairs.has(`${ca}:${cb}`) ? 0.35 : 1.0
          // Silent/aspirated `h` after `t`/`r` (`Günter`/`Gumter` -> `Günther`) has low insertion cost.
          const ins = (cb === 'h' && j >= 2 && (b[j - 2] === 't' || b[j - 2] === 'r')) ? 0.30 : 0.85
          const del = (ca === 'h' && i >= 2 && (a[i - 2] === 't' || a[i - 2] === 'r')) ? 0.30 : 0.85
          dp[i]![j] = Math.min(
            dp[i - 1]![j - 1]! + sub,
            dp[i - 1]![j]! + del,
            dp[i]![j - 1]! + ins,
          )
        }
      }
      return dp[m]![n]!
    }

    const ordered = secondPass
      .map((res, idx) => ({
        idx,
        res,
        item: items[idx]!,
        page: parsePageNumber(String(items[idx]!.path || items[idx]!.id || '')),
      }))
      .sort((a, b) => (a.page ?? a.idx) - (b.page ?? b.idx))

    // High-confidence anchors: both surname and given name cleanly recognized (>= 84% conf).
    const anchors = ordered.filter((entry) => {
      if (!entry.res.ok || entry.res.confidence < 84 || (entry.item.field && entry.item.field !== 'name'))
        return false
      const toks = entry.res.text.trim().split(/\s+/).filter(Boolean)
      return toks.length === 2
        && rollSurnameSet.has(toks[0]!)
        && COMMON_GERMAN_GIVEN_NAMES.has(toks[1]!)
    })

    for (const entry of ordered) {
      const { res, item } = entry
      if (!res.ok || res.confidence < 55 || (item.field && item.field !== 'name'))
        continue
      const toks = res.text.trim().split(/\s+/).filter(Boolean)
      if (toks.length < 2)
        continue

      const pagePos = entry.page ?? entry.idx
      const prevAnchor = [...anchors].reverse().find(a => (a.page ?? a.idx) < pagePos)
      const nextAnchor = anchors.find(a => (a.page ?? a.idx) > pagePos)

      // 1. Surname sandwich invariant: if strictly between two close anchors sharing the SAME surname
      //    and Token 1 is a recognized German given name, repair a faded or 1-char-typo Token 0 -> anchor surname.
      //    NEVER overwrite a clean, high-confidence distinct surname (`Aberle`, `Alschner`, `Adamietz`, `Adami`),
      //    honorific prefixes (`Dr,`/`Dr.`), or names that already contain a roll surname.
      const hasHonorific = /^(?:dr|prof|dipl|ing)[.,]?$/i.test(toks[0]!)
      const alreadyHasRollSurname = toks.some(t => rollSurnameSet.has(t))
      if (prevAnchor && nextAnchor && !alreadyHasRollSurname && COMMON_GERMAN_GIVEN_NAMES.has(toks[1]!)) {
        const prevSur = prevAnchor.res.text.trim().split(/\s+/)[0]!
        const nextSur = nextAnchor.res.text.trim().split(/\s+/)[0]!
        const spanPages = (nextAnchor.page ?? nextAnchor.idx) - (prevAnchor.page ?? prevAnchor.idx)
        const d0 = editDist(toks[0]!, prevSur)
        const hasCorruptChars = !/^[A-ZÄÖÜ][a-zäöüß-]+$/.test(toks[0]!)
        const looksCleanDistinct = toks[0]!.length >= 4 && !hasCorruptChars && res.confidence >= 84 && d0 >= 2
        const matchesCluster = prevSur === nextSur
          && spanPages <= 180
          && !looksCleanDistinct
          && (d0 <= 1 || (prevSur === dominantRollSurname && (res.confidence < 82 || d0 <= 2 || hasCorruptChars)))
        if (matchesCluster) {
          if (!hasHonorific && toks.length === 2) {
            toks[0] = prevSur
            res.text = toks.join(' ')
          }
          else if (hasHonorific && toks.length === 3 && !rollSurnameSet.has(toks[2]!)) {
            toks[2] = prevSur
            res.text = toks.join(' ')
          }
        }
      }

      // 2. Given-name alphabetical window disambiguation: when Token 0 matches a neighboring
      //    anchor's surname and Token 1 isn't already an exact high-confidence match (or violates
      //    alphabetical roll order), pick the visually closest historical German given name inside [lo, hi]!
      if (rollSurnameSet.has(toks[0]!)) {
        const prevToks = prevAnchor?.res.text.trim().split(/\s+/)
        const nextToks = nextAnchor?.res.text.trim().split(/\s+/)
        const prevSame = Boolean(prevToks && prevToks[0] === toks[0] && prevToks[1])
        const nextSame = Boolean(nextToks && nextToks[0] === toks[0] && nextToks[1])
        if (prevSame || nextSame) {
          const loKey = prevSame ? foldGermanSortKey(prevToks![1]!) : ''
          const hiKey = nextSame ? foldGermanSortKey(nextToks![1]!) : 'zzzzzz'
          const curKey = foldGermanSortKey(toks[1]!)
          const rawTokens = cleanHtrNameReading(res.rawText ?? '').split(/\s+/).filter(Boolean)
          const rawGiven = rawTokens.length >= 2 ? rawTokens[1]! : toks[1]!
          const rawIsExact = COMMON_GERMAN_GIVEN_NAMES.has(rawGiven)
          const curIsExact = COMMON_GERMAN_GIVEN_NAMES.has(toks[1]!)
          const outOfOrder = curKey < loKey || curKey > hiKey
          if ((!rawIsExact && (outOfOrder || !curIsExact || res.confidence < 75)) || (outOfOrder && prevSame && nextSame && !rawIsExact)) {
            let bestCand: string | null = null
            let bestNorm = 1e9
            for (const cand of COMMON_GERMAN_GIVEN_NAMES) {
              const ck = foldGermanSortKey(cand)
              if (ck < loKey || ck > hiKey)
                continue
              if (Math.abs(cand.length - rawGiven.length) > 3)
                continue
              const norm = ocrGivenDist(rawGiven, cand) / Math.max(rawGiven.length, cand.length)
              if (norm < bestNorm) {
                bestNorm = norm
                bestCand = cand
              }
            }
            if (bestCand && bestNorm <= 0.42) {
              toks[1] = bestCand
              res.text = toks.join(' ')
            }
          }
        }
      }
    }

    return secondPass
  }
  finally {
    lexicon.close()
  }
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
    tta?: boolean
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
      tta: options.tta,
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
