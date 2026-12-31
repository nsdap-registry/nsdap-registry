import { expect, test } from 'bun:test'
import { compareNumberReadings } from '../app/Lib/nsdap-card-frame'
import { buildStampReader, compareStampOcr, splitStampRuns, stampEvidence, stampEvidenceReport, stampGroups, verifyStampEvidence } from '../app/Lib/nsdap-card-stamps'

function cell(digit?: number) {
  const pixels = Array(140).fill(0)
  if (digit !== undefined)
    pixels[digit * 10 + 21] = 200
  return pixels
}

function run(n: string, y = 180) {
  return { cells: Array.from(n, d => cell(Number(d))), score: 30, before: cell(), after: cell(), x: 200, pitch: 16, y }
}

const samples = Array.from({ length: 3 }, () => [
  { number: 123450, runs: [run('123450')] },
  { number: 987650, runs: [run('987650')] },
]).flat()

test('fixed-pitch exemplars read unseen combinations and reject partial training rows', () => {
  const model = buildStampReader([...samples, { number: 1234567, runs: [run('123456')] }])
  expect(model.used).toBe(6)
  expect(model.read([run('1472580')])).toMatchObject({ digits: '1472580', adjacent: false })
  expect(model.read([run('123456')])?.digits).toBe('123456')
  expect(model.read([])).toBeNull()
  expect(() => buildStampReader(samples.slice(0, 2))).toThrow()
})

test('successive stamps reuse no scores from darker digits or neighboring labels', () => {
  const reader = buildStampReader(samples)
  const faint = run('1472580')
  faint.cells[1]![31] = 190
  const first = reader.read([faint], true)
  expect(first?.digits).toBe('1472580')
  const dark = { ...run('987650'), before: cell(1), after: cell(4) }
  reader.read([dark], true)
  const blank = run('1472580')
  blank.cells[3] = cell()
  expect(reader.read([blank], true)?.checks?.find(c => c.position === 4)?.margin).toBe(0)
  expect(reader.read([faint], true)).toEqual(first)
})

test('digit details rank close calls in the final number without changing the prediction', () => {
  const reader = buildStampReader(samples)
  const stamp = { ...run('23456'), before: cell(1), after: cell(7) }
  stamp.cells[3]![31] = 203
  const { checks, ...result } = reader.read([stamp], true)!
  expect(result).toEqual(reader.read([stamp]))
  expect(result.digits).toBe('1234567')
  expect(checks).toHaveLength(7)
  expect(checks![0]).toMatchObject({ position: 5, digit: 5, first: 1, second: 5 })
  expect(checks![0]!.margin).toBeLessThan(checks![1]!.margin)
  const noisy = run('41378234')
  noisy.cells[0] = Array(140).fill(60)
  const trimmed = reader.read([noisy], true)!
  expect(trimmed.checks!.map(c => c.digit).join('')).toBe('1378234')
  expect(trimmed.checks![0]?.position).toBe(1)
  expect(trimmed.checks![0]).not.toHaveProperty('vector')
  expect(reader.read([noisy])).not.toHaveProperty('checks')
})

test('trimmed stamps flag neighboring digits even for high scoring runs', () => {
  const model = buildStampReader(samples)
  for (const edge of ['before', 'after'])
    expect(model.read([{ ...run('1234567'), [edge]: cell(0) }])?.adjacent).toBe(true)
})

test('resolves closely matched digits by reducing interference near the cell edges', () => {
  const model = buildStampReader(samples)
  const stamp = run('8258743')
  // A peripheral mark slightly darker than the central stroke.
  stamp.cells[2]![31] = 203
  const prediction = model.read([stamp])
  expect(prediction?.digits).toBe('8258743')
  stamp.cells[2]![31] = 255
  stamp.cells[2]![71] = 30
  expect(model.read([stamp])?.digits).toBe('8218743')
})

test('a sloping stamp can shift a digit vertically without extending the number', () => {
  const five = cell()
  for (const row of [4, 6, 9])
    five.fill(200, row * 10 + 3, row * 10 + 7)
  for (const index of [53, 76, 86])
    five[index] = 200
  const model = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    line.cells[String(number).indexOf('5')] = five
    const zero = five.map((_, i) => five[i - 20] ?? 0)
    zero.fill(200, 42, 48)
    zero.fill(200, 72, 78)
    zero.fill(200, 92, 98)
    line.cells[String(number).indexOf('0')] = zero
    return { number, runs: [line] }
  }))
  for (const shift of [20, -20]) {
    const stamp = run('154326')
    const shifted = five.map((_, i) => five[i - shift] ?? 0)
    stamp.cells[1] = shifted
    stamp.before = five.map((_, i) => five[i + 20] ?? 0)
    expect(model.read([stamp])).toMatchObject({ digits: '154326', start: 0, end: 6 })
  }
})

test('recover an end digit only when its displacement continues the slope of the stamp', () => {
  function mark(row: number) {
    const pixels = cell()
    pixels[row * 10 + 5] = 200
    return pixels
  }
  const model = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    line.cells[String(number).indexOf('5')] = mark(6)
    return { number, runs: [line] }
  }))
  const stamp = { ...run('55555'), cells: [5, 5, 6, 7, 7].map(mark) }
  expect(model.read([{ ...stamp, after: mark(8) }])).toMatchObject({ digits: '555555', start: 0, end: 6 })
  expect(model.read([{ ...stamp, before: mark(4) }])).toMatchObject({ digits: '555555', start: -1, end: 5 })
  expect(model.read([{ ...stamp, after: mark(4) }])?.digits).toBe('55555')
  expect(model.read([{ ...stamp, cells: Array(5).fill(mark(6)), after: mark(8) }])?.digits).toBe('55555')
})

test('uniform background ink does not add a crossbar to a narrow digit', () => {
  const stem = cell()
  for (let row = 2; row < 12; row++)
    stem[row * 10 + 4] = 150
  const bar = stem.slice()
  bar.fill(100, 21, 24)
  const examples = samples.map(({ number }) => {
    const sample = run(String(number))
    if (number === 123450)
      sample.cells.splice(0, 2, stem, bar)
    return { number, runs: [sample] }
  })
  const model = buildStampReader(examples)
  const number = run('991499')
  number.cells[2] = stem.map(value => value + 85)
  expect(model.read([number])?.digits).toBe('991499')
  number.cells[2] = bar.map(value => value + 85)
  expect(model.read([number])?.digits).toBe('992499')
})

test('smaller admission dates do not outrank a slightly worn membership stamp', () => {
  const model = buildStampReader(samples)
  const date = { ...run('11131', 1009), pitch: 14 }
  const number = run('703433', 873)
  number.cells[0]![11] = 40
  const alone = model.read([number])!
  expect(model.read([date])!.score).toBeGreaterThan(alone.score)
  for (const runs of [[date, number], [number, date]])
    expect(model.read(runs)).toEqual(alone)
})

test('a clearer date below a stronger stamp grid does not win a close call', () => {
  const model = buildStampReader(samples)
  const date = { ...run('15333', 360), pitch: 17.5, score: 23 }
  const number = { ...run('703433', 220), pitch: 17 }
  number.cells[0]![11] = 40
  for (const candidates of [[date, number], [number, date]])
    expect(model.read(candidates)).toEqual(model.read([number]))

  // Resampling can swap the two detector scores while both grids remain clear.
  const resampled = { ...number, score: 25 }
  const clearDate = { ...date, score: 27 }
  expect(model.read([clearDate, resampled])).toEqual(model.read([resampled]))
  expect(model.read([{ ...clearDate, score: 36 }, resampled])).toEqual(model.read([clearDate]))

  // A weak grid, a nearby alternative fit and a much smaller line
  // above the stamp do not offer the same evidence.
  for (const alternative of [{ score: 18 }, { y: 355 }, { pitch: 11 }])
    expect(model.read([date, { ...number, ...alternative }])).toEqual(model.read([date]))
})

test('a date intruding under multiple weak wheels follows a separate baseline', () => {
  const reader = buildStampReader(samples)
  const stamp = run('6666456')
  const dirty = structuredClone(stamp)
  for (const pixels of dirty.cells.slice(4)) {
    pixels[101] = 250
    pixels[111] = 180
  }
  const original = structuredClone(dirty)
  expect(reader.read([dirty])?.digits).toBe('6666456')
  expect(dirty).toEqual(original)
  const single = { ...dirty, cells: [...stamp.cells.slice(0, 6), dirty.cells[6]!] }
  expect(reader.read([single])?.digits).toBe('6666458')
  const uneven = { ...dirty, cells: [cell(3), ...dirty.cells.slice(1)] }
  expect(reader.read([uneven])?.digits).toBe('3666888')
  const joined = structuredClone(dirty)
  joined.cells[5]![91] = 200
  expect(reader.read([joined])?.digits).not.toBe('6666456')
})

test('a wide five-cell date cannot win on spacing alone against a clearer stamp', () => {
  const reader = buildStampReader(samples)
  const date = { ...run('14444', 360), pitch: 18.5, score: 10 }
  const stamp = { ...run('3444445', 220), pitch: 15.5, score: 17 }
  for (const line of [date, stamp]) {
    for (const pixels of line.cells) {
      if (pixels[61])
        pixels[71] = line === date ? 195 : 185
    }
  }
  const lower = reader.read([date])!
  const upper = reader.read([stamp])!
  expect(lower.score).toBeLessThan(upper.score)
  expect(lower.score * Math.sqrt(lower.pitch)).toBeGreaterThan(upper.score * Math.sqrt(upper.pitch))
  for (const runs of [[date, stamp], [stamp, date]])
    expect(reader.read(runs)).toEqual(upper)
  for (const change of [{ x: 240 }, { y: 345 }, { score: 13 }, { cells: stamp.cells.slice(1) }])
    expect(reader.read([date, { ...stamp, ...change }])).toEqual(lower)
  expect(reader.read([{ ...date, score: 5 }, { ...stamp, score: 10 }])).toEqual(lower)
  const clear = { ...date, cells: run('14444').cells }
  expect(reader.read([clear, stamp])).toEqual(reader.read([clear]))
})

test('the stamp reader still accepts short numbers and rejects weak wide bands', () => {
  const model = buildStampReader(samples)
  const short = { ...run('15723'), pitch: 12 }
  const label = { ...run('12345678'), pitch: 18, cells: Array.from({ length: 8 }, () => Array(140).fill(60)) }
  expect(model.read([label, short])?.digits).toBe('15723')
  expect(model.read([short, run('12345678')])?.digits).toBe('12345678')
  expect(model.read([short, { ...run('12345678'), pitch: 12 }])?.digits).toBe('15723')
})

test('edge evidence restores clipped digits while preserving the fitted line', () => {
  const model = buildStampReader(samples)
  expect(model.read([{ ...run('23456'), before: cell(1), after: cell(7) }])).toMatchObject({
    x: 200, digits: '1234567', fitted: '23456', start: -1, end: 6, adjacent: true,
  })
  const full = { ...run('12345678'), before: cell(9) }
  expect(model.read([full])).toMatchObject({ digits: '12345678', start: 0, end: 8, adjacent: true })
  const crowded = { ...run('1234567'), before: cell(8), after: cell(9) }
  expect(model.read([crowded])).toMatchObject({ digits: '1234567', adjacent: true })
})

test('neighboring ink cannot extend a stamp beyond the membership number range', () => {
  const reader = buildStampReader(samples)
  for (const line of [
    { ...run('7291865'), before: cell(6) },
    { ...run('7291865'), after: cell(1) },
    { ...run('7291865'), before: cell(0) },
    { ...run('729186'), before: cell(1), after: cell(5) },
  ]) {
    const result = reader.read([line], true)!
    expect(result).toMatchObject({ digits: result.fitted, start: 0, end: line.cells.length, adjacent: true })
    expect(result.checks).toHaveLength(line.cells.length)
  }
  expect(reader.read([{ ...run('0123456'), before: cell(1) }])).toMatchObject({ digits: '10123456', start: -1 })
  expect(reader.read([{ ...run('1050000'), after: cell(0) }])).toMatchObject({ digits: '10500000', end: 8 })
  expect(reader.read([{ ...run('1050000'), after: cell(1) }])).toMatchObject({ digits: '1050000', end: 7 })
})

test('an out-of-range grid needs one uniquely weak endpoint to shorten it', () => {
  const model = buildStampReader(samples)
  const mark = cell(4)
  mark[91] = 180
  const right = run('52403224')
  right.cells[7] = mark
  const left = run('45240322')
  left.cells[0] = mark
  expect(model.read([right], true)).toMatchObject({ fitted: '52403224', digits: '5240322', start: 0, end: 7 })
  expect(model.read([left], true)).toMatchObject({ fitted: '45240322', digits: '5240322', start: 1, end: 8 })

  const valid = run('10123454')
  valid.cells[7] = mark
  expect(model.read([valid])?.digits).toBe('10123454')
  expect(model.read([run('52403224')])?.digits).toBe('52403224')
  for (const i of [0, 3]) {
    const uncertain = run('42443224')
    uncertain.cells[i] = mark
    uncertain.cells[7] = mark
    expect(model.read([uncertain])?.digits).toBe('42443224')
  }
})

test('a weak label at one edge can be separated without dropping uncertain interior digits', () => {
  const model = buildStampReader(samples)
  const noisy = run('41378234')
  const label = Array(140).fill(60)
  noisy.cells[0] = label
  expect(model.read([noisy])).toMatchObject({ start: 1, end: 8, digits: '1378234' })
  noisy.cells[7] = label
  expect(model.read([noisy])).toMatchObject({ start: 0, end: 8 })
  noisy.cells[0] = cell(4)
  expect(model.read([noisy])).toMatchObject({ start: 0, end: 7, digits: '4137823' })
  const interior = run('123456')
  interior.cells[2] = label
  expect(model.read([interior])).toMatchObject({ start: 0, end: 6 })
})

test('a short printed N before a stamp is not a leading wheel', () => {
  const prefix = cell()
  for (let i = 0; i < 5; i++) {
    const row = (6 + i) * 10
    prefix[row + 4] = prefix[row + 8] = 10
    prefix[row + 4 + i] = 40
  }
  // The classifier alone treats this fragment as an eight.
  function printed(digits: string, eight = prefix) {
    const line = run(digits)
    line.cells = line.cells.map((pixels, i) => {
      if (digits[i] === '8')
        return eight.slice()
      pixels[16] = pixels[116] = 200
      return pixels
    })
    return line
  }
  const centered = prefix.map((v, i) => i % 10 < 8 ? prefix[i + 2]! : 0)
  const reader = buildStampReader(samples.flatMap(({ number }) => [prefix, centered].map(shape => ({
    number, runs: [printed(String(number), shape)],
  }))))
  const line = { ...printed('733054'), before: prefix }
  expect(reader.read([line], true)).toMatchObject({ digits: '733054', start: 0, fitted: '733054' })
  expect(reader.read([line], true)?.checks).toHaveLength(6)
  // Preserve a full-height, equally dark or centered neighbor and all
  // fitted digits, even when a digit resembles the short printed N.
  const tall = prefix.slice()
  tall[15] = 40
  const diagonal = prefix.slice()
  diagonal[94] = diagonal[104] = 0
  for (const before of [tall, prefix.map(v => v * 2), centered, diagonal])
    expect(reader.read([{ ...line, before }])?.digits).toHaveLength(7)
  expect(reader.read([printed('8733054')])?.digits).toBe('8733054')
})

test('a small trailing label steps down twice from the stamp baseline', () => {
  const reader = buildStampReader(samples)
  const label = cell()
  label[51] = 10
  label[81] = 60
  label[99] = 30
  const stamp = run('3123516')
  stamp.cells[6] = label
  expect(reader.read([stamp], true)).toMatchObject({ fitted: '3123516', digits: '312351', end: 6 })
  const six = { ...stamp, cells: stamp.cells.slice(0, 6), after: label }
  expect(reader.read([six])?.digits).toBe('312351')
  // More of the o can fall inside the grid. Its upright adds ink
  // across consecutive rows at the edge, below the top of the V.
  const wide = label.slice()
  wide[81] = 88
  wide[79] = wide[89] = wide[99] = 14
  stamp.cells[6] = wide
  expect(reader.read([stamp])?.digits).toBe('312351')
  const speck = wide.slice()
  speck[79] = speck[89] = 0
  speck[99] = 42
  stamp.cells[6] = speck
  expect(reader.read([stamp])?.digits).toBe('3123516')
  stamp.cells[6] = wide.map(v => v * 2)
  expect(reader.read([stamp])?.digits).toBe('3123516')
  // An actual wheel can be low, but its right stroke starts at full height.
  const low = label.slice()
  low[59] = low[99]
  low[99] = 0
  stamp.cells[6] = low
  expect(reader.read([stamp])?.digits).toBe('3123516')
  stamp.cells[6] = label.map(v => v * 2)
  expect(reader.read([stamp])?.digits).toBe('3123516')
  stamp.cells[6] = label
  stamp.cells[5] = cell(4)
  expect(reader.read([stamp])?.digits).toBe('3123546')
})

