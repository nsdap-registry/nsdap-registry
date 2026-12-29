import type { NormalizedNsdapMember } from './nsdap-normalize'
import { parseCard, splitCards } from './nsdap-card-parse'
import { cardEventFields, normalizeNsdapRecord } from './nsdap-normalize'

const keys = ['surname', 'given_name', 'birth_date', 'birth_place', 'admission_date', 'application_date', 'profession', 'residence', 'local_group', 'remarks', ...cardEventFields] as const
type Key = typeof keys[number]
interface Counts {
  reference: number
  exact: number
  different: number
  missing: number
}

interface Frame {
  references: NormalizedNsdapMember[]
  candidates: NormalizedNsdapMember[]
}

// Matching is local to a frame. A crop, name or date on its own cannot tell
// two cards apart. Never pick the best of multiple predictions for a number.
export function evaluateCardParser(input: Iterable<Frame>) {
  const fields = {} as Record<Key, Counts>
  for (const key of keys)
    fields[key] = { reference: 0, exact: 0, different: 0, missing: 0 }

  const report = { frames: 0, cards: 0, candidates: 0, unmatched: 0, numbers: 0, identities: 0, ambiguous: 0, missing: 0, fields }
  for (const { references, candidates } of input) {
    report.frames++
    report.cards += references.length
    report.candidates += candidates.length
    report.unmatched += candidates.filter(c => !references.some(r => r.membership_number === c.membership_number)).length
    for (const ref of references) {
      const matches = candidates.filter(c => c.membership_number === ref.membership_number)
      const candidate = matches.length === 1 ? matches[0] : undefined
      if (candidate) {
        report.numbers++
        if (candidate.surname === ref.surname && candidate.given_name === ref.given_name)
          report.identities++
      }
      else if (matches.length)
        report.ambiguous++
      else
        report.missing++

      for (const key of keys) {
        if (!ref[key])
          continue
        const counts = fields[key]
        counts.reference++
        if (!candidate?.[key])
          counts.missing++
        else if (candidate[key] === ref[key])
          counts.exact++
        else
          counts.different++
      }
    }
  }
  return report
}

export interface OcrFrame {
  id: number
  raw_text: string | null
  ocr_confidence: number | null
  collection: string | null
  roll_label: string | null
}

export function* compareRawFrames(pages: Iterable<OcrFrame>, byPage: Map<number, NormalizedNsdapMember[]>, minimum: number): Generator<Frame> {
  for (const page of pages) {
    const references = byPage.get(page.id)
    if (!references)
      throw new Error('Missing card references for page ' + page.id)
    const candidates: NormalizedNsdapMember[] = []
    const profile = page.collection === 'MFKL' || page.collection === 'MFOK' ? page.collection : undefined
    const initial = page.roll_label?.trim().match(/^[A-ZÄÖÜ]/i)?.[0]?.toUpperCase()
    for (const text of splitCards(page.raw_text ?? '')) {
      const card = parseCard(text, page.ocr_confidence ?? 0, profile, initial)
      if (card && card.parse_confidence >= minimum) {
        try {
          candidates.push(normalizeNsdapRecord(card))
        }
        catch {
          // The index also rejects candidates that cannot be normalized.
          continue
        }
      }
    }
    yield { references, candidates }
  }
}
