import type { ImageRegion } from 'zig-ocr'
import { isCardFrame } from './nsdap-card-layout'

const defaultRadius = 2

export function repeatRadius(value: number = defaultRadius) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 32)
    throw new Error('--repeat-radius must be a whole number from 1 to 32')
  return value
}

const threshold = 0.9
const columns = 96
const rows = 144
const middle = columns * rows / 2

// Ignore the film counter and neighboring cards. Average ink over
// a fixed grid so different render sizes can be compared in memory.
export function frameInkGrid(size: { width: number, height: number }, project: (area: ImageRegion, bands: number) => Uint32Array) {
  const x = Math.round(size.width * 0.18)
  const y = Math.round(size.height * 0.1)
  const width = size.width - 2 * x
  const height = Math.round(size.height * 0.76)
  if (width < columns || height < rows)
    return
  const ink = project({ x, y, width, height }, columns)
  const cells = new Float32Array(rows * columns)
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
    }
  }
  return normalizeGrid(cells)
}

function measure(cells: Float32Array) {
  const energy = [0, 0]
  let leftEnergy = 0
  const occupied = [0, 0]
  const activeRows = [new Set<number>(), new Set<number>()]
  const activeColumns = [new Set<number>(), new Set<number>()]
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      const index = row * columns + col
      const density = cells[index]!
      const half = Number(index >= middle)
      energy[half]! += density * density
      if (col < columns / 2)
        leftEnergy += density * density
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
  // A table on a sparse back can dominate a repeat comparison.
  const balanced = 4 * leftEnergy >= energy[0]! + energy[1]!
  return { energy, balanced, first: Math.min(...activeRows[0]!), last: Math.max(...activeRows[1]!) }
}

function normalizeGrid(cells: Float32Array) {
  const bounds = measure(cells)
  if (!bounds)
    return
  let { energy, balanced } = bounds
  // A single card on blank paper can move across the film midpoint.
  // Center its ink before splitting the grid. Require both halves to
  // carry detail before and after moving it.
  const { first, last } = bounds
  if (first >= rows / 8 && last < rows * 7 / 8 && last - first < rows / 2) {
    const offset = Math.round((rows - 1 - first - last) / 2) * columns
    if (offset) {
      if (offset > 0)
        cells.copyWithin(offset, 0).fill(0, 0, offset)
      else
        cells.copyWithin(0, -offset).fill(0, offset)
      const centered = measure(cells)
      if (!centered)
        return
      energy = centered.energy
      balanced = balanced && centered.balanced
    }
  }
  return { cells, energy, balanced }
}

// A dark address table can outweigh faint names. Keep the grid for
// layout review, but never match two exposures on table ink alone.
export function repeatInk(grid: ReturnType<typeof frameInkGrid>) {
  if (!grid?.balanced)
    return
  return { cells: grid.cells, energy: grid.energy, soft: soften(grid.cells) }
}

export function frameInk(...args: Parameters<typeof frameInkGrid>) {
  return repeatInk(frameInkGrid(...args))
}

// A letter close to a grid boundary can land in the next cell on a
// second exposure. Smooth within each card, never across the center.
// Two passes of [1, 2, 1] give a one-cell standard deviation per axis.
function soften(cells: Float32Array) {
  const result = cells.slice()
  const temp = new Float32Array(cells.length)
  const energy = [0, 0]
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < cells.length; i++) {
      const x = i % columns
      temp[i] = (2 * result[i]! + (x ? result[i - 1]! : 0) + (x < columns - 1 ? result[i + 1]! : 0)) / 4
    }
    for (let i = 0; i < cells.length; i++) {
      const index = i % middle
      const above = index >= columns ? temp[i - columns]! : 0
      const below = index < middle - columns ? temp[i + columns]! : 0
      result[i] = (above + 2 * temp[i]! + below) / 4
    }
  }
  for (let i = 0; i < cells.length; i++)
    energy[Number(i >= middle)]! += result[i]! ** 2
  return { cells: result, energy }
}

type Ink = NonNullable<ReturnType<typeof frameInk>>

