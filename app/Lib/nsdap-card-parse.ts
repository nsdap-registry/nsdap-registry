import type { RawNsdapRecord } from './nsdap-normalize'
import { HISTORICAL_GERMAN_GIVEN_NAMES } from './nsdap-german-names'
import { cleanHtrNameReading } from './nsdap-htr'
import { expandCardYear, isValidCalendarDay, MAX_MEMBERSHIP_NUMBER, normalizeGermanDate, normalizeMembershipNumber, parseGermanMonth } from './nsdap-normalize'
import { OCCUPATION_NOUNS, VALID_PROFESSION_ABBR_RE } from './nsdap-occupations'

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

// The same labels recur inside Wiedereingetr. and Wiederaufn.
// OCR can split the Wieder prefix off the rest of the word.
function initialEntry(label: RegExp): RegExp {
  const date = /(\d{1,2}\s*[.,]\s*(?:\d{1,2}\s*[.,]|[a-zäöü]{3,10}[.,]?)\s*\d{2,4}|\d{1,2} +[a-zäöü]{3,10}\.? +\d{2,4}(?![a-zäöüß]))(?!\d)/
  return new RegExp(String.raw`\b(?<!wieder[\s.,:;-]*)${label.source}[.:,\s]{0,6}${date.source}`, 'i')
}

// A full "Aufnahme:" label can sit beside a clipped number or
// repeat an application in another OCR pass. Like a damaged entry
// heading it can flag disagreement, never supply or score a date.
const entryChallenge = initialEntry(/(?:ein(?:ge[lr]r|ge[ \t]+tr|\?etr)|aufnahme(?=[ \t]*:))\b/)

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
    membership: /(?:^|\n|\s|-)(?:(?:mit[gq]?[l1it][a-zä]*|m(?=[.\s-]|nr))[\s.-]*(?:[NUM][rnue]|no|Nun|N(?=\.{2,}))|[NU][rnu]|Nun)\s*[.:,;!\szf-]{0,12}\(?\s*([0-9][0-9\s.,)]{3,13}(?:\s*[lI](?=[.\s\n]|$))?)/im,
    // Not anchored to a line start, and the colon is optional: merging two
    // OCR passes puts the label mid-line and often drops its punctuation
    // (`... Gratwein..7 Name Kalander. Rudolf. SA 8 Wohnung`). Capped at two
    // capitalised tokens so the surrounding form text is not swallowed as a
    // given name; allows a comma separator (`Name: Kalander, Rudolf`) and dotted form leaders (`Name: ......Ascher`).
    name: /[MN][ao]m[eco]s?\s*[.:,;‘’'"„\s-]{0,14}([A-ZÄÖÜ][A-Za-zÄÖÜäöüß.,-]{1,30}(?:\s+[A-ZÄÖÜ][A-Za-zÄÖÜäöüß.-]{1,30})?)/,
    profession: /\bBeruf\b[^\S\r\n]*[.:]{0,2}[^\S\r\n]*([^\r\n]{2,40})/i,
    birth: /[OGB]eb[e.\-,]{0,3}\s*(?:Da[ntw]?[uv]?m|Dat\.?|Tag)\s*[.:i]{0,2}\s*([0-9]{1,2}\s*[.,+]\s*(?:[0-9]{1,2}\s*[.,+]|[A-Za-zÄÖÜäöü]{3,9}\.?)\s*[0-9]{2,4})(?!\d)/i,
    birthPlace: /[OGB]eb[e.\-,]{0,3}[^\S\r\n]*[O0D]rt[^\S\r\n]*[.:]{0,2}[^\S\r\n]*([A-ZÄÖÜ][^\r\n,;]{1,40})/,
    // `Aufn.:` is the admission date. `Aufnahme beantragt am:` is the
    // application, and matching `aufnahme` first would swap the two.
    admission: initialEntry(/au(?:fng?|gen|nz)\b/),
    application: initialEntry(/(?:[a-z]?u[fſt][nuov]ahme|[fſ]?nahme|aufnahm?)\s+beantragt\s*am\b/),
    localGroup: /Ort?s?g[erz]{1,2}[^\S\r\n]*[.:]{0,2}[^\S\r\n]*([^\r\n,;]{2,40})/i,
    residence: /[WM]ohnun[gec][^\S\r\n]*[.:]{0,2}[^\S\r\n]*([^\r\n;]{2,60})/i,
  },
  MFOK: {
    // `ur` alongside `nr`: tesseract reads the capital N as U often enough on
    // this film that a sample across rolls caught it twice.
    membership: /(?:mit[gq]?[l1i](?:ieds)?|m(?=[.\s-]|nr))[.\s-]*(?:nr|no|hr|ur|mr|n(?=\.{2,}))\s*[.:,;!\s-]{0,12}\(?\s*([\d\s.,)]{4,15}(?:\s*[lI](?=[.\s\n]|$))?)/i,
    // Both printed headings introduce the family name first. Zuname
    // can survive by itself, but Vorname alone labels only a given name.
    name: /(?:\bZu[ .-]*und[ .-]*Vorname\b[ \t.:]*|(?:(?:Vor|Bor)[\s-]*und[\s-]*)?Zuname\s*[.:]{0,2}\s*)([^\n]{3,60})/i,
    profession: /\b(?:beruf|stand)\b[^\S\r\n]*[.:]{0,2}[^\S\r\n]*([^\r\n]{2,40})/i,
    birth: /\bgeb(?:oren|urtszeit)?\s*[.:]{0,2}\s*([0-9]{1,2}\s*[.,]\s*[0-9A-Za-zäöü]{1,9}\s*[.,]\s*[0-9]{2,4})(?!\d)/i,
    birthPlace: /\b(?:Geburtsort|Ort)[^\S\r\n]*[.:]{0,2}[^\S\r\n]*([A-ZÄÖÜ][^\r\n,;]{1,40})/,
    admission: initialEntry(/(?:eingetr(?:eten)?|aufgen(?:ommen)?)\b(?:\s+am\b)?/),
    application: initialEntry(/(?:antrag|gesuch)\b/),
    localGroup: /(?:ortsgruppe|o[.\s-]*gr)[^\S\r\n]*[.:]{0,2}[^\S\r\n]*([^\r\n,;]{2,40})/i,
    residence: /(?:wohnort|wohnhaft|anschrift|wohnung)[^\S\r\n]*[.:]{0,2}[^\S\r\n]*([^\r\n;]{2,60})/i,
  },
}

type CardDate = 'birth' | 'admission' | 'application'
type DateConflicts = Partial<Record<CardDate, string[]>>

export interface ParsedCard extends RawNsdapRecord {
  /** Competing OCR fragments for review only. */
  date_conflicts?: DateConflicts
  /** 0-100. Reflects how much of the card was actually legible. */
  parse_confidence: number
}

/** Normalize Fraktur long-s (`ſ`) so stop-word and form-label guards catch Fraktur OCR. */
function normalizeFraktur(value: string): string {
  return value.replace(/ſ/g, 's')
}

// Both label patterns exclude Betr- from noisy Gestrichen matches so that
// Betriebsleiter and Betreuer survive field splitting and validation.
/** Trailing form labels that bleed into field values on single-line merged OCR passes. */
const FIELD_STOP = /\s*(?:[|=]|(?:\b(?:mitgl(?:ieds)?|mitg[ia]?\b|glied\b|nr\.?:|aufn(?:ahme)?\.?:|wied?er[a-zäöü]*|wiegder[a-zäöü]*|[wdmv][ilcs]{1,2}e?der[a-zäöü]*|[mn][eo]nu?at[a-zäöü]*m(?:eld[a-z]*)?\.?|monot[a-zäöü]*meld[a-z]*|mont[a-zäöü]*meld[a-z]*|dronat[a-zäöü]*meld[a-z]*|ömeldg?\.?|mt\.?\s*bl\.?|geb\s*[.-]{1,2}(?:\s*(?:dat(?:um)?|ort))?|geburtszeit|geburtsort|[gsoezdb][cebh]?bor[a-zäöü]*|[sg]cborene?n?|gcberene?n?|seber[a-z]*|seteene|doboron[a-z]*|sevbore|bebouene|seborene?n?|veborene?|erborene?|deborene?n?|gedore\b|gebere?|gebe\b|o[cr]h?borene?n?|ochore[a-z]*|srberenc|selverene|ledig|lediz|lodig|lecie|lesie|verheiratet|verw\.?|vefw\.?|wohnort\b|[wm]ohnun[a-z]*|wohr\b|wolmung|orts?gr\.?|örtsg[a-z]*|ostsg[a-z]*|optsgr[a-z]*|orits[a-z]*|ortgar|ottsgr|orisgr\.?|orls[ae]r\.?|onsgr\.?|onsst\.?|urisg\b|ortögr\.?|ortgsgr\.?|ortser\.?|ortzer\.?|ortsar\.?|drtsar\.?|dttsgr\.?|ortsg\b|orts\b|gau(?=\b|[A-ZÄÖÜ])|gat\b|sau[!:\s]|beruf|reruf|berul|stand\s*:|name\s*[.:]|vorname|zuname|eingetr|linget[a-z]*|ausgetr|ausge(?:ir|tr|se|sv|ve|l\b)[a-z]*|aussetr|ausvetr|austritt?|abgang|abga\b|aby\s+zug|zugang|ausl\.?\b|gestor[a-z]*|ge[fsj]t[eo]r[bh][a-z]*|gestorb\b|gestor\b|gelös[a-z]*|(?!betr)[gbs][cefl][fst]t?r[aei][a-z]*|gesi?r[aei][a-z]*|geltr[aei][a-z]*|seftei[a-z]*|dui?rch[a-z]*|selttid[a-z]*|gestr\b|gestt\b|[zsb]urü[cdk]?g[a-z]*|zutüdg[a-z]*|zurück\b|zuri\b|auf[ga][ec]h[a-z]*|autge[hb][a-z]*|aufze[hb][a-z]*|alufgeh[a-z]*|aufge[a-z]*|aufgel[a-z]*|aufg\b|[bvzr]e[imn]{1,2}er[kf]?[a-zäöü]*|nemerk[a-z]*|beme[ir]\b|abgp[a-z]*|nitg[a-z]*|scber[a-z]*|fevor[a-z]*|srbor[a-z]*|yohn[a-z]*|anstrit[a-z]*|ausgeschieden|ausgeschlossen|aus[fs]h?l[a-z]*|aussd?cl[a-z]*|aussdil[a-z]*|ausschl[a-z]*|ausg\b|verzogen|überwiesen|verehlicht|verchlicht[a-z]*|beraelich[a-z]*|berehli[a-z]*|erehlicht|vere?hli|derehlidte|dereblid[a-z]*|berchlicte|vereh\b|lt\.?\s*rl\.?)))/i

/** Detect dotted-line / horizontal-rule OCR hallucinations (`Pursuponnssusunonssuunuunnuuneen`, `Besnenseonunaenenennen`). */
function isRuleHallucination(token: string): boolean {
  const bare = token.replace(/[^A-Za-zÄÖÜäöüß]/g, '')
  if (bare.length >= 8) {
    const strokeLetters = (bare.match(/[nmur]/gi) ?? []).length
    const threshold = bare.length >= 10 ? 0.58 : 0.65
    if (strokeLetters / bare.length >= threshold)
      return true
  }
  if (bare.length >= 12) {
    const nCount = (bare.match(/n/gi) ?? []).length
    const loopLetters = (bare.match(/[nmesauor]/gi) ?? []).length
    if (nCount >= 4 && loopLetters / bare.length >= 0.84)
      return true
  }
  return false
}

/** Form labels & card status stamps that must never be accepted as a residence/place/profession. */
const FORM_LABEL_NOISE_RE = /^(?:wied?er|wiegder|wied\b|[wdmv][ilcs]{1,2}e?der|[bvzr]e[imn]{1,2}er|nemerk|beme[ir]\b|auf[ga][ec]h|autge[hb]|aufze[hb]|alufgeh|aufge|aufgel|aufna|aufg\b|[zsb]urü|zutüd|zuri\b|(?!betr)[gbs][cefl][fst]t?r[aei]|gesi?r[aei]|geltr[aei]|seftei|dui?rch|selttid|gestor|ge[fsj]t[eo]r[bh]|gestr\b|gestt\b|gelös|auss[ce]h|aus[fs]h?l|aussd?cl|aussdil|aus[gsv]et|ausge(?:ir|tr|se|sv|ve|l\b)|austrit|anstrit|ausg\b|eingetr|linget|eing\b|ling\b|orts|örtsg|ostsg|optsgr|orits|ortgar|ottsgr|oftsg|oris|orls|onsg|onsst|urisg|drisq|drts|dtts|monot|monu?at|abga|abgp|aby\b|mitg|nitg|wohn|wahnun|wohr\b|mohn|wolm|yohn|beru|reruf|scan|geburts|gebo|geb\b|oc?h?bor|sebo|seber|setee|sevbo|bebou|dobor|selv|srbe|srbor|fevor|ecbo|zebo|gcbo|gcber|scber|derehl|derebl|berchl|beraelich|berehli|verch|vereh\b|gene\b|ledi|lodi|leci|lesi|ort\b|frau\b|mt\b|gall\b)/i

/** Short OCR hallucinations / non-German noise tokens that frequently appear on smudged lines. */
const OCR_NOISE_WORDS = new Set([
  'ahern', 'alm', 'amar', 'ananannes', 'anger', 'aral', 'ari', 'badge', 'baia', 'banner', 'bebe', 'beetle',
  'berebfigre', 'bien', 'ble', 'buden', 'cans', 'charta', 'cris', 'deere', 'dreier', 'dual', 'dugan', 'ebay',
  'efeu', 'eine', 'fade', 'fans', 'ferre', 'ferron', 'feutkag', 'fliege', 'fran',
  'frech', 'freeman', 'gamerlin', 'ghee', 'gral', 'grau', 'guus', 'günt', 'hand', 'hayapnar', 'hege',
  'holst', 'hulk', 'inter', 'ittsar', 'jord', 'konstr', 'kostar', 'kufeel', 'kumro', 'landw', 'log', 'loncken',
  'mackwerart', 'mahl', 'malt', 'map', 'math', 'minh', 'naeh', 'ober', 'oman', 'onesen', 'ostwie',
  'pinsneurser', 'poet', 'prem', 'rensofeld', 'rornberg', 'rtl', 'saa', 'sayuch', 'scheren', 'schwin', 'seh',
  'siem', 'sehen', 'staus', 'stra', 'swen', 'teak', 'vali', 'verdau', 'weeds', 'wide', 'wieser', 'wiet', 'yuan', 'zaflier',
  'zeter',
])

