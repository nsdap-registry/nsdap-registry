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

/** Historical upper bound on issued NSDAP membership numbers (~10.2M through May 1945). */
const MAX_MEMBERSHIP_NUMBER = 10_500_000

/** Normalize Fraktur long-s (`ſ`) so stop-word and form-label guards catch Fraktur OCR. */
function normalizeFraktur(value: string): string {
  return value.replace(/ſ/g, 's')
}

/** Trailing form labels that bleed into field values on single-line merged OCR passes. */
const FIELD_STOP = /\s*(?:[|=]|(?:\b(?:mitgl(?:ieds)?|nr\.?:|aufn(?:ahme)?\.?:|wiederauf[a-z]*\.?|[mn]onat[a-zäöü]*m(?:eld[a-z]*)?\.?|mont[a-zäöü]*meld[a-z]*|ömeldg?\.?|geb\.?-?(?:dat(?:um)?|ort)|geborene?n?|[sg]cborene?n?|seborene?n?|veborene?|erborene?|gebere?|ledig|verheiratet|verw\.?|vefw\.?|wohnung|ortsgr\.?|ortögr\.?|ortgsgr\.?|dttsgr\.?|gau(?=\b|[A-ZÄÖÜ])|gat\b|sau[!:\s]|beruf|stand\s*:|vorname|zuname|eingetr|ausgetr|austritt|gelöscht|gestrich[a-z]*|gestrih[a-z]*|zurückgen|verehlicht|erehlicht|vere?hli|lt\.?\s*rl\.?)))/i

