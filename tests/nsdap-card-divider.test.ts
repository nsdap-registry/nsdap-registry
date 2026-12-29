import { expect, test } from 'bun:test'
import { correctionAboveStrike, includeHeadingNote, locateNameDivider, nameStripBounds, raisedHeadingBounds } from '../app/Lib/nsdap-card-divider'

const page = { width: 2100, height: 3000 }
const row = { x: 1100, y: 300, w: 800, h: 140 }
const field = { x: 1000, y: 200, w: 900, h: 240 }
const flat = Array.from({ length: 8 }, () => 100)

function measure(offsets: number[], ascender = 0, above = field, bounds = row, size = page) {
  return locateNameDivider(above, bounds, size, ({ y, height }, bands) => {
    const profile = new Uint32Array(height * bands)
    for (const [i, dy] of offsets.entries())
      profile[(bounds.y + dy - y) * bands + i] = 9000
    if (ascender) {
      for (let j = -ascender; j < 12; j++)
        profile[(bounds.y + j - y) * bands + 2] = 500
    }
    return profile
  })
}

test('follow a sloped divider past two stronger underlines and recover the ascender', () => {
  const check = measure([82, 55, 50, 70, 66, 62, 58, 54], 26)
  expect(check).toEqual({
    initialBounds: row,
    bounds: { ...row, y: 262, h: 144 },
    first: 354,
    last: 382,
    bands: 6,
  })
})

test('scale the search with the page and ignore a stray dot near the top', () => {
  const large = { x: 2200, y: 600, w: 1600, h: 280 }
  const size = { width: 4200, height: 6000 }
  const check = measure(flat.map(() => 200), 40, { x: 2000, y: 400, w: 1800, h: 480 }, large, size)
  expect(check?.bounds.y).toBe(536)
  expect(locateNameDivider(field, row, page, ({ height, y }, bands) => {
    const ink = new Uint32Array(height * bands)
    ink.fill(9500, (400 - y) * bands, (401 - y) * bands)
    ink[(row.y - y) * bands] = 900
    return ink
  })).toBeUndefined()
})

test('a low divider leaves room for strokes that cross it', () => {
  const check = measure([138, 141, 144, 147, 150, 153, 156, 159])
  expect(check?.bounds).toEqual({ ...row, h: 180 })
  expect(measure(flat)).toBeUndefined()
  expect(measure(flat, 26, { ...field, y: 270 })?.bounds.y).toBe(270)
})

test('reject short underlines, scattered strokes, steep diagonals and solid film', () => {
  for (const offsets of [flat.slice(0, 5), [100, 60, 120, 80, 100, 130, 110, 90], [50, 60, 70, 80, 90, 100, 110, 120]])
    expect(measure(offsets, 20)).toBeUndefined()
  expect(locateNameDivider(field, row, page, ({ height }, bands) => new Uint32Array(height * bands).fill(16000))).toBeUndefined()
})

test('stay inside the film and skip narrow or truncated forms before decoding', () => {
  const low = { ...row, y: 2840 }
  expect(measure(flat.map(() => 144), 0, field, low)?.bounds.h).toBe(160)
  const unexpected = () => { throw new Error('unexpected projection') }
  expect(locateNameDivider({ ...field, x: 100 }, row, page, unexpected)).toBeUndefined()
  expect(locateNameDivider(field, { ...row, w: 200 }, page, unexpected)).toBeUndefined()
  expect(locateNameDivider(field, { ...row, x: 1400 }, page, unexpected)).toBeUndefined()
})

