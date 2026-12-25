import { preprocessStrip } from 'zig-ocr'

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
  bandY?: [number, number]
  quality?: number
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

/**
 * Preprocess one crop PNG into a clean single-line strip in-process via native
 * `zig-ocr` FFI (zero Python, zero Pillow/NumPy, ~20–100x faster).
 */
export async function preprocessCropImage(
  srcPath: string,
  dstPath: string,
  options: { targetHeight?: number } = {},
): Promise<PreprocessResult> {
  return preprocessStrip(srcPath, dstPath, { targetHeight: options.targetHeight ?? 120 })
}

/** Preprocess a batch of crops in-process via native `zig-ocr` FFI. */
export async function preprocessCropBatch(
  jobs: Array<{ src: string, dst: string }>,
  options: { targetHeight?: number } = {},
): Promise<PreprocessResult[]> {
  const targetHeight = options.targetHeight ?? 120
  return jobs.map(job => preprocessStrip(job.src, job.dst, { targetHeight }))
}