test('learns the printed labels beside a stamp without treating them as interior digits', () => {
  const suffix = cell(4)
  suffix[85] = 150
  const prefix = cell(2)
  prefix[66] = 150
  const model = buildStampReader(samples.map(({ number, runs }) => ({
    number, runs: [{ ...runs[0]!, before: prefix, after: suffix }],
  })))
  const right = run('99653564')
  right.cells[7] = suffix
  expect(model.read([right])).toMatchObject({ fitted: '99653564', digits: '9965356', end: 7 })
  const left = run('2123456')
  left.cells[0] = prefix
  expect(model.read([left])).toMatchObject({ fitted: '2123456', digits: '123456', start: 1 })
  const real = run('274504')
  real.cells[2] = suffix
  expect(model.read([real])?.digits).toBe('274504')
  real.cells[0] = prefix
  real.cells[5] = suffix
  expect(model.read([real])?.digits).toBe('274504')
  const short = run('12344')
  short.cells[4] = suffix
  expect(model.read([short])?.digits).toBe('12344')
  const faded = run('144444')
  faded.cells.fill(suffix, 1)
  expect(model.read([faded])?.digits).toBe('144444')
})

test('position comes from image geometry independent of the reference order or count', () => {
  const upper = run('1234567')
  const lower = run('7654321', 589)
  expect(splitStampRuns([lower, upper], 1000)).toEqual([[upper], [lower]])
  expect(splitStampRuns([lower], 1000)).toEqual([[], [lower]])
  const center = run('432100', 428)
  expect(splitStampRuns([center], 1000)).toEqual([[center], []])
  expect(splitStampRuns([run('333333', 850)], 1000)).toEqual([[], []])
})

test('evaluation excludes duplicate PDFs and different scans of the same roll', () => {
  const assets = new Map([
    [1, { roll: 10, sha256: 'a' }],
    [2, { roll: 11, sha256: 'b' }],
    [3, { roll: 12, sha256: 'a' }],
    [5, { roll: 10, sha256: 'c' }],
    [6, { roll: null, sha256: 'd' }],
  ])
  expect(stampGroups('1', '2', assets)).toEqual({ train: [1], evaluate: [2] })
  for (const target of ['1', '3', '4', '5', '6', '2,2', '2,', '0', '2.1', ''])
    expect(() => stampGroups('1', target, assets)).toThrow()
})

test('compare a stamp against whole-page words at the adjusted coordinates', () => {
  const size = { width: 1200, height: 1550 }
  const prediction = { x: 310, y: 300, pitch: 16, start: -1, end: 6, digits: '5391429' }
  const word = { text: '5891429', left: 598, top: 576, width: 204, height: 56, conf: 99 }
  const frame = { size: { width: 2400, height: 3100 }, possible_reference: false, words: [word] }
  const other = { ...word, text: prediction.digits, top: 1770 }
  expect(compareStampOcr(prediction, size, { ...frame, words: [other, word] })).toEqual({
    digits: '5891429', confidence: 99, bounds: { x: 598, y: 576, w: 204, h: 56 },
    result: 'different', differences: [2],
  })
  expect(compareStampOcr({ ...prediction, y: 900 }, size, { ...frame, words: [word, other] })).toMatchObject({
    result: 'agree', differences: [],
  })
  expect(compareStampOcr({ ...prediction, start: 0, digits: '391429' }, size, frame)).toMatchObject({
    result: 'different', differences: null,
  })
  expect(compareStampOcr(null, size, frame)).toBeNull()
  expect(compareStampOcr(prediction, size, { ...frame, possible_reference: true })).toBeNull()
  expect(compareStampOcr(prediction, size, { ...frame, words: [other] })).toBeNull()
})

test('stamp comparisons keep uncertain or competing OCR evidence open', () => {
  const size = { width: 1200, height: 1550 }
  const stamp = { x: 234, y: 281, pitch: 15, start: 0, end: 7, digits: '9123456' }
  const word = { text: '9123456', left: 237, top: 262, width: 98, height: 32, conf: 95 }
  const read = (...words: typeof word[]) => compareStampOcr(stamp, size, { size, words, possible_reference: false })
  expect(read(word)?.result).toBe('agree')
  expect(read({ ...word, text: '9.123.456' })?.digits).toBe('9123456')
  for (const text of ['1.2.1942', '09.10.42', '?123456', '9123', '9I23456', '0000000', '10500001'])
    expect(read({ ...word, text })).toBeNull()
  expect(read({ ...word, conf: 41 })).toBeNull()
  expect(read({ ...word, width: 35 })).toBeNull()
  expect(read({ ...word, left: 729 })).toBeNull()
  expect(read(word, { ...word, top: 269, text: '9133456' })).toBeNull()
  expect(read(word, { ...word, text: '1', left: 222, width: 12 })).toBeNull()
})

test('a longer number extending past a short grid requires review even at a high stamp score', () => {
  const size = { width: 1200, height: 1550 }
  const grid = { x: 300, y: 215, pitch: 15, start: 1, end: 6, digits: '13913', score: 0.91 }
  const word = { text: 'A1391119', conf: 73, left: 646, top: 395, width: 202, height: 76 }
  const page = { size: { width: 2400, height: 3100 }, numbers: [], possible_reference: false, words: [word] }
  const verify = (change: Partial<typeof word>) => stampEvidence(1, grid, size, { ...page, words: [{ ...word, ...change }] })
  expect(verify({})).toMatchObject({ source: 'conflict', digits: null, comparison: null, longerWord: word })
  expect(verify({ text: 'B391470', conf: 55 }).source).toBe('conflict')
  expect(verify({ text: 'B397370', conf: 55 }).source).toBe('conflict')
  expect(verify({ text: 'B397070', conf: 55 }).source).toBe('weak')
  expect(verify({ text: '139130', width: 153, conf: 81 }).source).toBe('conflict')
  expect(verify({ text: '913913', left: 608, width: 168, conf: 82 }).source).toBe('conflict')
  for (const change of [
    { text: '1391300', width: 132 }, { text: '13913' }, { text: '2388819' }, { text: '1.3.1913' },
    { text: 'Nr1391119' }, { conf: 40 }, { top: 433 }, { left: 810 }, { width: 440 }, { height: 182 },
  ])
    expect(verify(change).source).toBe('weak')
  expect(stampEvidence(1, grid, size, { ...page, possible_reference: true }).source).toBe('reference')
})

test('one full wheel beyond a short grid can expose a noisy longer word', () => {
  const size = { width: 1200, height: 1550 }
  const grid = { x: 300, y: 200, pitch: 15, start: 0, end: 6, digits: '260855', score: 0.90 }
  const left = { text: '870D855', conf: 50, left: 282, top: 190, width: 102, height: 29 }
  const right = { ...left, text: '2608170', conf: 71, left: 310, width: 97 }
  const verify = (word: typeof left) => stampEvidence(2, grid, size, { words: [word], size, possible_reference: false, numbers: [] })
  expect(verify(left)).toMatchObject({ source: 'conflict', digits: null, longerWord: left })
  expect(verify(right)).toMatchObject({ source: 'conflict', digits: null, longerWord: right })
  for (const text of ['87DD855', '870D857', '87.0855', 'D70855'])
    expect(verify({ ...left, text }).source).toBe('stamp')
  expect(verify({ ...right, width: 88 }).source).toBe('stamp')
})

test('a separate digit beside a matched short stamp keeps the whole span open', () => {
  const size = { width: 1200, height: 1550 }
  const stamp = { x: 323, y: 817, pitch: 16, start: 0, end: 5, digits: '26253', score: 0.88 }
  const word = { text: stamp.digits, conf: 95, left: 331, top: 804, width: 83, height: 30 }
  const last = { ...word, text: '0', conf: 79, left: 429, width: 3 }
  const page = { numbers: [], size, possible_reference: false }
  const read = (extra: typeof last, main = word) => stampEvidence(2, stamp, size, { ...page, words: [main, extra] })
  expect(read(last)).toMatchObject({ source: 'conflict', digits: null, adjacentDigit: last })
  expect(read({ ...last, left: 315 }).source).toBe('conflict')
  for (const change of [{ left: 431 }, { top: 805 }])
    expect(read({ ...last, ...change })).toMatchObject({ source: 'both', digits: stamp.digits })
  for (const change of [{ text: '9.' }, { text: '?' }, { width: 25 }, { conf: 64 }])
    expect(read({ ...last, ...change }).source).toBe('weak')
  expect(read(last, { ...word, conf: 69 }).source).toBe('weak')
})

test('a faded end digit needs distributed ink, clear neighbors and separation from form labels', () => {
  const reader = buildStampReader(samples)
  const faded = cell()
  faded[71] = 40
  faded[41] = 32
  faded[38] = 26
  faded[97] = 26
  // The faint five is below the standalone digit threshold.
  const line = run('23461')
  const after = reader.read([{ ...line, after: faded }], true)!
  expect(after).toMatchObject({ fitted: '23461', digits: '234615', end: 6, adjacent: true })
  expect(after.checks?.find(c => c.position === 6)?.digit).toBe(5)
  expect(reader.read([{ ...line, before: faded }])).toMatchObject({ digits: '523461', start: -1 })
  // A clear wheel at one end does not rule out a worn one at the other.
  const paired = reader.read([{ ...line, before: cell(1), after: faded }], true)!
  expect(paired).toMatchObject({ fitted: '23461', digits: '1234615', start: -1, end: 6 })
  expect(paired.checks?.find(c => c.position === 7)?.digit).toBe(5)
  expect(reader.read([{ ...line, before: faded, after: cell(2) }])?.digits).toBe('5234612')
  // A faint neighbor cannot displace a clear one when both would exceed the range.
  const longer = run('234612')
  expect(reader.read([{ ...longer, before: cell(3), after: faded }])?.digits).toBe('3234612')
  expect(reader.read([{ ...longer, before: faded, after: cell(1) }])?.digits).toBe('2346121')
  const labeled = buildStampReader(samples.map(s => ({ ...s, runs: [{ ...s.runs[0]!, after: faded }] })))
  expect(labeled.read([{ ...line, after: faded }])?.digits).toBe('23461')
  const rule = cell()
  rule[71] = 40
  rule[41] = 32
  rule[76] = 26
  rule[78] = 26
  expect(reader.read([{ ...line, after: rule }])?.digits).toBe('23461')
  const border = cell()
  border[71] = 40
  border[41] = 32
  border[8] = 26
  border[137] = 26
  expect(reader.read([{ ...line, after: border }])?.digits).toBe('23461')
  // The smaller Nr. label sits low beside a tall stamp.
  const low = cell()
  low[71] = 40
  low[91] = 32
  low[88] = 26
  low[117] = 26
  expect(reader.read([{ ...line, before: low }])?.digits).toBe('23461')
  const unclear = run('23461')
  unclear.cells[2] = Array(140).fill(55)
  expect(reader.read([{ ...unclear, after: faded }])?.end).toBe(5)
  expect(reader.read([{ ...line, before: faded, after: faded }])?.digits).toBe('23461')
})

test('keep worn ends when the neighboring digit is just as weak or a label match is marginal', () => {
  const model = buildStampReader(samples)
  const line = run('5532617')
  const weak = cell(5)
  weak[71] = 40
  weak[41] = 32
  weak[38] = 26
  weak[97] = 26
  line.cells[0] = weak
  line.cells[1] = weak
  expect(model.read([line])).toMatchObject({ start: 0, digits: '5532617' })
  line.cells[1] = cell(5)
  expect(model.read([line])?.start).toBe(1)

  const label = cell()
  label[96] = 200
  const trained = buildStampReader(samples.map(s => ({ ...s, runs: [{ ...s.runs[0]!, after: label }] })))
  const end = run('8299860')
  end.cells[6]![96] = 202
  expect(trained.read([end])?.digits).toBe('8299860')
  const long = run('82998600')
  long.cells[7] = end.cells[6]!
  expect(trained.read([long])?.digits).toBe('8299860')
  end.cells[6]![96] = 230
  expect(trained.read([end])?.digits).toBe('829986')
})

test('a distinct upper grid puts stamps just below the midpoint on the second card', () => {
  const upper = run('1234567', 209)
  const lower = run('7654321', 781)
  const midpoint = run('6543210', 775)
  const above = run('2345678', 774)
  expect(splitStampRuns([lower, upper], 1550)).toEqual([[upper], [lower]])
  expect(splitStampRuns([upper, above, midpoint], 1550)).toEqual([[upper, above], [midpoint]])
  expect(splitStampRuns([lower], 1550)).toEqual([[lower], []])
  for (const y of [100, 420, 680])
    expect(splitStampRuns([run('1234567', y), lower], 1550)[0]).toContain(lower)
})

test('a single centered form can carry its number below the frame midpoint', () => {
  function layout(...tops: number[]) {
    return () => ({
      width: 800,
      height: 1000,
      lines: tops.map((top, id) => ({ id, bbox: [140, top, 200, 18] as [number, number, number, number] })),
    })
  }
  const low = run('1234567', 512)
  const narrow = run('54321', 620)
  expect(splitStampRuns([low], 1000, layout(440, 460, 490))).toEqual([[low], []])
  expect(splitStampRuns([narrow], 1000, layout(370, 405, 430))).toEqual([[narrow], []])
  // A faint upper card, isolated noise, or a lower card alone is insufficient.
  expect(splitStampRuns([low], 1000, layout(120, 340, 380))).toEqual([[], [low]])
  expect(splitStampRuns([low], 1000, layout(420, 510))).toEqual([[], [low]])
  expect(splitStampRuns([low], 1000, layout(510, 540))).toEqual([[], [low]])
})

test('only ambiguous stamp positions need full-frame line segmentation', () => {
  const upper = run('1234567', 180)
  const lower = run('54321', 555)
  function unexpected() {
    throw new Error('unexpected layout scan')
  }
  expect(splitStampRuns([upper, lower], 1000, unexpected)).toEqual([[upper], [lower]])
  expect(splitStampRuns([run('1234567', 440)], 1000, unexpected)[1]).toEqual([])
})

test('cancellation strokes withhold a stamp even when both readers agree', () => {
  function printed(digits: string) {
    const line = run(digits)
    for (const [i, pixels] of line.cells.entries()) {
      const row = Number(digits[i]) + 2
      pixels.fill(200, row * 10 + 2, row * 10 + 8)
      pixels[62] = 150
    }
    return line
  }
  const reader = buildStampReader(samples.map(({ number }) => ({ number, runs: [printed(String(number))] })))
  function marked(...strokes: [number, number, number?][]) {
    const line = printed('234567')
    for (const [start, end, faded = 0] of strokes) {
      for (let x = 0; x < 60; x++) {
        const row = Math.round(start + (end - start) * x / 59)
        const pixels = line.cells[Math.floor(x / 10)]!
        const index = row * 10 + x % 10
        pixels[index] = Math.max(pixels[index]!, x < faded ? 9 : 24)
      }
    }
    return reader.read([line])!
  }
  const size = { width: 800, height: 1000 }
  const word = { left: 200, top: 170, width: 96, height: 20, text: '234567', conf: 97 }
  const page = { size, words: [word], numbers: [], possible_reference: false }
  for (const stamp of [marked([2, 11], [11, 2]), marked([6, 0], [13, 7]), marked([6, 0, 10], [13, 7, 10])]) {
    expect(stamp).toMatchObject({ digits: '234567', crossed: true })
    expect(stampEvidence(1, stamp, size, page)).toMatchObject({
      source: 'conflict', digits: null, comparison: { result: 'agree' },
    })
    expect(stampEvidence(1, stamp, size, { ...page, possible_reference: true }).source).toBe('reference')
  }
  // Several shallow lines may accompany a replacement written above.
  // A pair alone could be the edge of a printed field.
  for (const stamp of [marked([5, 2], [8, 5], [11, 8]), marked([2, 5], [5, 8], [8, 11]), marked([3, 3], [6, 6], [9, 9])]) {
    expect(stamp.crossed).toBe(true)
    expect(stampEvidence(1, stamp, size, page)).toMatchObject({ source: 'conflict', digits: null })
  }
  for (const stamp of [marked([5, 2], [11, 8]), marked([3, 3], [4, 4], [5, 5]), marked([3, 3], [6, 6, 60], [9, 9])])
    expect(stamp).not.toHaveProperty('crossed')
  // The borders of broad printed rules can support apparent diagonals.
  const ruled = marked([1, 1], [2, 2], [3, 3], [7, 7], [8, 8], [9, 9])
  for (const stamp of [marked(), marked([11, 2]), marked([1, 1], [11, 11]), marked([3, 10], [4, 11]), marked([6, 0, 60], [13, 7, 60]), ruled]) {
    expect(stamp).not.toHaveProperty('crossed')
    expect(stampEvidence(1, stamp, size, page).source).toBe('both')
  }
})