test('keep a handwritten addition that extends over the printed heading', () => {
  const wide = { ...field, x: 860, w: 1040 }
  const old = measure(flat, 30, wide)!
  function compare(left: number, right: number) {
    return includeHeadingNote(wide, old, page, ({ width }) => {
      expect(width).toBe(240)
      return new Uint32Array(width).fill(150, left, right)
    })
  }
  expect(compare(30, 240)).toMatchObject({
    bounds: { x: 860, y: old.bounds.y - 12, w: 1040, h: old.bounds.h + 12 },
    overHeading: true,
  })
  expect(compare(0, 180)).toBe(old)
  expect(compare(209, 240)).toBe(old)
  expect(includeHeadingNote(field, old, page, () => { throw new Error('unexpected projection') })).toBe(old)
})

function strip(last: number, stroke?: [number, number], band: number | number[] = 3, bounds = field, darkness = 95, purpose: 'sample' | 'reading' = 'sample') {
  return nameStripBounds(bounds, page, ({ y, height }, count) => {
    const ink = new Uint32Array(height * count)
    for (let i = 0; i < count; i++)
      ink[(last - 2 * i - y) * count + i] = 9200
    if (stroke) {
      for (const section of [band].flat()) {
        for (let line = stroke[0]; line <= stroke[1]; line++)
          ink[(line - y) * count + section] = darkness
      }
    }
    return ink
  }, purpose)
}

test('extend a direct reading only for a descending stroke, never for the rule alone', () => {
  const read = (last: number, stroke?: [number, number]) => strip(last, stroke, 3, field, 95, 'reading')
  expect(read(427, [436, 441])).toEqual({ ...field, h: 248 })
  expect(read(452, [457, 470])).toEqual({ ...field, h: 277 })
  expect(read(438)).toBe(field)
  expect(read(452, [464, 472])).toBe(field)
  expect(read(452, [457, 487])).toBe(field)
})

test('keep the full sample and protect a loop descending below a sloping divider', () => {
  expect(strip(427, [436, 441])).toEqual({ ...field, h: 248 })
  expect(strip(427, [436, 461])).toEqual({ ...field, h: 268 })
  expect(strip(438)).toEqual({ ...field, h: 247 })
  expect(strip(452)).toEqual({ ...field, h: 261 })
  expect(strip(452, [464, 472])).toEqual({ ...field, h: 261 })
  expect(strip(452, [457, 470])).toEqual({ ...field, h: 277 })
  expect(strip(2986, undefined, 3, { ...field, y: 2730 })).toEqual({ ...field, y: 2730, h: 265 })
})

test('a drifting address divider needs a clear gap across both adjacent bands', () => {
  const scan = (last: number) => nameStripBounds(field, page, ({ y, height }, count) => {
    const ink = new Uint32Array(height * count)
    for (let i = 0; i < count; i++)
      ink[(428 - y) * count + i] = 9200
    for (let line = 439; line <= last; line++) {
      ink[(line - y) * count + 1] = 260
      if (line < 465)
        ink[(line - y) * count + 2] = 85
    }
    return ink
  })
  expect(scan(487)).toBe(field)
  expect(scan(467)).toEqual({ ...field, h: 274 })
})

test('leave clear margins, isolated dots, vertical edges and older high rules alone', () => {
  expect(strip(427)).toBe(field)
  expect(strip(427, [440, 440])).toBe(field)
  expect(strip(427, [435, 487])).toBe(field)
  expect(strip(427, [436, 441], 7)).toBe(field)
  expect(strip(427, [436, 448], [2, 3, 4])).toBe(field)
  expect(strip(427, [436, 448], 3, field, 1700)).toBe(field)
  expect(strip(412, [436, 448])).toBe(field)
  expect(strip(380, [436, 441])).toBe(field)
  const narrow = { ...field, x: 300 }
  expect(nameStripBounds(narrow, page, () => { throw new Error('unexpected projection') })).toBe(narrow)
  expect(nameStripBounds(field, page, ({ height }, bands) => new Uint32Array(height * bands))).toBe(field)
})

