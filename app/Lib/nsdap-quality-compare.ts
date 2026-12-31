import { levenshtein } from './nsdap-htr-eval'
import { calibrate, type CalibrationPair } from './nsdap-quality-calibration'

interface Prediction {
  text: string | null
  confidence: number | null
}

const tiers = ['human-adjudicated', 'archival-corroborated', 'ai-assisted', 'synthetic']
const limit = 500

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected a comparison object')
  return value as Record<string, unknown>
}

function digest(value: unknown) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))
    throw new Error('Use lowercase SHA-256 digests for run manifests, clusters and sample keys')
  return value
}

function literal(value: unknown): string | null {
  if (value === null)
    return null
  if (typeof value !== 'string' || !value.trim() || [...value].length > 256)
    throw new Error('Expected a nonblank field of up to 256 code points or null')
  return value
}

function run(input: unknown, size: number) {
  const data = object(input)
  if (!Array.isArray(data.predictions) || data.predictions.length !== size)
    throw new Error('Supply one prediction per reference, including abstentions')

  const readings = new Map<string, Prediction>()
  for (const row of data.predictions) {
    const record = object(row)
    const key = digest(record.key)
    const text = literal(record.text)
    const confidence = record.confidence
    if (readings.has(key))
      throw new Error('Duplicate prediction')
    if (confidence !== null && (text === null || typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 100))
      throw new Error('Expected confidence from 0 to 100 or null, with null for abstentions')
    readings.set(key, { text, confidence })
  }
  return {
    readings,
    totals: {
      digest: digest(data.digest), attempted: 0, exact: 0, charErrors: 0, wordErrors: 0,
      falsePositives: 0, unresolvedAttempts: 0, unscoredConfidence: 0,
      bins: Array.from({ length: 10 }, (_, i) => ({ minimum: 10 * i, attempts: 0, exact: 0 })),
    },
  }
}

function words(text: string) {
  return text.trim().split(/\s+/)
}

function score(expected: string | null, { text, confidence }: Prediction, totals: ReturnType<typeof run>['totals']) {
  if (expected === null) {
    if (text !== null)
      totals.unresolvedAttempts++
    return 'unresolved'
  }
  if (expected === '') {
    if (text === null)
      return 'clear'
    totals.falsePositives++
    return 'false-positive'
  }

  // Count all deletions when an engine abstains. Score literal spacing
  // at character level, with whitespace only separating word tokens.
  totals.charErrors += levenshtein([...expected], [...(text ?? '')])
  totals.wordErrors += levenshtein(words(expected), text === null ? [] : words(text))
  if (text === null)
    return 'abstain'
  totals.attempted++
  const exact = Number(text === expected)
  totals.exact += exact
  if (confidence === null) {
    totals.unscoredConfidence++
  }
  else {
    const bin = totals.bins[Math.min(9, Math.floor(confidence / 10))]!
    bin.attempts++
    bin.exact += exact
  }
  return exact ? 'exact' : 'different'
}

/** Compare a single reference cohort. Keep literals and identities out of the report. */
export function compareReadings(input: unknown, options: { calibration?: boolean } = {}) {
  const { tier, references, before, after } = object(input)
  if (typeof tier !== 'string' || !tiers.includes(tier))
    throw new Error('Declare one supported reference tier per comparison')
  if (!Array.isArray(references) || !references.length || references.length > limit)
    throw new Error('Expected 1 to 500 references')

  const baseline = run(before, references.length)
  const candidate = run(after, references.length)
  const clusters = new Set<string>()
  const seen = new Set<string>()
  const changes = []
  const pairs: CalibrationPair[] = []
  const counts = { positive: 0, negative: 0, unresolved: 0, characters: 0, words: 0 }
  for (const row of references) {
    const record = object(row)
    const key = digest(record.key)
    if (record.tier !== undefined && record.tier !== tier)
      throw new Error('Do not mix reference tiers')
    const left = baseline.readings.get(key)
    const right = candidate.readings.get(key)
    if (seen.has(key) || !left || !right)
      throw new Error('Reference keys must be unique and match both runs exactly')
    seen.add(key)
    const cluster = digest(record.cluster)
    clusters.add(cluster)
    const expected = record.expected === '' ? '' : literal(record.expected)
    if (expected === null)
      counts.unresolved++
    else if (expected === '')
      counts.negative++
    else {
      counts.positive++
      counts.characters += [...expected].length
      counts.words += words(expected).length
    }
    const a = score(expected, left, baseline.totals)
    const b = score(expected, right, candidate.totals)
    if (options.calibration) {
      pairs.push({
        cluster,
        reference: expected === null ? 'unresolved' : expected === '' ? 'negative' : 'positive',
        before: { confidence: left.confidence, exact: a === 'exact' },
        after: { confidence: right.confidence, exact: b === 'exact' },
      })
    }
    const textChanged = left.text !== right.text
    const confidenceChanged = left.confidence !== right.confidence
    if (textChanged || confidenceChanged)
      changes.push({ key, before: a, after: b, textChanged, confidenceChanged })
  }
  return {
    version: 1, tier, clusters: clusters.size, ...counts,
    before: baseline.totals, after: candidate.totals, changes,
    ...(options.calibration ? { calibration: calibrate(pairs) } : {}),
  }
}
