import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { auditOverlap } from '../app/Lib/nsdap-quality-overlap'

const digest = (n: number) => Bun.SHA256.hash(String(n), 'hex')
function sample(n: number) {
  return { key: digest(n), source: digest(n + 100), roll: digest(n + 200), crop: digest(n + 300), families: [digest(n + 400)] }
}

test('identifies exposed crops, revised readings and whole rolls without returning identifiers', () => {
  const prior = sample(1)
  const candidates = [
    { ...sample(2), crop: prior.crop }, { ...sample(3), roll: prior.roll },
    { ...sample(4), source: prior.source }, { ...sample(5), key: prior.key },
    { ...sample(6), families: [digest(900), ...prior.families] }, sample(7),
  ]
  const report = auditOverlap({ exposed: [prior], candidates })
  expect(report).toMatchObject({
    exposed: 1, candidates: 6, direct: 5, linked: 0, unlinked: 1,
    overlaps: [
      { index: 0, reasons: ['crop'] }, { index: 1, reasons: ['roll'] },
      { index: 2, reasons: ['source'] }, { index: 3, reasons: ['key'] },
      { index: 4, reasons: ['family'] },
    ],
  })
  expect(JSON.stringify(report)).not.toMatch(/[0-9a-f]{64}/)
})

test('withholds a connected exposure family even when only its last record matches directly', () => {
  const prior = sample(1)
  const first = sample(2)
  const middle = { ...sample(3), roll: first.roll }
  const last = { ...sample(4), families: [...middle.families, ...prior.families], crop: prior.crop }
  const other = { ...sample(5), key: prior.source }
  const report = auditOverlap({ exposed: [prior], candidates: [first, middle, last, other] })
  expect(report).toMatchObject({ direct: 1, linked: 2, unlinked: 1 })
  expect(report.overlaps).toEqual([
    { index: 0, reasons: ['linked'] },
    { index: 1, reasons: ['linked'] },
    { index: 2, reasons: ['crop', 'family'] },
  ])
})

test('handles multiple exposed revisions, repeated family evidence and clean controls', () => {
  const prior = sample(1)
  const revised = { ...sample(2), key: prior.key }
  const exposed = [prior, revised]
  expect(auditOverlap({ exposed, candidates: [sample(3)] }).overlaps).toEqual([])
  const copy = { ...prior, families: [...prior.families, ...prior.families] }
  expect(auditOverlap({ exposed, candidates: [copy, sample(2)] }).overlaps).toEqual([
    { index: 0, reasons: ['key', 'source', 'roll', 'crop', 'family'] },
    { index: 1, reasons: ['source', 'roll', 'crop', 'family'] },
  ])
})

test('rejects missing provenance, duplicate candidates and malformed or oversized cohorts', () => {
  const exposed = [sample(1)]
  const row = sample(2)
  for (const candidates of [[], null, [row, row], [row, null], Array(8000).fill(row)]) {
    expect(() => auditOverlap({ exposed, candidates })).toThrow()
  }
  for (const change of [
    { families: undefined }, { families: ['invalid'] }, { families: Array(17).fill(digest(2)) },
    { key: 'private' }, { source: '' }, { crop: null }, { roll: digest(2).toUpperCase() }, { unexpected: 1 },
  ]) {
    const bad = [{ ...row, ...change }]
    expect(() => auditOverlap({ exposed, candidates: bad })).toThrow()
    expect(() => auditOverlap({ exposed: bad, candidates: [row] })).toThrow()
  }
  expect(() => auditOverlap({ exposed: [], candidates: [row] })).toThrow()
})

test('CLI hashes the local manifest, returns indices only and preserves input bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overlap-'))
  const file = join(dir, 'private cohorts.json')
  const input = { exposed: [sample(1)], candidates: [sample(2), sample(1)] }
  const data = JSON.stringify(input)
  writeFileSync(file, data)
  try {
    const child = Bun.spawnSync(['./buddy', 'nsdap:quality:overlap', '--file', file], { cwd: join(import.meta.dir, '..') })
    expect(child.exitCode).toBe(0)
    expect(JSON.parse(child.stdout.toString())).toEqual({
      packet: Bun.SHA256.hash(data, 'hex'), ...auditOverlap(input),
    })
    expect(readFileSync(file, 'utf8')).toBe(data)
  }
  finally {
    unlinkSync(file)
    rmdirSync(dir)
  }
}, 15000)