test('a dark pen stroke through a single wheel withholds the entire number', () => {
  const reader = buildStampReader(samples)
  const mark = (level = 210, span = 8, rows = 2, background = 0) => {
    const line = run('1234567')
    const wheel = line.cells[6]!
    for (const [i, pixels] of line.cells.entries())
      pixels[(i + 1) * 10 + 21] = 100
    for (let y = 5; y < 5 + rows; y++)
      wheel.fill(level, y * 10 + 1, y * 10 + 1 + span)
    wheel.fill(background, 81, 89)
    return reader.read([line], true, () => [])!
  }
  const stamp = mark()
  expect(stamp).toMatchObject({ crossed: true, crossedDigit: 7, end: 6 })
  const size = { width: 800, height: 1000 }
  expect(stampEvidence(1, stamp, size, { words: [], numbers: [], size, possible_reference: false }))
    .toMatchObject({ source: 'conflict', digits: null })
  for (const clean of [mark(120), mark(210, 5), mark(210, 8, 1), mark(210, 8, 2, 200)])
    expect(clean).not.toHaveProperty('crossedDigit')
})

test('a short grid beside a separate membership row needs review', () => {
  const size = { width: 1115, height: 1550 }
  const stamp = { x: 180, y: 681, pitch: 12, start: 0, end: 5, digits: '25712', score: 0.82 }
  const name = { position: 1 as const, text: null, bounds: { x: 129, y: 598, w: 340, h: 66 } }
  const label = { text: 'Nr:', conf: 76, left: 116, top: 707, width: 32, height: 31 }
  const number = { ...label, text: '8737632', conf: 95, left: 175, width: 105 }
  const heading = { ...label, text: 'Aufn-', conf: 88, left: 325 }
  const read = (words: typeof label[], y = stamp.y) => stampEvidence(1, { ...stamp, y }, size, {
    size, words, names: [name], numbers: [], possible_reference: false,
  })
  expect(read([label, number])).toMatchObject({ source: 'conflict', digits: null, otherRow: label })
  expect(read([label, number, { ...heading, text: 'Au' }, { ...number, text: '174', left: 393, width: 54 }]))
    .toMatchObject({ source: 'conflict', otherRow: label })
  expect(read([heading, { ...number, text: '8.737.632.' }])).toMatchObject({ source: 'conflict', otherRow: heading })
  expect(read([label, number], 750).source).toBe('conflict')
  expect(read([label, number], 723).source).toBe('weak')
  expect(read([label, number], 634).source).toBe('weak')
  expect(read([label]).source).toBe('weak')
  expect(read([label, { ...number, text: '87376' }]).source).toBe('weak')
  expect(read([label, { ...number, top: 712 }]).source).toBe('weak')
  expect(read([{ ...label, text: 'Ort:' }, number]).source).toBe('weak')
  expect(read([label, { ...number, text: '8.7.1937' }]).source).toBe('weak')
  expect(read([label, { ...number, text: '18.7.1937' }]).source).toBe('weak')
  expect(read([{ ...label, text: 'Nrw' }, number]).source).toBe('weak')
})

test('an entry date on a serial form needs the aligned withdrawal label below', () => {
  const size = { width: 1261, height: 1642 }
  const stamp = { x: 435, y: 362, pitch: 17, start: 0, end: 5, digits: '13633', score: 0.82 }
  const name = { position: 1 as const, text: null, bounds: { x: 458, y: 124, w: 507, h: 80 } }
  const entry = { text: 'Eingetreten', conf: 99, left: 204, top: 354, width: 124, height: 30 }
  const exit = { ...entry, text: 'Ausgetreten.', top: 396 }
  const page = { size, words: [entry, exit], names: [name], numbers: [], possible_reference: false }
  const read = (...words: typeof page.words) => stampEvidence(1, stamp, size, { ...page, words })
  expect(read(entry, exit)).toMatchObject({ source: 'conflict', digits: null, otherRow: entry })
  expect(read({ ...entry, text: 'Eingeiretenu1.0.00' }, exit).source).toBe('conflict')
  expect(read(entry).source).toBe('weak')
  expect(read(entry, { ...exit, left: 320 }).source).toBe('weak')
  expect(read(entry, { ...exit, top: 631 }).source).toBe('weak')
  expect(stampEvidence(2, stamp, size, page).source).toBe('weak')
})

test('a weak grid on a portrait entry row cannot displace the confirmed field above', () => {
  const size = { width: 1200, height: 1600 }
  const grid = { x: 414, y: 1030, pitch: 18, start: 0, end: 5, digits: '99066', score: 0.73 }
  const entry = { left: 260, top: 1010, width: 90, height: 49, conf: 71, text: 'Eingetreten:' }
  const read = { rawText: '35218', confidence: 98 }
  const field = {
    position: 1 as const, digits: read.rawText, confidence: 98, requiresCheck: true as const, portraitEntry: entry,
    bounds: { x: 390, y: 970, w: 87, h: 44 }, check: compareNumberReadings('35218', read, read),
  }
  const page = { size, numbers: [field], words: [entry], possible_reference: false }
  expect(stampEvidence(1, grid, size, page)).toMatchObject({ source: 'field', digits: read.rawText, admissionOverlap: entry })
  for (const change of [{ y: 1011 }, { y: 1061 }, { x: 276 }, { score: 0.8 }, { crossed: true }])
    expect(stampEvidence(1, { ...grid, ...change }, size, page).source).toBe('conflict')
  for (const change of [{ portraitEntry: undefined }, { check: undefined }, { confidence: 70 },
    { check: compareNumberReadings('35218', read, { ...read, rawText: '85218' }) }])
    expect(stampEvidence(1, grid, size, { ...page, numbers: [{ ...field, ...change }] }).source).toBe('conflict')
})

test('a weak grid on the admission label cannot displace a checked membership field', () => {
  const size = { width: 1200, height: 1550 }
  const grid = { x: 445, y: 897, pitch: 14, start: 0, end: 6, digits: '657120', score: 0.65 }
  const label = { left: 380, top: 884, width: 78, height: 35, conf: 76, text: '"Aufnahme:' }
  const read = { rawText: 'Mitgl.-Nr.:7654321', confidence: 94 }
  const number = {
    position: 2 as const, digits: '7654321', confidence: 86, requiresCheck: true as const, joinedLabel: 'MitglNr27654321',
    bounds: { x: 210, y: 884, w: 140, h: 35 }, check: compareNumberReadings('7654321', read, read, 'member'),
  }
  const page = { words: [label], size, numbers: [number], possible_reference: false }
  expect(stampEvidence(2, grid, size, page)).toMatchObject({ source: 'field', digits: number.digits, admissionOverlap: label })
  for (const change of [{ score: 0.88 }, { x: 325 }, { x: 475 }, { y: 930 }, { crossed: true }])
    expect(stampEvidence(2, { ...grid, ...change }, size, page).source).toBe('conflict')
  for (const change of [{ text: 'Ort:' }, { conf: 50 }, { top: 886 }])
    expect(stampEvidence(2, grid, size, { ...page, words: [{ ...label, ...change }] }).source).toBe('conflict')
  for (const change of [{ check: undefined }, { joinedLabel: undefined }])
    expect(stampEvidence(2, grid, size, { ...page, numbers: [{ ...number, ...change }] }).source).toBe('conflict')
  const competing = { ...label, text: grid.digits, left: 445, width: 84, conf: 95 }
  expect(stampEvidence(2, grid, size, { ...page, words: [label, competing] }).source).toBe('conflict')
})

test('a checked residence number can coexist with a grid over the labeled birth date', () => {
  const size = { width: 1102, height: 1550 }
  const grid = { x: 356, y: 705, pitch: 18, start: 0, end: 5, digits: '14881', score: 0.61 }
  const label = { text: 'göb.', left: 556, top: 1235, width: 65, height: 43, conf: 97 }
  const date = { ...label, text: '16,5.11', left: 654, width: 136 }
  const place = { ...label, text: 'Ort:', left: 844, width: 78 }
  const read = { rawText: 'Nr. 1 699 705', confidence: 94 }
  const number = {
    position: 1 as const, digits: '1699705', confidence: 73, requiresCheck: true as const, includesNr: true as const,
    bounds: { x: 933, y: 1732, w: 248, h: 49 }, check: compareNumberReadings('1699705', read, read, true),
  }
  const page = { words: [label, date, place], numbers: [number], size: { width: 1952, height: 2747 }, possible_reference: false }
  const verify = (words: typeof page.words) => stampEvidence(1, grid, size, { ...page, words })
  expect(verify(page.words)).toMatchObject({ digits: '1699705', source: 'field', dateOverlap: date })
  expect(verify([label, { ...date, text: '16.5.11' }, place]).source).toBe('field')
  for (const word of page.words)
    expect(verify(page.words.filter(w => w !== word)).source).toBe('conflict')
  expect(verify([label, { ...date, text: '31.2.11' }, place]).source).toBe('conflict')
  expect(verify([label, { ...date, text: '16511' }, place]).source).toBe('conflict')
  expect(verify([label, date, { ...place, top: 1250 }]).source).toBe('conflict')
  expect(stampEvidence(1, grid, size, { ...page, numbers: [{ ...number, check: undefined }] }).source).toBe('conflict')
  expect(stampEvidence(1, { ...grid, crossed: true }, size, page).source).toBe('conflict')
  expect(stampEvidence(1, grid, size, { ...page, possible_reference: true }).source).toBe('reference')
})

test('a weak grid over a joined birth date label yields to a checked membership row', () => {
  const size = { width: 1150, height: 1515 }
  const grid = { x: 306, y: 279, pitch: 15, start: 0, end: 6, digits: '143431', score: 0.73 }
  const date = { text: 'Geb-Datum-40290443', conf: 82, left: 502, top: 522, width: 283, height: 61 }
  const member = { text: 'Mitgl-Nr', conf: 90, left: 503, top: 580, width: 115, height: 67 }
  const admission = { ...member, text: 'Aufnat.', left: 894, conf: 85 }
  const read = { rawText: '8 758 236', confidence: 94 }
  const number = {
    position: 1 as const, digits: '8758236', confidence: 91,
    bounds: { x: 659, y: 580, w: 190, h: 67 }, check: compareNumberReadings('8758236', read, read),
  }
  const page = { words: [date, member, admission], numbers: [number], size: { width: 2300, height: 3030 }, possible_reference: false }
  const verify = (words: typeof page.words) => stampEvidence(1, grid, size, { ...page, words })
  expect(verify(page.words)).toMatchObject({ source: 'field', digits: number.digits, dateOverlap: date })
  for (const word of page.words)
    expect(verify(page.words.filter(w => w !== word)).source).toBe('conflict')
  for (const change of [{ text: 'Geb-Ort-40290443' }, { conf: 70 }, { width: 254 }, { top: 550 }])
    expect(verify([{ ...date, ...change }, member, admission]).source).toBe('conflict')
  expect(verify([date, { ...member, left: 450 }, admission]).source).toBe('conflict')
  expect(verify([date, member, { ...admission, top: 599 }]).source).toBe('conflict')
  expect(verify([...page.words, { ...date, text: grid.digits, left: 615, width: 175 }]).source).toBe('conflict')
  for (const change of [{ score: 0.81 }, { crossed: true }, { y: 265 }, { x: 244 }])
    expect(stampEvidence(1, { ...grid, ...change }, size, page).source).toBe('conflict')
  for (const change of [{ check: undefined }, { confidence: 83 }])
    expect(stampEvidence(1, grid, size, { ...page, numbers: [{ ...number, ...change }] }).source).toBe('conflict')
})

test('a misread month on the admission line cannot supply a stamp number', () => {
  const size = { width: 1150, height: 1550 }
  const stamp = { x: 442, y: 585, pitch: 16.5, start: 0, end: 5, digits: '20000', score: 0.81 }
  const label = { text: 'Aufn.:', conf: 83, left: 782, top: 1138, width: 79, height: 62 }
  const date = { ...label, left: 906, width: 111, text: '20.Anil1943.', conf: 81 }
  const page = { size: { width: 2300, height: 3100 }, numbers: [], possible_reference: false }
  const read = (word = date, prefix = label) => stampEvidence(1, stamp, size, { ...page, words: [prefix, word] })
  expect(read()).toMatchObject({ source: 'conflict', digits: null, dateOverlap: date })
  expect(read({ ...date, text: '1.Mrz.1939' }, { ...label, text: 'Aufnahme:' }).source).toBe('conflict')
  for (const change of [{ text: '32.Anil1943' }, { text: '20.Anil194' }, { text: '201943' }, { conf: 70 }, { left: 1110 }])
    expect(read({ ...date, ...change }).source).toBe('weak')
  for (const change of [{ text: 'Ort:' }, { left: 591 }, { left: 874 }, { top: 1114 }, { conf: 70 }])
    expect(read(date, { ...label, ...change }).source).toBe('weak')
})

test('a printed name heading intruding into the final stamp wheel needs review', () => {
  const size = { width: 1150, height: 1550 }
  const grid = { x: 350, y: 840, pitch: 17, start: 0, end: 6, digits: '889416', score: 0.82 }
  const label = { text: 'Wor-', conf: 98, left: 886, top: 1643, width: 58, height: 76 }
  const next = { ...label, text: 'und', left: 966 }
  const page = { size: { width: 2300, height: 3100 }, numbers: [], possible_reference: false }
  const read = (word = label, other = next) => stampEvidence(2, grid, size, { ...page, words: [word, other] })
  expect(read()).toMatchObject({ source: 'conflict', digits: null, labelOverlap: label })
  expect(read({ ...label, text: 'Vor' }).source).toBe('conflict')
  for (const change of [{ text: 'Ort' }, { top: 1681 }, { conf: 70 }, { left: 905 }, { left: 862 }, { width: 14 }])
    expect(read({ ...label, ...change }).source).toBe('stamp')
  for (const change of [{ text: 'aus' }, { conf: 70 }, { top: 1642 }, { height: 60 }, { left: 980 }, { left: 932 }])
    expect(read(label, { ...next, ...change }).source).toBe('stamp')
})

test('a split calendar date cannot supply a stamp number', () => {
  const size = { width: 1150, height: 1550 }
  const grid = { x: 425, y: 977, pitch: 18, start: 0, end: 5, digits: '70000', score: 0.87 }
  const day = { text: '4.Mai', conf: 96, left: 862, top: 1930, width: 83, height: 52 }
  const year = { ...day, text: '1933', conf: 100, left: 969, width: 55 }
  const page = { size: { width: 2300, height: 3100 }, numbers: [], possible_reference: false }
  const read = (first = day, last = year) => stampEvidence(2, grid, size, { ...page, words: [last, first] })
  expect(read()).toMatchObject({ source: 'conflict', digits: null, dateOverlap: day, dateYear: year })
  expect(read({ ...day, text: '29.Febr.' }, { ...year, text: '1936' }).source).toBe('conflict')
  for (const change of [{ text: '29.Febr.' }, { text: '4.MaiX' }, { conf: 70 }, { left: 900 }, { top: 1929 }, { height: 51 }])
    expect(read({ ...day, ...change }).source).toBe('weak')
  for (const change of [{ text: '33' }, { text: '19335' }, { conf: 70 }, { left: 940 }, { left: 982 }, { width: 25 }])
    expect(read(day, { ...year, ...change }).source).toBe('weak')
})

test('a date under a stamp grid stays a conflict even with a second OCR box', () => {
  const size = { width: 1200, height: 1650 }
  const stamp = { x: 430, y: 728, pitch: 12.75, start: 0, end: 6, digits: '174742', score: 0.81 }
  const date = { text: '4.4.45', conf: 81, left: 435, top: 714, width: 65, height: 16 }
  const other = { ...date, text: '144448', conf: 59, left: 441, top: 720, width: 61, height: 38 }
  const read = (word: typeof date) => stampEvidence(1, stamp, size,
    { words: [other, word], numbers: [], size, possible_reference: false })
  expect(read(date)).toMatchObject({ source: 'conflict', digits: null, dateOverlap: date })
  expect(read({ ...date, text: '1.Mai1935' }).source).toBe('conflict')
  for (const text of ['4.4.45.', '1.Mai 1935.'])
    expect(read({ ...date, text })).toMatchObject({ source: 'conflict', digits: null })
  for (const text of ['41.96.023', '1.234.567', '31.2.40', '16.5', '4431938'])
    expect(read({ ...date, text }).source).toBe('stamp')
  for (const change of [{ top: 729 }, { left: 510 }, { conf: 60 }, { width: 20 }])
    expect(read({ ...date, ...change }).source).toBe('stamp')
})

