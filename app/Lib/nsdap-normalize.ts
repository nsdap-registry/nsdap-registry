/**
 * Normalizes raw NSDAP Zentralkartei / NARA export field values into stable DB strings.
 */

const MONTHS: Record<string, string> = {
  jan: '01',
  januar: '01',
  feb: '02',
  februar: '02',
  mär: '03',
  mar: '03',
  märz: '03',
  apr: '04',
  april: '04',
  mai: '05',
  jun: '06',
  juni: '06',
  jul: '07',
  juli: '07',
  aug: '08',
  august: '08',
  sep: '09',
  sept: '09',
  september: '09',
  okt: '10',
  oct: '10',
  oktober: '10',
  nov: '11',
  november: '11',
  dez: '12',
  dec: '12',
  dezember: '12',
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

/** Parse German card dates like `16.2.12`, `1. 5. 37`, `1. Sept. 1942` → ISO `YYYY-MM-DD` when possible. */
export function normalizeGermanDate(raw: string | null | undefined): string | null {
  if (raw == null) return null
  const input = String(raw).trim()
  if (!input) return null

  const monthNameMatch = input.match(/^(\d{1,2})\.\s*([A-Za-zäöüÄÖÜ.]+)\.?\s*(\d{2,4})$/i)
  if (monthNameMatch) {
    const day = monthNameMatch[1].padStart(2, '0')
    const monthKey = monthNameMatch[2].toLowerCase().replace(/\./g, '')
    const month = MONTHS[monthKey]
    if (!month) return input
    const year = expandYear(monthNameMatch[3])
    return `${year}-${month}-${day}`
  }

  const dotted = input.match(/^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{2,4})$/)
  if (dotted) {
    const day = dotted[1].padStart(2, '0')
    const month = dotted[2].padStart(2, '0')
    const year = expandYear(dotted[3])
    return `${year}-${month}-${day}`
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) return input

  return input
}

function expandYear(fragment: string): string {
  const n = Number(fragment)
  if (fragment.length === 4) return fragment
  return n >= 50 ? String(1900 + n) : String(2000 + n)
}

/** Split `Breuer Bernhard` (surname first) or `Breuer, Bernhard`. */
export function splitGermanName(raw: string): { surname: string, given_name: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { surname: '', given_name: '' }

  if (trimmed.includes(',')) {
    const [surname, given_name] = trimmed.split(',').map(s => s.trim())
    return { surname: surname ?? '', given_name: given_name ?? '' }
  }

  const parts = trimmed.split(/\s+/).filter(Boolean)
  if (parts.length === 1) return { surname: parts[0], given_name: '' }

  return {
    surname: parts[0],
    given_name: parts.slice(1).join(' '),
  }
}

export function normalizeMembershipNumber(value: number | string | undefined): number {
  const n = Number(String(value ?? '').replace(/\D/g, ''))
  if (!Number.isFinite(n) || n < 1) throw new Error(`Invalid membership number: ${value}`)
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

  if (!surname || !given_name) throw new Error('Record requires surname and given_name (or name)')

  const membership_number = normalizeMembershipNumber(raw.membership_number)

  const dateFields = [
    'birth_date',
    'admission_date',
    'application_date',
    'readmission_requested_at',
    'readmission_approved_at',
    'resignation_date',
    'membership_deleted_at',
    'expulsion_date',
    'annulled_at',
    'withdrawn_at',
    'wehrmacht_departure_at',
    'died_at',
  ] as const

  const dates: Record<string, string | null> = {}
  for (const key of dateFields) {
    dates[key] = normalizeGermanDate(raw[key] as string | undefined)
  }

  return {
    membership_number,
    surname,
    given_name,
    profession: emptyToNull(raw.profession),
    birth_date: dates.birth_date,
    birth_place: emptyToNull(raw.birth_place),
    admission_date: dates.admission_date,
    application_date: dates.application_date,
    readmission_requested_at: dates.readmission_requested_at,
    readmission_approved_at: dates.readmission_approved_at,
    resignation_date: dates.resignation_date,
    membership_deleted_at: dates.membership_deleted_at,
    expulsion_date: dates.expulsion_date,
    annulled_at: dates.annulled_at,
    struck_off_reason: emptyToNull(raw.struck_off_reason),
    withdrawn_at: dates.withdrawn_at,
    wehrmacht_departure_at: dates.wehrmacht_departure_at,
    arrival_from: emptyToNull(raw.arrival_from),
    died_at: dates.died_at,
    remarks: emptyToNull(raw.remarks),
    residence: emptyToNull(raw.residence),
    local_group: emptyToNull(raw.local_group),
    source_raw: JSON.stringify(raw),
    nara_source: emptyToNull(raw.nara_source) ?? 'NARA Zentralkartei',
  }
}

function emptyToNull(value: unknown): string | null {
  if (value == null) return null
  const s = String(value).trim()
  return s ? s : null
}
