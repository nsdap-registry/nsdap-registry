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
 * Kraken is that model's runtime. It is the one third-party dependency this
 * project takes beyond the first-party stack, scoped to OCR alone, and it runs
 * locally: no per-page API cost and no page images leaving the machine, which
 * matters for a corpus naming people whose descendants are alive.
 *
 * Kept out of the release entirely. Kraken pulls torch, so the venv is
 * multiple GB of machine-specific binaries; `buddy nsdap:htr:setup` provisions
 * it and `preStart` does the same on the box.
 */

/** Where the venv lives. Outside the release, so a deploy does not replace it. */
export function htrRoot(): string {
  return process.env.NSDAP_HTR_ROOT || projectPath('storage/htr')
}

/**
 * Where field crops are written, and the URL they are served from.
 *
 * Under `public/` deliberately. The crops used to be served by a route in
 * `routes/`, which lives in the API process — a different process from the one
 * rendering the page, and on a shared host that port belongs to another
 * project entirely. The page rendered while every image on it returned 502.
 *
 * As static files the page server serves them itself: no proxy declaration, no
 * cross-process hop, and identical behaviour in dev and production. They are
 * derived images of published NARA scans, so there is nothing here that needed
 * an authenticated route in the first place.
 */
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

/** Where trained models land. `krakenModel()` picks the newest from here. */
export function modelDir(): string {
  return `${htrRoot()}/models`
}

/**
 * The first useful evaluation checkpoint, not a claim that labelling is done.
 *
 * At 500 confirmed lines, the default 90/10 split leaves roughly 450 training
 * examples and 50 validation examples. That is enough to measure whether a
 * fine-tune generalises at all. The corpus should still be trained and compared
 * again at 750 and 1,000 lines; its measured error rate, not this constant,
 * decides when the model is dependable.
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
 * A random split makes metrics from the 500, 750, and 1,000 checkpoints
 * incomparable. Hash bucketing keeps an existing crop in the same side when
 * more labels are added, while remaining independent of database/export order.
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

/** The recognition model. Picks explicit NSDAP_HTR_MODEL or the newest `.mlmodel`. */
export function krakenModel(): string | null {
  const explicit = process.env.NSDAP_HTR_MODEL
  if (explicit && Bun.file(explicit).size > 0)
    return explicit

  let newestPath: string | null = null
  let newestMtime = -1

  try {
    for (const rel of new Bun.Glob('models/*.mlmodel').scanSync({ cwd: htrRoot() })) {
      const full = `${htrRoot()}/${rel}`
      try {
        const stat = statSync(full)
        if (stat.size > 0 && stat.mtimeMs > newestMtime) {
          newestMtime = stat.mtimeMs
          newestPath = full
        }
      }
      catch {
        continue
      }
    }
  }
  catch {
    return null
  }

  return newestPath
}

export interface HtrResult {
  text: string
  /** Integer percent, 0-100. Kraken reports per-line confidence. */
  confidence: number
  model: string
}

/**
 * Read one already-cropped field image.
 *
 * Given a strip rather than a page: kraken segments and recognises, and a full
 * card of mixed print and cursive gives its layout model a much harder problem
 * than a single field does. `readFieldStrip` in nsdap-ocr.ts produces exactly
 * the input this wants.
 */
export async function readWithKraken(imagePath: string): Promise<HtrResult | null> {
  const kraken = krakenPath()
  const model = krakenModel()

  if (!kraken || !model)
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

    const text = (await file.text()).trim()
    if (!text)
      return null

    // Kraken's plain-text output carries no per-word score. Confidence is left
    // deliberately modest so an HTR reading never clears the review threshold on
    // its own: this is the hardest material in the corpus and a machine reading
    // of cursive is a lead for a human, not a fact about a named person.
    return { text, confidence: 60, model: model.split('/').pop() ?? 'kraken' }
  }
  finally {
    await Bun.file(out).delete().catch(() => {})
  }
}
