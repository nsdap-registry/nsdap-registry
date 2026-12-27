import type { StampRun } from 'zig-ocr'

/** Assign each run to at most one physical position before looking at labels. */
export function splitStampRuns(runs: StampRun[], height: number): [StampRun[], StampRun[]] {
  const slots: [StampRun[], StampRun[]] = [[], []]
  for (const run of runs) {
    const y = run.y / height
    if (y >= 0.08 && y < 0.51)
      slots[0].push(run)
    else if (y >= 0.51 && y <= 0.69)
      slots[1].push(run)
  }
  return slots
}

export function stampGroups(training: string, evaluation: string, assets: Map<number, string>) {
  const seen = new Set<string>()
  function group(ids: string) {
    return ids.split(',').map((part) => {
      const id = Number(part)
      const hash = assets.get(id)
      if (!/^[1-9]\d*$/.test(part) || !Number.isSafeInteger(id) || !hash || seen.has(hash))
        throw new Error('Expected distinct assets with located cards and unique PDF hashes')
      seen.add(hash)
      return id
    })
  }
  return { train: group(training), evaluate: group(evaluation) }
}

function normalize(cell: number[]) {
  let sum = 0
  for (const value of cell)
    sum += value * value
  const length = Math.sqrt(sum) || 1
  return Float32Array.from(cell, x => x / length)
}

// Average the three closest exemplars per digit. A single mislabeled
// or badly worn stamp should not decide the classification on its own.
function similarity(pixel: Float32Array, examples: Float32Array[]) {
  let first = 0
  let second = 0
  let third = 0
  for (const sample of examples) {
    let score = 0
    for (let i = 0; i < pixel.length; i++)
      score += sample[i]! * pixel[i]!
    if (score > first) {
      third = second
      second = first
      first = score
    }
    else if (score > second) {
      third = second
      second = score
    }
    else if (score > third) {
      third = score
    }
  }
  return (first + second + third) / 3
}

export interface StampExample {
  number: number
  runs: StampRun[]
}

export function buildStampReader(training: StampExample[]) {
  const examples = Array.from({ length: 10 }, (): Float32Array[] => [])
  let used = 0
  for (const { number, runs } of training) {
    const line = runs[0]
    const digits = String(number)
    // Select by geometry alone. Never search the image for an arrangement
    // that agrees with a known answer.
    if (!line || line.score < 20 || line.cells.length !== digits.length)
      continue
    line.cells.forEach((cell, i) => examples[Number(digits[i])]!.push(normalize(cell)))
    used++
  }
  if (examples.some(group => group.length < 3))
    throw new Error('Insufficient training stamps for all ten digits')

  function classify(cell: number[]) {
    const vector = normalize(cell)
    const ranked = examples.map((group, digit) => ({ digit, score: similarity(vector, group) }))
      .sort((a, b) => b.score - a.score)
    const winner = ranked[0]!
    return { ...winner, margin: winner.score - ranked[1]!.score }
  }

  function align(cell: number[]) {
    let best = classify(cell)
    if (best.score > 0.9 && best.margin > 0.06)
      return best
    // Worn boundaries can shift the fitted grid by a sample. Translate
    // within this cell only, with white padding and no row wrap.
    for (const offset of [-10, 10, -1, 1]) {
      const adjusted = cell.map((_, i) => {
        if ((offset === -1 && i % 10 === 0) || (offset === 1 && i % 10 === 9))
          return 0
        return cell[i + offset] ?? 0
      })
      const next = classify(adjusted)
      if (next.score + next.margin / 2 > best.score + best.margin / 2 + 0.008)
        best = next
    }
    return best
  }

  function read(runs: StampRun[]) {
    const readings = runs.map((line) => {
      const digits = line.cells.map(align)
      const minimum = Math.min(...digits.map(d => d.score))
      const average = digits.reduce((sum, d) => sum + d.score, 0) / digits.length
      const margin = Math.min(...digits.map(d => d.margin))
      return {
        x: line.x,
        y: line.y,
        pitch: line.pitch,
        digits: digits.map(d => d.digit).join(''),
        // Used to rank lines on this card. This is not calibrated confidence.
        score: margin + (minimum + average) / 2,
        adjacent: [line.before, line.after].some(cell => classify(cell).score >= 0.75),
      }
    })
    return readings.sort((a, b) => b.score - a.score)[0] ?? null
  }
  return { used, read }
}