test('a weak grid inside a spaced surname cannot displace a separately checked number below', () => {
  const size = { width: 1168, height: 1550 }
  const grid = { x: 361, y: 241, pitch: 18, start: 0, end: 5, digits: '64744', score: 0.72 }
  const name = { position: 1 as const, text: 'Beispiel Charlotte', bounds: { x: 526, y: 388, w: 691, h: 131 } }
  const label = { text: 'Name-', left: 499, top: 446, width: 79, height: 63, conf: 89 }
  const surname = { ...label, text: 'Beispiel', left: 633, width: 241, conf: 93 }
  const given = { ...surname, text: 'Charlotte', left: 972, width: 174 }
  const read = { rawText: '7701494', confidence: 98 }
  const number = {
    position: 1 as const, digits: '7701494', confidence: 98,
    bounds: { x: 636, y: 605, w: 145, h: 62 }, check: compareNumberReadings('7701494', read, read),
  }
  const page = { words: [label, surname, given], names: [name], numbers: [number], size: { width: 2288, height: 3035 }, possible_reference: false }
  expect(stampEvidence(1, grid, size, page)).toMatchObject({ source: 'field', digits: number.digits, nameOverlap: surname })
  for (const change of [{ score: 0.82 }, { crossed: true }, { x: 305 }, { x: 405 }, { y: 267 }])
    expect(stampEvidence(1, { ...grid, ...change }, size, page).digits).toBeNull()
  for (const change of [{ text: 'Beispiel2' }, { conf: 70 }, { width: 112 }])
    expect(stampEvidence(1, grid, size, { ...page, words: [label, { ...surname, ...change }, given] }).digits).toBeNull()
  for (const word of page.words)
    expect(stampEvidence(1, grid, size, { ...page, words: page.words.filter(w => w !== word) }).digits).toBeNull()
  for (const names of [[], [name, name], [{ ...name, text: 'Beispiel Dora' }]])
    expect(stampEvidence(1, grid, size, { ...page, names }).digits).toBeNull()
  for (const change of [{ check: undefined }, { bounds: { ...number.bounds, y: 510 } }, { confidence: 81 }])
    expect(stampEvidence(1, grid, size, { ...page, numbers: [{ ...number, ...change }] }).digits).toBeNull()
  const competing = { ...surname, top: 451, left: 692, width: 165, text: grid.digits }
  expect(stampEvidence(1, grid, size, { ...page, words: [...page.words, competing] }).source).toBe('conflict')
  expect(stampEvidence(1, grid, size, { ...page, possible_reference: true }).source).toBe('reference')
})

test('a name printed at stamp pitch cannot double as a membership number', () => {
  const size = { width: 1200, height: 1600 }
  const stamp = { x: 200, y: 650, pitch: 12, start: 0, end: 7, digits: '4120001', score: 0.83 }
  const name = { position: 1 as const, text: 'Alscher Franz', bounds: { x: 260, y: 1220, w: 780, h: 144 } }
  const word = { text: '.‚Alscher', conf: 86, left: 384, top: 1268, width: 190, height: 60 }
  const page = { numbers: [], words: [word], names: [name], size: { width: 2400, height: 3200 }, possible_reference: false }
  expect(stampEvidence(1, stamp, size, page)).toMatchObject({ source: 'conflict', digits: null, nameOverlap: word })
  expect(stampEvidence(1, stamp, size, { ...page, possible_reference: true }).source).toBe('reference')
  expect(stampEvidence(2, stamp, size, page).source).toBe('stamp')
  expect(stampEvidence(1, stamp, size, { ...page, names: [] }).source).toBe('stamp')
  expect(stampEvidence(1, stamp, size, { ...page, names: [{ ...name, text: 'Walscher Franz' }] }).source).toBe('stamp')
  for (const other of [{ ...word, conf: 60 }, { ...word, text: 'ALSCH3R' }, { ...word, width: 88 }, { ...word, top: 1330 }])
    expect(stampEvidence(1, stamp, size, { ...page, words: [other] }).source).toBe('stamp')
  const below = { ...stamp, y: 750 }
  expect(stampEvidence(1, below, size, { ...page, words: [{ ...word, top: 1468 }] }).source).toBe('stamp')
})

test('minimum-length grids need independent evidence even at a perfect score', () => {
  const size = { width: 800, height: 1000 }
  const page = { numbers: [], words: [], size, possible_reference: false }
  const stamp = { x: 120, y: 200, pitch: 16, start: 0, end: 5, digits: '61859', score: 1 }
  expect(stampEvidence(1, stamp, size, page)).toMatchObject({ source: 'weak', digits: null })
  const word = { text: stamp.digits, conf: 96, left: 120, top: 190, width: 80, height: 25 }
  expect(stampEvidence(1, stamp, size, { ...page, words: [word] })).toMatchObject({ source: 'both', digits: stamp.digits })
  const full = { ...word, left: 104, width: 96, text: '861859' }
  expect(stampEvidence(1, stamp, size, { ...page, words: [full] })).toMatchObject({ source: 'conflict', digits: null })
  const field = { position: 1 as const, digits: stamp.digits, confidence: 96, requiresCheck: true as const, bounds: { x: 120, y: 190, w: 80, h: 25 } }
  expect(stampEvidence(1, stamp, size, { ...page, numbers: [field] }).source).toBe('weak')
  expect(stampEvidence(1, stamp, size, { ...page, numbers: [{ ...field, check: { comparison: 'agree', readings: [] } }] }).source).toBe('both')
})

test('weak stamp scores need corroboration and never hide a disagreement', () => {
  const size = { width: 800, height: 1000 }
  const page = { numbers: [], words: [], size, possible_reference: false }
  const report = stampEvidenceReport()
  for (const digits of ['964454', '2222622', '10234567']) {
    const limit = digits.length < 7 ? 0.8 : 0.7
    const stamp = { x: 120, y: 200, pitch: 16, start: 0, end: digits.length, digits, score: limit - 0.001 }
    const result = stampEvidence(1, stamp, size, page)
    expect(result).toMatchObject({ source: 'weak', digits: null })
    expect(stamp.digits).toBe(digits)
    report.count(result, Number(digits))
    expect(stampEvidence(1, { ...stamp, score: limit }, size, page)).toMatchObject({ source: 'stamp', digits })
    const word = { text: digits, conf: 95, left: 120, top: 190, width: digits.length * 16, height: 25 }
    expect(stampEvidence(1, stamp, size, { ...page, words: [word] })).toMatchObject({ source: 'both', digits })
    const field = { position: 1 as const, digits: '7015305', confidence: 97, bounds: { x: 120, y: 190, w: 112, h: 25 } }
    expect(stampEvidence(1, stamp, size, { ...page, numbers: [field] })).toMatchObject({ source: 'conflict', digits: null })
  }
  expect(report.totals).toMatchObject({ weak: 3, missing: 0, invalid: 0, exact: 0, different: 0 })
})

test('combined evidence withholds implausible stamps while retaining raw readings for review', () => {
  const size = { width: 800, height: 1000 }
  const page = { numbers: [], words: [], size, possible_reference: false }
  const stamp = { x: 120, y: 200, pitch: 16, start: 0, end: 7, digits: '0123456', score: 0.9 }
  const report = stampEvidenceReport()
  for (const digits of ['0123456', '10500001', '1111111', '1234']) {
    const raw = { ...stamp, digits, end: digits.length }
    const evidence = stampEvidence(1, raw, size, page)
    expect(evidence).toMatchObject({ source: 'invalid', digits: null })
    expect(raw.digits).toBe(digits)
    report.count(evidence, 1234567)
  }
  expect(report.totals).toMatchObject({ invalid: 4, exact: 0, different: 0, missing: 0 })
  const limit = { ...stamp, digits: '10500000', end: 8 }
  expect(stampEvidence(1, limit, size, page)).toMatchObject({ source: 'stamp', digits: limit.digits })
  expect(stampEvidence(1, stamp, size, { ...page, possible_reference: true }).source).toBe('reference')
  const field = { position: 1 as const, digits: '1234567', confidence: 98, bounds: { x: 120, y: 200, w: 110, h: 20 } }
  expect(stampEvidence(1, stamp, size, { ...page, numbers: [field] })).toMatchObject({ source: 'conflict', digits: null })
})

test('whole-page evaluation keeps the typed field tied to its physical position', () => {
  const lower = { position: 2 as const, digits: '1234567', confidence: 98, bounds: { x: 220, y: 570, w: 95, h: 24 } }
  const read = { rawText: lower.digits, confidence: 98 }
  const checked = { ...lower, check: compareNumberReadings(lower.digits, read, read) }
  const page = { numbers: [checked], words: [], size: { width: 800, height: 1000 }, possible_reference: false }
  expect(stampEvidence(1, null, page.size, page)).toEqual({ field: null, comparison: null, source: 'missing', digits: null })
  expect(stampEvidence(2, null, page.size, { ...page, numbers: [lower] }).digits).toBeNull()
  expect(stampEvidence(2, null, page.size, page)).toEqual({ field: checked, comparison: null, source: 'field', digits: '1234567' })
  expect(stampEvidence(2, null, page.size, { ...page, possible_reference: true }).digits).toBeNull()
  expect(stampEvidence(2, null, page.size, { ...page, numbers: [lower, lower] }).digits).toBeNull()
})

test('a tentative typed box cannot corroborate a weak stamp until both checks agree', () => {
  const size = { width: 2288, height: 2992 }
  const stamp = { x: 653, y: 520, pitch: 18, start: 0, end: 7, digits: '6436945', score: 0.62 }
  const field = { position: 1 as const, digits: stamp.digits, confidence: 81, requiresCheck: true as const, bounds: { x: 653, y: 503, w: 123, h: 54 } }
  const page = { size, possible_reference: false, words: [], numbers: [field] }
  const read = { rawText: field.digits, confidence: 99 }
  const checked = (rawText: string) => ({
    ...page, numbers: [{ ...field, check: compareNumberReadings(field.digits, read, { ...read, rawText }) }],
  })
  expect(stampEvidence(1, stamp, size, page)).toMatchObject({ source: 'weak', digits: null })
  expect(stampEvidence(1, stamp, size, checked('?'))).toMatchObject({ source: 'weak', digits: null })
  expect(stampEvidence(1, null, size, checked('?'))).toMatchObject({ source: 'missing', digits: null })
  expect(stampEvidence(1, stamp, size, checked('6436946'))).toMatchObject({ source: 'conflict', digits: null })
  expect(stampEvidence(1, null, size, checked('6436946'))).toMatchObject({ source: 'conflict', digits: null })
  expect(stampEvidence(1, stamp, size, checked(field.digits))).toMatchObject({ source: 'both', digits: field.digits })
  expect(stampEvidence(1, null, size, checked(field.digits))).toMatchObject({ source: 'field', digits: field.digits })
})

test('a stamp cannot overrule conflicting readings of the same number box', () => {
  const size = { width: 2342, height: 3024 }
  const stamp = { x: 659, y: 339, pitch: 27, start: 0, end: 7, digits: '4377512', score: 0.9 }
  const number = { position: 1 as const, digits: stamp.digits, confidence: 99, bounds: { x: 659, y: 339, w: 191, h: 67 } }
  const read = (rawText: string) => ({ rawText, confidence: 98 })
  const page = (low: string, high: string) => ({
    words: [], size, possible_reference: false,
    numbers: [{ ...number, check: compareNumberReadings(number.digits, read(low), read(high)) }],
  })
  const conflict = page('1377542', '1377542')
  expect(stampEvidence(1, null, size, conflict)).toMatchObject({ source: 'conflict', digits: null })
  expect(stampEvidence(1, stamp, size, conflict)).toMatchObject({ source: 'conflict', digits: null })
  expect(stampEvidence(1, stamp, size, page(number.digits, '1377512')).digits).toBeNull()
  expect(stampEvidence(1, null, size, page('?', number.digits))).toMatchObject({ source: 'missing', digits: null })
  expect(stampEvidence(1, null, size, page(number.digits, number.digits))).toMatchObject({ source: 'field', digits: number.digits })
  expect(stampEvidence(2, null, size, conflict).source).toBe('missing')
})

test('keep disagreements visible without choosing whichever reader matches a label', () => {
  const stamp = { x: 220, y: 580, pitch: 14, start: 0, end: 7, digits: '1234567', score: 0.9 }
  const size = { width: 800, height: 1000 }
  const field = { position: 2 as const, digits: stamp.digits, confidence: 98, bounds: { x: 220, y: 570, w: 98, h: 24 } }
  const read = { rawText: field.digits, confidence: 98 }
  const page = { numbers: [{ ...field, check: compareNumberReadings(field.digits, read, read) }], words: [], size, possible_reference: false }
  expect(stampEvidence(2, stamp, size, page)).toMatchObject({ source: 'both', digits: stamp.digits })
  expect(stampEvidence(2, stamp, size, { ...page, numbers: [] })).toMatchObject({ source: 'stamp', digits: stamp.digits })
  const other = { ...field, digits: '1234561' }
  expect(stampEvidence(2, stamp, size, { ...page, numbers: [other] })).toMatchObject({ source: 'conflict', field: other, digits: null })
  const report = stampEvidenceReport()
  report.count(stampEvidence(2, stamp, size, page), 1234561)
  report.count(stampEvidence(2, stamp, size, { ...page, numbers: [other] }), 1234567)
  report.count(stampEvidence(2, null, size, page), 1234567)
  report.count(stampEvidence(1, null, size, page), 1234567)
  expect(report.totals).toEqual({ agreed: 1, agreedWrong: 1, conflict: 1, exact: 1, fieldOnly: 1, different: 1, invalid: 0, missing: 1, reference: 0, weak: 0 })
  const word = { text: '1234561', conf: 93, left: 220, top: 570, width: 98, height: 24 }
  expect(stampEvidence(2, stamp, size, { ...page, words: [word] })).toMatchObject({ source: 'conflict', digits: null, comparison: { result: 'different' } })
})

test('a short reading needs two distinct spacings with matching digits and physical edges', () => {
  const model = buildStampReader(samples)
  const middle = run('23456')
  const extra = { ...run('1234567'), x: middle.x - middle.pitch }
  const original = model.read([middle])
  const reread = (lines: ReturnType<typeof run>[]) => model.read([middle], true, () => lines.map(line => [line]))
  const wider = { ...extra, pitch: extra.pitch + 0.25 }
  expect(reread([extra, { ...extra }])?.digits).toBe(original?.digits)
  expect(reread([extra, { ...extra, y: extra.y + 1 }])?.digits).toBe(original?.digits)
  const restored = reread([extra, wider, { ...extra }])
  expect(restored).toMatchObject({ digits: '1234567', adjacent: true, resampled: { original: '23456', support: 2 } })
  expect(restored?.checks).toHaveLength(7)
  expect(reread([extra])?.digits).toBe(original?.digits)
  const conflict = { ...extra, cells: run('1234568').cells }
  expect(reread([extra, wider, conflict, { ...conflict, pitch: wider.pitch }])?.digits).toBe('23456')
  for (const bad of [{ ...extra, x: middle.x }, { ...extra, y: 250 }, { ...extra, cells: run('1239567').cells }])
    expect(reread([bad, { ...bad, pitch: wider.pitch }])?.digits).toBe('23456')
})

test('a full grid and an inferred edge at one spacing need fresh complete fits', () => {
  const reader = buildStampReader(samples)
  const short = run('345678')
  const whole = run('3456789')
  const partial = { ...run('456789'), x: whole.x + whole.pitch, before: cell(3) }
  const fits = [15.75, 16, 16.25].map(pitch => ({ ...whole, pitch }))
  const retry = (complete = fits, initial = [whole, partial]) => reader.read([short], true, (min = 5) =>
    (min === 5 ? initial : min === 7 ? complete : []).map(row => [row]))
  expect(reader.read([partial])?.digits).toBe('3456789')
  expect(retry()).toMatchObject({ digits: '3456789', fitted: '3456789', resampled: { original: '345678', support: 3 } })
  expect(retry([...fits.slice(0, 2), whole])?.digits).toBe('345678')
  expect(retry(fits, [whole, whole])?.digits).toBe('345678')
  expect(retry([...fits, run('3456780')])?.digits).toBe('345678')
  expect(retry(fits.map(row => ({ ...row, x: row.x + row.pitch })))?.digits).toBe('345678')
  expect(retry(fits.map(row => ({ ...row, cells: run('3456780').cells })))?.digits).toBe('345678')
})

