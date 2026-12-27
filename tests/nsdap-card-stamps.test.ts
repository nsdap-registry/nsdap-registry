import { expect, test } from 'bun:test'
import { buildStampReader, splitStampRuns, stampGroups } from '../app/Lib/nsdap-card-stamps'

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

test('trimmed stamps flag neighboring digits even for high scoring runs', () => {
  const model = buildStampReader(samples)
  for (const edge of ['before', 'after'])
    expect(model.read([{ ...run('1234567'), [edge]: cell(0) }])?.adjacent).toBe(true)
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

test('evaluation excludes shared assets and duplicate PDFs', () => {
  const assets = new Map([[1, 'a'], [2, 'b'], [3, 'a']])
  expect(stampGroups('1', '2', assets)).toEqual({ train: [1], evaluate: [2] })
  for (const target of ['1', '3', '4', '2,2', '2,', '0', '2.1', ''])
    expect(() => stampGroups('1', target, assets)).toThrow()
})
