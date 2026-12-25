import type { RawNsdapRecord } from './nsdap-normalize'
import { cleanHtrNameReading } from './nsdap-htr'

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

/**
 * Field labels, per collection.
 *
 * The two registries are different forms and share almost no label text, which
 * a single pattern set cannot cover:
 *
 * - Zentralkartei (MFKL): `Name:`, `Beruf:`, `Geb.-Datum:`, `Geb.-Ort:`,
 *   `Nr.:`, `Aufn.:`, `Aufnahme beantragt am:`. Values are typewritten and the
 *   labels are Fraktur. Note the membership label is a bare `Nr.:` — the
 *   `Mitgl.Nr.` pattern written for the other form never matches it.
 * - Ortsgruppenkartei (MFOK): `Mitglieds Nr.`, `Vor- und Zuname`, `Geboren`,
 *   `Ort`, `Eingetreten`, `Ausgetreten`. Values are handwritten, so in
 *   practice these rarely clear the confidence threshold.
 *
 * Both are anchored on labels rather than position, since photographing
 * microfilm introduces skew and cropping that move every value but not the
 * form. Patterns are deliberately loose about punctuation and stray
 * characters: OCR reads `Name:` as `Mome:` and `Geb.-Datum:` as `Beb.Datumi`
 * often enough that exact matching would find nothing.
 */
export type CardProfile = 'MFKL' | 'MFOK'

interface LabelSet {
  membership: RegExp
  name?: RegExp
  profession: RegExp
  birth: RegExp
  birthPlace: RegExp
  admission: RegExp
  application: RegExp
  localGroup: RegExp
  residence: RegExp
}