test('nested partial and complete stamp fits require a fresh full-width confirmation', () => {
  const reader = buildStampReader(samples)
  const short = run('34567')
  const partial = [15.75, 16].map(pitch => ({ ...short, pitch, after: cell(8) }))
  const complete = [15.75, 16, 16.125, 16.25].map(pitch => ({ ...run('3456789'), pitch }))
  const candidates = [...partial, ...complete.slice(0, 2)]
  const retry = (initial = short, options = candidates, full = complete) => reader.read([initial], true, (min = 5) =>
    (min === 5 ? options : full).map(row => [row]))
  expect(retry()).toMatchObject({ digits: '3456789', fitted: '3456789', resampled: { original: '34567', support: 4 } })
  expect(retry(run('34517'))?.digits).toBe('34517')
  expect(retry(run('34561'))?.digits).toBe('34561')
  const tight = { ...run('34561'), pitch: 14.75 }
  tight.cells[4]![91] = 100
  expect(retry(tight)?.digits).toBe('3456789')
  expect(retry({ ...tight, pitch: 16 })?.digits).toBe('34561')
  expect(retry({ ...tight, cells: run('34517').cells })?.digits).toBe('34517')
  for (const extra of [run('3456780'), run('345670'), run('34567890')])
    expect(retry(short, [...candidates, extra])?.digits).toBe('34567')
  expect(retry(short, [partial[0]!, partial[0]!, ...complete])?.digits).toBe('34567')
  expect(retry(short, candidates, [...complete.slice(0, 3), complete[0]!])?.digits).toBe('34567')
  expect(retry(short, candidates, [...complete, run('3456780')])?.digits).toBe('34567')
  for (const change of [{ x: 216 }, { y: 220 }])
    expect(retry(short, candidates, complete.map(row => ({ ...row, ...change })))?.digits).toBe('34567')
})

test('a short retry can stop on a second margin before the last digit', () => {
  const reader = buildStampReader(samples)
  const initial = run('34567')
  const partial = [15.75, 16].map(pitch => ({ ...initial, pitch, after: cell(8) }))
  const full = [15.75, 16].map(pitch => ({ ...run('3456789'), pitch }))
  const last = { ...run('345678'), after: cell(9), pitch: 16.25 }
  const attempt = (edge = last, complete = full) => reader.read([initial], true, (min = 5) =>
    (min === 5 ? [...partial, edge] : complete).map(row => [row]))
  expect(attempt()).toMatchObject({ digits: '3456789', fitted: '3456789', resampled: { original: '34567', support: 3 } })
  expect(attempt({ ...last, after: cell(0) })?.digits).toBe('345678')
  expect(attempt({ ...last, pitch: 16 })?.digits).toBe('345678')
  expect(attempt({ ...last, x: last.x + 16 })?.digits).toBe('345678')
  expect(attempt(last, [full[0]!, full[0]!])?.digits).toBe('345678')
  expect(attempt(last, [])?.digits).toBe('345678')
})

test('full grids can correct a digit inferred outside a short fitted stamp', () => {
  const reader = buildStampReader(samples)
  const short = { ...run('34567'), after: cell(1) }
  short.cells[1]![91] = 100
  const full = [15.75, 16, 16.125, 16.25].map(pitch => ({ ...run('345678'), pitch }))
  const retry = (fits = full, initial = short) => reader.read([initial], true, () => fits.map(row => [row]))
  expect(retry()).toMatchObject({ digits: '345678', fitted: '345678', resampled: { original: '345671', support: 4 } })
  expect(retry()?.checks).toHaveLength(6)
  const left = { ...short, before: cell(1), after: cell() }
  const prefix = full.map(({ pitch }) => ({ ...run('234567'), pitch, x: left.x - pitch }))
  expect(retry(prefix, left)).toMatchObject({ digits: '234567', resampled: { original: '134567', support: 4 } })
  expect(retry([...full.slice(0, 3), full[0]!])?.digits).toBe('345671')
  for (const rival of ['345671', '345679', '3456789'])
    expect(retry([...full, run(rival)])?.digits).toBe('345671')
  for (const change of [{ x: 216 }, { y: 220 }, { cells: run('345688').cells }, { cells: run('34567').cells, after: cell(8) }])
    expect(retry(full.map(row => ({ ...row, ...change })))?.digits).toBe('345671')
  expect(retry(full, { ...run('34567'), after: cell(1) })?.digits).toBe('345671')
  expect(retry(full, run('345671'))?.digits).toBe('345671')
})

test('shorter grids can confirm a margin hidden by a fully fitted number', () => {
  const reader = buildStampReader(samples)
  const base = run('234567')
  base.after = cell(8)
  base.after[91] = 176
  const pitches = [15.75, 16, 16.25]
  const partial = pitches.map(pitch => ({ ...run('23456'), after: cell(7), pitch }))
  const complete = pitches.map(pitch => ({ ...run('2345678'), pitch }))
  const retry = (fits = partial, extended = complete, line = base) =>
    reader.read([line], true, (minimum = 5) => (minimum === 5 ? fits : extended).map(t => [t]))
  expect(reader.read([base])).toMatchObject({ digits: '234567', adjacent: true })
  expect(retry(partial.slice(1))).toMatchObject({ digits: '2345678', resampled: { original: '234567', support: 3 } })
  expect(retry([partial[0]!, partial[0]!])?.digits).toBe('234567')
  expect(retry(partial, complete.slice(1))?.digits).toBe('234567')
  expect(retry(partial, complete, run('234567'))?.digits).toBe('234567')
  expect(retry([...partial, run('234568')])?.digits).toBe('234567')
  expect(retry([...partial, { ...run('34567'), before: cell(2), x: 216 }])?.digits).toBe('234567')
})

test('a repeated inferred endpoint can hide another wheel beyond the sampled margin', () => {
  const reader = buildStampReader(samples)
  const short = { ...run('23456'), after: cell(7) }
  const fits = [15.75, 16, 16.25].map(pitch => ({ ...short, pitch }))
  const full = (digits: string) => fits.map(({ pitch }) => ({ ...run(digits), pitch }))
  const extra = full('2345670')
  const requested: number[] = []
  const retry = (candidates: typeof extra, normal = fits) => reader.read([short], true, (minimum = 5) => {
    requested.push(minimum)
    return (minimum === 5 ? normal : candidates).map(row => [row])
  })
  expect(retry(extra)).toMatchObject({ digits: '2345670', resampled: { original: '234567', support: 3 } })
  expect(requested).toEqual([5, 7])
  expect(retry(extra)?.checks).toHaveLength(7)
  expect(retry([extra[0]!, extra[1]!, extra[1]!])?.digits).toBe('234567')
  expect(retry([...extra, full('2345679')[0]!])?.digits).toBe('234567')
  expect(retry(full('2345970'))?.digits).toBe('234567')
  expect(retry(extra.map(t => ({ ...t, x: t.x + t.pitch })))?.digits).toBe('234567')
  expect(retry(extra.map(t => ({ ...t, y: 260 })))?.digits).toBe('234567')
  expect(retry(extra, [...fits, full('2345679')[0]!])?.digits).toBe('234567')
  expect(retry(extra, [fits[0]!, fits[0]!])?.digits).toBe('234567')
  expect(retry([], fits)?.digits).toBe('234567')
  const prefix = { ...run('34567'), before: cell(2) }
  const left = reader.read([prefix], false, (minimum = 5) => fits.map(({ pitch }) => [
    minimum === 5 ? { ...prefix, pitch } : { ...run('1234567'), pitch, x: prefix.x - 2 * pitch },
  ]))
  expect(left).toMatchObject({ digits: '1234567', resampled: { original: '234567', support: 3 } })
  expect(left).not.toHaveProperty('checks')
})

test('a run of split strokes needs two clear wider spacings over the same ink', () => {
  const reader = buildStampReader(samples)
  const narrow = (digits: string) => {
    const line = { ...run(digits), pitch: 12 }
    for (const pixels of line.cells)
      pixels[91] = 180
    return line
  }
  const base = narrow('1411114')
  const wide = { ...run('757627'), pitch: 18, x: 186 }
  const other = { ...wide, pitch: 18.5 }
  const retry = (lines: typeof wide[], original = base) => reader.read([original], true, () => lines.map(line => [line]))
  expect(reader.read([base])?.digits).toBe('1411114')
  expect(retry([wide, other])).toMatchObject({ digits: '757627', resampled: { original: '1411114', support: 2 } })
  expect(retry([wide, other], narrow('11119'))?.digits).toBe('757627')
  expect(retry([wide, other], run('1411114'))?.digits).toBe('1411114')
  expect(retry([wide, other], narrow('1414141'))?.digits).toBe('1414141')
  for (const alternative of [wide, { ...other, y: 220 }, { ...other, x: 250 }, { ...other, pitch: 13 },
    { ...other, cells: run('757628').cells }, { ...other, cells: narrow('254326').cells }])
    expect(retry([wide, alternative])?.digits).toBe('1411114')
  expect(retry([wide, other, { ...other, cells: run('757628').cells }])?.digits).toBe('1411114')
})

test('one wide fit over split strokes needs another complete spacing', () => {
  const reader = buildStampReader(samples)
  const base = { ...run('71114'), pitch: 13 }
  for (const pixels of base.cells)
    pixels[91] = 180
  const first = { ...run('731175'), pitch: 17.8125 }
  const second = { ...first, x: 201, pitch: 17.5 }
  const read = (fits: typeof first[], lines = [first]) => reader.read([base], true,
    count => (count === 6 ? fits : lines).map(line => [line]))
  expect(read([first, second])).toMatchObject({ digits: '731175', resampled: { original: '71114', support: 2 } })
  const rival = { ...second, cells: run('731176').cells }
  for (const bad of [first, { ...first, y: 181 }, { ...second, x: 225 }, { ...second, y: 220 },
    { ...second, pitch: 15 }, rival])
    expect(read([first, bad])?.digits).toBe('71114')
  expect(read([second, rival])?.digits).toBe('71114')
  expect(read([first, second], [first, rival])?.digits).toBe('71114')
})

test('a weak date below a narrow grid needs corroboration on the upper line', () => {
  const reader = buildStampReader(samples)
  const date = { ...run('54545', 310), pitch: 18, x: 300, before: cell(1) }
  for (const pixels of date.cells)
    pixels[81] = 200
  const narrow = { ...run('4174114'), pitch: 12 }
  for (const pixels of narrow.cells)
    pixels[91] = 198
  const wide = { ...run('757627'), pitch: 18, x: 186 }
  const other = { ...wide, pitch: 18.5 }
  const read = (lines: typeof wide[], runs = [date, narrow]) => reader.read(runs, true, () => lines.map(line => [line]))
  const initial = reader.read([date, narrow], true)!
  expect(initial.y).toBe(date.y)
  expect(initial.start).toBe(-1)
  for (const runs of [[date, narrow], [narrow, date]])
    expect(read([wide, other], runs)).toMatchObject({ digits: '757627', y: wide.y, resampled: { original: initial.digits, support: 2 } })
  for (const alternative of [wide, { ...other, y: 234 }, { ...other, cells: run('757628').cells }])
    expect(read([wide, alternative])?.digits).toBe(initial.digits)
  for (const change of [{ score: 12 }, { y: 292 }, { x: 150 }])
    expect(read([wide, other], [date, { ...narrow, ...change }])?.digits).toBe(initial.digits)
  const clear = { ...date, cells: run('54545').cells }
  expect(read([wide, other], [clear, narrow])?.y).toBe(date.y)
  expect(read([wide, other, clear])?.y).toBe(date.y)
  expect(read([wide, other], [date, narrow, { ...narrow, y: 205 }])?.y).toBe(date.y)
  const crossed = structuredClone(other)
  for (const pixels of crossed.cells) {
    for (const row of [3, 6, 9]) {
      for (let i = row * 10; i < row * 10 + 10; i++)
        pixels[i] = Math.max(pixels[i]!, 24)
    }
  }
  expect(reader.read([crossed])?.crossed).toBe(true)
  expect(read([wide, other, crossed])?.y).toBe(date.y)
})

test('an impossible stamp needs three distinct matching grids over the same ink', () => {
  const model = buildStampReader(samples)
  for (const digits of ['0123456', '12345678']) {
    const base = run(digits)
    const repeat = (answer: string, shift = 0) => [-1, 0, 1].map(dx => ({
      ...run(answer), x: base.x + dx + shift,
    }))
    const retry = (lines: ReturnType<typeof run>[]) => model.read([base], true, () => lines.map(line => [line]))
    const evidence = repeat('1234567')
    const restored = retry(evidence)
    expect(restored).toMatchObject({ digits: '1234567', resampled: { original: digits, support: 3 } })
    expect(restored?.checks).toHaveLength(7)
    expect(retry(evidence.slice(1))?.digits).toBe(digits)
    expect(retry([...evidence.slice(1), evidence[1]!])?.digits).toBe(digits)
    expect(retry(repeat('1234567', 100))?.digits).toBe(digits)
    expect(retry(repeat('1234567').map(line => ({ ...line, y: 240 })))?.digits).toBe(digits)
    expect(retry([...evidence.slice(1), repeat('1234567', 16)[0]!])?.digits).toBe(digits)
    expect(retry([...evidence, ...repeat('1234568').slice(1)])?.digits).toBe(digits)
    expect(retry(repeat('1111111'))?.digits).toBe(digits)
  }
})

test('only a strong majority over the same wheels can resolve a close digit', () => {
  const reader = buildStampReader(samples)
  const base = run('1234567')
  base.cells[3]![71] = 199
  expect(reader.read([base], true)?.checks?.[0]).toMatchObject({ position: 4, digit: 4, second: 5 })
  const fits = (digits: string, shift = 0) => [-2, -1, 1, 2].map(dx => ({ ...run(digits), x: base.x + dx + shift }))
  const read = (lines: ReturnType<typeof run>[], details = false) => reader.read([base], details, () => lines.map(line => [line]))
  const clear = fits('1235567')
  expect(read(clear)).toMatchObject({ digits: '1235567', resampled: { original: '1234567', support: 4 } })
  expect(read(clear)).not.toHaveProperty('checks')
  expect(read(clear, true)?.checks?.find(c => c.position === 4)?.digit).toBe(5)
  expect(read(clear.slice(1))?.digits).toBe('1234567')
  expect(read([...clear.slice(1), clear[1]!])?.digits).toBe('1234567')
  expect(read(fits('1235567', 16))?.digits).toBe('1234567')
  expect(read(fits('1236567'))?.digits).toBe('1234567')
  expect(read(fits('1235568'))?.digits).toBe('1234567')
  const uncertain = fits('1235567')
  for (const line of uncertain.slice(1))
    line.cells[3]![61] = 199
  expect(read(uncertain)?.digits).toBe('1234567')
  // A second unresolved wheel leaves the full number uncertain.
  base.cells[4]![61] = 199
  expect(read(clear)?.digits).toBe('1234567')
})

test('a different wheel outside the first two guesses needs several clear pitches', () => {
  const reader = buildStampReader(samples)
  const base = run('1234567')
  base.cells[6]![101] = 199
  const fits = [15.5, 15.75, 16.25, 16.5].map(pitch => ({ ...run('1234563'), pitch }))
  const retry = (lines: typeof fits) => reader.read([base], true, () => lines.map(line => [line]))
  expect(reader.read([base], true)?.checks?.[0]).toMatchObject({ position: 7, first: 7, second: 8, digit: 7 })
  expect(retry(fits)).toMatchObject({ digits: '1234563', resampled: { original: '1234567', support: 4 } })
  expect(retry(fits.slice(1))?.digits).toBe('1234567')
  expect(retry(fits.map((line, i) => ({ ...line, x: line.x + i, pitch: i % 2 ? 16 : 15.75 })))?.digits).toBe('1234567')
  expect(retry(fits.map(line => ({ ...line, cells: run('1234553').cells })))?.digits).toBe('1234567')
  const faint = fits.map(line => ({ ...line, cells: run('1234563').cells }))
  for (const line of faint.slice(1))
    line.cells[2]![61] = 199
  expect(retry(faint)?.digits).toBe('1234567')
  base.cells[5]![91] = 199
  expect(retry(fits)?.digits).toBe('1234563')
  expect(retry(fits.map(line => ({ ...line, cells: run('1234543').cells })))?.digits).toBe('1234567')
})

test('a moderate zero lead needs stronger direct loop readings across complete grids', () => {
  // Keep both synthetic marks away from the edges during alignment.
  const swap: Record<string, string> = { 0: '4', 4: '0', 5: '9', 9: '5' }
  const mark = (digits: string) => run(digits.replace(/\d/g, d => swap[d] ?? d))
  const reader = buildStampReader(samples.map(({ number }) => ({ number, runs: [mark(String(number))] })))
  const base = mark('1203457')
  base.cells[2]![71] = 190
  const fits = [15.5, 15.75, 16.25, 16.5].map(pitch => ({ ...mark('1293457'), pitch }))
  const retry = (lines: typeof fits) => reader.read([base], true, () => lines.map(line => [line]))
  const check = reader.read([base], true)?.checks?.[0]
  expect(check).toMatchObject({ position: 3, first: 0, digit: 0, second: 9 })
  expect(check!.margin).toBeGreaterThan(0.02)
  expect(check!.margin).toBeLessThan(0.05)
  expect(retry(fits)).toMatchObject({ digits: '1293457', resampled: { original: '1203457', support: 4 } })
  expect(retry(fits.slice(1))?.digits).toBe('1203457')
  expect(retry(fits.map((line, i) => ({ ...line, x: 200 + i, pitch: i % 2 ? 16 : 15.75 })))?.digits).toBe('1203457')
  expect(retry(fits.map(line => ({ ...line, cells: mark('1263457').cells })))?.digits).toBe('1203457')
  expect(retry(fits.map(line => ({ ...line, cells: mark('1293458').cells })))?.digits).toBe('1203457')
  expect(retry([...fits, base, { ...base, x: 201 }])?.digits).toBe('1203457')
  for (const line of fits)
    line.cells[2]![61] = 192
  expect(retry(fits)?.digits).toBe('1203457')
})