// Review hint only. Both halves of a centered card can have substantial
// ink. Look for separate lines of print near the outer edges as well.
export function frameInkLayout(size: { width: number, height: number }, ink: Pick<Ink, 'cells'> | undefined) {
  if (!ink || !isCardFrame(size.width, size.height))
    return 'unclear'
  const { cells } = ink
  const bands = new Uint8Array(6)
  const leftRows = [0, 0]
  for (let row = 1; row < rows - 1; row++) {
    let detail = 0
    let left = 0
    for (let i = row * columns; i < (row + 1) * columns; i++) {
      // Ignore continuous vertical rules and the edge of the film.
      if (cells[i]! >= 2 && (cells[i - columns]! < 2 || cells[i + columns]! < 2)) {
        detail++
        if (i % columns < columns / 2)
          left++
      }
    }
    if (detail >= 4 && detail < columns * 5 / 6) {
      bands[Math.floor(row * bands.length / rows)]!++
      if (left >= 2)
        leftRows[Number(row >= rows / 2)]!++
    }
  }
  // Require lines on the name side in each half, regardless of their darkness.
  if (leftRows.some(count => count < 6))
    return 'unclear'
  // Require detail in both header bands and at the lower edge, plus
  // a quarter of each half overall. The event rows can be empty.
  const upper = bands[0]! + bands[1]! + bands[2]!
  const lower = bands[3]! + bands[4]! + bands[5]!
  if (bands[0]! >= 6 && bands[3]! >= 6 && bands[5]! >= 6 && upper >= rows / 8 && lower >= rows / 8)
    return 'stacked'
  // A centered form has quiet ends and print across the middle.
  if (bands[0]! <= 1 && bands[5]! <= 1 && bands[2]! >= 8 && bands[3]! >= 8
    && bands[1]! <= 10 && bands[4]! <= 10)
    return 'centered'
  return 'unclear'
}

// The cards can shift independently between exposures. Each half must
// still match its own partner, including ink outside the overlap in the
// denominator so a shift cannot hide a changed edge.
function compareHalf(a: Ink, b: Ink, half: number) {
  const total = a.energy[half]! + b.energy[half]!
  const softTotal = a.soft.energy[half]! + b.soft.energy[half]!
  let best = 0
  let layout = 0
  for (let dy = -5; dy <= 5; dy++) {
    const first = half * rows / 2 + Math.max(0, -dy)
    const last = (half + 1) * rows / 2 - Math.max(0, dy)
    for (let dx = -5; dx <= 5; dx++) {
      const offset = dy * columns + dx
      let cross = 0
      let softCross = 0
      for (let y = first; y < last; y++) {
        const end = (y + 1) * columns - Math.max(0, dx)
        for (let i = y * columns + Math.max(0, -dx); i < end; i++) {
          cross += a.cells[i]! * b.cells[i + offset]!
          softCross += a.soft.cells[i]! * b.soft.cells[i + offset]!
        }
      }
      // Broad form lines alone cannot establish a match. Require fine
      // detail to agree at the very same displacement.
      const similarity = 2 * softCross / softTotal
      layout = Math.max(layout, similarity)
      if (2 * cross / total >= 0.45)
        best = Math.max(best, similarity)
    }
  }
  return { best, layout }
}

// Approximate a small rotation with two perpendicular shears. Each
// source cell maps to at most one target, with the same transform for
// detail and layout. Keep the original energies to penalize lost edges.
function tilt(ink: Ink, half: number, slope: number, phase: number): Ink {
  const cells = new Float32Array(ink.cells.length)
  const soft = new Float32Array(cells.length)
  const height = rows / 2
  for (let y = 0; y < height; y++) {
    const shift = Math.floor((y - (height - 1) / 2) * slope + phase)
    for (let x = 0; x < columns; x++) {
      const col = x + shift
      const row = y + Math.floor(((columns - 1) / 2 - col) * slope + phase)
      if (col < 0 || col >= columns || row < 0 || row >= height)
        continue
      const source = half * middle + y * columns + x
      const target = half * middle + row * columns + col
      cells[target] = ink.cells[source]!
      soft[target] = ink.soft.cells[source]!
    }
  }
  return { cells, energy: ink.energy, soft: { cells: soft, energy: ink.soft.energy } }
}