test('recover a faint correction above the wide heading, outside the original strip', () => {
  const card = { x: 976, y: 1460, w: 830, h: 168 }
  function read(start: number, end: number, depth: number, purpose: 'reading' | 'sample' = 'reading', darkness = 85) {
    return nameStripBounds(card, page, ({ x, y, width, height }, count, cutoff) => {
      const ink = new Uint32Array(height * count)
      if (cutoff === 160) {
        for (let i = 0; i < count; i++)
          ink[(1615 - y) * count + i] = 9000
        return ink
      }
      expect(cutoff).toBe(210)
      expect(x + width).toBe(card.x)
      expect(y).toBeGreaterThanOrEqual(card.y)
      expect(y + height).toBeLessThan(1560)
      for (let band = start; band < end; band++) {
        for (let line = 5; line < 5 + depth; line++)
          ink[line * count + band] = darkness
      }
      return ink
    }, purpose)
  }
  const wider = { ...card, x: 776, w: 1030 }
  expect(read(4, 12, 22)).toEqual(wider)
  expect(read(4, 12, 22, 'sample')).toEqual(wider)
  expect(read(0, 3, 30)).toBe(card)
  expect(read(4, 11, 5)).toBe(card)
  expect(read(7, 9, 34)).toBe(card)
  expect(read(0, 12, 15)).toBe(card)
  expect(read(3, 11, 25, 'reading', 1200)).toBe(card)
})

function crossingCorrection(left: number, right: number, options: {
  shift?: number
  purpose?: 'sample' | 'reading'
  density?: number
  scale?: number
  smudge?: boolean
} = {}) {
  const { shift = 0, purpose = 'reading', density = 24, scale = 1, smudge = false } = options
  const card = { x: 980 * scale, y: 225 * scale, w: 840 * scale, h: 217 * scale }
  const size = { width: 2100 * scale, height: 3000 * scale }
  return nameStripBounds(card, size, ({ x, y, width, height }, count, cutoff) => {
    const ink = new Uint32Array(height * count)
    if (cutoff === 160) {
      for (let i = 0; i < count; i++)
        ink[(425 * scale - y) * count + i] = 9200 * scale
      return ink
    }
    // The capital and the next letters occupy the same rows above the
    // heading. A dark pen can fill more than a third of a band.
    for (let band = 0; band < count; band++) {
      const offset = x < card.x ? band - count : band
      if (smudge && offset === -left - 1) {
        for (let j = 0; j < 9 * scale; j++)
          ink[j * count + band] = 85 * scale
      }
      if (offset < -left || offset >= right)
        continue
      const first = 32 + (offset < 0 ? 0 : shift)
      for (let j = first * scale; j < Math.min(height, (first + 22) * scale); j++)
        ink[j * count + band] = Math.round((offset === -2 ? 46 : density) * width / count)
    }
    return ink
  }, purpose)
}

test('a raised correction spanning the wide heading and the surname keeps the initial', () => {
  for (const purpose of ['reading', 'sample'] as const) {
    for (const scale of [1, 2]) {
      const result = crossingCorrection(3, 3, { purpose, scale })
      expect(result.x).toBeLessThan(930 * scale)
      expect(result.x).toBeGreaterThan(880 * scale)
      expect(result.x + result.w).toBe(1820 * scale)
      expect(result.y).toBe(225 * scale)
      expect(result.h).toBe(217 * scale)
    }
  }
})

test('a stray mark, separate rows or a dark edge cannot bridge the heading', () => {
  for (const result of [
    crossingCorrection(1, 4), crossingCorrection(3, 1), crossingCorrection(3, 4, { shift: -26 }),
    crossingCorrection(3, 4, { density: 130 }), crossingCorrection(3, 0), crossingCorrection(3, 3, { smudge: true }),
  ])
    expect(result.x).toBe(980)
})

const narrowRow = { x: 430, y: 1480, w: 696, h: 129 }

