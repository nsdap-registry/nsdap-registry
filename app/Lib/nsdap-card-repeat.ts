import type { ImageRegion } from 'zig-ocr'

const columns = 96
const rows = 144
const middle = columns * rows / 2

// Ignore the film counter and neighboring cards. Average ink over
// a fixed grid so different render sizes can be compared in memory.
export function frameInk(size: { width: number, height: number }, project: (area: ImageRegion, bands: number) => Uint32Array) {
  const x = Math.round(size.width * 0.18)
  const y = Math.round(size.height * 0.1)
  const width = size.width - 2 * x
  const height = Math.round(size.height * 0.76)
  if (width < columns || height < rows)
    return
  const ink = project({ x, y, width, height }, columns)
  const cells = new Float32Array(rows * columns)
  const energy = [0, 0]
  const occupied = [0, 0]
  const activeRows = [new Set<number>(), new Set<number>()]
  const activeColumns = [new Set<number>(), new Set<number>()]
  for (let row = 0; row < rows; row++) {
    const start = Math.round(row * height / rows)
    const end = Math.round((row + 1) * height / rows)
    for (let col = 0; col < columns; col++) {
      let sum = 0
      for (let i = start; i < end; i++)
        sum += ink[i * columns + col]!
      const value = sum * columns / ((end - start) * width)
      const index = row * columns + col
      const density = value > 70 ? 0 : Math.min(value, 30)
      cells[index] = density
      const half = Number(index >= middle)
      energy[half]! += density * density
      if (density >= 2) {
        occupied[half]!++
        activeRows[half]!.add(row)
        activeColumns[half]!.add(col)
      }
    }
  }
  // Reject blank frames, solid backgrounds and isolated rules.
  if (energy.some((value, half) => value < 6000 || occupied[half]! > middle * 0.75
    || activeRows[half]!.size < 8 || activeColumns[half]!.size < 12))
    return
  return { cells, energy }
}

type Ink = NonNullable<ReturnType<typeof frameInk>>

// Both halves must align at the same displacement. Take the lower
// similarity so that one identical card cannot mask a changed partner.
function compareFrames(a: Ink, b: Ink) {
  let best = 0
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const offset = dy * columns + dx
      let score = 1
      for (let half = 0; half < 2; half++) {
        const total = a.energy[half]! + b.energy[half]!
        let cross = 0
        const first = half * rows / 2 + Math.max(0, -dy)
        const last = (half + 1) * rows / 2 - Math.max(0, dy)
        for (let y = first; y < last; y++) {
          const end = (y + 1) * columns - Math.max(0, dx)
          for (let i = y * columns + Math.max(0, -dx); i < end; i++)
            cross += a.cells[i]! * b.cells[i + offset]!
        }
        score = Math.min(score, 2 * cross / total)
      }
      best = Math.max(best, score)
    }
  }
  return best
}

const lookback = 2

/** Expand an ordered selection just enough to compare each frame with
 * its physical neighbors. Only selected frames receive OCR or output. */
export function* repeatPages<T extends { page_number: number }>(frames: readonly T[]) {
  let next = 1
  for (const selected of frames) {
    const page = selected.page_number
    for (let previous = Math.max(next, page - lookback); previous < page; previous++)
      yield { page: previous, selected: undefined }
    yield { page, selected }
    next = page + 1
  }
}

/** Compare only nearby exposures in this roll. A blank page often
 * separates repeats. Never keep the original page bytes in the window. */
export function repeatWindow() {
  const recent = new Map<number, Ink>()
  return (page: number, ink: Ink | undefined) => {
    let match: { page_number: number, similarity: number } | undefined
    for (const [previous, other] of recent) {
      if (previous < page - lookback || previous >= page) {
        recent.delete(previous)
        continue
      }
      if (ink) {
        const score = compareFrames(ink, other)
        if (score >= 0.82 && (!match || score > match.similarity))
          match = { page_number: previous, similarity: score }
      }
    }
    if (ink)
      recent.set(page, ink)
    return match
  }
}