test('three complete spacings can confirm a stronger fit with an inferred edge', () => {
  const reader = buildStampReader(samples)
  const base = run('1234567')
  base.cells[3]![71] = 199
  const edge = { ...run('123656'), after: cell(7) }
  const full = [15.5, 15.75, 16.25].map((pitch) => {
    const line = run('1236567')
    line.cells[2]![41] = 80
    return { ...line, pitch }
  })
  const retry = (...lines: typeof full) => reader.read([base], true, () => lines.map(line => [line]))
  expect(reader.read([edge])).toMatchObject({ digits: '1236567', fitted: '123656' })
  expect(retry(edge, ...full)).toMatchObject({
    digits: '1236567', fitted: '1236567', resampled: { original: '1234567', support: 4 },
  })
  expect(retry(...full, edge)).toEqual(retry(edge, ...full))
  expect(retry(edge, ...full.slice(1), { ...edge, pitch: 15.5 })?.digits).toBe('1234567')
  expect(retry(edge, ...full, run('1234567'))?.digits).toBe('1234567')
  expect(retry(edge, ...full, run('1236568'))?.digits).toBe('1234567')
  expect(retry(edge, ...full.map((line, i) => ({ ...line, pitch: 16, x: 200 + i })))?.digits).toBe('1234567')
})

test('a second stroke beside a one needs clear zero readings at several pitches', () => {
  function stem(side: number) {
    const ink = cell()
    ink[25] = ink[115] = 130
    for (let y = 3; y <= 10; y++) {
      ink[y * 10 + 3] = 180
      ink[y * 10 + 7] = side
    }
    return ink
  }
  const reader = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    if (number === 123450)
      line.cells[0] = stem(0)
    line.cells[5] = stem(180)
    return { number, runs: [line] }
  }))
  const base = run('2341567')
  const fits = [15.5, 15.75, 16.25, 16.5].map((pitch) => {
    const line = run('2340567')
    line.cells[3] = stem(180)
    return { ...line, pitch }
  })
  function read(lines: typeof fits) {
    return reader.read([base], true, () => lines.map(line => [line]))
  }
  base.cells[3] = stem(50)
  expect(reader.read([base])?.digits).toBe('2341567')
  expect(read(fits)).toMatchObject({ digits: '2340567', resampled: { original: '2341567', support: 4 } })
  expect(read(fits.slice(1))?.digits).toBe('2341567')
  expect(read(fits.map(line => ({ ...line, cells: run('2344567').cells })))?.digits).toBe('2341567')
  expect(read(fits.map((line, i) => ({ ...line, x: line.x + i, pitch: 16 })))?.digits).toBe('2341567')
  for (const index of [25, 115, 67]) {
    base.cells[3] = stem(50)
    base.cells[3]![index] = 0
    expect(read(fits)?.digits).toBe('2341567')
  }
  // A shorter oval closes one row nearer the center on both ends.
  const compact = stem(50)
  compact[25] = compact[115] = 0
  compact[35] = compact[105] = 50
  compact[45] = 25
  base.cells[3] = compact
  expect(reader.read([base])?.digits).toBe('2341567')
  expect(read(fits)?.digits).toBe('2340567')
  expect(read(fits.slice(1))?.digits).toBe('2341567')
  for (const index of [35, 105, 67, 65]) {
    base.cells[3] = compact.slice()
    base.cells[3]![index] = index === 65 ? 50 : 0
    expect(read(fits)?.digits).toBe('2341567')
  }
  base.cells[3] = stem(0)
  expect(reader.read([base], false, () => { throw new Error('unexpected retry') })?.digits).toBe('2341567')
})

test('a repeated alternative identifies the disputed wheel without replacing the stamp', () => {
  const reader = buildStampReader(samples)
  const base = run('1234567')
  base.cells[3]![71] = 199
  const alt = run('1235567')
  const second = { ...alt, x: 201 }
  const retry = (...lines: typeof base[]) => reader.read([base], false, () => lines.map(line => [line]))
  const contested = retry(alt, second)
  expect(contested).toMatchObject({
    digits: '1234567', alternative: { position: 4, digits: '1235567', support: 2 },
  })
  expect(contested).not.toHaveProperty('checks')
  expect(retry(alt, alt)).not.toHaveProperty('alternative')
  expect(retry(alt, { ...second, x: 210 })).not.toHaveProperty('alternative')
  expect(retry(alt, { ...second, y: 230 })).not.toHaveProperty('alternative')
  expect(retry(alt, second, base, { ...base, x: 201 }, { ...base, x: 202 })).not.toHaveProperty('alternative')
  for (const other of ['1236567', '1235568', '2234567']) {
    const line = run(other)
    expect(retry(line, { ...line, x: 201 })).not.toHaveProperty('alternative')
  }
  expect(retry(alt, second, { ...alt, x: 202 }, { ...alt, x: 203 })).not.toHaveProperty('alternative')
})

test('a page word containing both guesses for the disputed wheel stays unresolved', () => {
  const size = { width: 1100, height: 1550 }
  const stamp = {
    x: 315, y: 221, pitch: 15.5, start: 0, end: 7, digits: '3979912', score: 0.9,
    alternative: { position: 2, digits: '3079912', support: 4 },
  }
  const word = { text: '30979912', conf: 86, left: 648, top: 410, width: 192, height: 72 }
  const verify = (token = word, grid: Parameters<typeof stampEvidence>[1] = stamp) => stampEvidence(1, grid, size, {
    words: [token], numbers: [], size: { width: 2200, height: 3100 }, possible_reference: false,
  })
  expect(verify()).toMatchObject({ source: 'conflict', digits: null, splitWheel: word })
  expect(verify({ ...word, text: '39079912' }).source).toBe('conflict')
  for (const text of ['30979913', '39979912', '30.79912', '3907991', '39790912'])
    expect(verify({ ...word, text }).source).toBe('stamp')
  for (const change of [{ conf: 70 }, { left: 670 }, { top: 443 }, { width: 148 }])
    expect(verify({ ...word, ...change }).source).toBe('stamp')
  expect(verify(word, { ...stamp, alternative: undefined }).source).toBe('stamp')
})

test('a disputed wheel triggers two checks of the adjusted span on its original frame', async () => {
  const size = { width: 1000, height: 1550 }
  const page = { size: { width: 2000, height: 3255 }, words: [], numbers: [], possible_reference: false }
  const stamp = {
    digits: '5118684', score: 0.9, x: 220, y: 950, pitch: 15, start: -1, end: 6,
    alternative: { position: 5, digits: '5118084', support: 3 },
  }
  const bounds = { x: 410, y: 1964, w: 210, h: 63 }
  const read = (rawText: string, confidence = 99) => ({ rawText, confidence })
  const verify = (first: string, second: string, confidence = 99) =>
    verifyStampEvidence(2, stamp, size, page, async (field) => {
      expect(field).toEqual({ digits: stamp.digits, bounds })
      return compareNumberReadings(field.digits, read(first, confidence), read(second))
    })
  const result = await verify('5118081', '5118081')
  expect(result).toMatchObject({ digits: null, source: 'conflict', stampCheck: { bounds, comparison: 'conflict' } })
  expect(stamp.digits).toBe('5118684')
  expect(await verify('5118084', stamp.digits)).toMatchObject({ digits: null, source: 'conflict' })
  expect(await verify('5118084', stamp.digits, 75)).toMatchObject({ digits: stamp.digits, source: 'stamp', stampCheck: { comparison: 'inconclusive' } })
  expect(await verify(stamp.digits, stamp.digits)).toMatchObject({ digits: stamp.digits, source: 'stamp', stampCheck: { comparison: 'agree' } })
  const word = { text: stamp.digits, conf: 95, left: 410, top: 1980, width: 210, height: 42 }
  const agreed = await verifyStampEvidence(2, stamp, size, { ...page, words: [word] },
    async field => compareNumberReadings(field.digits, read(stamp.digits), read('5118084')))
  expect(agreed).toMatchObject({ digits: null, source: 'conflict', comparison: { result: 'agree' } })
  const skip = async (): Promise<never> => { throw new Error('unnecessary focused reading') }
  const checked = { position: 2 as const, bounds, confidence: 95, digits: stamp.digits,
    check: compareNumberReadings(stamp.digits, read(stamp.digits), read(stamp.digits)) }
  expect((await verifyStampEvidence(2, stamp, size, { ...page, numbers: [checked] }, skip)).source).toBe('both')
  expect((await verifyStampEvidence(2, stamp, size, { ...page, possible_reference: true }, skip)).source).toBe('reference')
  expect((await verifyStampEvidence(2, null, size, page, skip)).source).toBe('missing')
  expect((await verifyStampEvidence(2, { ...stamp, alternative: undefined }, size, page, skip)).source).toBe('stamp')
  expect((await verifyStampEvidence(2, { ...stamp, crossed: true }, size, page, skip)).source).toBe('conflict')
  expect((await verifyStampEvidence(2, { ...stamp, score: 0.6 }, size, page, skip)).source).toBe('weak')
})

test('unconfirmed close digits at a crowded edge stay visible for review', () => {
  const reader = buildStampReader(samples)
  const base = { ...run('1234567'), before: cell(0) }
  base.cells[3]![71] = 199
  base.cells[4]![61] = 199
  const read = (...lines: ReturnType<typeof run>[]) => reader.read([base], false, () => lines.map(line => [line]))!
  const first = { ...run('1235567'), x: 201 }
  const second = { ...run('1235567'), x: 202 }
  const different = { ...run('1234467'), x: 199 }
  const result = read(first, second, different)
  expect(result).toMatchObject({ digits: '1234567', adjacent: true, unstable: true })
  expect(result).not.toHaveProperty('checks')
  const size = { width: 800, height: 1000 }
  const page = { numbers: [], words: [], size, possible_reference: false }
  expect(stampEvidence(1, result, size, page)).toMatchObject({ source: 'weak', digits: null })
  expect(read(first, first)).not.toHaveProperty('unstable')
  expect(read(first, { ...second, x: 220 })).not.toHaveProperty('unstable')
  expect(read(first, { ...second, y: 260 })).not.toHaveProperty('unstable')
  expect(read(first, second, run('1234567'))).not.toHaveProperty('unstable')
  expect(read(first, different)).not.toHaveProperty('unstable')
})

test('resampling respects the registry range and never extends a complete large number', () => {
  const model = buildStampReader(samples)
  function unexpected(): never {
    throw new Error('unnecessary resampling')
  }
  expect(model.read([], false, unexpected)).toBeNull()
  expect(model.read([run('1234567')], false, unexpected)?.digits).toBe('1234567')
  const resample = (grid: ReturnType<typeof run>) => () => [[grid], [{ ...grid, pitch: grid.pitch + 0.25 }]]
  const line = run('1016765')
  for (const digits of ['10167651', '10167659']) {
    const extra = run(digits)
    expect(model.read([line], false, resample(extra))?.digits).toBe(digits)
  }
  const invalid = run('10500001')
  expect(model.read([run('1050000')], false, resample(invalid))?.digits).toBe('1050000')
  const repeated = { ...run('1123456'), x: 184 }
  expect(model.read([run('123456')], false, resample(repeated))?.digits).toBe('1123456')
})

function checkZeroExample(reference: 'solid' | 'faded' | 'one-sided') {
  const zero = cell()
  for (let row = 2; row < 12; row++) {
    zero[row * 10 + 2] = 200
    zero[row * 10 + 7] = 200
  }
  zero.fill(200, 23, 27)
  zero.fill(200, 113, 117)
  const faded = zero.slice()
  for (let row = 3; row < (reference === 'one-sided' ? 11 : 6); row++)
    faded[row * 10 + 7] = 90
  const six = faded.slice()
  six.fill(reference === 'faded' ? 120 : 60, 63, 67)
  const training = samples.map(({ number }) => {
    const line = run(String(number))
    line.cells[String(number).indexOf('0')] = reference === 'faded' ? faded.toReversed() : zero
    if (number === 987650) {
      line.cells[3] = six
      line.cells[0] = six.toReversed()
    }
    return { number, runs: [line] }
  })
  const model = buildStampReader(training)
  const line = run('120345')
  line.cells[2] = faded
  expect(model.read([line])?.digits).toBe('120345')
  line.cells[2] = faded.toReversed()
  expect(model.read([line])?.digits).toBe('120345')
  line.cells[2] = six
  expect(model.read([line])?.digits).toBe('126345')
  line.cells[2] = six.toReversed()
  expect(model.read([line])?.digits).toBe('129345')
}

test('one broken side needs an open center and repeated zero readings', () => {
  function wheel(side: number, bar: number) {
    const ink = cell()
    ink.fill(6)
    for (let row = 2; row < 12; row++) {
      ink[row * 10 + 3] = side
      ink[row * 10 + 6] = 200
    }
    ink.fill(180, 24, 26)
    ink.fill(180, 114, 116)
    ink.fill(bar, 64, 66)
    return ink
  }
  const zero = wheel(200, 6)
  const broken = wheel(160, 6)
  broken[73] = 6
  const nine = wheel(160, 100)
  nine[73] = 6
  const reader = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    line.cells[5] = zero
    if (number === 987650) {
      line.cells[0] = nine
      line.cells[3] = nine.toReversed()
    }
    return { number, runs: [line] }
  }))
  const line = run('1203457')
  const missing = broken.slice()
  missing[63] = 6
  const bar = broken.slice()
  bar[65] = 65
  const uncapped = broken.slice()
  uncapped.fill(6, 24, 26)
  const fits = [15.75, 15.875, 16.125, 16.25].map((pitch) => {
    const fit = run('1203457')
    fit.pitch = pitch
    fit.cells[2] = broken.slice()
    fit.cells[2]![73] = 140
    return [fit]
  })
  for (const ink of [broken, missing, bar, uncapped]) {
    line.cells[2] = ink
    expect(reader.read([line])?.digits).toBe('1293457')
    expect(reader.read([line], true, () => fits.slice(0, 3))?.digits).toBe('1293457')
    expect(reader.read([line], true, () => fits)?.digits).toBe(ink === broken ? '1203457' : '1293457')
  }
  // Ink can taper on one side immediately beside the break.
  const tapered = broken.slice()
  tapered[63] = 28
  const distant = broken.slice()
  distant[43] = 28
  const twice = tapered.slice()
  twice[83] = 28
  const opposite = broken.slice()
  opposite[66] = 28
  for (const ink of [tapered, distant, twice, opposite]) {
    line.cells[2] = ink
    expect(reader.read([line])?.digits).toBe('1293457')
    expect(reader.read([line], true, () => fits.slice(1))?.digits).toBe('1293457')
    expect(reader.read([line], true, () => fits)?.digits).toBe(ink === tapered ? '1203457' : '1293457')
  }
  line.cells[2] = broken
  const samePitch = fits.map(([fit], i) => [{ ...fit!, x: 200 + i, pitch: 16 }])
  expect(reader.read([line], true, () => samePitch)?.digits).toBe('1293457')
  line.cells[2] = broken.toReversed()
  for (const [fit] of fits)
    fit!.cells[2] = fit!.cells[2]!.toReversed()
  expect(reader.read([line])?.digits).toBe('1263457')
  expect(reader.read([line], false, () => fits)).toMatchObject({
    digits: '1203457', resampled: { original: '1263457', support: 4 },
  })
})

test('a capped zero can fade in the middle without losing either side', () => {
  const faded = cell()
  faded.fill(0)
  for (let row = 3; row < 10; row++) {
    const weak = row === 6 || row === 7
    faded[row * 10 + 2] = weak ? 20 : 170
    faded[row * 10 + 7] = weak ? 80 : 170
    faded[row * 10 + 5] = 3
  }
  faded.fill(120, 24, 26)
  faded.fill(120, 104, 106)
  const zero = faded.slice()
  zero[63] = zero[73] = 70
  const nine = faded.slice()
  nine[64] = nine[65] = 35
  const reader = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    line.cells[5] = number === 987650 ? zero : zero.toReversed()
    if (number === 987650) {
      line.cells[0] = nine
      line.cells[3] = nine.toReversed()
    }
    return { number, runs: [line] }
  }))
  const line = run('120345')
  for (const [digit, ink] of [[9, nine], [6, nine.toReversed()], [0, faded], [0, faded.toReversed()]] as const) {
    line.cells[2] = ink
    expect(reader.read([line])?.digits).toBe('12' + digit + '345')
    if (digit !== 0)
      continue
    for (const index of [24, 62, 97]) {
      const gap = faded.slice()
      gap[index] = 0
      if (index === 24)
        gap[25] = 0
      line.cells[2] = ink === faded ? gap : gap.toReversed()
      expect(reader.read([line])?.digits).toBe(ink === faded ? '129345' : '126345')
    }
  }
})

