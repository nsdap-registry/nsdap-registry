const fields = ['key', 'source', 'roll', 'crop'] as const
type Reason = typeof fields[number] | 'family'

function record(value: unknown, allowed: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(k => !allowed.includes(k)))
    throw new Error('Unexpected overlap manifest structure')
  return value as Record<string, unknown>
}

function digest(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))
    throw new Error('Expected lowercase SHA-256 digests')
  return value
}

function identifiers(input: unknown) {
  const row = record(input, [...fields, 'families'])
  if (!Array.isArray(row.families) || row.families.length > 16)
    throw new Error('Supply up to 16 related family digests per example')
  const ids: [Reason, string][] = fields.map(field => [field, digest(row[field])])
  for (const family of row.families)
    ids.push(['family', digest(family)])
  return ids
}

/** Matching evidence is a reason to withhold a candidate. It never proves identity. */
export function auditOverlap(input: unknown) {
  const { exposed, candidates } = record(input, ['exposed', 'candidates'])
  if (!Array.isArray(exposed) || !Array.isArray(candidates) || !exposed.length || !candidates.length
    || exposed.length + candidates.length > 8000)
    throw new Error('Expected two nonempty cohorts with at most 8000 examples altogether')

  const seen = new Set<string>()
  for (const example of exposed) {
    for (const [kind, id] of identifiers(example))
      seen.add(kind + '/' + id)
  }
  const keys = new Set<string>()
  const groups = new Map<string, number[]>()
  const queue: number[] = []
  const matches = candidates.map((example, index) => {
    const reasons = new Set<Reason | 'linked'>()
    const tokens: string[] = []
    for (const [kind, id] of identifiers(example)) {
      if (kind === 'key') {
        if (keys.has(id))
          throw new Error('Duplicate candidate key')
        keys.add(id)
      }
      const token = kind + '/' + id
      if (seen.has(token))
        reasons.add(kind)
      const group = groups.get(token)
      if (group)
        group.push(index)
      else
        groups.set(token, [index])
      tokens.push(token)
    }
    if (reasons.size)
      queue.push(index)
    return { reasons, tokens }
  })

  // A revised crop can connect two otherwise disjoint rolls. Walk each
  // group once, even when many candidates share the same source.
  const direct = queue.length
  for (let i = 0; i < queue.length; i++) {
    for (const token of matches[queue[i]!]!.tokens) {
      for (const index of groups.get(token) ?? []) {
        const row = matches[index]!
        if (!row.reasons.size) {
          row.reasons.add('linked')
          queue.push(index)
        }
      }
      groups.delete(token)
    }
  }

  return {
    version: 1, exposed: exposed.length, candidates: candidates.length,
    direct, linked: queue.length - direct, unlinked: candidates.length - queue.length,
    overlaps: matches.flatMap(({ reasons }, index) => reasons.size ? [{ index, reasons: [...reasons] }] : []),
  }
}