test('read the raised word separately from the printed heading and crossed-out line', () => {
  const initial = { x: 980, y: 225, w: 840, h: 217 }
  const scan = (left: number, rule = 425) => raisedHeadingBounds(initial, { ...initial, x: initial.x - left, w: initial.w + left }, page, ({ y, height }, count) => {
    const ink = new Uint32Array(height * count)
    for (let band = 0; band < count; band++)
      ink[(rule - y) * count + band] = 9100
    return ink
  })
  expect(scan(67)).toEqual({ x: 913, y: 293, w: 204, h: 81 })
  expect(scan(200)).toEqual({ x: 780, y: 293, w: 263, h: 81 })
  expect(scan(67, 0)).toBeUndefined()
  const skip = () => { throw new Error('unexpected projection') }
  const raised = { x: 390, y: 1465, w: 736, h: 144 }
  expect(raisedHeadingBounds(narrowRow, raised, page, skip)).toEqual({ x: 390, y: 1465, w: 315, h: 78 })
  expect(raisedHeadingBounds(narrowRow, { ...raised, y: narrowRow.y }, page, skip)).toBeUndefined()
  expect(raisedHeadingBounds(initial, { ...initial, h: 245 }, page, skip)).toBeUndefined()
  expect(raisedHeadingBounds(initial, { ...initial, y: 200, h: 242 }, page, skip)).toBeUndefined()
})

const tall = { x: 405, y: 310, w: 680, h: 225 }
const line = { x: 465, y: 418, w: 590, h: 140 }

function correctedRow(options: { scale?: number, strike?: number, strikeX?: number, bottom?: number, left?: number, right?: number, lower?: boolean, solid?: boolean } = {}) {
  const { scale = 1, strike = 130, strikeX = 120, bottom = 104, left = 100, right = 360, lower = true, solid = false } = options
  const scaled = (area: typeof tall) => ({ x: area.x * scale, y: area.y * scale, w: area.w * scale, h: area.h * scale })
  const size = { width: page.width * scale, height: page.height * scale }
  return correctionAboveStrike(scaled(tall), scaled(line), size, ({ width, height }, bands, cutoff) => {
    expect(bands).toBe(width)
    expect(cutoff).toBe(210)
    const ink = new Uint32Array(height * width)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = Math.floor(x / scale)
        const j = Math.floor(y / scale)
        if (j >= 56 && j < bottom && i >= left && i < right && (solid || (i + j) % 11 < 3))
          ink[y * width + x] = 46
        if (lower && j >= 114 && j < 170 && i >= 95 && i < 340 && i % 20 < 4)
          ink[y * width + x] = 120
        if (i >= strikeX && i < strikeX + strike && j === 142)
          ink[y * width + x] = 90
      }
    }
    return ink
  })
}

test('isolate a raised word inside the field when the name below is struck through', () => {
  for (const scale of [1, 2]) {
    const note = correctedRow({ scale })!
    expect(note.x).toBeLessThan((tall.x + 100) * scale)
    expect(note.x + note.w).toBeGreaterThan((tall.x + 359) * scale)
    expect(note.y).toBeLessThan((tall.y + 56) * scale)
    expect(note.y + note.h).toBeGreaterThan((tall.y + 103) * scale)
    expect(note.y + note.h).toBeLessThanOrEqual((tall.y + 114) * scale)
  }
})

test('a separate word and a struck line are both required for an internal correction', () => {
  for (const options of [
    { strike: 0 }, { strike: 14 }, { lower: false }, { left: 185, right: 224 },
    { bottom: 117 }, { bottom: 62 }, { right: 550 }, { solid: true },
    { strikeX: 85, strike: 85, left: 210, right: 345 },
  ])
    expect(correctedRow(options)).toBeUndefined()
  const skip = () => { throw new Error('unexpected projection') }
  expect(correctionAboveStrike(tall, { ...line, y: 320 }, page, skip)).toBeUndefined()
  expect(correctionAboveStrike({ ...tall, x: 900 }, line, page, skip)).toBeUndefined()
  expect(correctionAboveStrike({ ...tall, y: 2990 }, line, page, skip)).toBeUndefined()
  expect(correctionAboveStrike(narrowRow, line, page, skip)).toBeUndefined()
})

