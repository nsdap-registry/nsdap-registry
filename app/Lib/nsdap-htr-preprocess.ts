import { projectPath } from '@stacksjs/path'
import { htrRoot } from './nsdap-htr'

export const MIN_CROP_WIDTH = 150
export const MIN_CROP_ASPECT_RATIO = 1.3

export interface PngDimensions {
  width: number
  height: number
}

export interface PreprocessResult {
  ok: boolean
  reason?: string
  src: string
  dst?: string
  orig?: [number, number]
  out?: [number, number]
}

/** Read PNG width and height directly from the 24-byte IHDR header. */
export async function readPngDimensions(imagePath: string): Promise<PngDimensions | null> {
  const file = Bun.file(imagePath)
  if (!(await file.exists()) || file.size < 24)
    return null

  const header = new Uint8Array(await file.slice(0, 24).arrayBuffer())
  if (
    header[0] !== 0x89
    || header[1] !== 0x50
    || header[2] !== 0x4E
    || header[3] !== 0x47
  ) {
    return null
  }

  const view = new DataView(header.buffer, header.byteOffset, header.byteLength)
  const width = view.getUint32(16, false)
  const height = view.getUint32(20, false)
  return width > 0 && height > 0 ? { width, height } : null
}

/**
 * Detect degenerate narrow slivers (e.g. 60x403px showing only `e:` of `Name:`)
 * produced when a label sits right beside a film edge or vertical rule.
 */
export function isSliverDimensions(width: number, height: number): boolean {
  return width < MIN_CROP_WIDTH || height <= 0 || (width / height) < MIN_CROP_ASPECT_RATIO
}

/**
 * Filter out non-value transcriptions where a volunteer literally typed the
 * cropped tail of the printed form label (`e`, `e:`, `me:`, `ame:`, `:`).
 */
export function isNoisyGroundTruthLabel(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed)
    return true

  if (/^(?:(?:na|a)?me|e)?[:.;,\-\s]*$/i.test(trimmed))
    return true

  // Require at least two alphabetic characters or digits for a valid card field value.
  const alnum = trimmed.replace(/[^A-Za-zÄÖÜäöüßéèê0-9]/g, '')
  return alnum.length < 2
}

/** Locate the Python interpreter that has Pillow + NumPy (prefers the HTR venv). */
export function htrPythonPath(): string | null {
  const venvPy = `${htrRoot()}/venv/bin/python`
  if (Bun.file(venvPy).size > 0)
    return venvPy

  return Bun.which('python3')
}

export function preprocessScriptPath(): string {
  return projectPath('scripts/htr-preprocess.py')
}

/** Preprocess one crop PNG into a clean single-line strip for Kraken / VLM HTR. */
export async function preprocessCropImage(
  srcPath: string,
  dstPath: string,
  options: { targetHeight?: number, python?: string } = {},
): Promise<PreprocessResult> {
  const python = options.python ?? htrPythonPath()
  const script = preprocessScriptPath()

  if (!python || !(await Bun.file(script).exists()))
    return { ok: false, reason: 'python preprocessor unavailable', src: srcPath }

  const args = [python, script, srcPath, dstPath]
  if (options.targetHeight)
    args.push('--height', String(options.targetHeight))

  const proc = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited

  try {
    return JSON.parse(stdout.trim()) as PreprocessResult
  }
  catch {
    return {
      ok: false,
      reason: stderr.trim().split('\n')[0] || 'preprocess failed',
      src: srcPath,
    }
  }
}

/** Preprocess a batch of crops in a single Python process. */
export async function preprocessCropBatch(
  jobs: Array<{ src: string, dst: string }>,
  options: { targetHeight?: number, python?: string } = {},
): Promise<PreprocessResult[]> {
  if (jobs.length === 0)
    return []

  const python = options.python ?? htrPythonPath()
  const script = preprocessScriptPath()
  if (!python || !(await Bun.file(script).exists()))
    return jobs.map(j => ({ ok: false, reason: 'python preprocessor unavailable', src: j.src }))

  const manifest = `${htrRoot()}/preprocess-${crypto.randomUUID().slice(0, 8)}.jsonl`
  await Bun.write(manifest, `${jobs.map(j => JSON.stringify(j)).join('\n')}\n`)

  try {
    const args = [python, script, '--batch', manifest]
    if (options.targetHeight)
      args.push('--height', String(options.targetHeight))

    const proc = Bun.spawn(args, { stdout: 'pipe', stderr: 'pipe' })
    const stdout = await new Response(proc.stdout).text()
    const code = await proc.exited
    if (code !== 0)
      return jobs.map(j => ({ ok: false, reason: `preprocess exited ${code}`, src: j.src }))

    const parsed = JSON.parse(stdout.trim()) as { results?: PreprocessResult[] }
    return Array.isArray(parsed.results) ? parsed.results : []
  }
  finally {
    await Bun.file(manifest).delete().catch(() => {})
  }
}