function compareFrames(a: Ink, b: Ink) {
  let score = 1
  for (const half of [0, 1]) {
    const straight = compareHalf(a, b, half)
    let best = straight.best
    // Only try tilts on a plausible layout. Every candidate still
    // has to pass both ink checks at one common displacement.
    if (best < threshold && straight.layout >= 0.7) {
      // Sample both a cell center and a boundary. A half-cell shift
      // changes which side of a tilted stroke receives its ink.
      for (const phase of [0.5, 0]) {
        for (const slope of [0.025, -0.025, 0.05, -0.05, 0.075, -0.075])
          best = Math.max(best, compareHalf(tilt(a, half, slope, phase), b, half).best)
        if (best >= threshold)
          break
      }
    }
    if (best < threshold)
      return 0
    score = Math.min(score, best)
  }
  return score
}

/** Expand an ordered selection to both sides of each requested page.
 * The next selected frame owns its own render, even in overlapping windows. */
export function* repeatPages<T extends { page_number: number }>(frames: readonly T[], pageCount: number, radius = defaultRadius) {
  repeatRadius(radius)
  let next = 1
  for (const [index, selected] of frames.entries()) {
    const page = selected.page_number
    const stop = Math.min(page + radius, pageCount, (frames[index + 1]?.page_number ?? Infinity) - 1)
    for (let n = Math.max(next, page - radius); n <= stop; n++)
      yield { page: n, selected: n === page ? selected : undefined }
    next = stop + 1
  }
}

interface Match {
  page_number: number
  similarity: number
}

interface Neighbors {
  possibleRepeat?: Match
  followingRepeat?: Match
}

/** Delay only the output metadata until the following exposures arrive.
 * A missing page count disables comparison and streams selections directly. */
export async function* reviewFrames<T extends { page_number: number }, U extends object>(
  frames: readonly T[],
  pageCount: number | undefined,
  read: (page: number, selected: T | undefined) => Promise<{ ink?: Ink, output?: U }>,
  radius = defaultRadius,
): AsyncGenerator<U & Neighbors> {
  if (pageCount === undefined) {
    for (const frame of frames) {
      const { output } = await read(frame.page_number, frame)
      if (!output)
        throw new Error('Missing review for page ' + frame.page_number)
      yield output
    }
    return
  }
  const pending = new Map<number, U & Neighbors>()
  const compare = repeatWindow(radius)
  for (const { page, selected } of repeatPages(frames, pageCount, radius)) {
    const { ink, output } = await read(page, selected)
    const possibleRepeat = compare(page, ink, (previous, similarity) => {
      const row = pending.get(previous)
      if (row && (!row.followingRepeat || similarity > row.followingRepeat.similarity))
        row.followingRepeat = { page_number: page, similarity }
    })
    if (selected) {
      if (!output)
        throw new Error('Missing review for page ' + page)
      pending.set(page, possibleRepeat ? { ...output, possibleRepeat } : { ...output })
    }
    const ready = pending.get(page - radius)
    if (ready) {
      pending.delete(page - radius)
      yield ready
    }
  }
  yield* pending.values()
}

/** Compare only nearby exposures in this roll. A blank page often
 * separates repeats. Never keep the original page bytes in the window. */
export function repeatWindow(radius = defaultRadius) {
  repeatRadius(radius)
  const recent = new Map<number, Ink>()
  return (page: number, ink: Ink | undefined, onMatch?: (previous: number, similarity: number) => void) => {
    let match: Match | undefined
    for (const [previous, other] of recent) {
      if (previous < page - radius || previous >= page) {
        recent.delete(previous)
        continue
      }
      if (ink) {
        const score = compareFrames(ink, other)
        if (score < threshold)
          continue
        onMatch?.(previous, score)
        if (!match || score > match.similarity)
          match = { page_number: previous, similarity: score }
      }
    }
    if (ink)
      recent.set(page, ink)
    return match
  }
}
