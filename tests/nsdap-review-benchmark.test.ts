import { expect, test } from 'bun:test'
import { type BenchFrame, reviewCohort } from '../app/Lib/nsdap-review-benchmark'

const sha256 = 'a'.repeat(64)
const cluster = 'b'.repeat(64)
const first = { page: 4, position: 1, cluster, name: 'Private Test', number: '012345' }
const second = { page: 2, position: 2, cluster, name: null, number: '' }
const data = { tier: 'synthetic', sha256, positions: [first, second] }
const frame: BenchFrame = {
  image: 'c'.repeat(64), reading: 'd'.repeat(64),
  names: [{ position: 1, text: first.name }], numbers: [{ position: 1, digits: first.number }],
}

function frames(changed = frame) {
  return new Map([[4, changed], [2, frame]])
}

test('scores literal fields on a fixed cohort without returning any reference text', () => {
  const cohort = reviewCohort(data)
  expect(cohort.pages).toEqual([2, 4])
  const report = cohort.compare(frames(), frames(), cluster)
  expect(report.equivalent).toBe(true)
  expect(report.name.before.exact).toBe(1)
  expect(report.name.unresolved).toBe(1)
  expect(report.number.after.exact).toBe(1)
  expect(report.number.negative).toBe(1)
  expect(report.name.before.digest).not.toBe(report.name.after.digest)
  expect(JSON.stringify(report)).not.toContain(first.name)
})

test('detects a changed raster, other changed OCR metadata and missing scans', () => {
  const cohort = reviewCohort(data)
  for (const change of [{ image: cluster }, { reading: cluster }]) {
    const report = cohort.compare(frames(), frames({ ...frame, ...change }), cluster)
    expect(report.equivalent).toBe(false)
    expect(report.changed).toEqual([4])
  }
  expect(() => cohort.compare(frames(), new Map([[4, frame]]), cluster)).toThrow()
})

test('ambiguous and missing fields count as deletions even if another candidate matches', () => {
  const report = reviewCohort(data).compare(frames(), frames({ ...frame, names: [...frame.names, ...frame.names], numbers: [] }), cluster)
  expect(report.equivalent).toBe(false)
  expect(report.name.after.attempted).toBe(0)
  expect(report.name.after.charErrors).toBe(first.name.length)
  expect(report.number.after.charErrors).toBe(first.number.length)
  expect(report.number.changes).toHaveLength(1)
  const blank = frames({ ...frame, names: [{ position: 1, text: null }] })
  expect(reviewCohort(data).compare(blank, blank, cluster).name.before.attempted).toBe(0)
})

test('rejects invalid tiers, duplicated positions, unbounded labels and short runs before rendering', () => {
  for (const changes of [
    { tier: 'unknown' }, { sha256: 'not-a-digest' }, { positions: [first] }, { positions: [first, second, first] },
    ...[{ page: 0 }, { tier: 'human-adjudicated' }, { cluster: 'missing' }, { position: 0 }, { name: undefined }, { name: 'x'.repeat(257) }, { number: 571 }]
      .map(change => ({ positions: [first, { ...second, ...change }] })),
  ])
    expect(() => reviewCohort({ ...data, ...changes })).toThrow()
})

test('an unresolved competing close-up disqualifies only that position', () => {
  const rival = frames({ ...frame, unresolvedNumbers: [1] })
  const report = reviewCohort(data).compare(frames(), rival, cluster)
  expect(report.number.after.attempted).toBe(0)
  expect(report.number.after.charErrors).toBe(first.number.length)
  expect(report.name.after.exact).toBe(1)
  expect(report.equivalent).toBe(false)
  const unrelated = frames({ ...frame, unresolvedNumbers: [2] })
  expect(reviewCohort(data).compare(unrelated, unrelated, cluster).number.after.exact).toBe(1)
})
