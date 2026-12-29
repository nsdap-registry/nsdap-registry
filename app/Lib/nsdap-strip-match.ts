import type { ImageRegion } from 'zig-ocr'
import { projectInkRowsBytes } from 'zig-ocr'
import { readPngDimensionsFromBytes } from './nsdap-htr-preprocess'

export function matchingInk(bytes: Uint8Array, dpi: number) {
  const size = readPngDimensionsFromBytes(bytes)
  if (!size)
    throw new Error('Invalid PNG for strip matching')
  return stripInk(size, dpi, (area, bands) => projectInkRowsBytes(bytes, area, 230, bands))
}

interface Ink {
  w: number
  h: number
  pixels: Uint8Array
}

// The stored samples were rendered at 600 dpi. Compare at a common
// physical scale, without changing the page used for OCR or review.
const resolution = 100

export function stripInk(size: { width: number, height: number }, dpi: number, project: (area: ImageRegion, bands: number) => Uint32Array): Ink | undefined {
  const scale = dpi / resolution
  const w = Math.floor(size.width / scale)
  const h = Math.floor(size.height / scale)
  if (!Number.isSafeInteger(dpi) || scale < 1 || w < 32 || h < 16 || w * h > 4_000_000 || size.width > 32768 || size.height > 32768 || size.width * size.height > 64_000_000)
    return
  const width = Math.round(w * scale)
  const height = Math.round(h * scale)
  const sums = project({ x: 0, y: 0, width, height }, w)
  const pixels = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    const top = Math.floor(y * height / h)
    const end = Math.floor((y + 1) * height / h)
    for (let x = 0; x < w; x++) {
      const count = Math.floor((x + 1) * width / w) - Math.floor(x * width / w)
      let sum = 0
      for (let i = top; i < end; i++)
        sum += sums[i * w + x]!
      pixels[y * w + x] = Math.round(sum / (count * (end - top)))
    }
  }
  return { w, h, pixels }
}

// Pick a dark-to-light transition in each occupied cell. Horizontal
// contrast avoids treating a long black underline as the name.
function transitions({ w, h, pixels }: Ink, stride: number) {
  const pairs: number[] = []
  const dx = Math.max(8, Math.ceil(w / 12))
  const dy = Math.max(6, Math.ceil(h / 6))
  for (let top = 2; top < h - 2; top += dy) {
    for (let left = 4; left < w - 4; left += dx) {
      let peak = 32
      let from = 0
      let to = 0
      for (let y = top; y < Math.min(top + dy, h - 2); y++) {
        for (let x = left; x < Math.min(left + dx, w - 4); x++) {
          const i = y * w + x
          const direction = pixels[i - 4]! < pixels[i + 4]! ? -4 : 4
          const edge = pixels[i]! - pixels[i + direction]!
          if (edge > peak) {
            peak = edge
            from = y * stride + x
            to = from + direction
          }
        }
      }
      if (from)
        pairs.push(from, to)
    }
  }
  return Int32Array.from(pairs)
}

// Verify against all horizontal gradients, including the areas that
// supplied no search points. Similar form labels alone are insufficient.
function similarity(page: Ink, strip: Ink, left: number, top: number) {
  const x0 = Math.floor(left)
  const y0 = Math.floor(top)
  const dx = left === x0 ? 0 : 1
  const dy = top === y0 ? 0 : page.w
  const gradient = (i: number) => page.pixels[i]! - page.pixels[i - 4]!
  let a = 0
  let b = 0
  let product = 0
  for (let y = 0; y < strip.h; y++) {
    for (let x = 4; x < strip.w; x++) {
      const i = y * strip.w + x
      const j = (y0 + y) * page.w + x0 + x
      const u = strip.pixels[i]! - strip.pixels[i - 4]!
      // Half steps average adjacent gradients. Normalization cancels
      // the common divisor, so the sums retain the full precision.
      let v = gradient(j)
      if (dx)
        v += gradient(j + dx)
      if (dy)
        v += gradient(j + dy)
      if (dx && dy)
        v += gradient(j + dx + dy)
      a += u * u
      b += v * v
      product += u * v
    }
  }
  return a && b ? product / Math.sqrt(a * b) : 0
}

