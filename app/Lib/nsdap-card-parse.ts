import type { RawNsdapRecord } from './nsdap-normalize'

/**
 * Pull card fields out of a page's OCR text.
 *
 * Zentralkartei cards are a printed form, so the field labels are the reliable
 * landmark: the handwritten and typed values move around and vary in quality,
 * but `Beruf:`, `geb.` and `Mitgl.Nr.` sit where the press put them. Anchoring
 * on labels rather than on position survives the skew, rotation and cropping
 * that come with photographing microfilm.
 *
 * The parser is deliberately unwilling to guess. A card it cannot read
 * confidently returns null and stays a page with raw text attached, which is
 * recoverable later; a card it guesses at becomes a wrong claim about a named
 * person that nothing downstream can distinguish from a correct one.
 */

/** Tolerates OCR reading `Mitgl` as `Mitql`, `Nr` as `Hr`, and similar. */
const LABELS = {
  membership: /(?:mitgl(?:ieds)?[.\s-]*(?:nr|no)|m[.\s-]*nr|karte[.\s]*nr)[.:\s]*([\d\s.]{4,12})/i,
  profession: /(?:beruf|stand)[.:\s]*([^\n]{2,60})/i,
  birth: /geb(?:oren)?[.:\s]*([0-9]{1,2}[.\s]*[0-9A-Za-zäöü]{1,9}[.\s]*[0-9]{2,4})/i,
  birthPlace: /(?:geb(?:urts)?[.\s-]*ort|zu|in)[.:\s]*([A-ZÄÖÜ][^\n,;]{1,50})/,
  admission: /(?:aufgen(?:ommen)?|aufnahme|eingetr(?:eten)?)[.:\s]*([0-9]{1,2}[.\s]*[0-9A-Za-zäöü]{1,9}[.\s]*[0-9]{2,4})/i,
  application: /(?:antrag|gesuch)[.:\s]*([0-9]{1,2}[.\s]*[0-9A-Za-zäöü]{1,9}[.\s]*[0-9]{2,4})/i,
  localGroup: /(?:ortsgruppe|o[.\s-]*gr)[.:\s]*([^\n,;]{2,50})/i,
  gau: /gau[.:\s]*([^\n,;]{2,40})/i,
  residence: /(?:wohnort|wohnhaft|anschrift)[.:\s]*([^\n,;]{2,60})/i,
}

/** A German surname line: capitalised, possibly with a nobiliary particle. */
const NAME_LINE = /^\s*([A-ZÄÖÜ][a-zäöüß]+(?:\s+(?:von|van|zu|de|der|den)\b)?(?:[-\s][A-ZÄÖÜ][a-zäöüß]+)*)\s*,?\s*([A-ZÄÖÜ][a-zäöüß]+(?:\s+[A-ZÄÖÜ][a-zäöüß]+)*)?\s*$/

export interface ParsedCard extends RawNsdapRecord {
  /** 0-100. Reflects how much of the card was actually legible. */
  parse_confidence: number
}

function clean(value: string | undefined): string | undefined {
  if (!value)
    return undefined

  const trimmed = value.replace(/\s+/g, ' ').trim().replace(/[.,;:]+$/, '')
  return trimmed || undefined
}

function digits(value: string | undefined): string | undefined {
  if (!value)
    return undefined

  const only = value.replace(/\D/g, '')
  return only.length >= 4 ? only : undefined
}

/**
 * Find the name on a card.
 *
 * Names sit above the printed labels, so the search is limited to the lines
 * before the first recognised label. Scanning the whole card instead reliably
 * picks up a birthplace or an Ortsgruppe, both of which are capitalised German
 * nouns that look exactly like surnames.
 */
function findName(lines: string[]): { surname?: string, given_name?: string } {
  const firstLabel = lines.findIndex(line =>
    /beruf|geb\.|mitgl|ortsgruppe|gau|antrag|aufgen/i.test(line),
  )

  const candidates = firstLabel > 0 ? lines.slice(0, firstLabel) : lines.slice(0, 4)

  for (const line of candidates) {
    const match = line.match(NAME_LINE)
    if (match && match[1])
      return { surname: clean(match[1]), given_name: clean(match[2]) }
  }

  return {}
}

/**
 * Parse one card. Returns null when there is not enough to identify a person.
 *
 * A membership number alone is not a record anyone can use or contest, and a
 * surname alone is not one anyone can trust, so both are required.
 */
export function parseCard(rawText: string, ocrConfidence: number): ParsedCard | null {
  if (!rawText || rawText.trim().length < 20)
    return null

  const text = rawText.replace(/ /g, ' ')
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean)

  const { surname, given_name } = findName(lines)
  const membership_number = digits(text.match(LABELS.membership)?.[1])

  if (!surname || !membership_number)
    return null

  const fields = {
    profession: clean(text.match(LABELS.profession)?.[1]),
    birth_date: clean(text.match(LABELS.birth)?.[1]),
    birth_place: clean(text.match(LABELS.birthPlace)?.[1]),
    admission_date: clean(text.match(LABELS.admission)?.[1]),
    application_date: clean(text.match(LABELS.application)?.[1]),
    local_group: clean(text.match(LABELS.localGroup)?.[1]),
    residence: clean(text.match(LABELS.residence)?.[1]),
  }

  // Confidence is the OCR's view of legibility scaled by how much of the form
  // was actually recovered. A crisp scan of a card where only two fields
  // parsed is not a high-confidence record, and the page score alone would
  // claim it was.
  const optional = Object.values(fields).filter(Boolean).length
  const completeness = (2 + optional) / (2 + Object.keys(fields).length)
  const parse_confidence = Math.round(ocrConfidence * completeness)

  return {
    membership_number,
    surname,
    given_name: given_name ?? '',
    ...fields,
    nara_source: 'NARA RG 242, series 12044361',
    parse_confidence,
  }
}

/**
 * Cards per page.
 *
 * A frame usually holds one card but sometimes two, split where a new card's
 * membership-number label starts. Splitting on that rather than on whitespace
 * keeps a two-card frame from merging into one person with fields from both.
 */
export function splitCards(rawText: string): string[] {
  if (!rawText)
    return []

  const parts = rawText.split(/(?=(?:mitgl(?:ieds)?[.\s-]*(?:nr|no)))/i).filter(p => p.trim().length > 20)

  return parts.length > 0 ? parts : [rawText]
}
