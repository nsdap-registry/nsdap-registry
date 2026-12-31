import { compareReadings } from './nsdap-quality-compare'

interface Position {
  page: number
  position: number
  cluster: string
  tier?: string
  name: string | null
  number: string | null
}

interface Prediction {
  text: string | null
  confidence: number | null
}

export interface BenchFrame {
  image: string
  reading: string
  names: { position: number, text: string | null }[]
  numbers: { position: number, digits: string }[]
  unresolvedNumbers?: number[]
}

function ensure(valid: unknown): asserts valid {
  if (!valid)
    throw new Error('Invalid private review cohort')
}

function hash(value: unknown) {
  return Bun.SHA256.hash(JSON.stringify(value), 'hex')
}

function select(values: (string | null)[]): Prediction {
  const value = values.length === 1 && values[0]?.trim() ? values[0]! : null
  return { text: value, confidence: null }
}

/** Pair by original page and physical position. Never select the hypothesis
 * closest to the label, or drop an empty or ambiguous result. */
export function reviewCohort(data: unknown) {
  const { sha256, tier, positions } = (data ?? {}) as { sha256: string, tier: string, positions: Position[] }
  const digest = /^[a-f0-9]{64}$/
  ensure(typeof sha256 === 'string' && digest.test(sha256) && Array.isArray(positions)
    && positions.length > 0 && positions.length <= 128)
  const seen = new Set<string>()
  const pages = new Set<number>()
  for (const row of positions) {
    ensure(row && Number.isSafeInteger(row.page) && row.page >= 1 && [1, 2].includes(row.position)
      && typeof row.cluster === 'string' && digest.test(row.cluster) && (row.tier === undefined || row.tier === tier))
    const id = row.page + '/' + row.position
    ensure(!seen.has(id))
    seen.add(id)
    pages.add(row.page)
  }
  const ordered = [...pages].sort((a, b) => a - b)
  ensure(ordered.length >= 2 && ordered.length <= 64)

  function evaluate(field: 'name' | 'number', runs?: [Map<number, BenchFrame>, Map<number, BenchFrame>], profile?: string) {
    const references = positions.map(({ page, position, cluster, [field]: expected }) =>
      ({ key: hash([sha256, page, position, field]), cluster, expected }))
    function run(prefetch: boolean) {
      const frames = runs?.[Number(prefetch)]
      const predictions = positions.map(({ page, position }, i) => {
        const frame = frames?.get(page)
        if (field === 'number' && frame?.unresolvedNumbers?.includes(position))
          return { key: references[i]!.key, ...select([]) }
        const values = field === 'name'
          ? frame?.names.filter(n => n.position === position).map(n => n.text)
          : frame?.numbers.filter(n => n.position === position).map(n => n.digits)
        return { key: references[i]!.key, ...select(values ?? []) }
      })
      const images = ordered.map(page => [page, frames?.get(page)?.image, frames?.get(page)?.reading])
      return { digest: hash([profile, field, prefetch, images]), predictions }
    }
    return compareReadings({ tier, references, before: run(false), after: run(true) })
  }

  // Validate all labels and the reference tier before starting a renderer.
  evaluate('name')
  evaluate('number')
  return {
    sha256,
    pages: ordered,
    compare(serial: Map<number, BenchFrame>, prefetched: Map<number, BenchFrame>, profile: string) {
      const runs: [Map<number, BenchFrame>, Map<number, BenchFrame>] = [serial, prefetched]
      ensure(digest.test(profile))
      for (const run of runs) {
        ensure(run.size === ordered.length)
        for (const page of ordered) {
          const frame = run.get(page)
          ensure(frame && digest.test(frame.image) && digest.test(frame.reading))
        }
      }
      const changed = ordered.filter((page) => {
        const left = serial.get(page)!
        const right = prefetched.get(page)!
        return left.image !== right.image || left.reading !== right.reading
      })
      const name = evaluate('name', runs, profile)
      const number = evaluate('number', runs, profile)
      return { equivalent: !changed.length && !name.changes.length && !number.changes.length, changed, name, number }
    },
  }
}
