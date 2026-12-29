import { expect, test } from 'bun:test'
import { locateStrip, nameCoverage, stripInk } from '../app/Lib/nsdap-strip-match'

const w = 340
const h = 450
const sw = 184
const sh = 65

function writing(seed: number) {
  const pixels = new Uint8Array(sw * sh)
  for (let i = 0; i < 180; i++) {
    seed = seed * 16807 % 2147483647
    const x = 8 + seed % 164
    const y = 12 + (seed >> 9) % 30
    for (let j = 0; j < 7; j++)
      pixels.fill(140, (y + j) * sw + x, (y + j) * sw + x + 2)
  }
  // Repeated printed label and line on both cards.
  for (let i = 47; i < 50; i++)
    pixels.fill(220, i * sw, (i + 1) * sw)
  return { w: sw, h: sh, pixels }
}

function frame(...items: [number, number, ReturnType<typeof writing>][]) {
  const pixels = new Uint8Array(w * h)
  for (const [x, y, strip] of items) {
    for (let j = 0; j < strip.h; j++)
      pixels.set(strip.pixels.subarray(j * strip.w, (j + 1) * strip.w), (y + j) * w + x)
  }
  return { w, h, pixels }
}

test('match the writing on the original frame despite repeated form lines', () => {
  const lower = writing(731)
  const page = frame([75, 312, lower], [72, 38, writing(1)])
  for (let i = 0; i < lower.pixels.length; i++)
    lower.pixels[i] = Math.round(lower.pixels[i]! * 0.78)
  expect(locateStrip(page, lower, 200)?.bounds).toEqual({ x: 150, y: 624, w: 368, h: 130 })
  expect(locateStrip(page, writing(1), 100)?.bounds).toEqual({ x: 72, y: 38, w: sw, h: sh })
  expect(locateStrip(page, writing(17), 100)).toBeNull()
})

test('compare the whole strip when darker writing hits the same search points', () => {
  const strip = writing(441)
  // A second impression shares all the strongest strokes, but many
  // unrelated strokes cross the spaces between them.
  const crowded = { ...strip, pixels: strip.pixels.slice() }
  for (let y = 2; y < sh - 2; y++) {
    for (let x = 7; x < sw - 5; x += 8) {
      if (y < 12 || y >= 42)
        crowded.pixels[y * sw + x] = 240
    }
  }
  const faint = { ...strip, pixels: strip.pixels.map(value => Math.round(value * 0.7)) }
  const page = frame([42, 30, crowded], [75, 313, faint])
  expect(locateStrip(page, strip, 200)?.bounds).toEqual({ x: 150, y: 626, w: 368, h: 130 })
  expect(locateStrip(frame([42, 30, crowded]), strip, 200)).toBeNull()
  expect(locateStrip(frame([42, 30, crowded], [75, 313, faint], [78, 175, strip]), strip, 200)).toBeNull()
})

test('withhold ambiguous matches, blank paper and a repeated horizontal rule', () => {
  const strip = writing(102)
  const page = frame([17, 31, strip], [96, 273, strip])
  expect(locateStrip(page, strip, 200)).toBeNull()
  expect(locateStrip(frame(), strip, 200)).toBeNull()
  expect(locateStrip(strip, page, 200)).toBeNull()
  strip.pixels.fill(0)
  expect(locateStrip(page, strip, 200)).toBeNull()
  strip.pixels.fill(170, 20 * sw, 23 * sw)
  expect(locateStrip(frame([32, 101, strip]), strip, 200)).toBeNull()
})