test('a narrow break leaves a dark spine and an open channel inside a zero', () => {
  const oval = cell()
  for (let row = 4; row <= 9; row++) {
    oval[row * 10 + 2] = 185
    oval[row * 10 + 7] = 130
    oval[row * 10 + 4] = oval[row * 10 + 5] = 5
  }
  oval.fill(110, 24, 26)
  oval.fill(120, 114, 116)
  const six = oval.slice()
  six[57] = 0
  six[64] = six[65] = 33
  const reader = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    line.cells[5] = number === 987650 ? oval : oval.toReversed()
    if (number === 987650) {
      line.cells[0] = six.toReversed()
      line.cells[3] = six
    }
    return { number, runs: [line] }
  }))
  const line = run('120345')
  for (const reverse of [false, true]) {
    for (const index of [-1, 24, 115, 62, 67, 64]) {
      const ink = six.slice()
      ink[64] = ink[65] = 5
      if (index >= 0)
        ink[index] = index === 64 ? 33 : 0
      line.cells[2] = reverse ? ink.toReversed() : ink
      expect(reader.read([line])?.digits).toBe(index < 0 ? '120345' : reverse ? '129345' : '126345')
    }
  }
})

test('a tall zero needs two broad caps around a continuous opening', () => {
  const faded = cell()
  for (let row = 3; row < 10; row++) {
    faded[row * 10 + 2] = 180
    faded[row * 10 + 7] = row === 5 ? 33 : 125
    faded[row * 10 + 4] = faded[row * 10 + 5] = 6
  }
  faded.fill(130, 14, 16)
  faded.fill(130, 104, 106)
  const zero = faded.slice()
  zero[57] = 145
  const six = faded.slice()
  six[64] = six[65] = 35
  const reader = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    line.cells[5] = number === 987650 ? zero : zero.toReversed()
    if (number === 987650) {
      line.cells[0] = six.toReversed()
      line.cells[3] = six
    }
    return { number, runs: [line] }
  }))
  const line = run('120345')
  for (const reverse of [false, true]) {
    for (const index of [14, 105, 57, 64, -1]) {
      const ink = faded.slice()
      if (index >= 0)
        ink[index] = index === 64 ? 35 : 0
      line.cells[2] = reverse ? ink.toReversed() : ink
      expect(reader.read([line])?.digits).toBe(index < 0 ? '120345' : reverse ? '129345' : '126345')
    }
  }
})

function checkCenterDrift(leaning: boolean) {
  function wheel(side: number, bar: number) {
    const ink = cell()
    ink.fill(6)
    for (let row = 2; row < 12; row++) {
      ink[row * 10 + (leaning && row < 7 ? 3 : 2)] = side
      ink[row * 10 + (leaning && row >= 7 ? 5 : 6)] = 200
    }
    ink.fill(180, 24, 26)
    ink.fill(180, 113, 115)
    ink.fill(bar, 64, 66)
    return ink
  }
  const zero = wheel(200, 6)
  const faded = wheel(100, 6)
  const nine = wheel(100, 70)
  const reader = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    line.cells[5] = number === 987650 ? zero : zero.toReversed()
    if (number === 987650) {
      line.cells[0] = nine
      line.cells[3] = nine.toReversed()
    }
    return { number, runs: [line] }
  }))
  const line = run('120345')
  for (const [digit, ink] of [[leaning ? 0 : 9, faded], [leaning ? 0 : 6, faded.toReversed()], [9, nine], [6, nine.toReversed()]] as const) {
    line.cells[2] = ink
    expect(reader.read([line])?.digits).toBe('12' + digit + '345')
  }
}

test('a leaning zero keeps a continuous gap when the center moves one column', () => {
  checkCenterDrift(true)
})

test('a wide straight gap through a worn six or nine is not evidence of a bend', () => {
  checkCenterDrift(false)
})

test('a faint loop can be resolved by matching strokes against the opposite wheel', () => {
  function loop(top: number, side: number, bar: number) {
    const ink = cell()
    for (let y = 2; y < 12; y++) {
      ink[y * 10 + 2] = 200
      ink[y * 10 + 7] = y >= 4 && y < 7 ? side : 200
    }
    ink.fill(top, 23, 27)
    ink.fill(bar, 63, 67)
    ink.fill(200, 113, 117)
    return ink
  }
  const zero = loop(200, 200, 0)
  const six = loop(0, 0, 100)
  const nine = loop(200, 0, 200).toReversed()
  const reader = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    line.cells[5] = zero
    if (number === 987650) {
      line.cells[0] = nine
      line.cells[3] = six
    }
    return { number, runs: [line] }
  }))
  const line = run('120345')
  line.cells[2] = loop(150, 80, 120)
  const reading = reader.read([line], true)!
  expect(reading.digits).toBe('126345')
  expect(reading.checks![0]).toMatchObject({ digit: 6, first: 0, second: 6 })
  expect(reading.checks![0]!.margin).toBeLessThan(0.02)
  for (const [digit, ink] of [[0, zero], [6, six], [9, nine]] as const) {
    line.cells[2] = ink
    expect(reader.read([line])?.digits).toBe('12' + digit + '345')
  }
})

test('a zero with a faint side matches a zero faint on the opposite side', () => {
  checkZeroExample('faded')
})

test('a zero with a faint side stays distinct from a six or nine with a faint crossbar', () => {
  checkZeroExample('solid')
})

test('uneven pressure can fade the entire side of an open zero', () => {
  checkZeroExample('one-sided')
})

test('a high stem needs a lower loop and four higher fits to read a six', () => {
  const stem = cell()
  for (let row = 1; row <= 9; row++)
    stem[row * 10 + 3] = 160
  const reader = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    if (number === 123450)
      line.cells[0] = stem
    return { number, runs: [line] }
  }))
  const faded = stem.slice()
  faded[17] = faded[67] = faded[77] = faded[87] = 80
  const base = run('3548721')
  base.cells[6] = faded
  const fits = [15.75, 15.875, 16.125, 16.25].map(pitch => ({ ...run('3548726', 178), pitch }))
  const read = (lines: typeof fits) => reader.read([base], false, () => lines.map(line => [line]))
  expect(reader.read([base])?.digits).toBe('3548721')
  expect(read(fits)).toMatchObject({ digits: '3548726', resampled: { original: '3548721', support: 4 } })
  expect(read(fits.slice(1))?.digits).toBe('3548721')
  expect(read(fits.map(line => ({ ...line, y: base.y })))?.digits).toBe('3548721')
  expect(read(fits.map(line => ({ ...line, cells: run('3548728').cells })))?.digits).toBe('3548721')
  expect(read(fits.map((line, i) => ({ ...line, pitch: 16, x: base.x + i })))?.digits).toBe('3548721')
  for (const index of [17, 77, 47, 75]) {
    base.cells[6] = faded.slice()
    base.cells[6]![index] = faded[index] ? 0 : 80
    expect(read(fits)?.digits).toBe('3548721')
  }
})

test('a broken six one row lower needs five stronger complete spacings', () => {
  const stem = cell()
  for (let row = 2; row <= 10; row++)
    stem[row * 10 + 3] = 160
  const reader = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    if (number === 123450)
      line.cells[0] = stem
    return { number, runs: [line] }
  }))
  const faded = stem.slice()
  faded[28] = faded[78] = faded[88] = faded[98] = 80
  const base = run('3548721')
  base.cells[6] = faded
  const fits = [15.75, 15.875, 16.125, 16.25, 16.375].map(pitch => ({ ...run('3548726'), pitch }))
  const read = (lines: typeof fits) => reader.read([base], false, () => lines.map(line => [line]))
  expect(reader.read([base])?.digits).toBe('3548721')
  expect(read(fits)).toMatchObject({ digits: '3548726', resampled: { original: '3548721', support: 5 } })
  expect(read(fits.slice(1))?.digits).toBe('3548721')
  expect(read([...fits.slice(1), fits[1]!])?.digits).toBe('3548721')
  expect(read([...fits, { ...run('3548721'), pitch: 15.625 }])?.digits).toBe('3548721')
  expect(read(fits.map(line => ({ ...line, cells: run('3548728').cells })))?.digits).toBe('3548721')
  expect(read(fits.map(line => ({ ...line, x: 223 })))?.digits).toBe('3548721')
  for (const index of [28, 78, 98, 48, 85]) {
    base.cells[6] = faded.slice()
    base.cells[6]![index] = faded[index] ? 0 : 80
    expect(read(fits)?.digits).toBe('3548721')
  }
})

test('a detached band under one weak endpoint needs three higher complete grids', () => {
  const reader = buildStampReader(samples)
  const base = run('6666456')
  const last = base.cells.at(-1)!
  last[111] = 250
  last[121] = 180
  last[131] = 150
  const fits = [15.75, 15.875, 16.125].map(pitch => ({ ...run('6666456', 178), pitch }))
  const read = (lines: typeof fits) => reader.read([base], true, () => lines.map(line => [line]))
  expect(reader.read([base])?.digits).toBe('6666457')
  expect(read(fits)).toMatchObject({ digits: '6666456', resampled: { original: '6666457', support: 3 } })
  expect(read(fits.slice(1))?.digits).toBe('6666457')
  expect(read(fits.map(line => ({ ...line, pitch: 16 })))?.digits).toBe('6666457')
  expect(read(fits.map(line => ({ ...line, y: base.y })))?.digits).toBe('6666457')
  expect(read(fits.map(line => ({ ...line, cells: run('6666458').cells })))?.digits).toBe('6666457')
  expect(read([...fits, { ...run('6666458', 178), pitch: 16.25 }])?.digits).toBe('6666457')
  last[101] = 60
  expect(read(fits)).toEqual(reader.read([base], true))
})

test('a horizontal rule on shaded paper cannot supply an extra wheel', () => {
  const rule = cell().fill(12)
  rule.fill(50, 120, 130)
  rule[125] = 13
  const stem = rule.slice()
  for (let y = 3; y < 11; y++)
    stem[y * 10 + 4] = 26
  // Even a high template score needs ink away from the ruling.
  const reader = buildStampReader(samples.flatMap(({ number }) => [rule, stem].map((shape) => {
    const line = run(String(number))
    if (number === 123450)
      line.cells[1] = shape
    return { number, runs: [line] }
  })))
  const short = run('917684')
  const overlap = { ...short, before: rule }
  expect(reader.read([overlap])?.digits).toBe('917684')
  expect(reader.read([short], true, () => [16.25, 16.5].map(pitch => [{ ...overlap, pitch }]))?.digits).toBe('917684')
  expect(reader.read([{ ...short, after: rule }])?.digits).toBe('917684')
  expect(reader.read([{ ...short, before: stem }])?.digits).toBe('2917684')
  expect(reader.read([{ ...short, after: stem }])?.digits).toBe('9176842')
})

test('a weak prefix can displace the stamp when the form label touches it', () => {
  const reader = buildStampReader(samples)
  const base = { ...run('8886327'), after: cell(4) }
  for (const glyph of base.cells.slice(0, 2)) {
    glyph[41] = 190
    glyph[74] = 60
  }
  const fits = [15.75, 15.875, 16.125].map(pitch => ({ ...run('8632746'), pitch, x: 232 }))
  const read = (lines: typeof fits) => reader.read([base], true, () => lines.map(line => [line]))
  const initial = reader.read([base], true)
  expect(initial?.digits).toBe('8886327')
  expect(read(fits)).toMatchObject({ digits: '8632746', x: 232, resampled: { original: '8886327', support: 3 } })
  expect(read(fits.slice(1))).toEqual(initial)
  expect(read(fits.map(line => ({ ...line, pitch: 16 })))).toEqual(initial)
  expect(read(fits.map(line => ({ ...line, x: 216 })))).toEqual(initial)
  expect(read(fits.map(line => ({ ...line, cells: run('8633746').cells })))).toEqual(initial)
  expect(read([...fits, { ...run('8632748'), x: 232 }])).toEqual(initial)
  expect(read([...fits, run('8886327')])).toEqual(initial)
  const worn = run('8632746')
  worn.cells[0]![31] = 195
  expect(read([{ ...fits[0]!, cells: worn.cells }, ...fits.slice(1)])?.digits).toBe('8632746')
  expect(read(fits.map((line, i) => i ? { ...line, cells: worn.cells } : line))).toEqual(initial)
  base.cells[1] = cell(8)
  expect(read(fits)?.digits).toBe('8886327')
})

test('a rising stamp needs a consistent slope and three clear fits anchored by the prefix', () => {
  const reader = buildStampReader(samples)
  const base = run('7658888')
  base.cells[1]![41] = 199
  for (const glyph of base.cells.slice(3))
    glyph[41] = 170
  const fits = [15.75, 16, 16.25].map(pitch => ({
    ...run('654321', 173), pitch, x: 216, before: cell(7),
  }))
  const read = (lines: typeof fits) => reader.read([base], true, () => lines.map(line => [line]))
  const initial = reader.read([base], true)
  expect(initial?.digits).toBe('7658888')
  expect(read(fits)).toMatchObject({ digits: '7654321', resampled: { original: '7658888', support: 3 } })
  expect(read(fits.slice(1))).toEqual(initial)
  expect(read(fits.map(line => ({ ...line, pitch: 16 })))).toEqual(initial)
  expect(read(fits.map(line => ({ ...line, y: 179 })))).toEqual(initial)
  expect(read(fits.map(line => ({ ...line, x: 229 })))).toEqual(initial)
  expect(read(fits.map(line => ({ ...line, before: cell(4) })))).toEqual(initial)
  expect(read(fits.map(line => ({ ...line, cells: run('651234').cells })))).toEqual(initial)
  expect(read([...fits, { ...fits[0]!, cells: run('654322').cells }])).toEqual(initial)
})

test('a printed N inside an impossible number requires the adjoining lowercase r', () => {
  const letter = cell()
  for (let i = 0; i < 5; i++) {
    const row = (4 + i) * 10
    letter[row + 4] = letter[row + 8] = 50
    letter[row + 4 + i] = 130
  }
  letter[94] = 50
  const joined = cell()
  joined[26] = joined[106] = 200
  joined[71] = joined[81] = joined[91] = 110
  function printed(digits: string) {
    const line = run(digits)
    line.cells = Array.from(digits, d => d === '8' ? letter.slice() : d === '3' ? joined.slice() : cell(Number(d)))
    return line
  }
  const reader = buildStampReader(samples.map(({ number }) => ({ number, runs: [printed(String(number))] })))
  const line = printed('83411866')
  expect(reader.read([line])).toMatchObject({ digits: '3411866', start: 1, fitted: '83411866' })
  // A plausible eight-digit reading and a shorter line stay intact.
  expect(reader.read([printed('10341186')])?.digits).toBe('10341186')
  expect(reader.read([printed('8341186')])?.digits).toBe('8341186')
  expect(reader.read([printed('85411866')])?.digits).toBe('85411866')
  for (const pixel of [44, 55, 66, 77, 88, 94, 48]) {
    const broken = printed('83411866')
    broken.cells[0]![pixel] = 0
    expect(reader.read([broken])?.digits).toHaveLength(8)
  }
  line.cells[1]![81] = 0
  expect(reader.read([line])?.digits).toHaveLength(8)
})

test('three readings of a faded wheel need confirmation even when the original repeats', () => {
  const reader = buildStampReader(samples)
  const base = run('3725301')
  base.cells[1]![31] = 199
  base.cells[3]![41] = 199
  const read = (...lines: ReturnType<typeof run>[]) => reader.read([base], false, () => lines.map(line => [line]))!
  const original = run('3725301')
  const first = { ...run('3125301'), pitch: 15.75 }
  const second = { ...run('3125301'), pitch: 15.875 }
  const third = run('3425301')
  const result = read(first, second, original, third)
  expect(result).toMatchObject({ digits: '3725301', unstable: true })
  const size = { width: 800, height: 1000 }
  const page = { numbers: [], words: [], size, possible_reference: false }
  expect(stampEvidence(1, result, size, page)).toMatchObject({ source: 'weak', digits: null })
  expect(read(first, first, original, third)).not.toHaveProperty('unstable')
  expect(read(first, second, original)).not.toHaveProperty('unstable')
  expect(read(first, second, original, run('3723301'))).not.toHaveProperty('unstable')
  expect(read(first, second, original, { ...third, x: 230 })).not.toHaveProperty('unstable')
  expect(read(first, second, original, { ...third, y: 240 })).not.toHaveProperty('unstable')
})