const PROFILES: Record<CardProfile, LabelSet> = {
  MFKL: {
    // `Nr.` with an optional `Mitgl.-` prefix, followed by 5-8 digits.
    //
    // The bare form was the whole pattern, on the assumption that MFKL prints
    // `Nr.:` and only MFOK prints a `Mitgl` prefix. Sampled across rolls, MFKL
    // frames overwhelmingly print `Mitgl.-Nr.` — 18 of the extracted MFKL pages
    // carry it — and the old pattern matched none of them, because the `Nr` is
    // preceded by a hyphen rather than whitespace.
    //
    // `[rnu]` covers tesseract reading `Nr` as `Ur` on this film stock, which
    // the same sample shows twice (`Mitgl.-Ur. - 1334192`). Trailing
    // punctuation is loose: `Nr.`, `Nr..`, `Nr.:` and `Nr:` all occur.
    membership: /(?:^|\n|\s|-)(?:mitgl[a-zä]*\s*[.\-\s]*)?[NU][rnu]\s*[.:\s-]{0,3}\s*([0-9][0-9\s.]{4,10})/im,
    // Not anchored to a line start, and the colon is optional: merging two
    // OCR passes puts the label mid-line and often drops its punctuation
    // (`... Gratwein..7 Name Kalander. Rudolf. SA 8 Wohnung`). Capped at two
    // capitalised tokens so the surrounding form text is not swallowed as a
    // given name.
    name: /[MN][ao]me\s*[.:]{0,2}\s*([A-ZÄÖÜ][A-Za-zÄÖÜäöüß.-]{1,30}(?:\s+[A-ZÄÖÜ][A-Za-zÄÖÜäöüß.-]{1,30})?)/,
    profession: /Beruf\s*[.:]{0,2}\s*([^\n]{2,40})/i,
    birth: /[GB]eb\s*[.\-,]{0,3}\s*Datum\s*[.:i]{0,2}\s*([0-9]{1,2}\s*[.,]\s*[0-9]{1,2}\s*[.,]\s*[0-9]{2,4})/i,
    birthPlace: /[GB]eb\s*[.\-,]{0,3}\s*[O0D]rt\s*[.:]{0,2}\s*([A-ZÄÖÜ][^\n,;]{1,40})/,
    // `Aufn.:` is the admission date. `Aufnahme beantragt am:` is the
    // application, and matching `aufnahme` first would swap the two.
    admission: /Aufn\s*[.:]{1,2}\s*([0-9]{1,2}\s*[.,]?\s*[A-Za-zÄÖÜäöü]{0,4}\s*[.,]?\s*[0-9]{1,4}\s*[0-9]{0,4})/,
    application: /beantragt\s*am\s*[.:]{0,2}\s*([0-9]{1,2}\s*[.,]\s*[0-9]{1,2}\s*[.,]\s*[0-9]{2,4})/i,
    localGroup: /Ort?sgr\s*[.:]{0,2}\s*([^\n,;]{2,40})/i,
    residence: /Wohnung\s*[.:]{0,2}\s*([^\n,;]{2,40})/i,
  },
  MFOK: {
    // `ur` alongside `nr`: tesseract reads the capital N as U often enough on
    // this film that a sample across rolls caught it twice.
    membership: /(?:mitgl(?:ieds)?|mitql)\s*[.\s-]*(?:nr|no|hr|ur)\s*[.:\s-]{0,3}\s*([\d\s.]{4,12})/i,
    // The `Vor- und` prefix is frequently dropped or lost to OCR; every MFOK
    // frame sampled printed a bare `Zuname`, so requiring the full phrase
    // matched none of them.
    name: /(?:(?:Vor|Bor)[\s-]*und[\s-]*)?Zuname\s*[.:]{0,2}\s*([^\n]{3,60})/i,
    profession: /(?:beruf|stand)\s*[.:]{0,2}\s*([^\n]{2,40})/i,
    birth: /geb(?:oren)?\s*[.:]{0,2}\s*([0-9]{1,2}\s*[.,]\s*[0-9A-Za-zäöü]{1,9}\s*[.,]\s*[0-9]{2,4})/i,
    birthPlace: /\bOrt\s*[.:]{0,2}\s*([A-ZÄÖÜ][^\n,;]{1,40})/,
    admission: /(?:eingetr(?:eten)?|aufgen(?:ommen)?)\s*[.:]{0,2}\s*([0-9]{1,2}\s*[.,]\s*[0-9]{1,2}\s*[.,]\s*[0-9]{2,4})/i,
    application: /(?:antrag|gesuch)\s*[.:]{0,2}\s*([0-9]{1,2}\s*[.,]\s*[0-9]{1,2}\s*[.,]\s*[0-9]{2,4})/i,
    localGroup: /(?:ortsgruppe|o[.\s-]*gr)\s*[.:]{0,2}\s*([^\n,;]{2,40})/i,
    residence: /(?:wohnort|wohnhaft|anschrift|wohnung)\s*[.:]{0,2}\s*([^\n,;]{2,40})/i,
  },
}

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
 * Split a name value into surname and given name.
 *
 * Both forms write the surname first: `Kalander Rudolf`, `Gorsler Paul`. A
 * comma, when the OCR preserves it, is the reliable separator; otherwise the
 * first token is the surname. Initials and noise tokens are dropped so a
 * mangled middle fragment does not become someone's given name.
 */
/**
 * Does this look like a surname, or like OCR noise?
 *
 * Relaxing the label patterns to cope with merged OCR passes made the parser
 * accept strings like `PAR ari ebore Wohnung Beruf Gau` as a surname on
 * handwritten cards that it had previously, correctly, refused. Those rows
 * only stayed out of the database because their confidence happened to fall
 * under the review threshold, which is luck rather than a decision.
 *
 * A surname here is one word, optionally hyphenated or with a nobiliary
 * particle. Anything carrying form vocabulary, digits, or more than two
 * tokens is the form bleeding into the value.
 */
const FORM_WORDS = /\b(wohnung|ortsgr|gau|beruf|geboren|geb|ort|eingetr|ausgetr|mitgl|name|zuname|verhe|ledig|aufn|nr)\b/i