function narrowStrip(strokes: [number, number, number, number][], bounds = narrowRow) {
  return nameStripBounds(bounds, page, ({ y, height }, count, cutoff) => {
    expect(cutoff).toBe(210)
    const ink = new Uint32Array(height * count)
    for (const [section, start, end, darkness] of strokes) {
      for (let line = start; line <= end; line++)
        ink[(bounds.y - y + line) * count + section] = darkness
    }
    return ink
  })
}

test('keep faint capitals and a detached stroke over a replacement name', () => {
  expect(narrowStrip([[4, -3, 4, 115]])).toEqual({ ...narrowRow, y: 1468, h: 141 })
  expect(narrowStrip([[10, -17, -10, 170], [10, -4, 7, 410], [7, -6, 5, 40]]))
    .toEqual({ ...narrowRow, y: 1454, h: 155 })
  expect(narrowStrip([[4, -3, 4, 115], [6, -20, -16, 410]])).toEqual({ ...narrowRow, y: 1468, h: 141 })
})

test('reject specks, borders and rules above a narrow name row', () => {
  for (const strokes of [
    [[4, -1, 0, 420]], [[4, -9, -1, 200]], [[4, 0, 6, 200]], [[0, -5, 3, 250]],
    [[11, -5, 3, 250]], [[4, -60, 4, 110]], [[4, -5, 4, 6000]],
    [[3, -4, 4, 150], [4, -4, 4, 150], [5, -4, 4, 150], [6, -4, 4, 150]],
  ] as [number, number, number, number][][])
    expect(narrowStrip(strokes)).toBe(narrowRow)
  for (const bounds of [{ ...narrowRow, y: 0 }, { ...narrowRow, w: 1800 }, { ...narrowRow, h: 260 }])
    expect(nameStripBounds(bounds, page, () => { throw new Error('outside name row') })).toBe(bounds)
})

function raisedInitial(start: number, end: number, purpose: 'reading' | 'sample' = 'reading', depth = 32, raised = true) {
  const card = narrowRow
  return nameStripBounds(card, page, ({ x, y, width, height }, count) => {
    const ink = new Uint32Array(height * count)
    if (x === card.x) {
      if (raised && y < card.y) {
        for (let line = -6; line < 6; line++)
          ink[(card.y - y + line) * count + 3] = 110
      }
      return ink
    }
    // A light diagonal and the detached left loop of a capital.
    expect(count).toBe(width)
    for (let i = 0; i < width; i++) {
      const dx = x + i - card.x
      for (let j = 0; j < height; j++) {
        const dy = y + j - card.y
        if (dx >= 0 && dx <= 15 && Math.abs(dx + dy - 28) <= 1)
          ink[j * count + i] = 19
        if (dx >= start && dx <= end && dy >= 8 && dy < 8 + depth && (dx < start + 4 || dy < 11 || dy >= 5 + depth))
          ink[j * count + i] = 36
      }
    }
    return ink
  }, purpose)
}

test('a raised replacement can start over the printed Name heading', () => {
  for (const purpose of ['sample', 'reading'] as const) {
    const result = raisedInitial(-36, -6, purpose)
    expect(result.x).toBeLessThan(narrowRow.x - 36)
    expect(result.x + result.w).toBe(narrowRow.x + narrowRow.w)
    expect(result.y).toBe(narrowRow.y - 15)
    expect(result.y + result.h).toBe(narrowRow.y + narrowRow.h)
  }
})

test('a marginal check mark, speck, rule or film edge cannot extend the name', () => {
  for (const result of [
    raisedInitial(-40, -24), raisedInitial(-9, -6), raisedInitial(-36, -6, 'reading', 2),
    raisedInitial(-80, -6), raisedInitial(-36, -6, 'sample', 100), raisedInitial(-36, -6, 'reading', 32, false),
  ])
    expect(result.x).toBe(narrowRow.x)
})