// The strip and page have independent pixel origins. Compare the
// whole strip on a half-pixel grid around each candidate.
function refine(page: Ink, strip: Ink, left: number, top: number) {
  let score = 0
  let matchX = left
  let matchY = top
  for (let y = Math.max(0, top - 1); y <= Math.min(page.h - strip.h, top + 1); y += 0.5) {
    for (let x = Math.max(0, left - 1); x <= Math.min(page.w - strip.w, left + 1); x += 0.5) {
      const value = similarity(page, strip, x, y)
      if (value > score) {
        score = value
        matchX = x
        matchY = y
      }
    }
  }
  return { score, matchX, matchY }
}

/** Locate the stored sample on this physical page. A match gives
 * coordinates for visual review only, never a card number or text. */
export function locateStrip(page: Ink, strip: Ink, dpi: number) {
  const cols = page.w - strip.w + 1
  const rows = page.h - strip.h + 1
  if (cols < 1 || rows < 1)
    return null
  const pairs = transitions(strip, page.w)
  const count = pairs.length / 2
  if (count < 12)
    return null
  const scores = new Int16Array(rows * cols)
  const contrasts = new Uint8Array(rows * cols)
  let best = 0
  let support = 0
  const pixels = page.pixels
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const offset = y * page.w + x
      let total = 0
      let hits = 0
      for (let i = 0; i < pairs.length; i += 2) {
        const contrast = pixels[offset + pairs[i]!]! - pixels[offset + pairs[i + 1]!]!
        total += contrast
        if (contrast >= 24)
          hits++
      }
      scores[y * cols + x] = total
      contrasts[y * cols + x] = hits
      if (total > best)
        best = total
      if (hits > support)
        support = hits
    }
  }
  if (best < 45 * count || support < count * 0.5)
    return null
  // Darker ink can give a few strokes more contrast than the true
  // match. Keep competitors on either strength or coverage, including
  // a faint second exposure with the same transitions.
  const candidates: number[] = []
  for (let i = 0; i < scores.length; i++) {
    if (scores[i]! >= best * 0.82 || contrasts[i]! >= support * 0.9) {
      candidates.push(i)
      if (candidates.length > 128)
        return null
    }
  }
  candidates.sort((a, b) => scores[b]! - scores[a]!)
  const checked: { x: number, y: number }[] = []
  let winner: ReturnType<typeof refine> | undefined
  for (const i of candidates) {
    const x = i % cols
    const y = Math.floor(i / cols)
    // Adjacent offsets describe the same region. Bound the extra
    // comparisons on repetitive forms and unusually large strips.
    if (checked.some(p => Math.abs(x - p.x) <= 4 && Math.abs(y - p.y) <= 4))
      continue
    if (checked.length * strip.w * strip.h >= 1_000_000)
      return null
    checked.push({ x, y })
    const match = refine(page, strip, x, y)
    if (match.score < 0.7)
      continue
    if (winner || match.score < 0.85 || scores[i]! < 45 * count || contrasts[i]! < count * 0.5)
      return null
    winner = match
  }
  if (!winner)
    return null
  const { score, matchX, matchY } = winner
  const px = (n: number) => Math.round(n * dpi / resolution)
  return { bounds: { x: px(matchX), y: px(matchY), w: px(strip.w), h: px(strip.h) }, similarity: score }
}

type StripMatch = ReturnType<typeof locateStrip>
interface NameLine {
  position: number
  bounds: NonNullable<StripMatch>['bounds']
}

// Compare geometry independently of the recorded card position. Require
// a majority of the smaller span on each axis so a neighboring row or
// the other column cannot win by touching the edge of the strip.
export function nameCoverage(match: StripMatch, cardPosition: number | null, names: readonly NameLine[]) {
  if (!match)
    return null
  const strip = match.bounds
  const rows = names.filter(({ bounds }) => {
    const w = Math.min(strip.x + strip.w, bounds.x + bounds.w) - Math.max(strip.x, bounds.x)
    const h = Math.min(strip.y + strip.h, bounds.y + bounds.h) - Math.max(strip.y, bounds.y)
    return w * 2 > Math.min(strip.w, bounds.w) && h * 2 > Math.min(strip.h, bounds.h)
  })
  if (rows.length !== 1)
    return null
  const { position, bounds } = rows[0]!
  return {
    position,
    samePosition: cardPosition === null ? null : position === cardPosition,
    outside: {
      left: Math.max(0, strip.x - bounds.x),
      top: Math.max(0, strip.y - bounds.y),
      right: Math.max(0, bounds.x + bounds.w - strip.x - strip.w),
      bottom: Math.max(0, bounds.y + bounds.h - strip.y - strip.h),
    },
  }
}