function clean(value: string | undefined): string | undefined {
  if (!value)
    return undefined

  const normalized = normalizeFraktur(value)
  const truncated = normalized.split(FIELD_STOP)[0] ?? normalized
  const trimmed = truncated.replace(/\s+/g, ' ').trim().replace(/^[\s.,;:„"“”‘’'«»-]+|[\s.,;:„"“”‘’'«»-]+$/g, '')
  if (trimmed.length < 2 || !/[A-Za-zÄÖÜäöüß0-9]/.test(trimmed))
    return undefined
  return trimmed
}

function cleanDate(value: string | undefined): string | undefined {
  const cleaned = clean(value)
  if (!cleaned)
    return undefined
  const compact = cleaned.replace(/\s*\.\s*/g, '.').replace(/\s*,\s*/g, '.')

  // Numeric DD.MM.YY(YY) — validate calendar bounds so OCR noise like `34.98` or `0.4.19` is rejected.
  const numeric = compact.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/)
  if (numeric) {
    const day = Number(numeric[1])
    const month = Number(numeric[2])
    const yearRaw = numeric[3]!
    if (day < 1 || day > 31 || month < 1 || month > 12 || yearRaw.length === 3)
      return undefined
    if (yearRaw.length === 4) {
      const year = Number(yearRaw)
      if (year < 1840 || year > 1946)
        return undefined
    }
    return compact
  }

  // Named German month date like `1. Sept. 1942` or `15. März 33`.
  const named = compact.match(/^(\d{1,2})\.\s*([A-Za-zÄÖÜäöü]{3,9})\.?\s*(\d{2,4})$/)
  if (named) {
    const day = Number(named[1])
    const yearRaw = named[3]!
    if (day < 1 || day > 31 || yearRaw.length === 3)
      return undefined
    return compact
  }

  return undefined
}

function cleanProfession(value: string | undefined): string | undefined {
  const cleaned = clean(value)
  if (!cleaned)
    return undefined
  if (/[<>()[\]{}:„"“”‘’«»|]/.test(cleaned) || /\.{2,}/.test(cleaned))
    return undefined
  // German professions are nouns (capitalized) or standard abbreviations like `Kfm.`, `Gend.Insp.`.
  if (!/^[A-ZÄÖÜ]/.test(cleaned))
    return undefined
  if (/[A-ZÄÖÜ]{4,}/.test(cleaned))
    return undefined
  const letters = (cleaned.match(/[A-Za-zÄÖÜäöüß]/g) ?? []).length
  if (letters < 3 || letters / cleaned.length < 0.72)
    return undefined
  // Reject 2-letter stubs (`Sb`, `Pt`) and pure label remnants (`Geber`, `Gebor`, `Scborene`, `Seborene`).
  if (/^(?:geber|gebor|[sg]c?bor|vebor|erbor|ortsg|wieder|aufna)/i.test(cleaned))
    return undefined
  return cleaned
}

const VALID_TRIPLE_CONSONANT_START = /^(?:Sch|Str|Spr|Pfl|Pfr|Chr|Thr|Khr|Spl|Skr|Sph)/

function cleanPlace(value: string | undefined): string | undefined {
  const cleaned = clean(value)
  if (!cleaned)
    return undefined
  // Must start with an uppercase letter and contain no bracket/colon/quote/guillemet debris.
  if (!/^[A-ZÄÖÜ]/.test(cleaned) || /[<>()[\]{}:„"“”‘’«»|!?*]/.test(cleaned))
    return undefined
  // Reject ALL-CAPS gibberish (`ASCAENAILLELMI`, `KAT`, `RES`) and stray digits.
  if (/[A-ZÄÖÜ]{4,}/.test(cleaned) || /\d/.test(cleaned))
    return undefined
  // Reject obvious OCR noise like "P + it Rt", "Sgr.t", "Ssgr", "Ga a", or single-letter stubs.
  const letters = (cleaned.match(/[A-Za-zÄÖÜäöüß]/g) ?? []).length
  if (letters < 4 || letters / cleaned.length < 0.78)
    return undefined
  // Reject glued-dot fragments (`Sgr.t`) or all-consonant / low-vowel gibberish (`Ssgr`).
  if (/\.[a-zäöüß]/i.test(cleaned) || !/[aeiouäöüy]/i.test(cleaned))
    return undefined
  // Reject impossible consonant clusters (`Yrchkesekugit`, `Brchkaär`, `Sylzzfsm`).
  if (/^[Y][bcdfghjklmnpqrstvwxz]{2}/i.test(cleaned))
    return undefined
  const tokens = cleaned.split(/\s+/).filter(Boolean)
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const bare = tok.replace(/[^A-Za-zÄÖÜäöüß]/g, '')
    // Reject trailing single-letter fragments (`Jer v`) and bare 2+ letter ALL-CAPS noise (`Dresden IH`).
    if (bare.length === 1 && (i === tokens.length - 1 || !/^(?:a|d|i|v)\.?$/i.test(tok)))
      return undefined
    if (/^[A-ZÄÖÜ]{2,}$/.test(tok))
      return undefined
    if (/^[BCDFGHJKLMNPQRSTVWXZ][bcdfghjklmnpqrstvwxz]{2}/.test(bare) && !VALID_TRIPLE_CONSONANT_START.test(bare))
      return undefined
  }
  if (tokens.length >= 2 && tokens.every(t => t.replace(/[^A-Za-zÄÖÜäöüß]/g, '').length <= 2))
    return undefined
  return cleaned
}

function digits(value: string | undefined): string | undefined {
  if (!value)
    return undefined

  const only = value.replace(/\D/g, '')
  // Real NSDAP membership numbers ran from 1 up to ~10.2 million (max 8 digits)
  // and never begin with zero; 9+ digit strings or values > 10.5M are OCR merges.
  if (only.length < 4 || only.length > 8 || only.startsWith('0'))
    return undefined
  const num = Number(only)
  if (!Number.isSafeInteger(num) || num > MAX_MEMBERSHIP_NUMBER)
    return undefined
  return only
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
const FORM_WORDS = /\b(wohnung|ortsgr|gau|sau|beruf|geboren|geborene|geb|ort|eingetr|ausgetr|mitgl|mitglieds?|name|zuname|vorname|nachname|verhe|ledig|aufn|aufnahm|monatsmeldg|hinweis|siehe|unter|datum|arzt|woman|nr)\b/i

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
    if (cleanTok.length > 26)
      return false
    // Reject horizontal-rule OCR hallucinations ("Snnnanmmunsann...", "Arnmurnmn",
    // "Enrannnonnaunsener") composed largely of stroke letters n/m/u/r.
    if (cleanTok.length >= 8) {
      const strokeLetters = (cleanTok.match(/[nmur]/gi) ?? []).length
      const threshold = cleanTok.length >= 10 ? 0.60 : 0.65
      if (strokeLetters / cleanTok.length >= threshold)
        return false
    }
    // Reject impossible German OCR glitches: `Aährendt`, `Iibreeht`, `Saaoo`,
    // `Nlgeldinger`, and mid-word capitals without a hyphen (`AlScher`).
    if (/^[A-Z][äöü]|^Ii|[aeiouäöü]{3,}/i.test(cleanTok))
      return false
    return cleanTok.split('-').every(part =>
      /^[A-ZÄÖÜ][a-zäöüßéèê][a-zäöüßéèê]+$/.test(part)
      && /[aeiouäöüy]/i.test(part)
      && !(/^[BCDFGHJKLMNPQRSTVWXZ][bcdfghjklmnpqrstvwxz]{2}/.test(part) && !VALID_TRIPLE_CONSONANT_START.test(part)),
    )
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

function matchWithFallback(text: string, primary: CardProfile, getter: (set: LabelSet) => RegExp | undefined): string | undefined {
  const primaryRe = getter(PROFILES[primary])
  const hit = primaryRe ? text.match(primaryRe)?.[1] : undefined
  if (hit)
    return hit
  const alt: CardProfile = primary === 'MFOK' ? 'MFKL' : 'MFOK'
  const altRe = getter(PROFILES[alt])
  return altRe ? text.match(altRe)?.[1] : undefined
}

function scoreCardConfidence(
  ocrConfidence: number,
  supportingFieldCount: number,
  options: { htrName?: boolean, htrMembership?: boolean } = {},
): number {
  if (options.htrName && options.htrMembership)
    return Math.min(98, Math.max(ocrConfidence, 92))
  if (options.htrName) {
    // Human-confirmed HTR name plus a printed membership number read from the
    // frame: scale from 70% baseline up to 100% as supporting fields confirm
    // the card (3+ supporting fields reaches full base confidence).
    const base = Math.max(ocrConfidence, 92)
    const completeness = 0.70 + 0.30 * (Math.min(supportingFieldCount, 3) / 3)
    return Math.round(base * completeness)
  }
  // Pure OCR: require both legible OCR and supporting fields beyond bare
  // surname + number (4 supporting fields reaches full OCR confidence; sparse
  // 2-field matches drop to ~55-66% so weak OCR stays below REVIEW_THRESHOLD).
  const completeness = 0.55 + 0.45 * (Math.min(supportingFieldCount, 4) / 4)
  return Math.round(ocrConfidence * completeness)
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
  const primary = profile ?? detectProfile(text)

  const nameRaw = matchWithFallback(text, primary, set => set.name)
  const { surname, given_name } = nameRaw ? splitName(nameRaw) : {}
  const membership_number = digits(matchWithFallback(text, primary, set => set.membership))

  // A membership number with an unreadable name is not a record about anyone.
  // Refusing here keeps the page and its raw text for a later, better pass.
  if (!surname || !membership_number || !looksLikeName(surname))
    return null

  const fields = {
    profession: cleanProfession(matchWithFallback(text, primary, set => set.profession)),
    birth_date: cleanDate(matchWithFallback(text, primary, set => set.birth)),
    birth_place: cleanPlace(matchWithFallback(text, primary, set => set.birthPlace)),
    admission_date: cleanDate(matchWithFallback(text, primary, set => set.admission)),
    application_date: cleanDate(matchWithFallback(text, primary, set => set.application)),
    local_group: cleanPlace(matchWithFallback(text, primary, set => set.localGroup)),
    residence: clean(matchWithFallback(text, primary, set => set.residence)),
  }

  const validGivenName = given_name && looksLikeName(given_name) ? given_name : ''
  const supporting = (validGivenName ? 1 : 0) + Object.values(fields).filter(Boolean).length
  const parse_confidence = scoreCardConfidence(ocrConfidence, supporting)

  return {
    membership_number,
    surname,
    // A given name that does not read as one is dropped rather than stored:
    // the surname and number are what identify the record, and a field of
    // form vocabulary is worse than an empty one.
    given_name: validGivenName,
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
  const primary = profile ?? detectProfile(text)

  const htrName = htr.name ? cleanHtrNameReading(htr.name) : ''
  const nameRaw = htrName || matchWithFallback(text, primary, set => set.name)
  const { surname, given_name } = nameRaw ? splitName(nameRaw) : {}

  const htrMembership = htr.membership ? digits(htr.membership) : undefined
  const membership_number = htrMembership || digits(matchWithFallback(text, primary, set => set.membership))

  if (!surname || !membership_number || !looksLikeName(surname))
    return null

  const fields = {
    profession: cleanProfession(htr.profession) || cleanProfession(matchWithFallback(text, primary, set => set.profession)),
    birth_date: cleanDate(matchWithFallback(text, primary, set => set.birth)),
    birth_place: cleanPlace(htr.birth_place) || cleanPlace(matchWithFallback(text, primary, set => set.birthPlace)),
    admission_date: cleanDate(matchWithFallback(text, primary, set => set.admission)),
    application_date: cleanDate(matchWithFallback(text, primary, set => set.application)),
    local_group: cleanPlace(matchWithFallback(text, primary, set => set.localGroup)),
    residence: clean(matchWithFallback(text, primary, set => set.residence)),
  }

  const remarksParts: string[] = []
  if (htr.geborene?.trim())
    remarksParts.push(`geb. ${htr.geborene.trim()}`)
  if (htr.verehelichte?.trim())
    remarksParts.push(`verh. ${htr.verehelichte.trim()}`)

  const validGivenName = given_name && looksLikeName(given_name) ? given_name : ''
  const supporting = (validGivenName ? 1 : 0) + Object.values(fields).filter(Boolean).length
  const parse_confidence = scoreCardConfidence(ocrConfidence, supporting, {
    htrName: Boolean(htrName),
    htrMembership: Boolean(htrMembership),
  })

  return {
    membership_number,
    surname,
    given_name: validGivenName,
    ...fields,
    ...(remarksParts.length > 0 ? { remarks: remarksParts.join('; ') } : {}),
    nara_source: 'NARA RG 242, series 12044361',
    parse_confidence,
  }
}

/**
 * Cards per page.
 *
 * A frame usually holds one card (sometimes represented by two merged OCR
 * passes of that same card) and occasionally two distinct cards. Only split
 * when a repeated card header separates chunks carrying distinct membership
 * numbers; otherwise keep the frame whole so `Name:` at the top and
 * `Mitgl.-Nr.:` at the bottom of a single MFKL card are never severed.
 */
export function splitCards(rawText: string): string[] {
  if (!rawText)
    return []

  const extractNumber = (chunk: string): string | undefined =>
    digits(matchWithFallback(chunk, detectProfile(chunk), set => set.membership))

  for (const boundary of [
    /(?=mitgl(?:ieds)?[.\s-]*(?:nr|no))/i,
    /(?=(?:^|\n)\s*[MN][ao]me\s*[.:])/i,
  ]) {
    const parts = rawText.split(boundary).filter(p => p.trim().length > 20)
    if (parts.length < 2)
      continue
    const numbers = parts.map(extractNumber).filter(Boolean)
    const uniqueNumbers = new Set(numbers)
    // Only treat as a multi-card frame when at least two chunks carry distinct
    // membership numbers (rules out two OCR passes of the same single card and
    // rules out splitting an MFKL card between its Name: and Mitgl.-Nr.: lines).
    if (uniqueNumbers.size >= 2)
      return parts
  }

  return [rawText]
}
