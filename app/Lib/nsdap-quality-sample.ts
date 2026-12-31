type Status = 'eligible' | 'exposed' | 'reserved' | 'unknown'

interface Cluster {
  key: string
  stratum: number
  pages: number
  status: Status
}

function object(value: unknown, fields: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !fields.includes(key)))
    throw new Error('Unexpected sample manifest structure')
  return value as Record<string, unknown>
}

function digest(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))
    throw new Error('Expected a lowercase 64-character hexadecimal seed or cluster key')
  return value
}

function count(value: unknown, max: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max)
    throw new Error(`Expected an integer from 1 to ${max}`)
  return value
}

// Floyd's sampling algorithm uses memory proportional to the draw, even
// for long rolls. Reject the incomplete final interval before taking %.
function ordinals(seed: string, { key, pages }: Cluster, limit: number) {
  const chosen = new Set<number>()
  let counter = 0
  for (let size = Math.max(1, pages - limit + 1); size <= pages; size++) {
    const end = Math.floor(2 ** 32 / size) * size
    let value: number
    do {
      const hash = Bun.SHA256.hash(`qa-page-v1/${seed}/${key}/${counter++}`, 'hex')
      value = Number.parseInt(hash.slice(0, 8), 16)
    } while (value >= end)
    const page = value % size + 1
    chosen.add(chosen.has(page) ? size : page)
  }
  return [...chosen].sort((a, b) => a - b)
}

function draw(clusters: Cluster[], seed: string, perArm: number, perCluster: number) {
  const excluded = { exposed: 0, reserved: 0, unknown: 0 }
  const eligible = []
  let pages = 0
  let eligiblePages = 0
  for (const cluster of clusters) {
    pages += cluster.pages
    if (cluster.status !== 'eligible') {
      excluded[cluster.status]++
      continue
    }
    const rank = Bun.SHA256.hash(`qa-cluster-v1/${seed}/${cluster.key}`, 'hex')
    eligible.push({ cluster, rank })
    eligiblePages += cluster.pages
  }
  if (eligible.length < 2 * perArm)
    throw new Error('Insufficient eligible clusters in a stratum for two disjoint arms')
  eligible.sort((a, b) => a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0)
  const draws = eligible.slice(0, 2 * perArm).map(({ cluster }, i) => ({
    arm: i < perArm ? 'release' as const : 'holdout' as const,
    key: cluster.key,
    pages: cluster.pages,
    ordinals: ordinals(seed, cluster, perCluster),
  }))
  return { total: clusters.length, pages, eligible: eligible.length, eligiblePages, excluded, draws }
}

/** Plan candidate samples from pre-grouped sources. No images or answers are needed. */
export function sampleClusters(input: unknown) {
  const plan = object(input, ['seed', 'perArm', 'perCluster', 'clusters'])
  const seed = digest(plan.seed)
  const perArm = count(plan.perArm, 500)
  const perCluster = count(plan.perCluster, 100)
  if (!Array.isArray(plan.clusters) || !plan.clusters.length || plan.clusters.length > 10000)
    throw new Error('Provide 1 to 10000 source clusters')

  const strata = new Map<number, Cluster[]>()
  const keys = new Set<string>()
  for (const entry of plan.clusters) {
    const row = object(entry, ['key', 'stratum', 'pages', 'status'])
    const key = digest(row.key)
    if (keys.has(key))
      throw new Error('Duplicate cluster key')
    keys.add(key)
    const stratum = count(row.stratum, 100)
    const pages = count(row.pages, 10000000)
    const status = row.status
    if (status !== 'eligible' && status !== 'exposed' && status !== 'reserved' && status !== 'unknown')
      throw new Error('Expected an explicit cluster status')
    const group = strata.get(stratum) ?? []
    group.push({ key, stratum, pages, status })
    strata.set(stratum, group)
  }
  if (2 * perArm * perCluster * strata.size > 10000)
    throw new Error('Plan at most 10000 page draws across both arms')
  return {
    version: 1, perArm, perCluster,
    strata: [...strata.keys()].sort((a, b) => a - b).map(stratum => ({
      stratum, ...draw(strata.get(stratum)!, seed, perArm, perCluster),
    })),
  }
}
