interface Attempt {
  confidence: number | null
  exact: boolean
}

export interface CalibrationPair {
  cluster: string
  reference: 'positive' | 'negative' | 'unresolved'
  before: Attempt
  after: Attempt
}

type Side = 'before' | 'after'

function ratio(sum: number, count: number) {
  return count ? sum / count : null
}

// Interpret a field score divided by 100 as a proposed probability of an
// exact literal match. A blank or unknown label has no positive target.
function reliability(positives: CalibrationPair[], side: Side) {
  const bins = Array.from({ length: 10 }, (_, i) => ({ minimum: i * 10, scored: 0, exact: 0, total: 0 }))
  const clusters = new Set<string>()
  let squaredError = 0
  let scored = 0
  let exact = 0
  for (const pair of positives) {
    const { confidence, exact: match } = pair[side]
    if (confidence === null)
      continue
    clusters.add(pair.cluster)
    const bin = bins[Math.min(9, Math.floor(confidence / 10))]!
    bin.scored++
    bin.exact += Number(match)
    bin.total += confidence
    squaredError += (confidence / 100 - Number(match)) ** 2
    scored++
    exact += Number(match)
  }
  const error = bins.reduce((sum, bin) => sum + Math.abs(bin.total / 100 - bin.exact), 0)
  return {
    scored, exact, clusters: clusters.size, brier: ratio(squaredError, scored), ece: ratio(error, scored),
    bins: bins.map(({ minimum, scored, exact, total }) => ({
      minimum, scored, exact, mean: ratio(total / 100, scored), accuracy: ratio(exact, scored),
    })),
  }
}

// Keep abstentions and missing scores in the coverage denominator.
// Never treat a proposal on an unresolved reference as correct or false.
function selection(pairs: CalibrationPair[], side: Side, minimum: number, positives: number) {
  let accepted = 0
  let errors = 0
  let falsePositives = 0
  let unresolvedAttempts = 0
  const clusters = new Set<string>()
  for (const pair of pairs) {
    const { confidence, exact } = pair[side]
    if (confidence === null || confidence < minimum)
      continue
    if (pair.reference === 'negative')
      falsePositives++
    else if (pair.reference === 'unresolved')
      unresolvedAttempts++
    else {
      accepted++
      clusters.add(pair.cluster)
      if (!exact)
        errors++
    }
  }
  return {
    accepted, errors, clusters: clusters.size, risk: ratio(errors, accepted), coverage: ratio(accepted, positives),
    falsePositives, unresolvedAttempts,
  }
}

function common(positives: CalibrationPair[], minimum: number) {
  let accepted = 0
  let lostExact = 0
  let gainedExact = 0
  for (const { before, after } of positives) {
    if (before.confidence === null || before.confidence < minimum || after.confidence === null || after.confidence < minimum)
      continue
    accepted++
    if (before.exact && !after.exact)
      lostExact++
    if (!before.exact && after.exact)
      gainedExact++
  }
  return { accepted, lostExact, gainedExact }
}

export function calibrate(pairs: CalibrationPair[]) {
  const positives = pairs.filter(row => row.reference === 'positive')
  return {
    before: reliability(positives, 'before'),
    after: reliability(positives, 'after'),
    thresholds: [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 95, 99, 100].map(minimum => ({
      minimum,
      before: selection(pairs, 'before', minimum, positives.length),
      after: selection(pairs, 'after', minimum, positives.length),
      common: common(positives, minimum),
    })),
  }
}