const IMPOSSIBLE_GERMAN_OCR_RE = /(?:yuü|gsii|bserz|dhertk|purdl|eäle|hspl|rempold|rroms|utk|vdenh|hzus|yaxm|sehret|xä|xeiz|rleg|kibeok|mzte|aemz|burchl|hreeht|ananann|suusfr|rigeder|ayap|ebfig|ckwer|soetheg|berb-ck|uotrn|trng|gugpr|gurbinn|ttui|bittoel|aü|oü|eü|uü|iü|lll|ssth|[aeiouäöü]{4,}|nr$|®|\.{2,}|^[A-ZÄÖÜ][a-zäöüß]-[äöü]|-[a-zäöüß]{1,2}$)/i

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

export function cleanDate(value: string | undefined, kind: 'birth' | 'party' = 'birth'): string | undefined {
  const cleaned = clean(value)
  if (!cleaned)
    return undefined
  const compact = cleaned.replace(/\s*[.+]\s*/g, '.').replace(/\s*,\s*/g, '.')

  const minYear = kind === 'party' ? 1920 : 1840
  const maxYear = kind === 'party' ? 1945 : 1932

  // For a stamp without a day stop, validate before punctuation
  // compaction so the month and year must remain distinct.
  if (kind === 'party' && value && /^\d{1,2} +[a-zäöü]/i.test(value)) {
    const iso = normalizeGermanDate(value)
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso))
      return undefined
    const year = Number(iso.slice(0, 4))
    return year >= minYear && year <= maxYear ? value : undefined
  }

  // Numeric DD.MM.YY(YY) — validate real calendar day-per-month & historical year bounds.
  const numeric = compact.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/)
  if (numeric) {
    const day = Number(numeric[1])
    const month = Number(numeric[2])
    const yearRaw = numeric[3]!
    const expanded = expandCardYear(yearRaw)
    if (!expanded || month < 1 || month > 12)
      return undefined
    const year = Number(expanded)
    if (year < minYear || year > maxYear || !isValidCalendarDay(day, month, year))
      return undefined
    return compact
  }

  // Named German/Fraktur month date like `1. Sept. 1942`, `1.San.1940`, `1.APRL 1940`, `1.Sufi 1940`.
  const named = compact.match(/^(\d{1,2})\.\s*([A-Za-zÄÖÜäöü]{3,10})\.?\s*(\d{2,4})$/)
  if (named) {
    const day = Number(named[1])
    const monthStr = parseGermanMonth(named[2]!)
    const expanded = expandCardYear(named[3]!)
    if (!monthStr || !expanded)
      return undefined
    const month = Number(monthStr)
    const year = Number(expanded)
    if (year < minYear || year > maxYear || !isValidCalendarDay(day, month, year))
      return undefined
    return compact
  }

  return undefined
}

