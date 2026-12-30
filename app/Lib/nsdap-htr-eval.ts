import { splitHtrTrainingPairs } from './nsdap-htr'
import { isPartialNameReference } from './nsdap-name-reference'

export { isPartialNameReference }

export interface GroundTruthPair {
  partition?: 'training' | 'evaluation'
  cropKey: string
  cropPath: string
  field: string
  transcription: string
  transcribedBy?: string | null
  transcribedAt?: string | null
}

export interface EvaluatedPrediction {
  cropKey: string
  expected: string
  predicted: string
  charErrors: number
  charLength: number
  exact: boolean
  caseInsensitiveExact: boolean
}

export interface HtrEvalSummary {
  total: number
  exactMatches: number
  exactMatchRate: number
  caseInsensitiveMatchRate: number
  cer: number
  wer: number
  worstMismatches: EvaluatedPrediction[]
}

/** Standard Levenshtein edit distance over character or token sequences. */
export function levenshtein(left: readonly string[], right: readonly string[]): number {
  const m = left.length
  const n = right.length
  if (m === 0) return n
  if (n === 0) return m

  let prev = Array.from({ length: n + 1 }, (_, j) => j)

  for (let i = 1; i <= m; i++) {
    const curr = Array.from({ length: n + 1 }, () => 0)
    curr[0] = i
    const leftItem = left[i - 1]
    for (let j = 1; j <= n; j++) {
      const cost = leftItem === right[j - 1] ? 0 : 1
      curr[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (curr[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + cost,
      )
    }
    prev = curr
  }

  return prev[n] ?? 0
}

function normalizeSpacing(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/g, ' ')
}

function nameTokens(text: string): string[] {
  return normalizeSpacing(text).split(/[,\s]+/).filter(Boolean)
}

/** Many older name labels contain a surname alone. Keep partial agreement
 * separate from exact lines, including when a crop also contains given names. */
export function evaluateNameReadings(pairs: Array<{ expected: string, predicted: string }>) {
  let singleTokenReferences = 0
  let firstTokenMatches = 0
  for (const pair of pairs) {
    const expected = nameTokens(pair.expected)
    if (expected.length === 1)
      singleTokenReferences++
    if (expected.length && expected[0] === nameTokens(pair.predicted)[0])
      firstTokenMatches++
  }
  return { total: pairs.length, singleTokenReferences, firstTokenMatches }
}

/** Avoid rounding a missed crop to perfect accuracy or a real error to zero. */
export function formatHtrRate(rate: number, digits: 1 | 2): string {
  const percent = (rate * 100).toFixed(digits)
  const unit = 10 ** -digits
  if (rate > 0 && Number(percent) === 0)
    return `<${unit}%`
  if (rate < 1 && Number(percent) === 100)
    return `>${100 - unit}% and <100%`
  return `${percent}%`
}

/** Compute Character Error Rate (CER), Word Error Rate (WER), and exact accuracy. */
export function evaluateTranscriptions(
  pairs: Array<{ cropKey: string, expected: string, predicted: string }>,
): HtrEvalSummary {
  if (pairs.length === 0) {
    return {
      total: 0,
      exactMatches: 0,
      exactMatchRate: 0,
      caseInsensitiveMatchRate: 0,
      cer: 0,
      wer: 0,
      worstMismatches: [],
    }
  }

  let exactMatches = 0
  let ciMatches = 0
  let totalCharErrors = 0
  let totalCharLength = 0
  let totalWordErrors = 0
  let totalWordLength = 0
  const results: EvaluatedPrediction[] = []

  for (const pair of pairs) {
    const expected = normalizeSpacing(pair.expected)
    const predicted = normalizeSpacing(pair.predicted)
    const expChars = [...expected]
    const predChars = [...predicted]
    const expWords = expected ? expected.split(' ') : []
    const predWords = predicted ? predicted.split(' ') : []

    const charErrors = levenshtein(expChars, predChars)
    const wordErrors = levenshtein(expWords, predWords)
    const exact = expected === predicted
    const caseInsensitiveExact = expected.toLowerCase() === predicted.toLowerCase()

    if (exact) exactMatches++
    if (caseInsensitiveExact) ciMatches++
    totalCharErrors += charErrors
    totalCharLength += Math.max(expChars.length, 1)
    totalWordErrors += wordErrors
    totalWordLength += Math.max(expWords.length, 1)

    results.push({
      cropKey: pair.cropKey,
      expected,
      predicted,
      charErrors,
      charLength: Math.max(expChars.length, 1),
      exact,
      caseInsensitiveExact,
    })
  }

  const worstMismatches = results
    .filter(item => !item.exact)
    .sort((a, b) => (b.charErrors / b.charLength) - (a.charErrors / a.charLength))
    .slice(0, 15)

  return {
    total: pairs.length,
    exactMatches,
    exactMatchRate: exactMatches / pairs.length,
    caseInsensitiveMatchRate: ciMatches / pairs.length,
    cer: totalCharErrors / totalCharLength,
    wer: totalWordErrors / totalWordLength,
    worstMismatches,
  }
}

/**
 * Partition family ground truth deterministically and select diverse few-shot
 * exemplars strictly from the training side so evaluation metrics stay honest.
 */
export function partitionAndSelectExemplars(
  pairs: GroundTruthPair[],
  options: { validationPercent?: number, fewShotCount?: number } = {},
): { training: GroundTruthPair[], evaluation: GroundTruthPair[], exemplars: GroundTruthPair[] } {
  const validationPercent = options.validationPercent ?? 15
  const fewShotCount = Math.max(0, Math.min(options.fewShotCount ?? 8, 24))
  let training: GroundTruthPair[]
  let evaluation: GroundTruthPair[]
  if (pairs.some(pair => pair.partition)) {
    if (pairs.some(pair => !pair.partition))
      throw new Error('Missing source partition for a ground truth pair')
    training = pairs.filter(pair => pair.partition === 'training')
    evaluation = pairs.filter(pair => pair.partition === 'evaluation')
  }
  else {
    // Standalone datasets without registry metadata use the filename split.
    const byKey = new Map(pairs.map(p => [p.cropKey, p]))
    const split = splitHtrTrainingPairs(pairs.map(p => p.cropKey), validationPercent)
    training = split ? split.training.map(k => byKey.get(k)!) : [...pairs]
    evaluation = split ? split.evaluation.map(k => byKey.get(k)!) : []
  }

  // Pick evenly spaced exemplars sorted by text length so the VLM sees short,
  // medium, umlaut/ß, and multi-token readings from the family's own labels.
  const sorted = training
    .filter(pair => !isPartialNameReference(pair.field, pair.transcription))
    .sort((a, b) => a.transcription.length - b.transcription.length)
  const exemplars: GroundTruthPair[] = []
  if (fewShotCount > 0 && sorted.length > 0) {
    const step = sorted.length / Math.min(fewShotCount, sorted.length)
    for (let i = 0; i < Math.min(fewShotCount, sorted.length); i++) {
      const candidate = sorted[Math.floor(i * step)]
      if (candidate)
        exemplars.push(candidate)
    }
  }

  return { training, evaluation, exemplars }
}

export interface GroundTruthJsonlRow {
  crop_key: string
  field: string
  transcription: string
  status: string
  transcribed_by?: string | null
  transcribed_at?: string | null
}

export function serializeGroundTruthJsonl(rows: GroundTruthJsonlRow[]): string {
  return `${rows.map(row => JSON.stringify(row)).join('\n')}\n`
}

export function parseGroundTruthJsonl(content: string): GroundTruthJsonlRow[] {
  const out: GroundTruthJsonlRow[] = []
  for (const [index, rawLine] of content.split(/\r?\n/).entries()) {
    const line = rawLine.trim()
    if (!line)
      continue
    const parsed = JSON.parse(line) as Partial<GroundTruthJsonlRow>
    if (typeof parsed?.crop_key !== 'string' || !/^(?:crops\/)?[\w.-]+\.png$/i.test(parsed.crop_key)
      || typeof parsed.field !== 'string' || !/^[\w-]+$/.test(parsed.field)
      || typeof parsed.transcription !== 'string' || !parsed.transcription.trim()
      || parsed.transcription.length > 500 || /[\r\n]/.test(parsed.transcription)
      || (parsed.status !== undefined && parsed.status !== 'done')
      || (parsed.transcribed_by != null && typeof parsed.transcribed_by !== 'string')
      || (parsed.transcribed_at != null && (typeof parsed.transcribed_at !== 'string' || !Number.isFinite(Date.parse(parsed.transcribed_at)))))
      throw new Error(`Invalid ground truth on line ${index + 1}`)
    out.push({
      crop_key: parsed.crop_key,
      field: parsed.field,
      transcription: parsed.transcription.trim().normalize('NFC'),
      status: 'done',
      transcribed_by: parsed.transcribed_by ?? null,
      transcribed_at: parsed.transcribed_at ?? null,
    })
  }
  return out
}