test('repeated margin digits can expose a clipped high-scoring stamp', () => {
  const reader = buildStampReader(samples)
  const base = run('375020')
  const read = (...lines: ReturnType<typeof run>[]) => reader.read([base], false, () => lines.map(line => [line]))!
  const strong = { ...base, after: cell(1), pitch: 15.75 }
  const faint = { ...run('371020'), after: cell(1), pitch: 15.5 }
  faint.cells[2]![71] = 190
  expect(reader.read([faint])).toMatchObject({ digits: '3750201', fitted: '375020' })
  const result = read(strong, faint)
  expect(result).toMatchObject({ digits: '375020', unstable: true })
  const size = { width: 800, height: 1000 }
  const page = { numbers: [], words: [], size, possible_reference: false }
  expect(stampEvidence(1, result, size, page)).toMatchObject({ source: 'weak', digits: null })
  expect(read(strong, { ...faint, pitch: strong.pitch })).not.toHaveProperty('unstable')
  expect(read(strong, { ...faint, after: cell(4) })).not.toHaveProperty('unstable')
  expect(read(strong, { ...faint, y: 211 })).not.toHaveProperty('unstable')
  expect(read(strong, { ...faint, x: 221 })).not.toHaveProperty('unstable')
  expect(read(strong, { ...strong, pitch: faint.pitch })).toMatchObject({ digits: '3750201' })
})

test('two new spacings can locate a missing wheel even when the last two cells disagree', () => {
  const reader = buildStampReader(samples)
  const base = run('371020')
  const read = (...lines: ReturnType<typeof run>[]) => reader.read([base], false, () => lines.map(line => [line]))!
  const right = { ...base, pitch: 15.75, after: cell(6) }
  const shifted = { ...run('371024'), pitch: 16.25, after: cell(6) }
  const disputed = { ...base, pitch: 16.25, after: cell(1) }
  const left = { ...base, pitch: 15.75, before: cell(2) }
  expect(read(right, shifted)).toMatchObject({ digits: '371020', unstable: true })
  expect(read(right, disputed)).toMatchObject({ digits: '371020', unstable: true })
  expect(read(left, { ...run('471020'), pitch: 16.25, before: cell(2) })).toHaveProperty('unstable', true)
  expect(read(right, { ...shifted, after: cell(1) })).not.toHaveProperty('unstable')
  expect(read(right, { ...shifted, cells: run('371420').cells })).not.toHaveProperty('unstable')
  expect(read(right, { ...shifted, pitch: right.pitch })).not.toHaveProperty('unstable')
  expect(read(right, { ...shifted, pitch: base.pitch })).not.toHaveProperty('unstable')
  expect(read(right, { ...shifted, x: 222 })).not.toHaveProperty('unstable')
  expect(read(right, { ...shifted, y: 207 })).not.toHaveProperty('unstable')
  expect(read(right, { ...left, pitch: shifted.pitch })).not.toHaveProperty('unstable')
  expect(read(disputed, { ...disputed, pitch: right.pitch })).toMatchObject({ digits: '3710201' })
})

test('a disputed extra wheel needs confirmation even on a strong short stamp', () => {
  const reader = buildStampReader(samples)
  const base = run('371020')
  const read = (...lines: ReturnType<typeof run>[]) => reader.read([base], false, () => lines.map(line => [line]))!
  const whole = { ...run('3710207'), pitch: 15.75 }
  const inferred = { ...base, after: cell(4), pitch: 15.5 }
  const result = read(whole, inferred, base)
  expect(result).toMatchObject({ digits: '371020', unstable: true })
  const size = { width: 800, height: 1000 }
  const page = { numbers: [], words: [], size, possible_reference: false }
  expect(stampEvidence(1, result, size, page)).toMatchObject({ source: 'weak', digits: null })
  expect(read({ ...run('2371020'), x: 184 }, { ...base, before: cell(3), pitch: 15.75 })).toHaveProperty('unstable', true)
  expect(read(whole, { ...inferred, pitch: whole.pitch })).not.toHaveProperty('unstable')
  expect(read(whole, { ...inferred, x: 220 })).not.toHaveProperty('unstable')
  expect(read(whole, { ...inferred, y: 210 })).not.toHaveProperty('unstable')
  expect(read(whole, { ...inferred, cells: run('371320').cells })).not.toHaveProperty('unstable')
  expect(read(whole, { ...base, before: cell(2) })).not.toHaveProperty('unstable')
  expect(read({ ...base, after: cell(7) }, inferred)).not.toHaveProperty('unstable')
  expect(read(whole, { ...inferred, after: cell(7) })).toMatchObject({ digits: '3710207' })
})

test('two competing resampled digits can expose a single unstable wheel', () => {
  const reader = buildStampReader(samples)
  const base = run('5683633')
  base.cells[5]![91] = 199
  const read = (...lines: ReturnType<typeof run>[]) => reader.read([base], false, () => lines.map(line => [line]))!
  const first = { ...run('5683603'), pitch: 15.75 }
  const second = { ...run('5683603'), pitch: 15.875 }
  const third = run('5683693')
  const result = read(first, second, third)
  expect(result).toMatchObject({ digits: '5683633', unstable: true })
  const size = { width: 800, height: 1000 }
  const page = { numbers: [], words: [], size, possible_reference: false }
  expect(stampEvidence(1, result, size, page)).toMatchObject({ source: 'weak', digits: null })
  const alternate = run('5683673')
  expect(read(first, second, alternate, { ...alternate, pitch: 16.25 })).toMatchObject({
    unstable: true, alternative: { position: 6, digits: '5683673', support: 2 },
  })
  const clear = [15.5, 15.75, 16.25, 16.5].map(pitch => ({ ...first, pitch }))
  expect(read(...clear, third)).toMatchObject({ digits: '5683603', resampled: { original: '5683633', support: 4 } })
  expect(read(first, second, run('5683633'))).not.toHaveProperty('unstable')
  expect(read(first, { ...first, y: 181 }, third)).not.toHaveProperty('unstable')
  expect(read(first, second, run('5683694'))).not.toHaveProperty('unstable')
  expect(read(first, second, { ...third, y: 220 })).not.toHaveProperty('unstable')
  expect(read(first, second, { ...third, x: 225 })).not.toHaveProperty('unstable')
})

test('a repeated alternative needs confirmation when the next digit also varies', () => {
  const reader = buildStampReader(samples)
  const base = run('5683633')
  base.cells[5]![91] = 199
  const read = (...lines: ReturnType<typeof run>[]) => reader.read([base], false, () => lines.map(line => [line]))!
  const first = { ...run('5683673'), pitch: 15.75 }
  const second = { ...first, pitch: 15.875 }
  const third = run('5683674')
  const fourth = { ...run('5683676'), pitch: 16.25 }
  const result = read(first, second, third, fourth)
  expect(result).toMatchObject({
    digits: '5683633', unstable: true, alternative: { position: 6, digits: '5683673', support: 2 },
  })
  const size = { width: 800, height: 1000 }
  expect(stampEvidence(1, result, size, { size, numbers: [], words: [], possible_reference: false }))
    .toMatchObject({ source: 'weak', digits: null })
  expect(read(first, second, run('5683773'), run('5683873'))).toHaveProperty('unstable', true)
  expect(read(first, second, third)).not.toHaveProperty('unstable')
  expect(read(first, { ...first, y: 181 }, third, fourth)).not.toHaveProperty('unstable')
  expect(read(first, second, third, run('5683606'))).not.toHaveProperty('unstable')
  expect(read(first, second, third, run('5683773'))).not.toHaveProperty('unstable')
  expect(read(first, second, third, { ...fourth, y: 220 })).not.toHaveProperty('unstable')
  expect(read(first, second, third, { ...fourth, x: 225 })).not.toHaveProperty('unstable')
  expect(read(first, second, third, fourth, run('5683633'))).not.toHaveProperty('unstable')
})

test('a narrow four needs confirmation when two other spacings see a one', () => {
  function stamp(digits: string, pitch: number) {
    const line = { ...run(digits), pitch }
    for (const [i, digit] of [...digits].entries()) {
      if (digit !== '1' && digit !== '4')
        continue
      const ink = cell()
      for (let y = 2; y <= 10; y++)
        ink[y * 10 + 5] = 200
      if (digit === '1')
        ink.fill(200, 103, 108)
      else
        ink.fill(200, 43, 46)
      line.cells[i] = ink
    }
    return line
  }
  const reader = buildStampReader(samples.map(({ number }) => ({ number, runs: [stamp(String(number), 16)] })))
  const base = stamp('5432987', 16)
  const first = stamp('5132987', 15.75)
  const second = stamp('5132987', 16.25)
  const read = (...lines: typeof base[]) => reader.read([base], false, () => lines.map(line => [line]))!
  expect(reader.read([base], true)?.checks?.find(c => c.position === 2)).toMatchObject({ first: 4, second: 1 })
  const prediction = read(first, second)
  expect(prediction).toMatchObject({ digits: '5432987', unstable: true })
  const size = { width: 800, height: 1000 }
  expect(stampEvidence(1, prediction, size, { size, numbers: [], words: [], possible_reference: false })).toMatchObject({ source: 'weak', digits: null })
  expect(read(first, { ...second, pitch: first.pitch })).not.toHaveProperty('unstable')
  expect(read(first, { ...second, pitch: base.pitch })).not.toHaveProperty('unstable')
  expect(read(first, { ...second, x: 215 })).not.toHaveProperty('unstable')
  expect(read(first, { ...second, y: 205 })).not.toHaveProperty('unstable')
  expect(read(first, stamp('5132957', second.pitch))).not.toHaveProperty('unstable')
  // Short numbers still need the same check once the reader has
  // ruled out a missing digit on either end.
  const short = stamp('818441', 16)
  const one = stamp('818411', 15.75)
  const other = stamp('818411', 16.25)
  const readShort = (...lines: typeof short[]) => reader.read([short], false, () => lines.map(line => [line]))!
  expect(readShort(one, other)).toMatchObject({ digits: '818441', unstable: true })
  expect(readShort(one, { ...other, pitch: one.pitch })).not.toHaveProperty('unstable')
  expect(readShort(one, { ...other, y: 205 })).not.toHaveProperty('unstable')
  expect(readShort(one, stamp('818414', other.pitch))).not.toHaveProperty('unstable')
  base.cells[1]![72] = 200
  expect(read(first, second)).not.toHaveProperty('unstable')
})

test('a clear fit at a second spacing disputes a trimmed digit', () => {
  const reader = buildStampReader(samples)
  const clipped = run('848757')
  clipped.cells[5]!.fill(50)
  clipped.cells[5]![81] = 220
  const full = { ...run('848757'), pitch: 15.75 }
  const read = (line: typeof full) => reader.read([clipped], true, () => [[line]])!
  expect(reader.read([clipped])).toMatchObject({ digits: '84875', fitted: '848757' })
  const prediction = read(full)
  expect(prediction).toMatchObject({ digits: '84875', unstable: true })
  const size = { width: 800, height: 1000 }
  expect(stampEvidence(1, prediction, size, { size, numbers: [], words: [], possible_reference: false }))
    .toMatchObject({ source: 'weak', digits: null })
  expect(read({ ...full, pitch: clipped.pitch })).not.toHaveProperty('unstable')
  expect(read({ ...full, x: 212 })).not.toHaveProperty('unstable')
  expect(read({ ...full, y: 196 })).not.toHaveProperty('unstable')
  expect(read({ ...full, cells: clipped.cells })).not.toHaveProperty('unstable')
  expect(read({ ...full, cells: run('848751').cells })).not.toHaveProperty('unstable')
})

test('a worn oval needs a continuous spine opposite a single central break', () => {
  const oval = cell()
  for (let row = 4; row <= 9; row++) {
    oval[row * 10 + 2] = 190
    oval[row * 10 + 7] = 70
  }
  oval[97] = 180
  oval.fill(155, 114, 116)
  const six = oval.slice()
  six[57] = six[67] = six[77] = 0
  six[64] = six[65] = 40
  const reader = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    line.cells[5] = number === 987650 ? oval : oval.toReversed()
    if (number === 987650) {
      line.cells[0] = six.toReversed()
      line.cells[3] = six
    }
    return { number, runs: [line] }
  }))
  for (const reverse of [false, true]) {
    const line = run('120345')
    const read = (ink: number[]) => {
      line.cells[2] = reverse ? ink.toReversed() : ink
      return reader.read([line], true)!
    }
    const loop = reverse ? '129345' : '126345'
    const worn = six.slice()
    worn[64] = worn[65] = 0
    expect(read(worn).checks![0]).toMatchObject({ first: reverse ? 9 : 6, second: 0 })
    expect(read(worn).digits).toBe('120345')
    expect(read(six).digits).toBe(loop)
    for (const index of [47, 62, 87, 97, 114]) {
      const broken = worn.slice()
      broken[index] = 0
      expect(read(broken).digits).toBe(loop)
    }
    worn[57] = 70
    expect(read(worn).digits).toBe('120345')
    worn[67] = 70
    worn[57] = 0
    expect(read(worn).digits).toBe(loop)
  }
})

test('a broad stem with a detached tip needs repeated complete sixes', () => {
  const stem = cell()
  for (let row = 2; row <= 10; row++) {
    stem[row * 10 + 3] = 160
    stem[row * 10 + 4] = 80
  }
  const reader = buildStampReader(samples.map(({ number }) => {
    const line = run(String(number))
    if (number === 123450)
      line.cells[0] = stem
    return { number, runs: [line] }
  }))
  const base = run('3548721')
  const worn = stem.slice()
  worn[37] = 100
  worn[88] = worn[98] = 55
  base.cells[6] = worn
  const fits = [15.75, 15.875, 16.125, 16.25].map(pitch => ({ ...run('3548726'), pitch }))
  const read = (lines: typeof fits) => reader.read([base], false, () => lines.map(line => [line]))
  expect(reader.read([base])?.digits).toBe('3548721')
  expect(read(fits)).toMatchObject({ digits: '3548726', resampled: { original: '3548721', support: 4 } })
  expect(read(fits.slice(1))?.digits).toBe('3548721')
  expect(read([...fits.slice(1), { ...fits[1]!, x: base.x + 1 }])?.digits).toBe('3548721')
  expect(read([...fits, { ...base, pitch: 16.375 }])).toMatchObject({ digits: '3548721', unstable: true })
  expect(read(fits.map(line => ({ ...line, cells: run('3548728').cells })))?.digits).toBe('3548721')
  for (const index of [37, 53, 88, 98, 76]) {
    const ink = worn.slice()
    ink[index] = ink[index] ? 0 : 80
    if (index === 53)
      ink[54] = 0
    base.cells[6] = ink
    expect(read(fits)?.digits).toBe('3548721')
  }
})

test('a rejected label or separator check cannot hide a disagreement with a strong grid', () => {
  const size = { width: 1200, height: 1550 }
  const grid = { x: 260, y: 897, pitch: 14, start: 0, end: 7, digits: '7654321', score: 0.98 }
  const page = { words: [], size, numbers: [], possible_reference: false }
  const field = {
    position: 2 as const, digits: grid.digits, confidence: 86, requiresCheck: true as const,
    bounds: { x: 210, y: 884, w: 140, h: 35 },
  }
  const damaged = { rawText: '?', confidence: 12 }
  const joined = { rawText: 'Mitgl.-Nr.:7654327', confidence: 96 }
  const grouped = { rawText: '7.654.327', confidence: 94 }
  const rejected = [
    { ...field, joinedLabel: 'MitglNr27654321', check: compareNumberReadings(grid.digits, joined, damaged, 'member') },
    { ...field, groupedWord: '7+654.321', check: compareNumberReadings(grid.digits, damaged, grouped) },
  ]
  for (const reading of rejected) {
    const ocr = { ...page, unresolvedNumbers: [reading] }
    expect(stampEvidence(2, grid, size, ocr)).toMatchObject({ source: 'conflict', digits: null, unresolved: reading })
    expect(stampEvidence(1, grid, size, ocr)).toMatchObject({ source: 'stamp', digits: grid.digits })
    expect(stampEvidence(2, grid, size, { ...ocr, possible_reference: true }).source).toBe('reference')
  }
})

test('one clear close-up can challenge a grid but cannot supply or confirm digits', () => {
  const size = { width: 1200, height: 1550 }
  const grid = { x: 260, y: 897, pitch: 14, start: 0, end: 7, digits: '7654321', score: 0.98 }
  const first = { rawText: '7.654.321', confidence: 98 }
  const field = {
    position: 2 as const, digits: grid.digits, confidence: 86, requiresCheck: true as const, groupedWord: '7+654.321',
    bounds: { x: 210, y: 884, w: 140, h: 35 },
    check: compareNumberReadings(grid.digits, first, { rawText: '?', confidence: 10 }),
  }
  const page = { words: [], size, numbers: [], possible_reference: false, unresolvedNumbers: [field] }
  expect(stampEvidence(2, null, size, page)).toMatchObject({ source: 'missing', digits: null })
  expect(stampEvidence(2, grid, size, page)).toMatchObject({ source: 'stamp', digits: grid.digits })
  expect(stampEvidence(2, { ...grid, digits: '7654327' }, size, page)).toMatchObject({ source: 'conflict', digits: null })
  expect(stampEvidence(2, { ...grid, score: 0.5 }, size, page)).toMatchObject({ source: 'weak', digits: null })
})
