import { expect, test } from 'bun:test'
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareReadings } from '../app/Lib/nsdap-quality-compare'

const key = (id: number) => id.toString(16).padStart(64, '0')
const reference = (id: number, expected: string | null) => ({ key: key(id), cluster: key(7), expected })
const prediction = (id: number, text: string | null, confidence: number | null = null) => ({ key: key(id), text, confidence })
const packet = {
  tier: 'synthetic',
  references: [reference(1, 'A 12'), reference(2, 'B.'), reference(3, ''), reference(4, null)],
  before: { digest: key(11), predictions: [prediction(1, 'A 12', 90), prediction(2, 'B', 100), prediction(3, null), prediction(4, 'private')] },
  after: { digest: key(12), predictions: [prediction(4, null), prediction(3, 'private'), prediction(2, 'B.', 99), prediction(1, null)] },
}

test('keeps paired errors and coverage even with unchanged exact totals and reordered inputs', () => {
  const report = compareReadings(packet)
  expect(report).toMatchObject({
    tier: 'synthetic', clusters: 1, positive: 2, negative: 1, unresolved: 1, characters: 6, words: 3,
    before: { exact: 1, attempted: 2, falsePositives: 0, charErrors: 1, wordErrors: 1, unresolvedAttempts: 1 },
    after: { exact: 1, attempted: 1, falsePositives: 1, charErrors: 4, wordErrors: 2, unresolvedAttempts: 0 },
  })
  expect(report.changes).toMatchObject([
    { key: key(1), before: 'exact', after: 'abstain' },
    { key: key(2), before: 'different', after: 'exact' },
    { key: key(3), before: 'clear', after: 'false-positive' },
    { key: key(4), before: 'unresolved', after: 'unresolved' },
  ])
  expect(report.before.bins[9]).toMatchObject({ attempts: 2, exact: 1 })
  expect(JSON.stringify(report)).not.toContain('private')
})

test('scores literal punctuation, code points and spaces, and tracks confidence-only changes', () => {
  const predictions = [prediction(1, 'A 🂡'), prediction(2, 'B', 0)]
  const report = compareReadings({
    tier: 'ai-assisted', references: [reference(1, 'A  🂡'), reference(2, 'B')],
    before: { digest: key(11), predictions },
    after: { digest: key(12), predictions: [predictions[0], prediction(2, 'B', 10)] },
  })
  expect(report.before).toMatchObject({ exact: 1, charErrors: 1, wordErrors: 0, unscoredConfidence: 1 })
  expect(report.characters).toBe(5)
  expect(report.before.bins[0]?.exact).toBe(1)
  expect(report.after.bins[1]?.exact).toBe(1)
  expect(report.changes).toEqual([{ key: key(2), before: 'exact', after: 'exact', textChanged: false, confidenceChanged: true }])
})

test('refuses missing, extra, invalid or duplicate cases instead of scoring an intersection', () => {
  const rows = packet.before.predictions
  for (const predictions of [
    rows.slice(1), [...rows, prediction(5, 'other')], [rows[0], ...rows.slice(0, 3)],
    [prediction(1, 'a', 101), ...rows.slice(1)], [prediction(1, ''), ...rows.slice(1)],
    [prediction(1, 'a'.repeat(257)), ...rows.slice(1)], [prediction(1, null, 1), ...rows.slice(1)],
  ]) {
    expect(() => compareReadings({ ...packet, before: { ...packet.before, predictions } })).toThrow()
  }
  for (const change of [
    { references: [] }, { tier: 'gold' }, { references: [...packet.references, reference(1, 'a')] },
    { references: [reference(1, ' '), ...packet.references.slice(1)] },
    { references: [{ ...packet.references[0], cluster: 'name' }, ...packet.references.slice(1)] },
    { references: [{ ...packet.references[0], tier: 'ai-assisted' }, ...packet.references.slice(1)] },
    { after: { ...packet.after, digest: 'private' } },
  ]) expect(() => compareReadings({ ...packet, ...change })).toThrow()
})

test('comparison CLI reads one local path and pins the packet bytes', () => {
  const root = mkdtempSync(join(tmpdir(), 'compare-'))
  const file = join(root, 'field readings.json')
  const data = JSON.stringify(packet)
  writeFileSync(file, data)
  try {
    const child = Bun.spawnSync(['./buddy', 'nsdap:quality:compare', '--file', file], { cwd: join(import.meta.dir, '..') })
    expect(child.exitCode).toBe(0)
    expect(JSON.parse(child.stdout.toString())).toEqual({
      packet: new Bun.CryptoHasher('sha256').update(data).digest('hex'),
      ...compareReadings(packet),
    })
  }
  finally {
    unlinkSync(file)
    rmdirSync(root)
  }
}, 15000)
