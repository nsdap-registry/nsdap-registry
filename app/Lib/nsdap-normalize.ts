/**
 * Normalizes raw NSDAP Zentralkartei / NARA export field values into stable DB strings.
 */

const MONTHS: Record<string, string> = {
  jan: '01',
  janr: '01',
  januar: '01',
  jän: '01',
  jaen: '01',
  jänner: '01',
  san: '01', // Fraktur capital J -> S (`1.San.1940`)
  ian: '01',
  feb: '02',
  febr: '02',
  febru: '02',
  februar: '02',
  mär: '03',
  mar: '03',
  marz: '03',
  maerz: '03',
  mrz: '03',
  märz: '03',
  apr: '04',
  aprl: '04',
  apri: '04',
  april: '04',
  mai: '05',
  jun: '06',
  juni: '06',
  suni: '06', // Fraktur capital J -> S
  jul: '07',
  juli: '07',
  suli: '07', // Fraktur capital J -> S
  sufi: '07', // Fraktur J -> S, l -> f (`1.Sufi 1940`)
  jufi: '07',
  aug: '08',
  augt: '08',
  augst: '08',
  august: '08',
  sep: '09',
  sept: '09',
  septb: '09',
  septr: '09',
  september: '09',
  okt: '10',
  oktb: '10',
  oktr: '10',
  oct: '10',
  ott: '10', // Fraktur k -> t (`1.Ott.1940`)
  oktober: '10',
  nov: '11',
  novb: '11',
  novr: '11',
  now: '11',
  november: '11',
  dez: '12',
  dezb: '12',
  dezr: '12',
  dec: '12',
  dezember: '12',
}

/** Resolve a German or Fraktur-OCR month token (e.g. `Sept.`, `San`, `APRL`, `Sufi`, `Ott`) to `'01'`..`'12'`. */
export function parseGermanMonth(raw: string): string | null {
  const key = raw.toLowerCase().replace(/\./g, '').trim()
  return MONTHS[key] ?? null
}

export interface RawNsdapRecord {
  membership_number?: number | string
  name?: string
  surname?: string
  given_name?: string
  profession?: string
  birth_date?: string
  birth_place?: string
  admission_date?: string
  application_date?: string
  readmission_requested_at?: string
  readmission_approved_at?: string
  resignation_date?: string
  membership_deleted_at?: string
  expulsion_date?: string
  annulled_at?: string
  struck_off_reason?: string
  withdrawn_at?: string
  wehrmacht_departure_at?: string
  arrival_from?: string
  died_at?: string
  remarks?: string
  residence?: string
  local_group?: string
  nara_source?: string
  [key: string]: unknown
}

export interface NormalizedNsdapMember {
  membership_number: number
  surname: string
  given_name: string
  profession: string | null
  birth_date: string | null
  birth_place: string | null
  admission_date: string | null
  application_date: string | null
  readmission_requested_at: string | null
  readmission_approved_at: string | null
  resignation_date: string | null
  membership_deleted_at: string | null
  expulsion_date: string | null
  annulled_at: string | null
  struck_off_reason: string | null
  withdrawn_at: string | null
  wehrmacht_departure_at: string | null
  arrival_from: string | null
  died_at: string | null
  remarks: string | null
  residence: string | null
  local_group: string | null
  source_raw: string
  nara_source: string | null
}

// Additional events transcribed from the card and shown on the member page.
export const cardEventFields = [
  'readmission_requested_at', 'readmission_approved_at',
  'resignation_date', 'membership_deleted_at', 'expulsion_date', 'annulled_at',
  'struck_off_reason', 'withdrawn_at', 'wehrmacht_departure_at', 'arrival_from', 'died_at',
] as const satisfies readonly (keyof NormalizedNsdapMember)[]

/**
 * Parse German card dates like `16.2.12`, `1. 5. 37`, `7.4.89`, `1. Sept. 1942`
 * into ISO `YYYY-MM-DD` when the day and month are valid.
 */
export function normalizeGermanDate(raw: string | null | undefined): string | null {
  if (raw == null)
    return null

  const input = String(raw).trim()
  if (!input)
    return null

  // A typist may close the date with a full stop. Only strip one on
  // a complete German date on one line. Keep the input if validation fails.
  const date = input.endsWith('.') && /^\d{1,2}\.\p{Zs}*(?:\d{1,2}\.|[a-zäöü]+\.?)\p{Zs}*(?:\d{2}|\d{4})\.$/iu.test(input)
    ? input.slice(0, -1)
    : input
  const monthNameMatch = date.match(/^(\d{1,2})\.\s*([A-Za-zäöüÄÖÜ.]+)\.?\s*(\d{2,4})$/i)
    // Some date stamps have spaces instead of a day stop. Require a
    // German month spelling and keep separate OCR lines separate.
    ?? input.match(/^(\d{1,2})\p{Zs}+(Jan(?:uar)?|Jän(?:ner)?|Feb(?:r|ruar)?|März?|Mrz|Apr(?:il)?|Mai|Juni?|Juli?|Aug(?:ust)?|Sep(?:t|tember)?|Okt(?:ober)?|Nov(?:ember)?|Dez(?:ember)?)\.?\p{Zs}+(\d{2,4})\.?$/iu)
  if (monthNameMatch) {
    const [, rawDay, rawMonth, rawYear] = monthNameMatch
    if (!rawDay || !rawMonth || !rawYear)
      return input

    const dayNum = Number(rawDay)
    const month = parseGermanMonth(rawMonth)
    const year = expandCardYear(rawYear)

    if (!month || !year || !isValidCalendarDay(dayNum, Number(month), Number(year)))
      return input

    return `${year}-${month}-${rawDay.padStart(2, '0')}`
  }

  const numeric = date.match(/^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{2,4})$/)
    // English-language slips also use slashes. A first part greater
    // than twelve excludes month-first dates without guessing the order.
    ?? input.match(/^(1[3-9]|2\d|3[01])\p{Zs}*\/\p{Zs}*(\d{1,2})\p{Zs}*\/\p{Zs}*(\d{2}|\d{4})$/u)
  if (numeric) {
    const [, rawDay, rawMonth, rawYear] = numeric
    if (!rawDay || !rawMonth || !rawYear)
      return input

    const dayNum = Number(rawDay)
    const monthNum = Number(rawMonth)
    const year = expandCardYear(rawYear)

    if (!year || monthNum < 1 || monthNum > 12 || !isValidCalendarDay(dayNum, monthNum, Number(year)))
      return input

    return `${year}-${rawMonth.padStart(2, '0')}-${rawDay.padStart(2, '0')}`
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(input))
    return input

  return input
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