test('a slanted stroke without a loop is insufficient to recover an initial', () => {
  const card = narrowRow
  const result = nameStripBounds(card, page, ({ x, y, height }, count) => {
    const ink = new Uint32Array(height * count)
    for (let i = 0; i < height; i++) {
      const line = y + i - card.y
      if (x === card.x && Math.abs(line) < 7)
        ink[i * count + 3] = 110
      if (x < card.x && line >= 4 && line <= 48)
        ink[i * count + card.x - x + 10 - line] = 30
    }
    return ink
  })
  expect(result.x).toBe(card.x)
})

test('follow a loop from the name through the lower edge of a short row', () => {
  // The occupation starts partway down the loop in a separate column.
  const loop: [number, number, number, number] = [6, 96, 139, 330]
  expect(narrowStrip([loop, [1, 122, 150, 600], [2, 120, 146, 800]]))
    .toEqual({ ...narrowRow, h: 145 })
  expect(narrowStrip([loop, [8, -4, 6, 300]]))
    .toEqual({ ...narrowRow, y: 1467, h: 158 })
})

test('skip the next line, borders, shadow and unbroken rules below a short row', () => {
  for (const strokes of [
    [[6, 112, 141, 450]], [[4, 95, 129, 400]], [[0, 96, 140, 300]],
    [[11, 96, 140, 300]], [[6, 96, 140, 3000]], [[6, 96, 190, 300]],
    [[4, 96, 140, 250], [6, 96, 140, 250], [8, 96, 140, 250]],
    [[6, 96, 139, 250], [6, 142, 188, 300]],
  ] as [number, number, number, number][][])
    expect(narrowStrip(strokes)).toBe(narrowRow)
})

const shifted = { ...narrowRow, h: 177 }

function clippedTop(mode: 'sample' | 'reading', flaw = '') {
  return nameStripBounds(shifted, page, ({ width, height, y }, bands, cutoff) => {
    expect(bands).toBe(width)
    expect(cutoff).toBe(210)
    const ink = new Uint32Array(height * width)
    for (let j = 0; j < height; j++) {
      const dy = y + j - shifted.y
      const span = (x: number, end: number) => ink.fill(84, j * width + x, j * width + end)
      if (dy >= 40 && dy <= (flaw === 'rule' ? 41 : 63) && flaw !== 'no label')
        span(8, 61)
      if (dy >= (flaw === 'speck' ? -3 : -26) && dy <= 51)
        span(184, flaw === 'thin' ? 187 : 212)
      if (dy >= -43 && dy <= 56 && flaw !== 'no given')
        span(494, 512)
      if (dy < 7 && flaw === 'border')
        span(0, width)
      if (dy < -19 && flaw === 'no gap')
        span(225, 264)
    }
    return ink
  }, mode)
}

test('use the high Name label to recover clipped capitals above a tall field', () => {
  const sample = clippedTop('sample')
  const reading = clippedTop('reading')
  expect(sample.y).toBeLessThan(shifted.y - 43)
  expect(sample.y + sample.h).toBe(shifted.y + shifted.h)
  expect(reading.y).toBe(sample.y)
  expect(reading.y + reading.h).toBeGreaterThan(shifted.y + 63)
  expect(reading.y + reading.h).toBeLessThan(shifted.y + 80)
})

test('ignore film edges and isolated ink above a tall field', () => {
  for (const flaw of ['border', 'thin', 'no gap', 'no label', 'rule', 'speck', 'no given'])
    expect(clippedTop('reading', flaw)).toBe(shifted)
  const skip = () => { throw new Error('unexpected projection') }
  const nearEdge = { ...shifted, y: 40 }
  expect(nameStripBounds(nearEdge, page, skip)).toBe(nearEdge)
})