test('register the same ink at frame and strip resolution without rounding drift', () => {
  for (const dpi of [100, 150, 200, 300, 600]) {
    const size = { width: dpi * 2, height: dpi }
    const grid = stripInk(size, dpi, ({ width, height }, bands) => {
      const ink = new Uint32Array(bands * height)
      for (let y = 0; y < height; y++) {
        for (let x = 100; x < bands; x++)
          ink[y * bands + x] = 75 * (Math.floor((x + 1) * width / bands) - Math.floor(x * width / bands))
      }
      return ink
    })
    expect(grid?.w).toBe(200)
    expect(grid?.h).toBe(100)
    expect(grid?.pixels[99]).toBe(0)
    expect(grid?.pixels[100]).toBe(75)
    expect(grid?.pixels.at(-1)).toBe(75)
  }
})

test('two exposures of the same writing stay ambiguous when one is faded', () => {
  const strip = writing(107)
  const faded = { ...strip, pixels: strip.pixels.map(value => Math.round(value / 2)) }
  expect(locateStrip(frame([45, 32, strip], [70, 280, faded]), strip, 200)).toBeNull()
})

test('recover a strip whose origin falls between the page sampling points', () => {
  const ink = writing(441)
  const page = frame([37, 73, ink])
  const pixels = ink.pixels.map((v, i, a) => {
    const right = i % sw < sw - 1
    const next = right ? a[i + 1]! + (a[i + sw + 1] ?? 0) : 0
    return Math.round((v + (a[i + sw] ?? 0) + next) / 4)
  })
  const strip = { ...ink, pixels }
  const match = locateStrip(page, strip, 200)
  expect(match?.bounds).toEqual({ x: 75, y: 147, w: 2 * sw, h: 2 * sh })
  expect(match?.similarity).toBeCloseTo(1, 4)
  expect(locateStrip(frame([37, 73, ink], [66, 230, ink]), strip, 200)).toBeNull()
})

test('refinement stays within the frame at the first and last pixel', () => {
  const strip = writing(577)
  for (const [x, y] of [[0, 0], [w - sw, h - sh]] as const) {
    const match = locateStrip(frame([x, y, strip]), strip, 100)
    expect(match?.bounds).toEqual({ x, y, w: sw, h: sh })
    expect(match?.similarity).toBe(1)
  }
})

test('compare all four edges in original page pixels without changing the match', () => {
  const bounds = { x: 30, y: 20, w: 100, h: 40 }
  const first = { position: 1, bounds: { x: 22, y: 23, w: 131, h: 45 }, text: 'Private' }
  const second = { position: 2, bounds: { ...bounds, y: 300 } }
  const match = { bounds, similarity: 0.95 }
  expect(nameCoverage(match, 1, [second, first])).toEqual({
    position: 1, samePosition: true, outside: { left: 8, top: 0, right: 23, bottom: 8 },
  })
  expect(nameCoverage(match, null, [first])?.samePosition).toBeNull()
  expect(nameCoverage(match, 2, [first, second])?.samePosition).toBe(false)
  expect(nameCoverage(match, 1, [{ position: 1, bounds: { x: 32, y: 15, w: 95, h: 40 } }])?.outside)
    .toEqual({ left: 0, top: 5, right: 0, bottom: 0 })
  expect(nameCoverage(match, 1, [{ position: 1, bounds }])?.outside)
    .toEqual({ left: 0, top: 0, right: 0, bottom: 0 })
  expect(match).toEqual({ bounds: { x: 30, y: 20, w: 100, h: 40 }, similarity: 0.95 })
})

test('missing, marginal and ambiguous overlaps never supply name coverage', () => {
  const bounds = { x: 50, y: 100, w: 120, h: 80 }
  const first = { position: 1, bounds }
  const match = { bounds, similarity: 0.97 }
  expect(nameCoverage(null, 1, [first])).toBeNull()
  expect(nameCoverage(match, 1, [])).toBeNull()
  expect(nameCoverage(match, 1, [first, { ...first, position: 2 }])).toBeNull()
  for (const changed of [{ x: 110 }, { x: 200 }, { y: 140 }, { y: 1000 }, { w: 0 }])
    expect(nameCoverage(match, 1, [{ position: 1, bounds: { ...bounds, ...changed } }])).toBeNull()
})