function looksLikeName(value: string): boolean {
  const v = value.trim()

  if (v.length < 2 || v.length > 40)
    return false

  if (/\d/.test(v) || FORM_WORDS.test(v) || /(.)\1{3,}/i.test(v))
    return false

  const tokens = v.split(/\s+/).filter(Boolean)
  if (tokens.length > 2)
    return false

  // A capital, then lowercase, at least three letters (plus nobiliary particles
  // like `von` / `v.` and accented German/French characters like `Abé`).
  return tokens.every((tok) => {
    const cleanTok = tok.replace(/[.]+$/, '')
    if (/^(?:von|van|zu|de|v)$/i.test(cleanTok))
      return true
    return /^[A-ZÄÖÜ][a-zäöüßéèê][A-Za-zÄÖÜäöüßéèê-]+$/.test(cleanTok)
  })
}

function splitName(value: string): { surname?: string, given_name?: string } {
  const cleaned = value.replace(/[^A-Za-zÄÖÜäöüßéèê,\s-]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned)
    return {}

  if (cleaned.includes(',')) {
    const [a, b] = cleaned.split(',').map(x => x.trim())
    return { surname: a || undefined, given_name: b || undefined }
  }

  const parts = cleaned.split(' ').filter(t => t.length > 1)
  if (parts.length === 0)
    return {}

  return { surname: parts[0], given_name: parts.slice(1).join(' ') || undefined }
}

/** Which form this text came off, inferred from whichever labels survived. */
/**
 * Markers unique to each form, scored rather than matched either/or.
 *
 * A single marker cannot decide this. One roll (A3340-MFOK-Z0082) carries both
 * forms interleaved, and an MFKL card on p1300 prints `Mitgl-Nr.` alongside
 * `Name:` and `Geb.-Datum:` — the old test returned MFOK on that one marker and
 * then read the card with the wrong label set entirely. Taken from OCR of eight
 * frames across the roll, not from the form descriptions.
 */
const PROFILE_MARKERS: Record<CardProfile, RegExp[]> = {
  MFOK: [
    /\bZuname\b/i,
    /mitgl(?:ieds)?\s*[.\s-]*nr/i,
    /\bEingetreten\b/i,
    /\bAusgetreten\b/i,
    /\bGeburtszeit\b/i,
    /\bGeburtsort\b/i,
    /\bWohnort\b/i,
    /\bOrtsgruppe\b/i,
  ],
  MFKL: [
    /\bName\s*[.:]/i,
    /[GB]eb\s*[.\-,]{0,3}\s*Datum/i,
    /[GB]eb\s*[.\-,]{0,3}\s*[O0D]rt/i,
    /\bAufn\s*[.:]/i,
    /\bWohnung\s*[.:]/i,
    /\bOrtsgr\s*[.:]/i,
  ],
}

/**
 * Which form this card is, by whichever label set it matches more of.
 *
 * Ties go to MFKL: it is the larger collection, and its parser is the one that
 * has been measured against real frames.
 */
export function detectProfile(text: string): CardProfile {
  const score = (profile: CardProfile) =>
    PROFILE_MARKERS[profile].reduce((n, marker) => n + (marker.test(text) ? 1 : 0), 0)

  return score('MFOK') > score('MFKL') ? 'MFOK' : 'MFKL'
}

/**
 * Parse one card. Returns null when there is not enough to identify a person.
 *
 * A membership number alone is not a record anyone can use or contest, and a
 * surname alone is not one anyone can trust, so both are required.
 */
export function parseCard(rawText: string, ocrConfidence: number, profile?: CardProfile): ParsedCard | null {
  if (!rawText || rawText.trim().length < 20)
    return null

  const text = rawText.replace(/\u00A0/g, ' ')
  const labels = PROFILES[profile ?? detectProfile(text)]

  const nameRaw = labels.name ? text.match(labels.name)?.[1] : undefined
  const { surname, given_name } = nameRaw ? splitName(nameRaw) : {}
  const membership_number = digits(text.match(labels.membership)?.[1])

  // A membership number with an unreadable name is not a record about anyone.
  // Refusing here keeps the page and its raw text for a later, better pass.
  if (!surname || !membership_number || !looksLikeName(surname))
    return null

  const fields = {
    profession: clean(text.match(labels.profession)?.[1]),
    birth_date: clean(text.match(labels.birth)?.[1]),
    birth_place: clean(text.match(labels.birthPlace)?.[1]),
    admission_date: clean(text.match(labels.admission)?.[1]),
    application_date: clean(text.match(labels.application)?.[1]),
    local_group: clean(text.match(labels.localGroup)?.[1]),
    residence: clean(text.match(labels.residence)?.[1]),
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
    // A given name that does not read as one is dropped rather than stored:
    // the surname and number are what identify the record, and a field of
    // form vocabulary is worse than an empty one.
    given_name: given_name && looksLikeName(given_name) ? given_name : '',
    ...fields,
    nara_source: 'NARA RG 242, series 12044361',
    parse_confidence,
  }
}

