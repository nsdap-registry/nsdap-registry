import { expect, test } from 'bun:test'
import { frameInk, repeatWindow } from '../app/Lib/nsdap-card-repeat'

const size = { width: 300, height: 379 }
function scan(offset = 0, lower = 0) {
  return frameInk(size, (area, bands) => {
    expect(area).toEqual({ x: 54, y: 38, width: 192, height: 288 })
    const ink = new Uint32Array(bands * area.height)
    for (const half of [0, 1]) {
      for (let i = 0; i < 100; i++) {
        const col = 8 + (i * 13 % 67) + offset + half * lower
        const row = 6 + (i * 7 % 58) + half * 72
        ink[2 * row * bands + col] = 100
      }
    }
    return ink
  })
}

test('a shifted exposure can match across a blank, within two PDF pages', () => {
  const check = repeatWindow()
  expect(check(510, scan())).toBeUndefined()
  expect(check(511, undefined)).toBeUndefined()
  expect(check(512, scan(1))).toEqual({ page_number: 510, similarity: 1 })
  expect(check(515, scan())).toBeUndefined()
})

test('a matching upper card alone cannot establish a repeat', () => {
  const check = repeatWindow()
  expect(check(1, scan())).toBeUndefined()
  expect(check(2, scan(0, 8))).toBeUndefined()
  expect(check(3, scan(0, 8))?.page_number).toBe(2)
})

test('skip tiny frames, empty paper, uniform film and isolated rules', () => {
  expect(frameInk({ width: 80, height: 180 }, () => { throw new Error('unexpected projection') })).toBeUndefined()
  for (const density of [0, 10, 240]) {
    expect(frameInk(size, (area, bands) => new Uint32Array(area.height * bands).fill(density))).toBeUndefined()
  }
  expect(frameInk(size, (area, bands) => {
    const ink = new Uint32Array(area.height * bands)
    for (let row = 0; row < area.height; row++)
      ink[row * bands + 48] = 50
    return ink
  })).toBeUndefined()
})
