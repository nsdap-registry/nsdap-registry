import { expect, test } from 'bun:test'
import { sampleClusters } from '../app/Lib/nsdap-quality-sample'

function cluster(id: number, stratum = 1, pages = 20, status = 'eligible') {
  return { key: Bun.SHA256.hash(String(id), 'hex'), stratum, pages, status }
}

const plan = {
  seed: 'f'.repeat(64), perArm: 2, perCluster: 3,
  clusters: [
    cluster(1), cluster(2), cluster(3), cluster(4), cluster(5, 1, 10, 'exposed'),
    cluster(6, 2, 1), cluster(7, 2), cluster(8, 2), cluster(9, 2),
    cluster(10, 2, 5, 'reserved'), cluster(11, 2, 10, 'unknown'),
  ],
}

// Selection integrity depends on the manifest. These tests cannot establish that all links were supplied.
test('draws separate whole clusters for each arm and accounts for withheld and short sources', () => {
  const result = sampleClusters(plan)
  expect(result.strata).toMatchObject([
    { stratum: 1, total: 5, pages: 90, eligible: 4, eligiblePages: 80, excluded: { exposed: 1, reserved: 0, unknown: 0 } },
    { stratum: 2, total: 6, pages: 76, eligible: 4, eligiblePages: 61, excluded: { exposed: 0, reserved: 1, unknown: 1 } },
  ])
  const rows = result.strata.flatMap(s => s.draws)
  expect(new Set(rows.map(r => r.key)).size).toBe(8)
  for (const { draws, stratum } of result.strata) {
    expect(draws.map(d => d.arm)).toEqual(['release', 'release', 'holdout', 'holdout'])
    for (const row of draws) {
      const source = plan.clusters.find(c => c.key === row.key)!
      expect(source).toMatchObject({ stratum, status: 'eligible', pages: row.pages })
      expect(row.ordinals.length).toBe(Math.min(source.pages, plan.perCluster))
      expect(new Set(row.ordinals).size).toBe(row.ordinals.length)
      expect(row.ordinals.every(n => n >= 1 && n <= source.pages)).toBe(true)
    }
  }
  expect(JSON.stringify(result)).not.toContain(plan.seed)
})

test('replays independently of input order and retains all excluded sources in the denominators', () => {
  const result = sampleClusters(plan)
  expect(sampleClusters({ ...plan, clusters: [...plan.clusters].reverse() })).toEqual(result)
  expect(sampleClusters({ ...plan, seed: '1'.repeat(64) })).not.toEqual(result)
  const extra = sampleClusters({ ...plan, clusters: [...plan.clusters, cluster(12, 1, 77, 'exposed')] })
  expect(extra.strata.map(s => s.draws)).toEqual(result.strata.map(s => s.draws))
  expect(extra.strata[0]).toMatchObject({ total: 6, pages: 167, excluded: { exposed: 2 } })
})

test('rejects incomplete or ambiguous designs before issuing any sample', () => {
  for (const bad of [null, {}, [], { ...plan, clusters: [] }, { ...plan, seed: 'a' },
    { ...plan, perArm: 3 }, { ...plan, perArm: 0 }, { ...plan, perCluster: 1.5 },
    { ...plan, clusters: [...plan.clusters, cluster(1, 2)] },
    { ...plan, clusters: [...plan.clusters, cluster(13, 3, 4, 'reserved')] },
    { ...plan, clusters: Array.from(Array(10001).keys(), i => cluster(i)) },
    { ...plan, perArm: 50, perCluster: 60 }, { ...plan, text: 'private' }])
    expect(() => sampleClusters(bad)).toThrow()
  for (const invalid of [{ key: 'bad' }, { pages: 0 }, { pages: 10000001 }, { stratum: null },
    { status: undefined }, { status: 'unknown-reason' }, { answer: 'private' }])
    expect(() => sampleClusters({ ...plan, clusters: [...plan.clusters, { ...cluster(12), ...invalid }] })).toThrow()
})

test('can exhaust a short source and draw bounded ordinals from a large one', () => {
  const [group] = sampleClusters({
    ...plan,
    perArm: 1,
    perCluster: 100,
    clusters: [cluster(1, 1, 100), cluster(2, 1, 10000000)],
  }).strata
  const [short, long] = group!.draws.sort((a, b) => a.pages - b.pages)
  expect(short?.ordinals).toEqual(Array.from(Array(100).keys(), i => i + 1))
  expect(long?.ordinals).toHaveLength(100)
  expect(long?.ordinals.every((n, i, all) => n > (all[i - 1] ?? 0) && n <= 10000000)).toBe(true)
})

test('replays the version one draw across runtimes', () => {
  const result = sampleClusters(plan)
  expect(result.version).toBe(1)
  expect(result.strata[0]?.draws).toEqual([
    { arm: 'release', key: cluster(1).key, pages: 20, ordinals: [2, 8, 13] },
    { arm: 'release', key: cluster(3).key, pages: 20, ordinals: [3, 14, 17] },
    { arm: 'holdout', key: cluster(2).key, pages: 20, ordinals: [4, 7, 20] },
    { arm: 'holdout', key: cluster(4).key, pages: 20, ordinals: [1, 7, 17] },
  ])
})