export interface ConfirmedHtrFields {
  name?: string
  membership?: string
  birth_place?: string
  profession?: string
  geborene?: string
  verehelichte?: string
}

/**
 * Parse one card combining full-page OCR text with confirmed HTR field
 * transcriptions (`htr_samples` rows linked to the same `nara_page_id`).
 *
 * Confirmed HTR readings override garbled Tesseract guesses for cursive fields
 * (especially `name`), allowing handwritten Ortsgruppenkartei cards whose
 * printed membership number Tesseract read cleanly to become searchable
 * `nsdap_members` records.
 */
export function parseCardWithHtr(
  rawText: string,
  ocrConfidence: number,
  htr: ConfirmedHtrFields,
  profile?: CardProfile,
): ParsedCard | null {
  const hasHtr = Object.values(htr).some(v => Boolean(String(v ?? '').trim()))
  if (!hasHtr)
    return parseCard(rawText, ocrConfidence, profile)

  const text = (rawText || '').replace(/\u00A0/g, ' ')
  const labels = PROFILES[profile ?? detectProfile(text)]

  const htrName = htr.name ? cleanHtrNameReading(htr.name) : ''
  const nameRaw = htrName || (labels.name ? text.match(labels.name)?.[1] : undefined)
  const { surname, given_name } = nameRaw ? splitName(nameRaw) : {}

  const htrMembership = htr.membership ? digits(htr.membership) : undefined
  const membership_number = htrMembership || digits(text.match(labels.membership)?.[1])

  if (!surname || !membership_number || !looksLikeName(surname))
    return null

  const fields = {
    profession: clean(htr.profession) || clean(text.match(labels.profession)?.[1]),
    birth_date: clean(text.match(labels.birth)?.[1]),
    birth_place: clean(htr.birth_place) || clean(text.match(labels.birthPlace)?.[1]),
    admission_date: clean(text.match(labels.admission)?.[1]),
    application_date: clean(text.match(labels.application)?.[1]),
    local_group: clean(text.match(labels.localGroup)?.[1]),
    residence: clean(text.match(labels.residence)?.[1]),
  }

  const remarksParts: string[] = []
  if (htr.geborene?.trim())
    remarksParts.push(`geb. ${htr.geborene.trim()}`)
  if (htr.verehelichte?.trim())
    remarksParts.push(`verh. ${htr.verehelichte.trim()}`)

  const optional = Object.values(fields).filter(Boolean).length
  const completeness = (2 + optional) / (2 + Object.keys(fields).length)
  // Human-confirmed HTR fields carry higher reliability than raw Tesseract OCR
  // on cursive frames, while still reflecting overall card completeness.
  const effectiveBase = htrName ? Math.max(ocrConfidence, 90) : ocrConfidence
  const parse_confidence = Math.round(effectiveBase * completeness)

  return {
    membership_number,
    surname,
    given_name: given_name && looksLikeName(given_name) ? given_name : '',
    ...fields,
    ...(remarksParts.length > 0 ? { remarks: remarksParts.join('; ') } : {}),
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

  // Split where a new card's identifying label begins: `Mitglieds Nr.` on the
  // Ortsgruppenkartei form, `Name:` on the Zentralkartei one.
  const boundary = /(?=(?:mitgl(?:ieds)?[.\s-]*(?:nr|no))|(?:^|\n)\s*[MN][ao]me\s*[.:])/i
  const parts = rawText.split(boundary).filter(p => p.trim().length > 20)

  return parts.length > 0 ? parts : [rawText]
}