export function isValidCalendarDay(day: number, month: number, year: number): boolean {
  if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 1)
    return false
  if (!Number.isInteger(day) || day < 1 || day > 31)
    return false
  if (month === 2)
    return day <= (isLeapYear(year) ? 29 : 28)
  if (month === 4 || month === 6 || month === 9 || month === 11)
    return day <= 30
  return true
}

/**
 * Expand a two-digit year from an NSDAP Zentralkartei card (1920-1945).
 *
 * The registry ceased in May 1945: two-digit years `00`-`45` are 1900-1945
 * (admissions and 20th-century births), while `46`-`99` are 1846-1899
 * (19th-century births such as `7.4.89` -> `1889-04-07`). Three-digit
 * fragments are rejected as OCR noise.
 */
export function expandCardYear(fragment: string): string | null {
  // A misread century can still make a valid calendar date. Keep such
  // evidence literal until someone can recheck the source.
  if (fragment.length === 4)
    return /^(?:18|19)\d{2}$/.test(fragment) ? fragment : null
  if (fragment.length !== 2)
    return null

  const n = Number(fragment)
  if (!Number.isInteger(n) || n < 0 || n > 99)
    return null

  return n <= 45 ? String(1900 + n) : String(1800 + n)
}

/** Split `Breuer Bernhard` (surname first) or `Breuer, Bernhard`. */
export function splitGermanName(raw: string): { surname: string, given_name: string } {
  const trimmed = raw.trim()
  if (!trimmed)
    return { surname: '', given_name: '' }

  if (trimmed.includes(',')) {
    const [surname = '', given_name = ''] = trimmed.split(',').map(s => s.trim())
    return { surname, given_name }
  }

  const parts = trimmed.split(/\s+/).filter(Boolean)
  const first = parts[0] ?? ''
  if (parts.length <= 1)
    return { surname: first, given_name: '' }

  return {
    surname: first,
    given_name: parts.slice(1).join(' '),
  }
}

/** Historical upper bound on issued NSDAP membership numbers (~10.2M through May 1945). */
export const MAX_MEMBERSHIP_NUMBER = 10_500_000

export function normalizeMembershipNumber(value: number | string | undefined): number {
  const digits = String(value ?? '').trim()
  // Separators mark groups of thousands. A date or a second line of
  // numbers must never become a membership number by concatenation.
  const n = typeof value === 'number' ? value
    : /^(?:\d+|\d{1,3}(?:(?:\.|\p{Zs}+)\d{3}){1,2})$/u.test(digits)
    ? Number(digits.replace(/[.\p{Zs}]/gu, ''))
    : Number.NaN
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_MEMBERSHIP_NUMBER)
    throw new Error(`Invalid membership number: ${value}`)
  return n
}

export function normalizeNsdapRecord(raw: RawNsdapRecord): NormalizedNsdapMember {
  let surname = String(raw.surname ?? '').trim()
  let given_name = String(raw.given_name ?? '').trim()

  if ((!surname || !given_name) && raw.name) {
    const split = splitGermanName(String(raw.name))
    surname = surname || split.surname
    given_name = given_name || split.given_name
  }

  if (!surname)
    throw new Error('Record requires surname (or name)')

  const membership_number = normalizeMembershipNumber(raw.membership_number)

  return {
    membership_number,
    surname,
    given_name,
    profession: emptyToNull(raw.profession),
    birth_date: normalizeGermanDate(raw.birth_date),
    birth_place: emptyToNull(raw.birth_place),
    admission_date: normalizeGermanDate(raw.admission_date),
    application_date: normalizeGermanDate(raw.application_date),
    readmission_requested_at: normalizeGermanDate(raw.readmission_requested_at),
    readmission_approved_at: normalizeGermanDate(raw.readmission_approved_at),
    resignation_date: normalizeGermanDate(raw.resignation_date),
    membership_deleted_at: normalizeGermanDate(raw.membership_deleted_at),
    expulsion_date: normalizeGermanDate(raw.expulsion_date),
    annulled_at: normalizeGermanDate(raw.annulled_at),
    struck_off_reason: emptyToNull(raw.struck_off_reason),
    withdrawn_at: normalizeGermanDate(raw.withdrawn_at),
    wehrmacht_departure_at: normalizeGermanDate(raw.wehrmacht_departure_at),
    arrival_from: emptyToNull(raw.arrival_from),
    died_at: normalizeGermanDate(raw.died_at),
    remarks: emptyToNull(raw.remarks),
    residence: emptyToNull(raw.residence),
    local_group: emptyToNull(raw.local_group),
    source_raw: JSON.stringify(raw),
    nara_source: emptyToNull(raw.nara_source) ?? 'NARA Zentralkartei',
  }
}

function emptyToNull(value: unknown): string | null {
  if (value == null)
    return null
  const s = String(value).trim()
  return s || null
}
