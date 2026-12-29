import type { ImageRegion } from 'zig-ocr'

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
  let left = 0
  let top = 0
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
      if (total > best) {
        best = total
        left = x
        top = y
      }
    }
  }
  if (best < 45 * count)
    return null
  // Adjacent offsets are the same observation. Reject a second
  // plausible location anywhere else, including beside the first.
  // A faded copy can have much weaker ink but the same transitions.
  const support = contrasts[top * cols + left]!
  if (support < count * 0.5)
    return null
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (Math.abs(x - left) <= 4 && Math.abs(y - top) <= 4)
        continue
      const i = y * cols + x
      if (scores[i]! >= best * 0.82 || contrasts[i]! >= support * 0.9)
        return null
    }
  }
  // The strip and page have independent pixel origins. Refine the
  // unique candidate on a half-pixel grid before testing agreement.
  let score = 0
  let matchX = left
  let matchY = top
  for (let y = Math.max(0, top - 1); y <= Math.min(rows - 1, top + 1); y += 0.5) {
    for (let x = Math.max(0, left - 1); x <= Math.min(cols - 1, left + 1); x += 0.5) {
      const value = similarity(page, strip, x, y)
      if (value > score) {
        score = value
        matchX = x
        matchY = y
      }
    }
  }
  if (score < 0.85)
    return null
  const px = (n: number) => Math.round(n * dpi / resolution)
  return { bounds: { x: px(matchX), y: px(matchY), w: px(strip.w), h: px(strip.h) }, similarity: score }
}