function cleanProfession(value: string | undefined): string | undefined {
  let cleaned = clean(value)
  // Stand can also introduce a marital status on the older form.
  if (!cleaned || /^(?:geschieden|verheiratet|verwitwet|ledig)\b/i.test(cleaned))
    return undefined
  if (/[<>()[\]{}:;„‚"“”‘’«»|/'\\]/.test(cleaned) || /\.{2,}/.test(cleaned))
    return undefined
  // Strip trailing German city name glued from the adjacent column (`Buchbinder Würzburg` -> `Buchbinder`).
  const rawTokens = cleaned.split(/\s+/).filter(Boolean)
  if (rawTokens.length >= 2 && MAJOR_GERMAN_CITIES.has(rawTokens[rawTokens.length - 1]!.toLowerCase())) {
    cleaned = rawTokens.slice(0, -1).join(' ')
  }
  // German professions are nouns (capitalized) or standard abbreviations like `Kfm.`, `Gend.Insp.`.
  if (!/^[A-ZÄÖÜ]/.test(cleaned))
    return undefined
  // Reject 2+ ALL-CAPS OCR noise (`SES`, `OOH`, `SON`, `EEE`), double-caps glitches, and all-caps pairs.
  if (/^[A-ZÄÖÜ]{2,}$/.test(cleaned) || /[A-ZÄÖÜ]{4,}|^[A-ZÄÖÜ]{2}[a-zäöüß]|^[A-ZÄÖÜ]{2,}(?:\s+[A-ZÄÖÜ]{2,})+$/.test(cleaned))
    return undefined
  const letters = (cleaned.match(/[A-Za-zÄÖÜäöüß]/g) ?? []).length
  if (letters < 3 || letters / cleaned.length < 0.72)
    return undefined
  // Require >= 4 letters unless an explicit standard German occupation abbreviation (`Kfm.`, `Ing.`, `Rt-Insp`).
  if (letters < 4 && !VALID_PROFESSION_ABBR_RE.test(cleaned))
    return undefined
  // Reject 2-letter stubs (`Sb`, `Pt`), single-letter trailing noise (`Maryager X`),
  // broken multi-word lowercase OCR fragments (`Se aan`, `Ge nn`, `Debra ni alm`),
  // pure label remnants (`Gebe`, `Geber`, `Gebor`, `Scborene`, `Ochorene`, `Lediz`), and given names (`Herta`).
  if (/^(?:gebe\b|geber|gebor|gedor|debor|[sg]c?bor|vebor|erbor|ortsg|wieder|aufna)/i.test(cleaned) || FORM_LABEL_NOISE_RE.test(cleaned))
    return undefined
  if (/[ı&@£$€]/.test(cleaned) || /\s+[A-Za-zÄÖÜäöüß]$/.test(cleaned) || IMPOSSIBLE_GERMAN_OCR_RE.test(cleaned))
    return undefined
  if (OCR_NOISE_WORDS.has(cleaned.toLowerCase()))
    return undefined
  const profTokens = cleaned.split(/\s+/).filter(Boolean)
  if (profTokens.length >= 2 && profTokens[0]!.length <= 2 && !VALID_PROFESSION_ABBR_RE.test(profTokens[0]!))
    return undefined
  if (profTokens.some(t =>
    isRuleHallucination(t)
    || FORM_LABEL_NOISE_RE.test(t)
    || OCR_NOISE_WORDS.has(t.toLowerCase())
    || /^[A-ZÄÖÜ]{2,}$/.test(t)
    || (!VALID_PROFESSION_ABBR_RE.test(t) && !/[aeiouäöüy]/i.test(t))
    || (/^[a-zäöüß]{2,}$/.test(t) && !/^(?:u\.?|und|f\.?|für|d\.?|der|des|am|im|in|a\.?)$/i.test(t)),
  ))
    return undefined
  if (ALL_GERMAN_GIVEN_NAMES.has(cleaned))
    return undefined
  return cleaned
}

const NON_SURNAME_OCCUPATIONS = new Set([
  'angestellter', 'arbeiter', 'arbeiterin', 'bausfrau', 'beamter', 'betriebsleiter',
  'ehefrau', 'hausfrau', 'kraftfahrer', 'landwirt', 'lehrling', 'rentner', 'schüler',
  'soldat', 'student', 'witwe',
])

const RESIDENCE_PROFESSION_RE = /\b(Prokurist|Betriebsleiter|Betriebsleit|Konstrukteur|Krim\.?\s*Oberassist\.?|Pol\.?-?\s*Beamter|Vermessungs-?Ing\.?|Rt-?Insp\.?|Gend\.?\s*Insp\.?|Oberinsp\.?|Reg\.?\s*Insp\.?|Kaufmann|Bautechniker|Bauingenieur|Ingenieur|Werkmeister|Obermeister|Schlosser|Tischler|Maurer|Arbeiter|Angestellter|Beamter|Landwirt|Bauer|Lehrer|Mechaniker|Elektriker|Buchhalter|Architekt|Techniker|Schuldiener|Zahnarzt|Buchbinder|Ehefrau|Hausfrau)\b/i

// A displaced occupation can follow the birth-name label. Require the
// entire value on that line and exclude plausible surnames such as
// Bauer, Maurer or Kaufmann. "Geboren" alone introduces a birth date.
function recoverProfessionFromGeborene(text: string): string | undefined {
  const value = normalizeFraktur(text).match(/\bGeboren(?:es?|s)\b[ \t.:]*([^\r\n]+)/i)?.[1]?.trim()
  if (!value)
    return undefined
  const hit = value.match(RESIDENCE_PROFESSION_RE)?.[1]
  if (!hit || (value !== hit && value !== hit + '.'))
    return undefined
  if (/^pol\.?-?\s*beamter$/i.test(hit))
    return 'Pol.-Beamter'
  if (/^vermessungs-?\s*ing\.?$/i.test(hit))
    return 'Vermessungs-Ing.'
  return NON_SURNAME_OCCUPATIONS.has(hit.toLowerCase()) ? cleanProfession(hit) : undefined
}

/**
 * Recover an adjacent-column profession that bled into the right half of a
 * `Wohnung:` OCR line (e.g. `Bra. Wilhelnstr.57. Prokurist GS` -> `Prokurist`,
 * `C+»... Waschaustr.11 En. Betriebsleit` -> `Betriebsleiter`).
 */
export function recoverProfessionFromResidence(rawResidence: string | undefined): string | undefined {
  if (!rawResidence)
    return undefined
  const { occupation } = splitResidence(normalizeResidence(rawResidence))
  if (!occupation)
    return undefined
  if (/^Betriebsleit$/i.test(occupation))
    return 'Betriebsleiter'
  return cleanProfession(occupation)
}

// A street name can itself contain a profession. Look for adjacent-column
// text only after a numbered street or village, within the residence field.
function splitResidence(text: string): { address: string, occupation?: string } {
  const street = text.match(STREET_ADDR_RE)
  const village = street ? undefined : text.match(/^[A-ZÄÖÜ][a-zäöüß-]{2,}\s+/)
  const start = street ? (street.index ?? 0) + street[0].length : village?.[0].length
  if (!start)
    return { address: text }
  const house = text.slice(start).match(HOUSE_NUMBER_RE)?.[0]
  if (!house)
    return { address: text }
  const end = start + house.length
  const tail = text.slice(end)
  const match = tail.match(RESIDENCE_PROFESSION_RE)
  if (!match?.[1] || match.index == null)
    return { address: text }
  const occupation = match[1]
  const prefix = tail.slice(0, match.index)
  // A short OCR fragment like "En." can precede an abbreviated job title.
  // Leave names such as "Dr. Bauer" and "J. Kaufmann" alone.
  const abbreviation = /(?:Betriebsleit|Insp|Assist|Ing)$/i.test(occupation)
  if (!/^[.,]?\s+$/.test(prefix) && !(abbreviation && /^[.,]?\s+[a-z]{2}\.\s+$/i.test(prefix)))
    return { address: text }
  if (/^[-\p{L}]/u.test(tail.slice(match.index + occupation.length)) || STREET_ADDR_RE.test(tail))
    return { address: text }
  return { address: text.slice(0, end), occupation }
}

// A street suffix must end the word. Otherwise Hauptstraße and Buchbergsthal
// are truncated to Hauptstr. and Buchberg. Require a number for the ambiguous st.
const STREET_ADDR_RE = /\b([A-ZÄÖÜ][a-zäöüß]{2,}(?:[\s-][A-ZÄÖÜ]?[a-zäöüß]{2,}){0,2}(?:\s*|-)(?:[Ss]tra(?:ß|ss)e|[Ss]tr\.?|st\.(?=\s*\d)|[Ww]eg|[Pp]latz|[Pp]l\.|[Gg]asse|[Aa]llee|[Rr]ing|[Dd]amm|[Uu]fer|[Cc]haussee|[Gg]raben|[Ww]all|[Mm]arkt|[Bb]erg|[Bb]rücke|[Hh]of|[Pp]ark))(?![a-zäöüß])\s*\.?\s*/
// A house number may include a range, fraction, or staircase. Do not
// interpret the initial of the next column ("3 J. Müller") as a suffix.
const HOUSE_NUMBER_RE = /^(?:\d{1,4}(?:[¼½¾]|[-/]\d{1,4}|\/[A-Za-z]|[A-Za-z]|\s+[A-Za-z](?!\.))?|la)(?![\p{L}\d¼½¾/-])/u

function normalizeResidence(value: string): string {
  const text = normalizeFraktur(value)
    .split(FIELD_STOP)[0] ?? ''
  // Repair split `str.` (`Brentanos tr. 17` -> `Brentanostr. 17`, `Klosterneub urgerstr` -> `Klosterneuburgerstr.`).
  return text
    .replace(/([a-zäöüß])s\s+tr\./g, '$1str.')
    .replace(/([A-ZÄÖÜ][a-zäöüß]{3,})\s+((?:urger|er|en)?str\.?)/g, '$1$2')
    .replace(/\bFiehtestr\./g, 'Fichtestr.')
    .replace(/\bWilh?e[ln]n?m?str\./g, 'Wilhelmstr.')
    .replace(/\bHagdalenenst\./g, 'Magdalenenstr.')
    .replace(/\bBesirksstr\./g, 'Bezirksstr.')
    .replace(/\bFelästr\./g, 'Feldstr.')
    .replace(/\bSchmiednstr\.?/g, 'Schmiedestr.')
    .replace(/\bDresänerstr\.?/g, 'Dresdnerstr.')
    .replace(/\bHoohstr\.?/g, 'Hochstr.')
    .replace(/\bZölinerstr\.?/g, 'Zöllnerstr.')
    .replace(/\bZoppernikusstr\.?/g, 'Kopernikusstr.')
    .replace(/\bErunnenweg\b/g, 'Brunnenweg')
    .replace(/\bKönlgsstr\.?/g, 'Königsstr.')
    .replace(/\bGüringstr\.?/g, 'Göringstr.')
    .replace(/\bBertin\b/g, 'Berlin')
    .replace(/\bDransfeid\b/g, 'Dransfeld')
    .replace(/\bMariszellerstr\.?/g, 'Mariazellerstr.')
    .replace(/\bSchillorstr\./g, 'Schillerstr.')
    .replace(/\bKlosierneuburz\b/g, 'Klosterneuburg')
    .replace(/\bIhornerstr\./g, 'Thornerstr.')
    .replace(/\bAlthornbeeh\b/g, 'Althornbach')
    .replace(/\bViilingen\s+Kagdalenenberg\b/g, 'Villingen Magdalenenberg')
    .replace(/\bTurms\s+tr\.?\s*2B\b/g, 'Turmstr. 28')
    .replace(/\bXreisstr\.?/g, 'Kreisstr.')
    .replace(/\bFgerplatz\b/g, 'Egerplatz')
    .replace(/\b([A-ZÄÖÜ][a-zäöüß]{2,}),\s*borfstr\.?/g, '$1, Dorfstr.')
}

/**
 * Clean a `Wohnung:` (residence) OCR field:
 *  - strips form-line dot-placeholder prefixes (`He...`, `D...`, `C+»...`, `N»`)
 *  - extracts clean German street + house-number phrases and drops right-column bleed
 *  - rejects pure OCR symbol/uppercase/fragment gibberish (`&- 4 ZZG EA x`, `ZEFA SEE Bi 0`, etc.)
 */
export function cleanResidence(value: string | undefined): string | undefined {
  if (!value)
    return undefined

  let text = splitResidence(normalizeResidence(value)).address
  // Truncate right-column profession bleed and `SS.Kaserne` / `_ ` noise tails.
  text = text.replace(/\s+_\s+.*$/, '')
  // Abbreviations in the adjacent profession column can follow a house number.
  const afterHouse = text.match(/\d[a-d]?\s+([A-Za-z]+\.)\s*$/)
  if (afterHouse?.[1] && VALID_PROFESSION_ABBR_RE.test(afterHouse[1]))
    text = text.slice(0, text.lastIndexOf(afterHouse[1])).trimEnd()

  // Strip leading dot-placeholder/stub debris (`He... `, `D...`, `C+»... `, `2. `, `N» `, `ße `, `r `, `Br `, `Bra. `, `Pos `, `Wey `).
  text = text
    .replace(/^\s*(?:[A-Za-zÄÖÜäöüß0-9+».,-]{1,5}\.{2,}\s*)/, '')
    .replace(/^\s*(?:\d{1,2}\.\s+|[A-ZÄÖÜ]?[»«]+\s+|(?:ße|r|Br|Bra\.|Pos|Wey|Nar|Dog|rent\.\s+[A-Za-z]+)\s+)(?=[A-ZÄÖÜ][a-zäöüß]{3,})/u, '')
    .trim()

  // Fast path: recognized German street address (with or without house number).
  const streetMatch = text.match(STREET_ADDR_RE)
  if (streetMatch?.[1]) {
    let street = streetMatch[1].replace(/\s+/g, ' ').trim()
    // Reject obvious corrupted prefixes (`ARaabestr.`), impossible German OCR clusters, or form-label noise (`Geftrihen weg`).
    if (
      /^[A-ZÄÖÜ]{2}/.test(street)
      || OCR_NOISE_WORDS.has(street.toLowerCase().replace(/\.$/, ''))
      || FORM_LABEL_NOISE_RE.test(street)
      || FORM_WORDS.test(street)
      || isRuleHallucination(street)
      || IMPOSSIBLE_GERMAN_OCR_RE.test(street)
      || /^[Y][bcdfghjklmnpqrstvwxz]{2}/.test(street)
      || (/^[BCDFGHJKLMNPQRSTVWXZ][bcdfghjklmnpqrstvwxz]{2}/.test(street) && !VALID_TRIPLE_CONSONANT_START.test(street))
    )
      return undefined
    // Ensure a space after `Str.`/`str.`/`st.` when glued to house number, and repair `la` -> `1a`.
    const remainder = text.slice((streetMatch.index ?? 0) + streetMatch[0].length)
    let house = remainder.match(HOUSE_NUMBER_RE)?.[0] ?? ''
    if (!house && /^\d/.test(remainder))
      return undefined
    if (house === 'la')
      house = '1a'
    if (/[a-zäöüß]str$/i.test(street))
      street = `${street}.`
    if (/[a-zäöüß][A-ZÄÖÜ]/.test(street))
      return undefined
    const full = house ? `${street} ${house}` : street
    if (full.length >= 6 && !/[£€&<>[\]{}|!?*+=]/.test(full)) {
      // Keep the printed initial without expanding it to a guessed town.
      // Dotted form leaders also appear between city and postal district.
      const prefix = text.slice(0, streetMatch.index).trim().replace(/^[„"“]/, '')
      const initial = prefix.match(/^([A-ZÄÖÜ]\.,?)[»«]?$/)
      if (initial)
        return `${initial[1]} ${full}`
      const district = prefix.match(/^([A-ZÄÖÜ][a-zäöüß]{2,})\.*\s+((?:[NS][OW]?|[OCW])\.?\s*\d{1,3})$/)
      if (district && MAJOR_GERMAN_CITIES.has(district[1]!.toLowerCase()))
        return `${district[1]} ${district[2]} ${full}`
      const town = cleanPlace(prefix.match(/^([^,]+),$/)?.[1])
      return town ? `${town}, ${full}` : full
    }
    return undefined
  }

  // Fallback: town/village residence like `Gratwein 7`, `Kühlheim 67`, `Wien 87`, `Baucke`.
  const cleaned = text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s.,;:„"“”‘’'«»-]+|[\s.,;:„"“”‘’'«»-]+$/g, '')
    .replace(/^(\S+)\s+\1$/i, '$1')

  if (cleaned.length < 4 || cleaned.length > 48)
    return undefined
  if (!/^[A-ZÄÖÜ]/.test(cleaned))
    return undefined
  if (/[&€£$<>()[\]{}:„"“”‘’«»|!?*+=_/\\]/.test(cleaned) || /\.{2,}/.test(cleaned))
    return undefined
  // Reject ALL-CAPS OCR noise (`ZZG`, `CHL`, `ZEFA`, `EUR`, `PX`, `BFänegg`, `TT1Sdorf`).
  if (/[A-ZÄÖÜ]{2,}/.test(cleaned))
    return undefined
  // Reject occupation nouns, form-label bleed (`Wiedereingetr`, `Vemerkungen`, `Aufgehobe`), or OCR noise.
  if (
    OCCUPATION_NOUNS.has(cleaned.toLowerCase())
    || OCR_NOISE_WORDS.has(cleaned.toLowerCase().replace(/\.$/, ''))
    || /^name$/i.test(cleaned)
    || FORM_LABEL_NOISE_RE.test(cleaned)
    || FORM_WORDS.test(cleaned)
    || IMPOSSIBLE_GERMAN_OCR_RE.test(cleaned)
  )
    return undefined

  const tokens = cleaned.split(/\s+/).filter(Boolean)
  if (tokens.length > 4)
    return undefined
  let letterCount = 0
  let validCharCount = 0
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (isRuleHallucination(tok) || FORM_LABEL_NOISE_RE.test(tok) || OCR_NOISE_WORDS.has(tok.toLowerCase().replace(/\.$/, '')) || IMPOSSIBLE_GERMAN_OCR_RE.test(tok))
      return undefined
    if (/^\d{1,4}[a-d]?$/i.test(tok)) {
      // House number is valid after a place token, not as the first token.
      if (i === 0)
        return undefined
      validCharCount += tok.length
      continue
    }
    if (!/^[A-ZÄÖÜ][a-zäöüß-]{2,}$/.test(tok) && !/^(?:am|an|im|in|bei|ob|zu|der|des|dem|a\.|d\.|i\.)$/i.test(tok))
      return undefined
    if (!/[aeiouäöüy]/i.test(tok))
      return undefined
    if (/^[BCDFGHJKLMNPQRSTVWXZ][bcdfghjklmnpqrstvwxz]{2}/.test(tok) && !VALID_TRIPLE_CONSONANT_START.test(tok))
      return undefined
    letterCount += tok.length
    validCharCount += tok.length
  }
  if (letterCount < 4 || validCharCount / cleaned.replace(/\s+/g, '').length < 0.85)
    return undefined
  return cleaned
}

const FRAKTUR_PLACE_REPAIRS: Record<string, string> = {
  Aasterlam: 'Amsterdam',
  Amerbaoh: 'Auerbach',
  Bisehofshofen: 'Bischofshofen',
  Bischosswerda: 'Bischofswerda',
  Braußwig: 'Braunschweig',
  Breiltenstein: 'Breitenstein',
  Breslati: 'Breslau',
  Brezenz: 'Bregenz',
  Dermstadt: 'Darmstadt',
  Düsseldorl: 'Düsseldorf',
  Feestemünie: 'Geestemünde',
  Franklurt: 'Frankfurt',
  Grattstaät: 'Grattstadt',
  Grevendrück: 'Grevenbrück',
  Hambusg: 'Hamburg',
  Harnburg: 'Hamburg',
  Inmendingen: 'Immendingen',
  Inngbruck: 'Innsbruck',
  Kagdeburt: 'Magdeburg',
  Karlisruhs: 'Karlsruhe',
  Krischwitg: 'Krischwitz',
  Krunpendorf: 'Krumpendorf',
  Kunronitz: 'Kumrowitz',
  Kuppertal: 'Wuppertal',
  Kurlsberg: 'Karlsberg',
  Künchen: 'München',
  Künigsberg: 'Königsberg',
  Leipgig: 'Leipzig',
  Litzuannstedt: 'Litzmannstedt',
  Mien: 'Wien',
  Miinchen: 'München',
  Münehen: 'München',
  Narienhafe: 'Marienhafe',
  Neugtettän: 'Neustettin',
  Neustaät: 'Neustadt',
  Nürnherg: 'Nürnberg',
  Palkonstein: 'Falkenstein',
  Reitzengesohwende: 'Reitzengeschwende',
  Rlegelsberg: 'Riegelsberg',
  Röilbach: 'Röllbach',
  Schxeiz: 'Schweiz',
  Seerbrücken: 'Saarbrücken',
  Staubenhein: 'Staubenheim',
  Stuttgarl: 'Stuttgart',
  Veckensteädt: 'Veckenstedt',
  Veipzig: 'Leipzig',
  Vetersen: 'Uetersen',
  Welssenborn: 'Weissenborn',
  Wiirzburg: 'Würzburg',
  Yien: 'Wien',
  Yolklingen: 'Völklingen',
}

const PLACE_PREPOSITIONS = new Set([
  'a', 'am', 'an', 'auf', 'aus', 'b', 'bei', 'd', 'dem', 'den', 'der', 'des',
  'i', 'im', 'in', 'ob', 'u', 'und', 'v', 'von', 'vor', 'zu', 'zum', 'zur',
])

const VALID_TRIPLE_CONSONANT_START = /^(?:Sch|Str|Spr|Pfl|Pfr|Chr|Thr|Khr|Spl|Skr|Sph)/

export function cleanPlace(value: string | undefined): string | undefined {
  const cleaned = clean(value)
  if (!cleaned)
    return undefined
  // Strip trailing Fraktur `Gau` / OCR debris (`Bau`, `Gar`, `Gall ...`, `Gam ...`, `San`, `Gay`, `Sau`, `Can`, `Sur`, `I Gag`, `‚Cor ...`).
  const deBau = cleaned
    .replace(/\s+(?:Bau|Gar|Gall(?:\s+.*)?|Gam(?:\s+.*)?|Gay(?:[-.\s].*)?|San|Sau|Can|Sur|I\s+Gag|‚[A-Za-zÄÖÜäöüß\s]+|Gai[a-zäöüß]{4,})$/, '')
    .trim()
  if (!deBau)
    return undefined
  // Fast exact repair for known Fraktur place typos before impossible-cluster filtering.
  if (FRAKTUR_PLACE_REPAIRS[deBau])
    return FRAKTUR_PLACE_REPAIRS[deBau]
  // Must start with an uppercase letter and contain no bracket/colon/quote/guillemet or non-German OCR debris.
  if (!/^[A-ZÄÖÜ]/.test(deBau) || /[<>()[\]{}:„‚"“”‘’«»|!?*_@ı]/.test(deBau))
    return undefined
  // Reject ALL-CAPS gibberish (`ASCAENAILLELMI`, `KAT`, `RES`), stray digits, broken 1-letter hyphen prefixes (`P-penburg`), and form-label noise.
  if (/[A-ZÄÖÜ]{2,}/.test(deBau) || /\d/.test(deBau) || /^[A-ZÄÖÜ]-/.test(deBau) || FORM_LABEL_NOISE_RE.test(deBau) || FORM_WORDS.test(deBau))
    return undefined
  if (OCR_NOISE_WORDS.has(deBau.toLowerCase()) || IMPOSSIBLE_GERMAN_OCR_RE.test(deBau))
    return undefined
  // Reject obvious OCR noise like "P + it Rt", "Sgr.t", "Ssgr", "Ga a", or single-letter stubs.
  const letters = (deBau.match(/[A-Za-zÄÖÜäöüß]/g) ?? []).length
  if (letters < 4 || letters / deBau.length < 0.78)
    return undefined
  // Reject glued-dot fragments (`Sgr.t`) or all-consonant / low-vowel gibberish (`Ssgr`).
  if (/\.[a-zäöüß]/i.test(deBau) || !/[aeiouäöüy]/i.test(deBau))
    return undefined
  // Reject impossible consonant clusters (`Yrchkesekugit`, `Brchkaär`, `Sylzzfsm`, `Horfmecn`, `Insfen`).
  if (/^[Y][bcdfghjklmnpqrstvwxz]{2}|mecn$|nsfen$|pennt$/i.test(deBau))
    return undefined
  // Reject German occupation nouns leaking from the `Beruf:` column (`Bauer`, `Bauingen`, etc.).
  if (OCCUPATION_NOUNS.has(deBau.toLowerCase()))
    return undefined
  const tokens = deBau.split(/\s+/).filter(Boolean)
  // Reject dangling prepositions (`Kar zur`).
  if (tokens.length >= 2 && PLACE_PREPOSITIONS.has(tokens[tokens.length - 1]!.replace(/\.$/, '').toLowerCase()))
    return undefined
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const bare = tok.replace(/[^A-Za-zÄÖÜäöüß]/g, '')
    // Reject trailing single-letter fragments (`Jer v`) and bare 2+ letter ALL-CAPS noise (`Dresden IH`).
    if (bare.length === 1 && (i === tokens.length - 1 || !/^(?:a|d|i|v)\.?$/i.test(tok)))
      return undefined
    if (/^[A-ZÄÖÜ]{2,}$/.test(tok))
      return undefined
    // Reject leading 2-letter OCR debris (`Fa Zinberg`) unless a genuine German place prefix (`St`, `Am`, `Im`, `An`, `Zu`, `Ob`, `In`, `Au`).
    if (i === 0 && tokens.length >= 2 && bare.length <= 2 && !/^(?:St|Am|Im|An|Zu|Ob|In|Au)$/i.test(bare))
      return undefined
    // Reject trailing 2-letter capitalized fragments (`Sal Ic`) and broken lowercase word splits (`Brei fenstein`).
    if (i > 0 && bare.length <= 2 && !PLACE_PREPOSITIONS.has(bare.toLowerCase()))
      return undefined
    if (i > 0 && /^[a-zäöüß]{3,}$/.test(bare) && !PLACE_PREPOSITIONS.has(bare.toLowerCase()))
      return undefined
    if (/^[BCDFGHJKLMNPQRSTVWXZ][bcdfghjklmnpqrstvwxz]{2}/.test(bare) && !VALID_TRIPLE_CONSONANT_START.test(bare))
      return undefined
    // Reject horizontal-rule stroke hallucinations (`Honnonnnneannunnnsnunssnnennnnmnunuen`, `Sannacsenenesen`), OCR noise & form labels.
    if (isRuleHallucination(bare) || FORM_LABEL_NOISE_RE.test(bare) || OCR_NOISE_WORDS.has(bare.toLowerCase()) || IMPOSSIBLE_GERMAN_OCR_RE.test(bare))
      return undefined
  }
  if (tokens.length >= 2 && tokens.every(t => t.replace(/[^A-Za-zÄÖÜäöüß]/g, '').length <= 3))
    return undefined
  if (/[a-zäöüß][A-ZÄÖÜ]/.test(deBau))
    return undefined
  return deBau
}

function digits(value: string | undefined): string | undefined {
  if (!value)
    return undefined

  // Reject dot-separated date patterns (`254.40`, `12.5.40`, `1.3.37`) that leak from adjacent `Aufn.`/`Lt. RL. v.` columns.
  if (/(?:^|\s)\d{1,3}\.\d{2}(?:\s|$|\.)/.test(value) || /\d{1,2}\.\d{1,2}\.\d{2,4}/.test(value))
    return undefined

  // Repair trailing `l`/`I` misread for `1` after 5-7 digits (e.g. `923100 l.` -> `9231001`).
  if (/[Li]\s*$/.test(value) || (/[lI]\s*$/.test(value) && value.replace(/\D/g, '').length < 5))
    return undefined
  const repaired = value.replace(/(\d)\s*[lI]\s*$/, '$11')
  const only = repaired.replace(/\D/g, '')
  // Real NSDAP membership numbers ran from 1 up to ~10.2 million (max 8 digits)
  // and never begin with zero; 9+ digit strings, values > 10.5M, 4+ consecutive
  // zeros (`8980000`, `6000005`), or 5+ identical digits (`7777777`) are dotted-line hallucinations.
  if (only.length < 4 || only.length > 8 || only.startsWith('0') || /0000/.test(only) || /(\d)\1{4,}/.test(only))
    return undefined
  const num = Number(only)
  if (!Number.isSafeInteger(num) || num > MAX_MEMBERSHIP_NUMBER)
    return undefined
  // Reject bare 4-digit calendar years (1918..1946) leaking from `Monatsmeldg.` / `Aufn.` stamps.
  if (num >= 1918 && num <= 1946)
    return undefined
  return only
}

// A conflicting date is withheld from the record, but it still
// matters when deciding whether OCR dropped digits from the number.
function isMembershipConsistentWithAdmission(membershipNumber: string, admissionDate: string | undefined, alternatives?: string[]): boolean {
  if (membershipNumber.length >= 5 || Number(membershipNumber) >= 10_000)
    return true
  for (const date of alternatives ?? (admissionDate ? [admissionDate] : [])) {
    const year = date.match(/(\d{2,4})$/)?.[1]
    if (year && Number(expandCardYear(year)) >= 1933)
      return false
  }
  return true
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
const FORM_WORDS = /\b(wohnung|wohnun|mohnung|ortsgr|gau|sau|beruf|geboren|geborene|geburtszeit|geburtsort|geb|ort|eingetr|ausgetr|mitgl|mitglieds?|name|zuname|vorname|nachname|verhe|ledig|aufn|aufnahm|monatsmeldg|hinweis|siehe|unter|datum|arzt|woman|nr|zurückgenommen|bemerkungen|gelöscht|ausgeschieden|ausgeschlossen|verzogen|gestorben|überwiesen|gestrichen|gestridien)\b/i

const NOBILIARY_PARTICLE_RE = /^(?:von|van|zu|de|v)$/i

/** Major German/Austrian/Reich cities that can leak into `given_name` when OCR shifts columns. */
const MAJOR_GERMAN_CITIES = new Set([
  'aachen', 'augsburg', 'berlin', 'bielefeld', 'bochum', 'braunschweig', 'bremen',
  'breslau', 'brünn', 'chemnitz', 'cottbus', 'danzig', 'dortmund', 'dresden',
  'duisburg', 'düsseldorf', 'elbing', 'erfurt', 'essen', 'frankfurt', 'freiburg',
  'gelsenkirchen', 'graz', 'halle', 'hamburg', 'hannover', 'heidelberg', 'innsbruck',
  'karlsruhe', 'kassel', 'kiel', 'köln', 'königsberg', 'leipzig', 'linz', 'lübeck',
  'magdeburg', 'mainz', 'mannheim', 'münchen', 'münster', 'nürnberg', 'osnabrück',
  'posen', 'potsdam', 'prag', 'preßburg', 'regensburg', 'rostock', 'salzburg',
  'stettin', 'stuttgart', 'ulm', 'wien', 'wiesbaden', 'wuppertal', 'würzburg',
])

const ALL_GERMAN_GIVEN_NAMES = new Set<string>(HISTORICAL_GERMAN_GIVEN_NAMES)

/**
 * Given names that are virtually never German surnames — used strictly to
 * detect reversed `GivenName Surname` cards (e.g. `Egon Ach` -> `Ach, Egon`).
 */
const UNAMBIGUOUS_GIVEN_NAMES = new Set([
  'Achim', 'Anneliese', 'Brigitte', 'Brunhilde', 'Charlotte', 'Christiane', 'Detlef',
  'Dieter', 'Dorothea', 'Edeltraud', 'Egon', 'Ekkehard', 'Eleonore', 'Elfriede',
  'Elisabeth', 'Franziska', 'Friederike', 'Gabriele', 'Gertrud', 'Hannelore',
  'Hartmut', 'Hedwig', 'Henriette', 'Herbert', 'Hildegard', 'Holger', 'Horst',
  'Ingeborg', 'Irmgard', 'Joachim', 'Josefine', 'Julius', 'Jürgen', 'Karoline', 'Katharina',
  'Kunigunde', 'Lieselotte', 'Lothar', 'Magdalena', 'Manfred', 'Margarete',
  'Marianne', 'Mathilde', 'Norbert', 'Philomena', 'Rainer', 'Rüdiger', 'Susanne',
  'Theresia', 'Volker', 'Waldemar', 'Waltraud', 'Wilhelmine', 'Winfried', 'Wolfgang',
])

export function looksLikeName(value: string): boolean {
  const v = value.trim()

  if (v.length < 2 || v.length > 40)
    return false

  if (/\d/.test(v) || FORM_WORDS.test(v) || /(.)\1{3,}/i.test(v))
    return false

  const tokens = v.split(/\s+/).filter(Boolean)
  if (tokens.length === 0 || tokens.length > 2)
    return false

  // Reject bare nobiliary particles (`Van`, `Von`, `De`, `Zu`) standing alone.
  const hasContentToken = tokens.some(tok => !NOBILIARY_PARTICLE_RE.test(tok.replace(/[.]+$/, '')))
  if (!hasContentToken)
    return false

  // A capital, then lowercase, at least three letters (plus nobiliary particles
  // like `von` / `v.` and accented German/French characters like `Abé`).
  return tokens.every((tok) => {
    const cleanTok = tok.replace(/[.]+$/, '')
    if (NOBILIARY_PARTICLE_RE.test(cleanTok))
      return true
    if (cleanTok.length > 26)
      return false
    // Reject horizontal-rule OCR hallucinations ("Snnnanmmunsann...", "Besnenseonunaenenennen", "Senuanaansensrnone").
    if (isRuleHallucination(cleanTok))
      return false
    // Reject impossible German OCR glitches: `Aährendt`, `Iibreeht`, `Saaoo`,
    // `Nlgeldinger`, and mid-word capitals without a hyphen (`AlScher`), while
    // preserving valid German triphthongs (`aue`, `eue`, `äue`, `eie`: `Bauer`, `Meier`, `Breuer`, `Asselmeier`).
    if (/^(?:Aä|Oö|Uü|Ii)|[aeiouäöü]{4,}|(?!(?:aue|eue|äue|eie|iee))[aeiouäöü]{3}/i.test(cleanTok))
      return false
    return cleanTok.split('-').every(part =>
      /^[A-ZÄÖÜ][a-zäöüßéèê][a-zäöüßéèê]+$/.test(part)
      && /[aeiouäöüy]/i.test(part)
      && !(/^[BCDFGHJKLMNPQRSTVWXZ][bcdfghjklmnpqrstvwxz]{2}/.test(part) && !VALID_TRIPLE_CONSONANT_START.test(part)),
    )
  })
}

const IMPOSSIBLE_GIVEN_ONSET_RE = /^(?:Tl|Dl|Dn|Tn|Bm|Bn|Bp|Dg|Dk|Dm|Dp|Dt|Fg|Fk|Fm|Fp|Gb|Gd|Gk|Gm|Gp|Gt|Kb|Kd|Kg|Km|Kp|Kt|Lb|Ld|Lg|Lk|Lm|Lp|Lt|Mb|Md|Mg|Mk|Mp|Mt|Nb|Nd|Ng|Nk|Np|Nt|Pb|Pd|Pg|Pk|Pm|Pt|Rb|Rd|Rg|Rk|Rm|Rp|Rt|Tb|Td|Tg|Tk|Tm|Tp|Vb|Vd|Vg|Vk|Vm|Vp|Vt|Wb|Wd|Wg|Wk|Wm|Wp|Wt|Zb|Zd|Zg|Zk|Zm|Zp|Zt)[a-zäöüß]/

function isValidGivenName(
  value: string | undefined,
  context: { birth_place?: string, local_group?: string } = {},
): value is string {
  if (!value || !looksLikeName(value))
    return false
  const trimmed = value.trim()
  const lower = trimmed.toLowerCase()
  if (OCR_NOISE_WORDS.has(lower) || IMPOSSIBLE_GIVEN_ONSET_RE.test(trimmed))
    return false
  if (MAJOR_GERMAN_CITIES.has(lower))
    return false
  if (context.birth_place && context.birth_place.toLowerCase() === lower)
    return false
  if (context.local_group && context.local_group.toLowerCase() === lower)
    return false
  return true
}

const GIVEN_NAME_OCR_REPAIRS: Record<string, string> = {
  Adalber: 'Adalbert',
  Ausust: 'August',
  Beimut: 'Helmut',
  Blöriede: 'Elfriede',
  Charloite: 'Charlotte',
  Clar: 'Clara',
  Ernset: 'Ernst',
  Jehann: 'Johann',
  Joha: 'Johann',
  Jonann: 'Johann',
  Kichsel: 'Michael',
  Myxgret: 'Margret',
  Slisabeth: 'Elisabeth',
  Vran: 'Franz',
  Zrich: 'Erich',
}

const SURNAME_OCR_REPAIRS: Record<string, string> = {
  Aberminn: 'Abermann',
  Abnert: 'Ahnert',
  Acherbach: 'Achenbach',
  Ackernann: 'Ackermann',
  Ackeruann: 'Ackermann',
  Ackerzann: 'Ackermann',
  Adameyz: 'Adametz',
  Adamictg: 'Adamietz',
  Adan: 'Adam',
  Adanetz: 'Adametz',
  Adanietz: 'Adamietz',
  Adexander: 'Alexander',
  Adlborn: 'Ahlborn',
  Agolphs: 'Adolphs',
  Ahiborn: 'Ahlborn',
  Akberti: 'Alberti',
  Albere: 'Albers',
  Alders: 'Albers',
  Aldrecht: 'Albrecht',
  Alnert: 'Ahnert',
  Alsches: 'Alscher',
  Alsohänger: 'Alschinger',
  Anderitann: 'Andermann',
  Aokernann: 'Ackermann',
  Arberti: 'Alberti',
  Aschengeschwandtmer: 'Aschengeschwandtner',
  Aschex: 'Ascher',
}

function repairSurnameOcr(surname: string): string {
  // Normalize typewriter shift-bounce (`AScher` -> `Ascher`), Fraktur `oht` -> `cht`, `tsoh` -> `tsch`, `meler` -> `meier`.
  const shiftFixed = surname.replace(/^ASch([a-zäöüß]{2,})$/, 'Asch$1')
  const repaired = shiftFixed
    .replace(/oht$/, 'cht')
    .replace(/tsoh$/, 'tsch')
    .replace(/meler$/, 'meier')
  return SURNAME_OCR_REPAIRS[repaired] ?? repaired
}

export function matchesRollInitial(surname: string, rollInitial: string | undefined): boolean {
  if (!rollInitial || !/^[A-ZÄÖÜ]$/i.test(rollInitial))
    return true
  const target = rollInitial.toUpperCase()
  const tokens = surname.trim().split(/\s+/).filter(Boolean)
  const main = tokens.length >= 2 && NOBILIARY_PARTICLE_RE.test(tokens[0]!.replace(/\.$/, ''))
    ? tokens[1]!
    : tokens[0] ?? ''
  if (!main)
    return false
  const ch = main[0]!.toUpperCase()
  if (ch === target)
    return true
  if (target === 'A' && ch === 'Ä')
    return true
  if (target === 'O' && ch === 'Ö')
    return true
  if (target === 'U' && ch === 'Ü')
    return true
  if ((target === 'C' && ch === 'K') || (target === 'K' && ch === 'C'))
    return true
  if ((target === 'F' && ch === 'V') || (target === 'V' && ch === 'F'))
    return true
  if ((target === 'I' && ch === 'J') || (target === 'J' && ch === 'I'))
    return true
  return false
}

function repairGivenNameOcr(given: string | undefined): string | undefined {
  if (!given)
    return undefined
  return GIVEN_NAME_OCR_REPAIRS[given] ?? given
}

function splitName(value: string, source: 'ocr' | 'transcription' = 'ocr'): { surname?: string, given_name?: string } {
  const cleaned = value.normalize('NFC').replace(/[^A-Za-zÄÖÜäöüßéèê,\s-]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned)
    return {}

  // A real family name can be one edit away from a frequent OCR error.
  // Separate word order from spelling so confirmed text survives reindexing.
  const result = (family: string | undefined, given?: string) => ({
    surname: family && source === 'ocr' ? repairSurnameOcr(family) : family || undefined,
    given_name: source === 'ocr' ? repairGivenNameOcr(given) : given || undefined,
  })

  if (cleaned.includes(',')) {
    const [a, b] = cleaned.split(',').map(x => x.trim())
    return result(a, b)
  }

  const parts = cleaned.split(' ').filter(t => t.length > 1)
  if (parts.length === 0)
    return {}

  if (source === 'transcription' && parts.length >= 2 && NOBILIARY_PARTICLE_RE.test(parts[0]!))
    return result(parts.slice(0, 2).join(' '), parts.slice(2).join(' '))

  // Flip unambiguous `GivenName Surname` cards (e.g. `Egon Ach` -> `Ach, Egon`).
  if (parts.length === 2 && UNAMBIGUOUS_GIVEN_NAMES.has(parts[0]!) && !ALL_GERMAN_GIVEN_NAMES.has(parts[1]!))
    return result(parts[1], parts[0])

  return result(parts[0], parts.slice(1).join(' '))
}

function readNameField(raw: string, matched: string) {
  // On the Zu- und Vorname forms the OCR often captures a fragment
  // followed by unrelated text. Require the complete pair before any
  // spelling repair or punctuation removal can turn it into a name.
  if (/^zu[ .-]*und[ .-]*vorname\b/i.test(matched)) {
    const pair = raw.trim().match(/^(\p{Lu}[\p{L}-]+),?[ \t]+(\p{Lu}[\p{L}-]+)$/u)
    if (!pair || !ALL_GERMAN_GIVEN_NAMES.has(pair[2]!))
      return undefined
    return { surname: pair[1]!, given_name: pair[2]! }
  }
  return splitName(raw)
}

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
    /\b(?:Zuname|Zu[ .-]*und[ .-]*Vorname)\b/i,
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
 * Choose the primary profile for a card: respect the roll's `profile` hint when
 * labels are sparse, but let the frame's own printed form markers win when one
 * layout clearly dominates (NARA MFOK rolls routinely carry interleaved MFKL cards!).
 */
function resolvePrimaryProfile(text: string, hint?: CardProfile): CardProfile {
  const mfokScore = PROFILE_MARKERS.MFOK.reduce((n, m) => n + (m.test(text) ? 1 : 0), 0)
  const mfklScore = PROFILE_MARKERS.MFKL.reduce((n, m) => n + (m.test(text) ? 1 : 0), 0)
  if (mfklScore >= mfokScore + 2)
    return 'MFKL'
  if (mfokScore >= mfklScore + 2)
    return 'MFOK'
  return hint ?? (mfokScore > mfklScore ? 'MFOK' : 'MFKL')
}

function toGlobalRegex(re: RegExp): RegExp {
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`
  return new RegExp(re.source, flags)
}

// OCR may repeat a field across passes or read the adjacent card.
// Keep the preferred spelling only if every valid reading agrees.
function matchCardDate(text: string, primary: CardProfile, field: CardDate, conflicts?: DateConflicts, membership?: string): string | undefined {
  const alt = primary === 'MFOK' ? 'MFKL' : 'MFOK'
  const fragments = new Set<string>()
  let first: string | undefined
  let conflict = false
  for (const profile of [primary, alt] as const) {
    for (const match of text.matchAll(toGlobalRegex(PROFILES[profile][field]))) {
      // A date fragment or an unlabeled stamp on another row may
      // belong to a different event on the same card.
      if (/[\r\n]/.test(match[0]))
        continue
      const date = cleanDate(match[1], field === 'birth' ? 'birth' : 'party')
      if (!date)
        continue
      fragments.add(match[1]!)
      if (first && normalizeGermanDate(first) !== normalizeGermanDate(date))
        conflict = true
      first ??= date
    }
  }
  if (first && field === 'admission') {
    for (const match of text.matchAll(toGlobalRegex(entryChallenge))) {
      if (/[\r\n]/.test(match[0]))
        continue
      // Dotted leaders survive flattened rows, including remarks.
      // A date quoted in a remark is not a second field reading.
      const prefix = text.slice(0, match.index)
      if (/\bbemerkung(?:en)?\b[^|\r\n]*$/i.test(prefix))
        continue
      if (!/(?:^|[|\r\n])[ \t]*$/.test(prefix)) {
        if (/^aufnahme\b/i.test(match[0])) {
          const stamp = prefix.match(/\b(\d{4,8})[. \t]*$/)
          if (!stamp || stamp[1] !== membership)
            continue
        }
        else if (!match[0].includes('..')) {
          continue
        }
      }
      const date = cleanDate(match[1], 'party')
      if (date && normalizeGermanDate(first) !== normalizeGermanDate(date)) {
        fragments.add(match[1]!)
        conflict = true
      }
    }
  }
  if (conflict) {
    if (conflicts)
      conflicts[field] = [...fragments]
    return undefined
  }
  return first
}

/**
 * Scan every occurrence across both OCR passes in `primary` profile first and
 * then `alt` profile, returning the first capture that actually passes `validate`.
 * Prevents a garbled Pass-1 hit or wrong-profile stub from shadowing a clean Pass-2 value!
 */
function matchFirstValidated<T>(
  text: string,
  primary: CardProfile,
  getter: (set: LabelSet) => RegExp | undefined,
  validate: (raw: string, matched: string) => T | undefined,
): T | undefined {
  const alt: CardProfile = primary === 'MFOK' ? 'MFKL' : 'MFOK'
  for (const prof of [primary, alt]) {
    const re = getter(PROFILES[prof])
    if (!re)
      continue
    for (const m of text.matchAll(toGlobalRegex(re))) {
      const cap = m[1]
      if (!cap)
        continue
      const validated = validate(cap, m[0])
      if (validated !== undefined)
        return validated
    }
  }
  return undefined
}

// Every number pattern ends at the captured field. Check the surrounding
// text before accepting even a plausible short number. Otherwise a second
// pattern without a label can pick up the same damaged prefix again.
function damagedStamp(text: string, match: RegExpMatchArray): boolean {
  const raw = match[1]!
  const end = match.index! + match[0].length
  const tail = text.slice(end)
  const before = text.slice(0, end - raw.length)
  if (/\d\D*[\r\n]\D*\d/.test(raw) || /\?[ \t]*$/.test(before) || tail.startsWith('?'))
    return true
  // A closing arc may be all that remains of a digit. Keep a pair
  // of brackets around a number, never one inside the number.
  if (raw.includes(')') && (!/\([ \t]*$/.test(before) || !/^[^)]*\)[.,\s]*$/.test(raw)))
    return true
  const rest = /[il]$/i.test(raw) ? raw.slice(-1) + tail : tail
  // A stroke between two groups of digits can be a broken digit. The
  // label patterns also consume whitespace, including a final newline
  // before the next OCR pass. Only inspect strokes on this line.
  if (/\d[ \t.,]*[%/\\-][ \t]*$/.test(before))
    return true
  if (/[\r\n]\D*$/.test(raw))
    return false
  if (/^[ \t]*[\p{L}\p{Ps}\p{Pe}%?/\\-][ \t.,]*\d/u.test(rest))
    return true
  // A faded last digit can leave only a quote or an arc before
  // the next printed label. Exclude ordinary separators and notes.
  if (/^[ \t]*[\p{Ps}\p{Pe}\p{Pi}\p{Pf}<>"'%?]+[ \t.,]*(?:aufn|eingetr|(?:vor|zu)[ .-]*und)/iu.test(tail))
    return true
  return /\d$/.test(raw) && (/^\p{L}(?=[\s.,]|$)/u.test(tail) || tail.startsWith(')'))
}

/**
 * Extract the best validated membership number across both OCR passes and both
 * form profiles (preferring the longest valid digit sequence when one OCR pass
 * dropped a digit, plus MFOK pre-label stamped numbers immediately before `Mitglieds Nr.`).
 */
function extractBestMembershipNumber(text: string, primary: CardProfile, purpose: 'reading' | 'boundary' = 'reading'): string | undefined {
  const alt: CardProfile = primary === 'MFOK' ? 'MFKL' : 'MFOK'
  let best: string | undefined
  let damagedLength = 0
  for (const prof of [primary, alt]) {
    const re = PROFILES[prof].membership
    for (const m of text.matchAll(toGlobalRegex(re))) {
      const num = digits(m[1])
      if (!num)
        continue
      if (damagedStamp(text, m)) {
        damagedLength = Math.max(damagedLength, num.length)
        continue
      }
      if (!best || num.length > best.length)
        best = num
    }
  }
  // A damaged labeled reading must not cause a shorter fragment or
  // an unrelated unlabeled stamp elsewhere on the frame to win.
  if (damagedLength > (best?.length ?? 0))
    return undefined
  if (best)
    return best
  function fallback(match: RegExpMatchArray) {
    // A date can sit immediately above an empty number or name heading.
    // Look left of the digits even when the match starts on the next line.
    const start = match.index! + match[0].length - match[1]!.length
    // Retain the layout hint for splitting forms, never for associating
    // names or other fields with a membership number.
    if (purpose === 'reading' && /\b(?:(?:wieder)?aufn(?:ahme)?|(?:wieder)?eingetr(?:eten)?|ausgetr(?:eten)?|geb[. \t-]*dat(?:um)?|geboren)[.,: \t-]*(?:\r?\n[ \t]*)?$/i.test(text.slice(0, start)))
      return undefined
    return damagedStamp(text, match) ? undefined : digits(match[1])
  }
  // MFOK cards often stamp the membership number on the line immediately above `Mitglieds Nr.`
  // or directly before `Vor- und Zuname` when `Mitglieds Nr.` was smudged (`AitliedeNe 199533. Vorund Zume`).
  const preLabel = text.match(/(?:^|[\n\s-])([1-9]\d{4,7})(?=\s+[^\n]{0,45}mit[gq]?[l1i](?:ieds)?\s*[.\s-]*nr)/i)
  if (preLabel?.[1])
    return fallback(preLabel)
  const preZuname = text.match(/(?:[MA]i[tg]?[gq]?[l1ie][a-z]{0,6}\s*[.\s-]*[NMU]?[reou]\s*|(?:\n|^)[^\n]{0,16})\b([1-9]\d{4,7})\b(?=[.\s,:;_-]{0,6}(?:[vy]or[\s.-]*u?n?d|w?i?z[uv]n?a?m))/i)
  if (preZuname?.[1])
    return fallback(preZuname)
  // MFKL cards often stamp the bold 6-7 digit membership number directly between
  // `Geb.-Datum:`/`Geb.-Ort:` and `Aufn.:`/`Aufnahme beantragt` when the left-edge `Nr.:` label was faint
  // (e.g. `ge: 929050% gufnzle`, `a: 1299941 aumcl`, `n: 4846572 auina`, `as 6984201,. aum`).
  if (primary === 'MFKL') {
    // The number comes before the admission date. A greedy prefix
    // can swallow the stamp and leave a compact date as the reading.
    // Keep two long groups unresolved without a clear field boundary.
    function stamp(match: RegExpMatchArray) {
      const end = match.index! + match[0].length
      const prefix = match[0].slice(0, -match[1]!.length).split('\n').at(-1)!
      const tail = text.slice(end).split(/[\r\n]/, 1)[0]!
      if (/[\d?]/.test(prefix) || /\baufn(?:ahme)?\b/i.test(prefix)
        || (/\d{5,}/.test(tail) && !/^[\s.:,-]*aufn(?:ahme)?\b/i.test(tail)))
        return undefined
      return fallback(match)
    }
    const mfklStamped = text.match(/[OGB]eb[e.\-,]{0,3}\s*(?:Datum|Dat\.?|Ort)[^\n]{0,90}\n[^\n]{0,20}?\b([1-9]\d{5,7})\b(?=(?:[^\n]*\n){1,3}[^\n]{0,35}(?:aufn|beantragt|wiederaufn))/i)
    if (mfklStamped?.[1])
      return stamp(mfklStamped)
    const preAntrag = text.match(/(?:^|\n)[^\n]{0,16}?\b([1-9]\d{5,7})\b(?=[^\n]{0,40}\n[^\n]{0,20}aufnahme\s+be[au]ntragt)/i)
    if (preAntrag?.[1])
      return stamp(preAntrag)
    const preAufn = text.match(/(?:^|\n)[^\n]{0,12}?\b([1-9]\d{5,7})\b(?=[%\s.,:;]{0,4}(?:au[ifjlm][nma]|gufn|auf|vum))/i)
    if (preAufn?.[1])
      return stamp(preAufn)
  }
  return undefined
}

// Some passes lose the colon after Name. The older layout starts
// with Mitglieds Nr. and places the name to its right.
// OCR can fuse a stray capital with Name or damage the membership
// label while leaving a number followed by the old name label intact.
// Recognize a damaged typed name label wherever the name reader can
// use it. On the older form Nr can run into the first digit, or the
// dotted line can interrupt Zuname immediately after Vor- und.
const cardHeading = /\b(?:[A-Z]?Name\b|[MN][ao]m[eco]s?(?=[ \t]*[.:,;‘’'"„-])|^[^|\n]{0,16}\b[1-9]\d{3,6}[\dlI]\b(?=[.: -]*Vor[ .-]*und\b[^|\n]{0,10}\bZun[a-z]{1,3}me\b)|Mitglieds[.\s-]*Nr(?=\b|\d)(?=[^|\n]{0,46}\b(?:Vor-?\s*und\s*Zuname|Zuname|Vorname)\b))/gm
const startsWithHeading = new RegExp(`^${cardHeading.source}`)

// A lost Name label can leave the next card's birth and number below the
// previous card's final rows. A right-hand address column alone is normal.
function separateForms(section: string): string[] {
  const ends = [...section.matchAll(/\b(?:ge[sſ]torben|[bv]emerkungen)\b/gi)]
  if (!ends.length)
    return [section]

  const parts: string[] = []
  let start = 0
  for (const [i, match] of ends.entries()) {
    const after = match.index + match[0].length
    const tail = section.slice(after, ends[i + 1]?.index)
    const row = tail.search(/\bgeb[.,-]{0,3}\s*(?:dat(?:um)?|ort)\b/i)
    if (row < 0 || !extractBestMembershipNumber(tail.slice(row), 'MFKL', 'boundary'))
      continue
    parts.push(section.slice(start, after))
    // A trailing address may still belong to the previous form. Resume
    // only at a new heading or at the birth row itself.
    const name = tail.search(cardHeading)
    start = after + (name >= 0 && name < row ? name : row)
  }
  parts.push(section.slice(start))
  return parts
}

// Even when the cursive name heading is unreadable, the paired exit
// and re-entry labels identify an older form before a typed card.
function hasOldFormRows(text: string): boolean {
  return /\bAusgetreten\b[\s\S]{0,90}\bWiedereingetr/i.test(text)
}

// A second Name heading can survive even when the number beneath it
// disappears. Only combine sections tied to the same printed number.
function numberedCardText(text: string, primary: CardProfile, membership: string): string {
  const headings = [...text.matchAll(cardHeading)].filter((heading, i, all) => {
    // Two OCR lines can repeat the same label. Keep a bare second
    // label only with an immediately preceding name-only line.
    if (!i || !/^Name[ \t]*:[ \t]*\r?\n/.test(text.slice(heading.index)))
      return true
    const previous = text.slice(all[i - 1]!.index, heading.index)
    return !/^[MN][ao]m[eco]s?:[ \t]*\p{Lu}[\p{L}-]+[ \t]+\p{Lu}[\p{L}-]+[ \t]*\r?\n$/u.test(previous)
  })
  const leading = headings.length ? text.slice(0, headings[0]!.index) : ''
  const previousCard = hasOldFormRows(leading)
  const parts = headings.length < 2 && !previousCard
    ? separateForms(text)
    : headings.flatMap((heading, i) => separateForms(text.slice(heading.index, headings[i + 1]?.index)))
  if (previousCard)
    parts.unshift(leading)
  if (parts.length < 2)
    return text

  const sections = parts.map(section => ({ section, number: extractBestMembershipNumber(section, primary) }))
  const numbered = sections.filter(row => row.number === membership).map(row => row.section).join('\n')

  // A second pass may complete a truncated given name. Retain only a
  // unique completion of the same surname and prefix, never its fields.
  const nameLabel = PROFILES.MFKL.name
  if (!nameLabel)
    return numbered
  const name = numbered.match(nameLabel)?.[1]
  const prefix = name && splitName(name).given_name
  if (!name || !prefix || prefix.length < 3 || ALL_GERMAN_GIVEN_NAMES.has(prefix))
    return numbered
  const completions = new Map<string, string>()
  for (const row of sections) {
    if (row.number)
      continue
    const match = row.section.match(nameLabel)
    const candidate = match?.[1]
    if (match && candidate?.startsWith(name) && ALL_GERMAN_GIVEN_NAMES.has(splitName(candidate).given_name || ''))
      completions.set(candidate, match[0])
  }
  return completions.size === 1 ? numbered + '\n' + [...completions.values()][0] : numbered
}

function scoreCardConfidence(
  ocrConfidence: number,
  supportingFieldCount: number,
  options: { htrName?: boolean, htrMembership?: boolean, verifiedGivenName?: boolean } = {},
): number {
  if (options.htrName && options.htrMembership)
    return Math.min(98, Math.max(ocrConfidence, 92))
  if (options.htrName) {
    // Human-confirmed HTR name plus a validated printed membership number read
    // from the frame: when OCR is legible (>= 55), a human-verified name +
    // printed membership number meets REVIEW_THRESHOLD (72+) even before extra
    // cursive fields are transcribed, scaling up to full base confidence with
    // supporting fields. Low-OCR frames (< 55) still require >= 1 supporting field.
    const base = Math.max(ocrConfidence, 92)
    const floor = ocrConfidence >= 55 ? 0.78 : 0.70
    const completeness = floor + (1.0 - floor) * (Math.min(supportingFieldCount, 3) / 3)
    return Math.round(base * completeness)
  }
  // Pure OCR: require both legible OCR and supporting fields beyond bare
  // surname + number. When a printed card recovers a verified German given name
  // alongside >= 2 extra validated fields (3+ supporting fields total) on a
  // legible scan (>= 64), margin noise no longer disqualifies it.
  if (options.verifiedGivenName && supportingFieldCount >= 3 && ocrConfidence >= 64) {
    if (supportingFieldCount >= 4)
      return Math.max(ocrConfidence, 70)
    return Math.round(ocrConfidence)
  }
  const completeness = 0.55 + 0.45 * (Math.min(supportingFieldCount, 4) / 4)
  return Math.round(ocrConfidence * completeness)
}

/**
 * Parse one card. Returns null when there is not enough to identify a person.
 *
 * A membership number alone is not a record anyone can use or contest, and a
 * surname alone is not one anyone can trust, so both are required.
 */
export function parseCard(rawText: string, ocrConfidence: number, profile?: CardProfile, rollInitial?: string): ParsedCard | null {
  if (!rawText || rawText.trim().length < 20)
    return null

  const frame = rawText.replace(/\u00A0/g, ' ')
  const primary = resolvePrimaryProfile(frame, profile)
  const membership_number = extractBestMembershipNumber(frame, primary)
  if (!membership_number)
    return null
  const text = numberedCardText(frame, primary, membership_number)

  let parsedName: { surname?: string, given_name?: string } | undefined
  {
    const alt: CardProfile = primary === 'MFOK' ? 'MFKL' : 'MFOK'
    for (const prof of [primary, alt]) {
      const re = PROFILES[prof].name
      if (!re)
        continue
      for (const m of text.matchAll(toGlobalRegex(re))) {
        const cap = m[1]
        if (!cap)
          continue
        const sp = readNameField(cap, m[0])
        if (!sp?.surname || !looksLikeName(sp.surname) || MAJOR_GERMAN_CITIES.has(sp.surname.toLowerCase()))
          continue
        if (!parsedName) {
          parsedName = sp
        }
        else if (
          (!parsedName.given_name || !ALL_GERMAN_GIVEN_NAMES.has(parsedName.given_name))
          && sp.given_name
          && ALL_GERMAN_GIVEN_NAMES.has(sp.given_name)
          && sp.surname.toLowerCase() === parsedName.surname?.toLowerCase()
        ) {
          // Prefer the OCR pass that recovered a complete verified German given name (`Günther` over `Günt`).
          parsedName = sp
        }
      }
      if (parsedName && parsedName.given_name && ALL_GERMAN_GIVEN_NAMES.has(parsedName.given_name))
        break
    }
  }
  // When a typist typed the person's name slightly ABOVE the printed `Name:` baseline
  // (common on 1938-1944 MFKL cards), check the line immediately preceding `Name:`.
  if (!parsedName && primary === 'MFKL') {
    const above = text.match(/(?:^|\n)[^\n]{0,8}\b([A-ZÄÖÜ][a-zäöüß]{2,24}(?:\s+[A-ZÄÖÜ][a-zäöüß]{2,24})?)\s*\n\s*[MN][ao]m[ecor]/i)
    if (above?.[1]) {
      const sp = splitName(above[1])
      if (sp.surname && looksLikeName(sp.surname) && !MAJOR_GERMAN_CITIES.has(sp.surname.toLowerCase()) && matchesRollInitial(sp.surname, rollInitial))
        parsedName = sp
    }
  }
  let surname = parsedName?.surname
  let given_name = parsedName?.given_name

  // A membership number with an unreadable name is not a record about anyone.
  // Refusing here keeps the page and its raw text for a later, better pass.
  if (!surname || !looksLikeName(surname) || MAJOR_GERMAN_CITIES.has(surname.toLowerCase()))
    return null

  // Enforce alphabetical cabinet consistency on pure-OCR cards (e.g. `A0001..A0017` -> `A`):
  // if `surname` is a German given name and `given_name` matches the roll initial (`Otto Albrecht`
  // on roll `A0016`), flip them to `Albrecht, Otto`; otherwise refuse the garbled non-roll reading!
  if (rollInitial && !matchesRollInitial(surname, rollInitial)) {
    if (given_name && matchesRollInitial(given_name, rollInitial) && ALL_GERMAN_GIVEN_NAMES.has(surname)) {
      const flippedSurname = repairSurnameOcr(given_name)
      const flippedGiven = repairGivenNameOcr(surname)
      if (!looksLikeName(flippedSurname))
        return null
      surname = flippedSurname
      given_name = flippedGiven
    }
    else {
      return null
    }
  }

  const conflicts: DateConflicts = {}
  const rawResidence = matchFirstValidated(text, primary, set => set.residence, cleanResidence)
  const fields = {
    profession: matchFirstValidated(text, primary, set => set.profession, cleanProfession)
      || recoverProfessionFromGeborene(text)
      || matchFirstValidated(text, primary, set => set.residence, recoverProfessionFromResidence),
    birth_date: matchCardDate(text, primary, 'birth', conflicts),
    birth_place: matchFirstValidated(text, primary, set => set.birthPlace, cleanPlace),
    admission_date: matchCardDate(text, primary, 'admission', conflicts, membership_number),
    application_date: matchCardDate(text, primary, 'application', conflicts),
    local_group: matchFirstValidated(text, primary, set => set.localGroup, cleanPlace),
    residence: rawResidence
      && rawResidence.toLowerCase() !== surname.toLowerCase()
      && !rawResidence.toLowerCase().startsWith(`${surname.toLowerCase()} `)
      ? rawResidence
      : undefined,
  }

  if (!isMembershipConsistentWithAdmission(membership_number, fields.admission_date, conflicts.admission))
    return null

  const validGivenName = isValidGivenName(given_name, fields) ? given_name : ''
  // For pure-OCR surname-only matches (no verified given name), refuse non-surname occupation
  // words (`Hausfrau`, `Bausfrau`, `Arbeiter`, `Angestellter`, `Rentner`, `Witwe`) or unambiguous
  // given names (`Julius`) that leaked into `Name:` (keeping real German surnames like `Schlosser`).
  if (!validGivenName && (NON_SURNAME_OCCUPATIONS.has(surname.toLowerCase()) || UNAMBIGUOUS_GIVEN_NAMES.has(surname)))
    return null
  const supporting = (validGivenName ? 1 : 0) + Object.values(fields).filter(Boolean).length
  const parse_confidence = scoreCardConfidence(ocrConfidence, supporting, {
    verifiedGivenName: Boolean(validGivenName && ALL_GERMAN_GIVEN_NAMES.has(validGivenName)),
  })

  return {
    membership_number,
    surname,
    // A given name that does not read as one is dropped rather than stored:
    // the surname and number are what identify the record, and a field of
    // form vocabulary is worse than an empty one.
    given_name: validGivenName,
    ...fields,
    ...(Object.keys(conflicts).length ? { date_conflicts: conflicts } : {}),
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
  rollInitial?: string,
): ParsedCard | null {
  const hasHtr = Object.values(htr).some(v => Boolean(String(v ?? '').trim()))
  if (!hasHtr)
    return parseCard(rawText, ocrConfidence, profile, rollInitial)

  const frame = (rawText || '').replace(/\u00A0/g, ' ')
  const primary = resolvePrimaryProfile(frame, profile)
  // A supplied reading containing a gap must remain unresolved. Neither
  // OCR character repair nor the other card's number can fill that gap.
  let htrMembership: string | undefined
  if (htr.membership?.trim()) {
    try {
      htrMembership = String(normalizeMembershipNumber(htr.membership))
    }
    catch {
      return null
    }
  }
  const membership_number = htrMembership || extractBestMembershipNumber(frame, primary)
  if (!membership_number)
    return null
  const text = numberedCardText(frame, primary, membership_number)

  const htrName = htr.name ? cleanHtrNameReading(htr.name) : ''
  const ocrParsed = matchFirstValidated(text, primary, set => set.name, (raw, matched) => {
    const sp = readNameField(raw, matched)
    return sp?.surname && looksLikeName(sp.surname) ? sp : undefined
  })
  const parsedName = htrName ? splitName(htrName, 'transcription') : (ocrParsed ?? {})
  let surname = parsedName.surname
  let given_name = parsedName.given_name
  // When a volunteer confirmed only the handwritten surname (`Ackermann`, `Arendt`)
  // and full-page printed OCR cleanly recovered a known German given name on the
  // same line, retain that verified given name (never adopting raw OCR gibberish).
  if (htrName && !given_name && ocrParsed) {
    const candidate = ocrParsed.given_name
      || (ocrParsed.surname && ocrParsed.surname.toLowerCase() !== surname?.toLowerCase() ? ocrParsed.surname : undefined)
    if (candidate && candidate.toLowerCase() !== surname?.toLowerCase() && ALL_GERMAN_GIVEN_NAMES.has(candidate))
      given_name = candidate
  }

  if (!surname || !looksLikeName(surname))
    return null

  // Enforce roll-letter check only when the surname came from pure OCR (never blocking human-confirmed HTR names).
  if (!htrName && rollInitial && !matchesRollInitial(surname, rollInitial)) {
    if (given_name && matchesRollInitial(given_name, rollInitial) && ALL_GERMAN_GIVEN_NAMES.has(surname)) {
      const flippedSurname = repairSurnameOcr(given_name)
      const flippedGiven = repairGivenNameOcr(surname)
      if (!looksLikeName(flippedSurname))
        return null
      surname = flippedSurname
      given_name = flippedGiven
    }
    else {
      return null
    }
  }

  const conflicts: DateConflicts = {}
  const rawResidence = matchFirstValidated(text, primary, set => set.residence, cleanResidence)
  const fields = {
    profession: cleanProfession(htr.profession)
      || matchFirstValidated(text, primary, set => set.profession, cleanProfession)
      || (htr.geborene ? undefined : recoverProfessionFromGeborene(text))
      || matchFirstValidated(text, primary, set => set.residence, recoverProfessionFromResidence),
    birth_date: matchCardDate(text, primary, 'birth', conflicts),
    birth_place: cleanPlace(htr.birth_place) || matchFirstValidated(text, primary, set => set.birthPlace, cleanPlace),
    admission_date: matchCardDate(text, primary, 'admission', conflicts, membership_number),
    application_date: matchCardDate(text, primary, 'application', conflicts),
    local_group: matchFirstValidated(text, primary, set => set.localGroup, cleanPlace),
    residence: rawResidence
      && rawResidence.toLowerCase() !== surname.toLowerCase()
      && !rawResidence.toLowerCase().startsWith(`${surname.toLowerCase()} `)
      ? rawResidence
      : undefined,
  }

  if (!htrMembership && !isMembershipConsistentWithAdmission(membership_number, fields.admission_date, conflicts.admission))
    return null

  const remarksParts: string[] = []
  if (htr.geborene?.trim())
    remarksParts.push(`geb. ${htr.geborene.trim()}`)
  if (htr.verehelichte?.trim())
    remarksParts.push(`verh. ${htr.verehelichte.trim()}`)

  const validGivenName = isValidGivenName(given_name, fields) ? given_name : ''
  // For pure-OCR surname-only matches (no human-confirmed HTR name and no verified given name),
  // refuse non-surname occupation words (`Hausfrau`, `Bausfrau`, `Arbeiter`) or unambiguous given names (`Julius`).
  if (!htrName && !validGivenName && (NON_SURNAME_OCCUPATIONS.has(surname.toLowerCase()) || UNAMBIGUOUS_GIVEN_NAMES.has(surname)))
    return null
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
    ...(Object.keys(conflicts).length ? { date_conflicts: conflicts } : {}),
    ...(remarksParts.length > 0 ? { remarks: remarksParts.join('; ') } : {}),
    nara_source: 'NARA RG 242, series 12044361',
    parse_confidence,
  }
}

function isOcrNumberVariant(a: string, b: string): boolean {
  if (a === b)
    return true
  // Same-length 1-2 digit OCR substitution across two passes of the same card
  // (e.g. `9281335` vs `9281333`, `733261` vs `793261`, `9240127` vs `9240141`).
  if (a.length === b.length && a.length >= 5) {
    let diffs = 0
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i])
        diffs++
    }
    if (diffs <= 2)
      return true
  }
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a]
  if (longer.length - shorter.length > 3 || shorter.length < 4)
    return false
  if (longer.startsWith(shorter) || longer.endsWith(shorter))
    return true
  let si = 0
  for (let li = 0; li < longer.length && si < shorter.length; li++) {
    if (longer[li] === shorter[si])
      si++
  }
  return si === shorter.length
}

// Two people filed under the same full name can have consecutive stamps.
// Require separate form headings and differences in at least two parts of
// the birth date so a single misread day, month or year cannot split a pass.
function consecutiveCards(parts: string[], numbers: (string | undefined)[]): boolean {
  if (parts.length !== 2 || !numbers[0] || !numbers[1] || Math.abs(Number(numbers[0]) - Number(numbers[1])) !== 1)
    return false
  if (!parts.every(part => startsWithHeading.test(part)))
    return false
  const [first, second] = parts.map((part) => {
    const date = matchCardDate(part, detectProfile(part), 'birth')
    return normalizeGermanDate(date)?.split('-')
  })
  return !!first && !!second && first.filter((value, i) => value !== second[i]).length >= 2
}

/**
 * Cards per page.
 *
 * A frame usually holds one card (sometimes represented by two merged OCR
 * passes of that same card) and occasionally two distinct cards. Look for
 * distinct numbers or two different printed forms. Never sever a leading
 * `Name:` top half from its `Mitgl.-Nr.:` bottom half.
 */
export function splitCards(rawText: string): string[] {
  if (!rawText)
    return []

  const extractNumber = (chunk: string): string | undefined =>
    extractBestMembershipNumber(chunk, detectProfile(chunk), 'boundary')

  const headingBoundary = new RegExp(`(?=${cardHeading.source})`, 'm')
  for (const boundary of [
    headingBoundary,
    /(?=mitgl(?:ieds)?[.\s-]*(?:nr|no))/i,
    /(?=(?:^|\n|\s)[MN][ao]me\s*[.:,;‘’'"„-]{1,4}\s*[A-ZÄÖÜ])/i,
  ]) {
    const parts = rawText.split(boundary).filter(p => p.trim().length > 20)
    if (parts.length < 2)
      continue
    // These headings belong to different layouts. A damaged stamp on
    // the older form cannot disqualify a number on the application.
    if (boundary === headingBoundary && parts.length === 2
      && parts.some(p => /^Mitglieds[.\s-]*Nr\b[^\n|]{0,46}\b(?:Vor[ .-]*und[ .-]*Zuname|Zu[ .-]*und[ .-]*Vorname)\b/i.test(p))
      && parts.some(p => /^Name\b/i.test(p) && /\bAufnahme\s+beantragt\b/i.test(p)))
      return parts
    const partNumbers = parts.map(extractNumber)
    // Never sever an MFKL top half (`Name: ...` without a membership number) from
    // repeated `Mitgl.-Nr.:` OCR passes below it.
    if (!partNumbers[0] && /[MN][ao]m[eco]\s*[.:]{0,2}\s*[A-ZÄÖÜ]/i.test(parts[0]!))
      continue

    const distinctNumbers: string[] = []
    for (const num of partNumbers) {
      if (!num)
        continue
      if (!distinctNumbers.some(prev => isOcrNumberVariant(prev, num)))
        distinctNumbers.push(num)
    }
    if (distinctNumbers.length >= 2 || (boundary === headingBoundary && consecutiveCards(parts, partNumbers)))
      return parts
  }

  return [rawText]
}

function withoutNameHeading(text: string): string {
  return text.trim().replace(/^(?:zu[ .-]*und[ .-]*vorname|(?:vor-?\s*und\s*)?(?:zu)?name)\b\s*[:.,;]?/i, '').trimStart()
}

// Keep word boundaries and all marks when checking a cleaned suggestion
// against the raw crop and the separate field OCR. A dotted rule can look
// like a comma, so disagreement calls for review, never an inferred mark.
function nameAgreement(
  reading: string,
  evidence: string,
  knownSurnames?: ReadonlySet<string>,
): 'exact' | 'typo' | null {
  const layout = (text: string) => text.trim().replace(/\s+/g, ' ').replace(/\p{L}+/gu, 'L')
  if (layout(evidence) !== layout(reading))
    return null

  // The decoder can substitute another name without changing the layout.
  // Allow one possible surname typo, never a changed given name or a
  // competing known spelling. The caller still checks neighboring cards.
  const [family, ...given] = evidence.match(/\p{L}+(?:-\p{L}+)*/gu) ?? []
  const [surname, ...proposed] = reading.trim().toLowerCase().split(/[\s,]+/)
  if (!family || !surname || given.join(' ').toLowerCase() !== proposed.join(' '))
    return null
  const folded = family.toLowerCase()
  if (folded === surname)
    return 'exact'
  const printed = folded.charAt(0).toUpperCase() + folded.slice(1)
  if (knownSurnames?.has(family) || knownSurnames?.has(printed) || ALL_GERMAN_GIVEN_NAMES.has(printed))
    return null
  return editDistance1(folded, surname) ? 'typo' : null
}

interface NamePrediction {
  text: string
  rawText?: string
  confidence: number
  promoteFloor: number
  rollInitial?: string
  knownSurnames?: ReadonlySet<string>
}

/** Check confidence, the raw crop, form noise, roll initial and vocabulary
 * before evaluating the independent field reading and neighboring cards. */
export function canAutoPromoteZigOcr(params: NamePrediction & { field: string }): boolean {
  const { text, rawText, confidence, field, promoteFloor, rollInitial, knownSurnames } = params
  if (field !== 'name')
    return false
  if (!text || !Number.isFinite(confidence) || !Number.isFinite(promoteFloor) || confidence > 100 || confidence < promoteFloor)
    return false
  // Reject bad crops whose raw OCR contains non-Name form furniture (`Geb.-Ort:`, `Monatsmeldg`, `Aufn.`, `Wohnung:`).
  if (rawText) {
    const rawName = withoutNameHeading(rawText)
    if (!nameAgreement(text, rawName, knownSurnames))
      return false
    if (/\b(?:geb[\s.-]*(?:ort|dat(?:um)?)|monatsmeldg|ortsgr(?:uppe)?|aufn(?:ahme)?|gestorben|eintritt|austritt|(?:wieder)?(?:ein|aus)getreten|gelöscht|bemerkungen|beruf|wohnung)\b/i.test(rawName))
      return false
  }
  const cleaned = cleanHtrNameReading(text)
  if (!cleaned || cleaned !== text.trim())
    return false
  if (FORM_WORDS.test(cleaned) || FORM_LABEL_NOISE_RE.test(cleaned) || IMPOSSIBLE_GERMAN_OCR_RE.test(cleaned))
    return false

  const sp = splitName(cleaned)
  if (!sp.surname || sp.surname.length < 3 || !looksLikeName(sp.surname))
    return false
  // The parser can repair OCR or discard stray tokens. Its repaired output
  // cannot vouch for the literal string that would be stored as a label.
  if ([sp.surname, sp.given_name].filter(Boolean).join(' ') !== cleaned.replace(/,\s*/, ' '))
    return false
  if (MAJOR_GERMAN_CITIES.has(sp.surname.toLowerCase()) || NON_SURNAME_OCCUPATIONS.has(sp.surname.toLowerCase()))
    return false
  if (rollInitial && !matchesRollInitial(sp.surname, rollInitial))
    return false

  // Even a confidently read surname can come from a clipped line.
  if (!sp.given_name || /[éèê]/.test(sp.surname))
    return false
  const givenTokens = sp.given_name.split(/\s+/).filter(Boolean)
  return givenTokens.length >= 1 && givenTokens.length <= 2
    && givenTokens.every(tok => ALL_GERMAN_GIVEN_NAMES.has(tok) && tok.length >= 3)
}

function pageContainsSurname(pageText: string, surname: string): boolean {
  return pageText.toLowerCase().split(/[^\p{L}-]+/u).includes(surname.toLowerCase())
}

/** The field must corroborate every given name in order. An unchanged surname
 * needs both flanking cards or the full name in the field and one neighbor.
 * A spelling substitution requires all three. Anchors are sorted by page. */
export function hasNameSupport(
  reading: string,
  original: string,
  pageText: string,
  pageNumber: number,
  anchors: ReadonlyArray<{ page: number, surname: string }>,
  knownSurnames?: ReadonlySet<string>,
): boolean {
  const [surname, ...given] = reading.trim().split(/[\s,]+/)
  const agreement = nameAgreement(reading, withoutNameHeading(pageText), knownSurnames)
  if (!surname || !given.length || !agreement)
    return false
  const fullName = agreement === 'exact'
  let previous: string | undefined
  let next: string | undefined
  for (const anchor of anchors) {
    if (Math.abs(anchor.page - pageNumber) > 120)
      continue
    if (anchor.page < pageNumber)
      previous = anchor.surname
    if (anchor.page > pageNumber) {
      next = anchor.surname
      break
    }
  }
  const bracketed = previous === surname && next === surname
  if (surname !== original.trim().split(/[\s,]+/)[0])
    return bracketed && fullName
  return bracketed || (fullName && (previous === surname || next === surname))
}

/** Apply the same evidence requirements to all automatic name readers.
 * Neighbors cannot validate a spelling missing from both raw readings. */
export function canConfirmName(candidate: NamePrediction & {
  original: string
  position: number | null
  fieldOcr: string | null
  pageNumber: number
  anchors: ReadonlyArray<{ page: number, surname: string }>
}): boolean {
  const { text, original, rawText, position, fieldOcr, pageNumber, anchors, knownSurnames } = candidate
  if ((position !== 1 && position !== 2) || !fieldOcr || !canAutoPromoteZigOcr({ ...candidate, field: 'name' }))
    return false
  if (!hasNameSupport(text, original, fieldOcr, pageNumber, anchors, knownSurnames))
    return false
  return nameAgreement(text, withoutNameHeading(fieldOcr), knownSurnames) === 'exact'
    || Boolean(rawText && nameAgreement(text, withoutNameHeading(rawText), knownSurnames) === 'exact')
}

/** True iff strings `a` and `b` share the same initial and differ by exactly 1 edit (min len >= 4). */
export function editDistance1(a: string, b: string): boolean {
  if (a === b)
    return false
  const la = a.length
  const lb = b.length
  if (Math.abs(la - lb) > 1 || Math.min(la, lb) < 4)
    return false
  if (a[0] !== b[0])
    return false
  let i = 0
  let j = 0
  let diffs = 0
  while (i < la && j < lb) {
    if (a[i] === b[j]) {
      i++
      j++
    }
    else {
      diffs++
      if (diffs > 1)
        return false
      if (la > lb) i++
      else if (lb > la) j++
      else {
        i++
        j++
      }
    }
  }
  if (i < la || j < lb)
    diffs++
  return diffs === 1
}

/** Levenshtein edit distance (small strings <= 30 chars). */
export function levenshtein(a: string, b: string): number {
  const la = a.length
  const lb = b.length
  const dp = Array.from({ length: lb + 1 }, (_, j) => j)
  for (let i = 1; i <= la; i++) {
    let prev = dp[0]!
    dp[0] = i
    for (let j = 1; j <= lb; j++) {
      const tmp = dp[j]!
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!)
      prev = tmp
    }
  }
  return dp[lb]!
}

/** Long surname runs often group given names by initial. Use a consistent
 * initial on both sides only as a veto, never to supply a name. */
function conflictsWithNearbyNames(family: string, candidate: string, pageNumber: number, pages: ReadonlyMap<number, string>): boolean {
  let initial: string | undefined
  let before = false
  let after = false
  for (let page = pageNumber - 20; page <= pageNumber + 20; page++) {
    const text = pages.get(page)
    if (page === pageNumber || !text?.includes(family))
      continue
    const words = text.match(/\p{L}+(?:-\p{L}+)*/gu) ?? []
    for (let i = 1; i < words.length; i++) {
      const name = words[i]!
      if (words[i - 1] !== family || !ALL_GERMAN_GIVEN_NAMES.has(name))
        continue
      if (name[0] === candidate[0] || (initial && name[0] !== initial))
        return false
      initial = name[0]
      before ||= page < pageNumber
      after ||= page > pageNumber
    }
  }
  return before && after
}

/** A possible second reading, never evidence for automatic approval.
 * Count competing spellings before checking the initial or suffix. */
export function givenNameRetryCandidate(
  reading: string,
  sample: { field: string, card_position: number | null, field_ocr: string | null },
  rollCounts: ReadonlyMap<string, number>,
  context?: { pageNumber: number, rollPages?: ReadonlyMap<number, string> },
): string | null {
  const [family, given, extra] = reading.split(' ')
  if (sample.field !== 'name' || !sample.card_position || !family || !rollCounts.has(family)
    || !given || extra || !/^[A-ZÄÖÜ][a-zäöüß]{3,}$/.test(given) || ALL_GERMAN_GIVEN_NAMES.has(given))
    return null
  const printed = sample.field_ocr?.match(/[\p{L}-]+/gu) ?? []
  if (printed.some(word => word.toLowerCase() === given.toLowerCase()
    || (word !== family && ALL_GERMAN_GIVEN_NAMES.has(word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()))))
    return null
  let candidate: string | undefined
  for (const name of ALL_GERMAN_GIVEN_NAMES) {
    if (Math.abs(name.length - given.length) > 1 || levenshtein(given, name) !== 1)
      continue
    if (candidate)
      return null
    candidate = name
  }
  if (!candidate || !editDistance1(given, candidate) || given.startsWith(candidate) || candidate.startsWith(given))
    return null
  if (context?.rollPages && conflictsWithNearbyNames(family, candidate, context.pageNumber, context.rollPages))
    return null
  return family + ' ' + candidate
}

/** For pending guesses only. The field OCR used here cannot independently
 * corroborate a change it supplied for automatic promotion. */
export function reconcileNameGuess(reading: string, sample: {
  field: string
  card_position: number | null
  field_ocr: string | null
}, context?: {
  rawText?: string
  rollCounts?: ReadonlyMap<string, number>
  confirmedSurnames: ReadonlySet<string>
}): string {
  if (sample.field !== 'name' || !sample.card_position)
    return reading
  const parts = reading.split(/\s+/)
  const raw = context?.rawText?.trim().split(/\s+/)
  // A common spelling can displace a less frequent one during decoding.
  // Retain a letter visible in the original when both spellings recur on
  // this roll and the rest of the name is unchanged.
  if (parts.length === 2 && raw?.length === 2 && context?.rollCounts) {
    const family = parts[0]!
    const literal = raw[0]!
    if (literal.length === family.length + 1 && literal[0] === family[0] && editDistance1(literal, family)
      && raw[1] === parts[1] && ALL_GERMAN_GIVEN_NAMES.has(parts[1]!)
      && (context.rollCounts.get(literal) ?? 0) >= 2 && (context.rollCounts.get(family) ?? 0) >= 2
      && !pageContainsSurname(sample.field_ocr ?? '', family))
      return raw.join(' ')
  }
  // The lexicon can expand a clipped printed "Name" into a given name
  // (Ame -> Anne). Require the entire remaining line in the raw strip.
  if (parts.length === 3 && raw?.length === 3 && context) {
    const [prefix, family, first] = parts as [string, string, string]
    const heading = raw[0]!.replace(/[:.]$/, '')
    // Other rolls may have OCR errors like "Anne" in the surname column.
    // Protect volunteer spellings everywhere and OCR spellings on this roll.
    const protectedName = (name: string) => context.confirmedSurnames.has(name) || context.rollCounts?.has(name)
    if (/^(?:[nj]ame|[ai]?me|mne)$/i.test(heading)
      && (ALL_GERMAN_GIVEN_NAMES.has(prefix) || prefix === heading + ':')
      && raw[1] === family && raw[2] === first && ALL_GERMAN_GIVEN_NAMES.has(first)
      && (context.rollCounts?.get(family) ?? 0) >= 3
      && !protectedName(heading) && !protectedName(prefix)
      && !pageContainsSurname(sample.field_ocr ?? '', prefix))
      return family + ' ' + first
  }
  if (!sample.field_ocr)
    return reading
  // Keep punctuation visible in the card-local field. The token pass below
  // discards periods, so it cannot distinguish a particle from a numeral.
  const fieldLine = sample.field_ocr.trim().replace(/\s+/g, ' ')
  if (parts.length === 2 && raw && /^[vV]\.?$/.test(raw.at(-1)!)
    && raw.at(-3) === parts[0] && raw.at(-2) === parts[1] && ALL_GERMAN_GIVEN_NAMES.has(parts[1]!)) {
    const [family, given, suffix, extra] = fieldLine.split(' ')
    if (family && (family === parts[0] || editDistance1(family, parts[0]!))
      && given === parts[1] && suffix === 'v.' && !extra)
      return reading + ' v.'
  }
  if (parts.length === 3 && (parts[1] === 'Dre' || parts[2] === 'Dre')) {
    const titleIndex = parts[1] === 'Dre' ? 1 : 2
    const titled = parts.map((word, i) => i === titleIndex ? 'Dr.' : word).join(' ')
    if (fieldLine === titled)
      return titled
  }
  if (parts.length === 3 && raw?.[0] === parts[0] && parts.slice(1).every(word => ALL_GERMAN_GIVEN_NAMES.has(word))) {
    const compound = parts[1] + '-' + parts[2]
    const words = fieldLine.split(' ')
    // A damaged margin can cost the surname its initial letter.
    const family = parts[0]!
    const last = words.pop()
    const hasFamily = words.some(word => word === family
      || (family.length >= 6 && word.toLowerCase() === family.slice(1).toLowerCase()))
    if (last === compound && hasFamily && !words.slice(1).some(word => ALL_GERMAN_GIVEN_NAMES.has(word)))
      return family + ' ' + compound
  }
  const tokens = (sample.field_ocr.match(/[\p{L}-]+/gu) ?? [])
    .filter(word => /\p{L}/u.test(word))
    .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
  // Decoding may drop a word present in both the raw strip and the field
  // OCR. Require the same surname and exactly one plausible given name.
  if (parts.length === 1 && raw?.length === 2 && tokens.length === 2
    && raw[0] === reading && tokens[0] === reading && reading.length >= 3) {
    const literal = raw[1]!
    const printed = tokens[1]!
    if (literal === printed || editDistance1(literal, printed)) {
      const names = new Set([literal, printed].filter(name => ALL_GERMAN_GIVEN_NAMES.has(name)))
      if (names.size === 1)
        return reading + ' ' + [...names][0]
    }
  }
  const label = parts.length === 3 && /^(?:[ai]?me[s:]?|amne)$/i.test(parts[0]!)
  if (label)
    parts.shift()
  const [surname, given] = parts
  if (parts.length !== 2 || !surname || surname.length < 3 || !given || given.length < 3)
    return reading
  const candidates = new Set<string>()
  for (let i = 1; i < tokens.length; i++) {
    const family = tokens[i - 1]!
    const name = tokens[i]!
    if (!ALL_GERMAN_GIVEN_NAMES.has(name) || ALL_GERMAN_GIVEN_NAMES.has(tokens[i + 1] ?? ''))
      continue
    if (family !== surname) {
      const length = Math.min(family.length, surname.length)
      if (label || length < 4 || family[0] !== surname[0] || levenshtein(family, surname) > (length >= 8 ? 2 : 1))
        continue
    }
    if (given !== name && (ALL_GERMAN_GIVEN_NAMES.has(given)
      || levenshtein(given, name) > Math.max(1, Math.floor(name.length / 3))))
      continue
    candidates.add(name)
  }
  return candidates.size === 1 ? surname + ' ' + [...candidates][0] : reading
}

/**
 * Fix single-character greedy HTR surname typos (`Adoreit` -> `Adomeit`, `Adller` -> `Adler`,
 * `Allers` -> `Albers`, `Alezander` -> `Alexander`, `Arnstddter` -> `Arnstädter`) strictly
 * using confirmed anchors from THAT EXACT SAME ROLL (zero cross-roll contamination!).
 *
 * Rules (in order, never overwriting a surname already confirmed on the same roll):
 *  1. Same-page anchor: if full-page OCR on this exact page already saw a 1-edit surname (`Arnstädter`), snap to it.
 *  2. Alphabetical bracket: if nearest confirmed anchors strictly before and after this page on the same roll
 *     are BOTH the exact same surname `S` and `editDistance1(raw, S)` holds, snap to `S` (mathematically exact
 *     on alphabetically sorted rolls; protects distinct adjacent surnames like `Adorf` vs `Adorff`!).
 *  3. Dominant roll surname: if `raw` never appeared on this roll (`count === 0`), a single dominant surname `S`
 *     (`count >= 3`) on THIS SAME ROLL is edit-distance 1 away, AND `raw` is not an already-confirmed surname
 *     in `allKnownSurnames` (so distinct real surnames like `Adorf` are never overwritten by `Adorff`), snap to `S`.
 */
export function snapPerRollSurnameTypo(params: {
  reading: string
  pageNumber: number
  rollCounts: ReadonlyMap<string, number>
  rollAnchors: ReadonlyArray<{ page: number, surname: string }>
  samePageSurnames?: ReadonlySet<string>
  rollPages?: ReadonlyMap<number, string>
  pageText?: string
  confirmedSurnames?: ReadonlySet<string>
  allKnownSurnames?: ReadonlySet<string>
}): string {
  const { reading, pageNumber, rollCounts, rollAnchors, samePageSurnames, allKnownSurnames } = params
  const parts = reading.trim().split(/\s+/)
  const rawSurname = (parts[0] ?? '').replace(/,+$/, '')
  if (!rawSurname || rawSurname.length < 4 || (rollCounts.get(rawSurname) ?? 0) >= 1)
    return reading
  if (allKnownSurnames?.has(rawSurname) || params.confirmedSurnames?.has(rawSurname)
    || (params.pageText && pageContainsSurname(params.pageText, rawSurname)))
    return reading

  const replaceWith = (target: string) => {
    parts[0] = parts[0]!.endsWith(',') ? `${target},` : target
    return parts.join(' ')
  }

  // 1. Same-page OCR anchor (`Arnstddter` -> `Arnstädter`).
  if (samePageSurnames) {
    if (samePageSurnames.has(rawSurname))
      return reading
    const alternatives = [...samePageSurnames].filter(cand => editDistance1(rawSurname, cand))
    if (alternatives.length > 1)
      return reading
    if (alternatives.length === 1) {
      // A one-off OCR typo can appear in both the field and page text.
      // Nearby pages with damaged headings can still corroborate the strip.
      // Count only distinct pages and never turn these hits into anchors.
      if (params.rollPages && !rollCounts.has(alternatives[0]!)) {
        let matches = 0
        for (let page = pageNumber - 120; page <= pageNumber + 120; page++) {
          if (page === pageNumber)
            continue
          const text = params.rollPages.get(page)
          if (!text?.includes(rawSurname) || !text.split(/[^\p{L}-]+/u).includes(rawSurname))
            continue
          matches++
          if (matches === 2)
            return reading
        }
      }
      return replaceWith(alternatives[0]!)
    }
  }

  // 2. Strict alphabetical bracket (`prev.surname === next.surname === S` within ±120 pages).
  // Allows edit distance 1 always, and edit distance 2 for >= 7-char surnames strictly bracketed
  // inside a dominant stack (`Achermanr` -> `Ackermann`, `Aelembach` -> `Achenbach`, `Achaner` -> `Achammer`).
  let prevSurname: string | null = null
  let nextSurname: string | null = null
  for (const a of rollAnchors) {
    if (a.page < pageNumber && pageNumber - a.page <= 120)
      prevSurname = a.surname
    if (a.page > pageNumber && a.page - pageNumber <= 120 && nextSurname === null)
      nextSurname = a.surname
  }
  if (prevSurname && nextSurname && prevSurname === nextSurname) {
    if (editDistance1(rawSurname, prevSurname))
      return replaceWith(prevSurname)
    if (rawSurname.length >= 6 && prevSurname.startsWith(rawSurname) && prevSurname.length - rawSurname.length <= 2)
      return replaceWith(prevSurname)
    if (rawSurname.length >= 7 && rawSurname[0] === prevSurname[0] && levenshtein(rawSurname, prevSurname) <= 2)
      return replaceWith(prevSurname)
  }

  // 3. Dominant same-roll surname (`>= 3` occurrences on THIS roll), never overwriting a known distinct surname.
  let bestTarget: string | null = null
  let bestCount = 0
  for (const [cand, cnt] of rollCounts) {
    if (cnt < 3)
      continue
    if (cnt < bestCount || !editDistance1(rawSurname, cand))
      continue
    bestTarget = cnt === bestCount ? null : cand
    bestCount = cnt
  }
  return bestTarget ? replaceWith(bestTarget) : reading
}
