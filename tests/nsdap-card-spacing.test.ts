import { expect, test } from 'bun:test'
import { measureNameSpacing } from '../app/Lib/nsdap-card-spacing'

const entries = [9, 11].map(page => ({ page, surname: 'Bauer' }))
function profile(start: number, count = 5, pitch = 40) {
  const ink = new Uint32Array(660).fill(100)
  for (let i = 0; i < count; i++)
    ink.fill(1000, start + i * pitch - 8, start + i * pitch + 8)
  return ink
}
function read(text: string, ink: Uint32Array, whole: string | null = null, rawText = text, votes = entries) {
  const line = { text: rawText, rawText, confidence: 98 }
  return measureNameSpacing(text, line, whole, 10, votes, 2000, () => ink)
}

test('measure the spacing of a complete surname in either order', () => {
  const first = profile(110)
  first.fill(1200, 345, 425)
  const last = profile(290)
  last.fill(1200, 105, 185)
  expect(read('Bauer Anna', first)?.text).toBe('B a u e r Anna')
  expect(read('Bau e r Anna', first)?.text).toBe('B a u e r Anna')
  expect(read('Anna Bauer', last)?.text).toBe('Anna B a u e r')
  expect(read('Bauer Anna', last)).toBeUndefined()
  expect(read('Anna Bauer', first)).toBeUndefined()
  expect(read('B a u e r Anna', first)).toBeUndefined()
})

test('reject a missing glyph, an extra glyph, ordinary type and a continuous rule', () => {
  expect(read('Bauer Anna', profile(110))).toBeUndefined()
  for (const ink of [profile(110, 4), profile(110, 6), profile(110, 5, 20), new Uint32Array(660).fill(500)]) {
    ink.fill(1200, 375, 455)
    expect(read('Bauer Anna', ink)).toBeUndefined()
  }
})

test('preserve punctuation, titles and competing longer spellings', () => {
  const ink = profile(110)
  ink.fill(1200, 345, 425)
  for (const text of ['Bauer, Anna', 'Bauer Dr. Anna', 'Bauer Anna Marie', 'Bauer A.', 'Bauer-Anna'])
    expect(read(text, ink)).toBeUndefined()
  expect(read('Bauer Anna', ink, 'Bauer, Anna')).toBeUndefined()
  expect(read('Bauer Anna', ink, null, 'Bauer Anna,')).toBeUndefined()
  expect(read('Bauer Anna', ink, null, 'Bauern Anna')).toBeUndefined()
})

test('require different supporting pages or literal agreement with the page', () => {
  const ink = profile(110)
  ink.fill(1200, 345, 425)
  const repeated = [9, 9, 10].map(page => ({ page, surname: 'Bauer' }))
  expect(read('Bauer Anna', ink, null, 'Bauer Anna', repeated)).toBeUndefined()
  expect(read('Bauer Anna', ink, 'Bauer Anna', 'Bauer Anna', [])?.text).toBe('B a u e r Anna')
  expect(read('Bauer Anna', ink, 'Bauer Anna', 'Bauea Anna', [])).toBeUndefined()
})
