import type { Database } from 'bun:sqlite'
import type { NormalizedNsdapMember } from './nsdap-normalize'
import { cardEventFields, expandCardYear, isValidCalendarDay, normalizeGermanDate, normalizeMembershipNumber, normalizeNsdapRecord } from './nsdap-normalize'
import { sourceReservedSql } from './nsdap-quality-claims'

interface Identity {
  membership_number: number
  surname: string
  given_name: string
}

interface Reading extends Identity, EditEvidence {
  nara_page_id: number
  page_number: number
  asset_sha256: string
  position: number
  transcribed_by: string
  fields?: Record<string, string>
  corroborates_position?: number
  resolves?: string
  replaces?: Identity & { id: number, source_raw?: string }
}

interface Source {
  page_number: number
  sha256: string
}

interface PartialCard extends Omit<Reading, 'membership_number' | 'resolves'> {
  kind: 'partial'
  number_pattern: string
}

interface PartialEvidence {
  reading: PartialCard
  previous: unknown
}

interface ReferenceSlip extends Omit<Reading, 'membership_number' | 'position' | 'replaces' | 'resolves' | 'source_edits'> {
  kind: 'cross_reference'
  see_under: string
}

type ReferenceSource = Pick<Reading, 'nara_page_id' | 'page_number' | 'asset_sha256' | 'transcribed_by'>
interface SurnameReference extends ReferenceSource {
  kind: 'surname_reference'
  surname: string
  see_under: string
}

interface ReferencePair extends ReferenceSource {
  kind: 'reference_pair'
  slips: (Pick<ReferenceSlip, 'surname' | 'given_name' | 'fields' | 'see_under' | 'literal_lines'> & { position: number })[]
}

type Reference = ReferenceSlip | ReferencePair | SurnameReference

interface CrossedCard extends Omit<Reading, 'membership_number' | 'position' | 'source_edits'> {
  kind: 'crossed_out'
  struck_number: number
  struck_date: string
  annotation: string
}

type RepeatCard = (Identity | Pick<PartialCard, 'surname' | 'given_name' | 'number_pattern'>) & {
  position: number
  birth_date?: string
}

interface OriginalFrame {
  original_page_id: number
  original_page_number: number
}

type RepeatFrame = ReferenceSource & { kind: 'repeat' } & (
  (OriginalFrame & { cards: RepeatCard[] }) | { cards: (OriginalFrame & RepeatCard)[] }
)

const readingKeys = new Set<keyof Reading>([
  'nara_page_id', 'page_number', 'position', 'asset_sha256', 'membership_number',
  'surname', 'given_name', 'transcribed_by', 'fields', 'replaces', 'resolves', 'literal_lines', 'source_edits',
])
const allowedFields = new Set([
  'profession', 'birth_date', 'birth_place', 'admission_date', 'application_date',
  'residence', 'local_group', 'remarks', ...cardEventFields,
])

function validLine(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !!value.trim() && !/[\r\n]/.test(value)
}

function validateDate(value: string) {
  const date = normalizeGermanDate(value)
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)
    || !expandCardYear(date.slice(0, 4))
    || !isValidCalendarDay(Number(date.slice(8)), Number(date.slice(5, 7)), Number(date.slice(0, 4))))
    throw new Error(`Invalid card date: ${value}`)
}

// Check incoming events after calendar validation. A short year such
// as 46 can describe an 1846 birth, but cannot date a party action.
// Older readings must remain loadable so a reviewer can amend them.
function checkEventYears(row: Reading | PartialCard) {
  for (const [field, value] of Object.entries(row.fields ?? {})) {
    if (field === 'birth_date' || !(field.endsWith('_date') || field.endsWith('_at')))
      continue
    const year = Number(normalizeGermanDate(value)!.slice(0, 4))
    if (year < 1920 || (year > 1945 && field !== 'died_at'))
      throw new Error(`Event year for ${field} requires review on page ${row.nara_page_id}. Keep the date in literal_lines.`)
  }
}

// These are changes on the paper itself. Line numbers start at one and
// refer only to the literal evidence for this physical position.
interface SourceEdit {
  field: string
  struck_line?: number
  struck_lines?: number[]
  replacement_line?: number
  replacement_lines?: number[]
}

interface EditEvidence {
  literal_lines?: string[]
  source_edits?: SourceEdit[]
}

function comparable(field: string, value: string | number) {
  if (field === 'membership_number')
    return normalizeMembershipNumber(value)
  if (field.endsWith('_date') || field.endsWith('_at')) {
    validateDate(String(value))
    return normalizeGermanDate(String(value))
  }
  return String(value).trim().normalize('NFC')
}

// Used only to flag conflicts. Lowercase first so ẞ and ß both expand
// to SS on uppercasing, which also maps historical long ſ to S.
function reviewSpelling(value: string) {
  return value.toLowerCase().toUpperCase().normalize('NFC').replace(/\s+/g, ' ')
}

// A reviewer can paste a whole address block, even in a different
// order. Match complete prior lines only. Keep every possible boundary
// when one line is a prefix of another, without enumerating permutations.
function combinesStruckLines(current: string, struck: string[], active: string[]) {
  const text = reviewSpelling(current)
  const parts = [...struck, ...active].map(value => reviewSpelling(value.trim()))
  const prefixes = new Map<number, boolean>([[0, false]])
  for (let start = 0; start < text.length; start++) {
    const hasStrike = prefixes.get(start)
    if (hasStrike === undefined)
      continue
    for (const [index, part] of parts.entries()) {
      if (!text.startsWith(part, start))
        continue
      const end = start + part.length
      const crossed = hasStrike || index < struck.length
      if (end === text.length && crossed)
        return true
      if (text[end] === ' ')
        prefixes.set(end + 1, crossed || prefixes.get(end + 1) === true)
    }
  }
  return false
}

// A replacement must be transcribed separately. Never populate a searchable
// field from a crossed-out entry, including one on a prior partial reading.
function validateEdits(row: Reading | PartialCard, prior?: EditEvidence) {
  const { literal_lines: lines, source_edits: edits } = prior ?? row
  if (edits === undefined)
    return
  const error = new Error('Invalid source edits on page ' + row.nara_page_id)
  if (!Array.isArray(lines) || !Array.isArray(edits) || !edits.length || edits.length > lines.length)
    throw error

  const used = new Set<number>()
  function line(index: number) {
    const value = lines?.[index - 1]
    if (!Number.isSafeInteger(index) || used.has(index) || !validLine(value, 500))
      throw error
    used.add(index)
    return value
  }

  // Each struck value stands on its own. A current address or group
  // may instead be a single entry that wraps onto the next line.
  function multiple(indices: number[]) {
    if (!Array.isArray(indices) || indices.length < 2 || indices.length > (lines?.length ?? 0))
      throw error
    return Array.from(indices, (index, i) => {
      const value = line(index)
      if (i > 0 && index <= indices[i - 1]!)
        throw error
      return value
    })
  }

  const seen = new Set<string>()
  for (const edit of edits) {
    if (!edit || Object.keys(edit).some(key => !['field', 'struck_line', 'struck_lines', 'replacement_line', 'replacement_lines'].includes(key)))
      throw error
    const { field, struck_line, struck_lines, replacement_line, replacement_lines } = edit
    if ((struck_line === undefined) === (struck_lines === undefined)
      || (replacement_line !== undefined && replacement_lines !== undefined)
      || ((struck_lines !== undefined || replacement_lines !== undefined) && !['residence', 'local_group'].includes(field)))
      throw error
    if (seen.has(field) || (!allowedFields.has(field) && field !== 'membership_number' && field !== 'surname' && field !== 'given_name'))
      throw error
    seen.add(field)
    const active = field === 'membership_number' ? ('membership_number' in row ? row.membership_number : undefined)
      : field === 'surname' || field === 'given_name' ? row[field] : row.fields?.[field]
    const current = active === undefined ? undefined : comparable(field, active)
    const struck = struck_lines === undefined ? [line(struck_line!)] : multiple(struck_lines)
    const values = struck.map(value => comparable(field, value))
    const activeLines = replacement_lines !== undefined
      ? multiple(replacement_lines)
      : replacement_line === undefined ? [] : [line(replacement_line)]
    const replacement = activeLines.length ? comparable(field, activeLines.join(' ')) : undefined
    if ((current !== undefined && values.includes(current)) || (!prior && current !== replacement))
      throw error
    // Case and spacing alone cannot establish a new reading. Allow an
    // explicitly transcribed replacement, including one added on review.
    if (prior && typeof current === 'string' && current !== replacement
      && !row.source_edits?.some(item => item.field === field && (item.replacement_line || item.replacement_lines))
      && (values.some(value => typeof value === 'string' && reviewSpelling(current) === reviewSpelling(value))
        || ((field === 'residence' || field === 'local_group') && combinesStruckLines(current, struck, activeLines))))
      throw new Error('Possible struck value requires review on page ' + row.nara_page_id)
  }
}

function validateFrame(row: ReferenceSource & { surname: string }, source: Source | null) {
  if (!source || !Number.isSafeInteger(row.nara_page_id) || source.page_number !== row.page_number
    || !/^[a-f0-9]{64}$/.test(source.sha256) || source.sha256 !== row.asset_sha256)
    throw new Error(`Source mismatch on page ${row.nara_page_id}`)

  if (!validLine(row.surname, 120) || !validLine(row.transcribed_by, 80))
    throw new Error(`Invalid card on page ${row.nara_page_id}`)
}

function validateSource(row: Reading | ReferenceSlip | CrossedCard | PartialCard, source: Source | null) {
  validateFrame(row, source)
  if (!validLine(row.given_name, 120))
    throw new Error(`Invalid card on page ${row.nara_page_id}`)

  const lines = row.literal_lines
  if (lines !== undefined && (!Array.isArray(lines) || !lines.length || lines.length > 100
    || lines.some(line => !validLine(line, 500) || line.includes('\0'))))
    throw new Error('Invalid literal lines on page ' + row.nara_page_id)

  const fields = row.fields ?? {}
  if (typeof fields !== 'object' || Array.isArray(fields))
    throw new Error('Expected an object of fields')
  for (const [key, value] of Object.entries(fields)) {
    if (!allowedFields.has(key) || !validLine(value, 500))
      throw new Error(`Invalid card field: ${key}`)
    if (key.endsWith('_date') || key.endsWith('_at'))
      validateDate(value)
  }
}

function archiveParserRow(db: Database, row: CrossedCard | PartialCard) {
  let previous = null
  const old = row.replaces
  if (old) {
    if (!Number.isSafeInteger(old.id) || typeof old.source_raw !== 'string' || !old.source_raw.trim())
      throw new Error('Missing original OCR evidence')
    previous = db.query(`
      DELETE FROM nsdap_members
      WHERE id = ? AND nara_page_id = ? AND membership_number = ? AND surname = ? AND given_name = ?
        AND source_raw = ? AND review_status = 'unreviewed' AND extraction_confidence IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE membership_number = nsdap_members.membership_number)
        AND NOT EXISTS (SELECT 1 FROM nsdap_disputes WHERE nsdap_member_id = nsdap_members.id)
        AND NOT EXISTS (SELECT 1 FROM htr_samples WHERE derived_from_membership = nsdap_members.membership_number)
      RETURNING *
    `).get(old.id, row.nara_page_id, old.membership_number, old.surname, old.given_name, old.source_raw)
    if (!previous)
      throw new Error('Stale or protected parser record ' + old.id)
  }
  return previous
}

export function partialEvidence(json: string | null, pageId: number, source: Source): PartialEvidence[] {
  const entries: PartialEvidence[] = json === null ? [] : JSON.parse(json)
  if (!Array.isArray(entries) || entries.length > 2)
    throw new Error('Invalid partial cards on page ' + pageId)
  const positions = new Set<number>()
  for (const { reading } of entries) {
    if (reading.nara_page_id !== pageId)
      throw new Error('Source mismatch on page ' + pageId)
    validatePartial(reading, source)
    if (positions.has(reading.position))
      throw new Error('Duplicate partial on page ' + pageId)
    positions.add(reading.position)
  }
  return entries
}

function validatePartial(row: PartialCard, source: Source | null) {
  validateSource(row, source)
  validateEdits(row)
  const pattern = row.number_pattern
  if (row.kind !== 'partial' || (row.position !== 1 && row.position !== 2)
    || typeof pattern !== 'string' || !/^[1-9?][0-9?]{1,7}$/.test(pattern) || !pattern.includes('?') || !/\d/.test(pattern)
    || 'membership_number' in row || 'resolves' in row
    || Object.keys(row).some(key => key !== 'kind' && key !== 'number_pattern' && !readingKeys.has(key as keyof Reading)))
    throw new Error('Invalid partial card on page ' + row.nara_page_id)
}

function pagePartials(db: Database, row: PartialCard | Reading) {
  const page = db.query<{ partial_cards: string | null }, [number]>('SELECT partial_cards FROM nara_pages WHERE id = ?').get(row.nara_page_id)!
  return partialEvidence(page.partial_cards, row.nara_page_id, { page_number: row.page_number, sha256: row.asset_sha256 })
}

function storePartial(db: Database, row: PartialCard, source: Source | null) {
  validatePartial(row, source)
  checkEventYears(row)
  const entries = pagePartials(db, row)
  if (entries.some(item => item.reading.position === row.position))
    throw new Error('Already recorded partial on page ' + row.nara_page_id)
  entries.push({ reading: row, previous: archiveParserRow(db, row) })
  const result = db.query(`
    UPDATE nara_pages SET partial_cards = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
      AND NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE nara_page_id = nara_pages.id AND position = ?)
  `).run(JSON.stringify(entries), row.nara_page_id, row.position)
  if (!result.changes)
    throw new Error('Conflicting evidence on page ' + row.nara_page_id)
}

// Resolution is explicit. A neighbor or a new OCR proposal cannot silently
// replace a partially legible stamp, even if both people share a name.
function resolvePartial(db: Database, row: Reading) {
  const entries = pagePartials(db, row)
  const prior = entries.find(item => item.reading.position === row.position)
  if (!prior && row.resolves === undefined)
    return
  const digits = String(row.membership_number)
  if (!prior || row.replaces || row.resolves !== prior.reading.number_pattern
    || row.surname !== prior.reading.surname || row.given_name !== prior.reading.given_name
    || digits.length !== row.resolves.length
    || [...row.resolves].some((cell, i) => cell !== '?' && cell !== digits[i]))
    throw new Error('Conflicting stamp resolution on page ' + row.nara_page_id)
  const remaining = entries.filter(item => item !== prior)
  db.query('UPDATE nara_pages SET partial_cards = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(remaining.length ? JSON.stringify(remaining) : null, row.nara_page_id)
  return prior
}

// A single cancelled application can have a legible number and date.
// Preserve the struck values as evidence only. A replacement number or
// another card on the frame must be resolved separately.
function storeCrossedCard(db: Database, row: CrossedCard, source: Source | null) {
  validateSource(row, source)
  if ('membership_number' in row || 'position' in row || 'see_under' in row || 'source_edits' in row
    || !Number.isSafeInteger(row.struck_number) || row.struck_number < 1
    || !validLine(row.annotation, 500) || !validLine(row.struck_date, 32)
    || Object.keys(row.fields ?? {}).some(key => !['birth_date', 'birth_place', 'profession', 'residence', 'local_group'].includes(key)))
    throw new Error('Expected a single crossed-out card without a replacement number or admission')
  validateDate(row.struck_date)

  const previous = archiveParserRow(db, row)
  // The archive and the removal of the matching parser row share the
  // import transaction. A failed guard rolls back both operations.
  const result = db.query(`
    UPDATE nara_pages SET crossed_out_card = ?, card_count = 0, card_candidates = NULL, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND partial_cards IS NULL AND crossed_out_card IS NULL AND cross_reference IS NULL AND repeat_of IS NULL
      AND coalesce(card_count, 0) <= 1
      AND NOT EXISTS (SELECT 1 FROM nsdap_members WHERE nara_page_id = nara_pages.id)
      AND NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE nara_page_id = nara_pages.id)
      AND NOT EXISTS (SELECT 1 FROM htr_samples WHERE nara_page_id = nara_pages.id AND card_position > 1)
  `).run(JSON.stringify({ reading: row, previous }), row.nara_page_id)
  if (!result.changes)
    throw new Error('Conflicting evidence on page ' + row.nara_page_id)
}

function normalizeReading(row: Reading, source: Source | null): NormalizedNsdapMember {
  validateSource(row, source)
  if ('kind' in row || 'see_under' in row || (row.position !== 1 && row.position !== 2)
    || !Number.isSafeInteger(row.membership_number) || row.membership_number < 1)
    throw new Error(`Invalid card on page ${row.nara_page_id}`)

  validateEdits(row)
  // Start from the physical card alone. Even a plausible page-level date or
  // profession may belong to a different person on the same frame.
  return normalizeNsdapRecord({
    ...row.fields,
    membership_number: row.membership_number,
    surname: row.surname,
    given_name: row.given_name,
    nara_source: 'NARA RG 242, series 12044361',
    page_number: row.page_number,
    position: row.position,
    asset_sha256: row.asset_sha256,
    transcribed_by: row.transcribed_by,
    corroborates_position: row.corroborates_position,
    literal_lines: row.literal_lines, source_edits: row.source_edits,
  })
}

// Some whole frames are finding aids. Their "See under" target and film
// counters are never membership numbers, even when OCR finds digits.
export function validateReference(row: Reference, source: Source | null) {
  const error = new Error(`Invalid reference slip on page ${row.nara_page_id}`)
  const frameKeys = ['kind', 'nara_page_id', 'page_number', 'asset_sha256', 'transcribed_by']
  const slipKeys = ['surname', 'given_name', 'fields', 'see_under', 'literal_lines']
  if (row.kind === 'reference_pair') {
    if (!Array.isArray(row.slips) || row.slips.length !== 2
      || Object.keys(row).some(key => key !== 'slips' && !frameKeys.includes(key)))
      throw error
    const { nara_page_id, page_number, asset_sha256, transcribed_by } = row
    for (const [index, slip] of row.slips.entries()) {
      if (slip?.position !== index + 1 || Object.keys(slip).some(key => key !== 'position' && !slipKeys.includes(key)))
        throw error
      const { surname, given_name, fields, see_under, literal_lines } = slip
      validateReference({
        kind: 'cross_reference', nara_page_id, page_number, asset_sha256, transcribed_by,
        surname, given_name, fields, see_under, literal_lines,
      }, source)
    }
    return
  }
  // A phonetic index can point several spellings to a single heading.
  // Its crossed-out personal fields cannot identify a cardholder.
  if (row.kind === 'surname_reference') {
    validateFrame(row, source)
    if (!validLine(row.see_under, 500)
      || Object.keys(row).some(key => !frameKeys.includes(key) && key !== 'surname' && key !== 'see_under'))
      throw error
    return
  }
  validateSource(row, source)
  if (row.kind !== 'cross_reference' || !validLine(row.see_under, 500)
    || Object.keys(row).some(key => !frameKeys.includes(key) && !slipKeys.includes(key))
    || Object.keys(row.fields ?? {}).some(key => key !== 'birth_date' && key !== 'birth_place'))
    throw error
}

function storeReference(db: Database, row: Reference, source: Source | null) {
  validateReference(row, source)
  const result = db.query(`
    UPDATE nara_pages SET cross_reference = ?, card_candidates = NULL, card_count = 0, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND partial_cards IS NULL AND cross_reference IS NULL AND repeat_of IS NULL
      AND NOT EXISTS (SELECT 1 FROM nsdap_members WHERE nara_page_id = nara_pages.id)
      AND NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE nara_page_id = nara_pages.id)
      AND NOT EXISTS (SELECT 1 FROM htr_samples WHERE nara_page_id = nara_pages.id AND card_position > ?)
  `).run(JSON.stringify(row), row.nara_page_id, row.kind === 'reference_pair' ? 2 : 1)
  if (result.changes !== 1)
    throw new Error(`Conflicting reference slip on page ${row.nara_page_id}`)
}

export function loadCardReadings(db: Database, scope?: number | { assets: number[] }) {
  const numbers = new Set<number>()
  // The index and the page parser count identities. Name strips and
  // number boxes need every physical position, including a second form.
  const byPage = new Map<number, NormalizedNsdapMember[]>()
  const physicalByPage = new Map<number, NormalizedNsdapMember[]>()
  const corroborations: { page: number, position: number, target: number, record: NormalizedNsdapMember }[] = []
  const filter = typeof scope === 'number' ? 'WHERE c.nara_page_id = ?'
    : scope ? 'WHERE p.nara_asset_id IN (SELECT value FROM json_each(?))' : ''
  const rows = db.query<Omit<Reading, 'fields'> & Source & { fields: string }, (number | string)[]>(`
    SELECT c.*, p.page_number, a.sha256 FROM nara_card_readings c
    LEFT JOIN nara_pages p ON p.id = c.nara_page_id
    LEFT JOIN nara_assets a ON a.id = p.nara_asset_id
    ${filter}
    ORDER BY c.nara_page_id, c.position
  `).all(...(scope === undefined ? [] : [typeof scope === 'number' ? scope : JSON.stringify(scope.assets)]))
  for (const row of rows) {
    const evidence = JSON.parse(row.fields)
    const reading = {
      ...row, page_number: evidence.page_number, fields: evidence.fields,
      corroborates_position: evidence.corroborates_position, literal_lines: evidence.literal_lines,
      source_edits: evidence.source_edits,
    }
    const record = normalizeReading(reading, row)
    if (evidence.partial)
      validateEdits(reading, evidence.partial)
    for (const revision of evidence.history ?? [])
      validateEdits(reading, JSON.parse(revision.source_raw))
    const physical = physicalByPage.get(row.nara_page_id) ?? []
    physical.push(record)
    physicalByPage.set(row.nara_page_id, physical)
    if (evidence.corroborates_position !== undefined) {
      corroborations.push({ page: row.nara_page_id, position: row.position, target: evidence.corroborates_position, record })
      continue
    }
    if (numbers.has(record.membership_number))
      throw new Error(`Conflicting card readings for number ${record.membership_number}`)
    numbers.add(record.membership_number)
    const page = byPage.get(row.nara_page_id) ?? []
    page.push(record)
    byPage.set(row.nara_page_id, page)
  }
  // Resolve after loading both positions so either form may be primary.
  // Revalidate on every read, including after amendments or source changes.
  for (const { page, position, target, record } of corroborations) {
    const primary = byPage.get(page)?.find(r => JSON.parse(r.source_raw).position === target)
    if (!primary || target === position || primary.membership_number !== record.membership_number
      || primary.surname !== record.surname || primary.given_name !== record.given_name
      || !record.birth_date || primary.birth_date !== record.birth_date
      || !record.admission_date || primary.admission_date !== record.admission_date)
      throw new Error(`Conflicting corroboration on page ${page}, position ${position}`)
  }
  return { byPage, physicalByPage, numbers }
}

// An explicit visual comparison is required. The same people can have
// multiple cards, and adjacent frames can contain different pairs.
export function repeatMatches(db: Database, row: RepeatFrame) {
  if ('original_page_id' in row)
    return matchesOriginal(db, row)
  // A pair can be rephotographed as two single cards. Require complete
  // identities on both exposures and compare each against position one
  // of its own original. Keep the pair's actual positions in the evidence.
  if ('original_page_number' in row || !Array.isArray(row.cards) || row.cards.length !== 2
    || row.cards[0]?.original_page_id === row.cards[1]?.original_page_id)
    return false
  return Array.from(row.cards).every((card, index) => {
    if (card?.position !== index + 1 || !('membership_number' in card) || !card.birth_date)
      return false
    const { original_page_id, original_page_number, ...reading } = card
    return matchesOriginal(db, { ...row, original_page_id, original_page_number, cards: [{ ...reading, position: 1 }] })
  })
}

function matchesOriginal(db: Database, row: ReferenceSource & OriginalFrame & { cards: RepeatCard[] }) {
  if (!Array.isArray(row.cards) || !row.cards.length || !Number.isSafeInteger(row.original_page_id)
    || row.original_page_id === row.nara_page_id || !Number.isSafeInteger(row.original_page_number))
    return false
  const original = db.query<Source & { partial_cards: string | null }, [number, number, number]>(`
    SELECT p.page_number, a.sha256, p.partial_cards FROM nara_pages p
    JOIN nara_assets a ON a.id = p.nara_asset_id
    JOIN nara_pages r ON r.nara_asset_id = p.nara_asset_id
    WHERE p.id = ? AND r.id = ? AND p.repeat_of IS NULL AND p.cross_reference IS NULL AND p.crossed_out_card IS NULL
      AND NOT EXISTS (SELECT 1 FROM htr_samples WHERE nara_page_id = p.id AND card_position > ?)
  `).get(row.original_page_id, row.nara_page_id, row.cards.length)
  if (original?.page_number !== row.original_page_number || original.sha256 !== row.asset_sha256)
    return false
  // Require at least one numbered card. A pattern is a literal observation,
  // never a wildcard for a number resolved on a later review.
  const records = loadCardReadings(db, row.original_page_id).physicalByPage.get(row.original_page_id)
  if (!records?.length)
    return false
  const partials = partialEvidence(original.partial_cards, row.original_page_id, original)
  if (records.length + partials.length !== row.cards.length)
    return false
  return Array.from(row.cards).every((card, index) => {
    if (card?.position !== index + 1 || Object.keys(card).some(key =>
      !['position', 'membership_number', 'number_pattern', 'surname', 'given_name', 'birth_date'].includes(key)))
      return false
    const record = records.find(item => JSON.parse(item.source_raw).position === card.position)
    const partial = partials.find(item => item.reading.position === card.position)?.reading
    if ('number_pattern' in card) {
      if ('membership_number' in card || record || !partial || card.number_pattern !== partial.number_pattern)
        return false
    }
    else if (partial || !record || card.membership_number !== record.membership_number) {
      return false
    }
    const identity = record ?? partial
    const birth = record ? record.birth_date : normalizeGermanDate(partial?.fields?.birth_date)
    return identity !== undefined && card.surname === identity.surname && card.given_name === identity.given_name
      && (card.birth_date === undefined ? birth === null
        : validLine(card.birth_date, 32) && !!birth && normalizeGermanDate(card.birth_date) === birth)
  })
}

function storeRepeat(db: Database, row: RepeatFrame, source: Source | null) {
  if (!source || !Number.isSafeInteger(row.nara_page_id) || source.page_number !== row.page_number
    || source.sha256 !== row.asset_sha256 || !validLine(row.transcribed_by, 80)
    || Object.keys(row).some(key => !['kind', 'nara_page_id', 'page_number', 'asset_sha256', 'transcribed_by',
      'original_page_id', 'original_page_number', 'cards'].includes(key)) || !repeatMatches(db, row))
    throw new Error(`Invalid repeat on page ${row.nara_page_id}`)
  // card_count tracks complete readings. Crop positions cover both cards.
  const numbered = row.cards.filter(card => 'membership_number' in card).length
  const result = db.query(`
    UPDATE nara_pages SET repeat_of = ?, card_candidates = NULL, card_count = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND partial_cards IS NULL AND cross_reference IS NULL AND repeat_of IS NULL
      AND NOT EXISTS (SELECT 1 FROM nsdap_members WHERE nara_page_id = nara_pages.id)
      AND NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE nara_page_id = nara_pages.id)
      AND NOT EXISTS (SELECT 1 FROM htr_samples WHERE nara_page_id = nara_pages.id AND card_position > ?)
  `).run(JSON.stringify(row), numbered, row.nara_page_id, row.cards.length)
  if (result.changes !== 1)
    throw new Error(`Conflicting repeat on page ${row.nara_page_id}`)
}

// Only normalized keys, never input keys, become column names.
function applyRecord(db: Database, row: Reading, record: NormalizedNsdapMember) {
  const columns = Object.keys(record)
  const values = Object.values(record)
  const old = row.replaces
  if (old) {
    // A label on a different frame can depend on this exact identity.
    // Reassigning the number to a neighbor would silently relabel it.
    if ((record.membership_number !== old.membership_number || record.surname !== old.surname || record.given_name !== old.given_name)
      && db.query('SELECT 1 FROM htr_samples WHERE derived_from_membership = ? LIMIT 1').get(old.membership_number))
      throw new Error(`Resolve labels derived from number ${old.membership_number} before changing its identity`)
    const result = db.query(`
      UPDATE nsdap_members SET ${columns.map(key => `${key} = ?`).join(', ')},
        extraction_confidence = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND nara_page_id = ? AND membership_number = ? AND surname = ? AND given_name = ?
        AND review_status = 'unreviewed'
        AND NOT EXISTS (SELECT 1 FROM nsdap_disputes WHERE nsdap_member_id = nsdap_members.id)
        AND (source_raw = ? OR NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE membership_number = nsdap_members.membership_number))
    `).run(...values, old.id, row.nara_page_id, old.membership_number, old.surname, old.given_name, old.source_raw ?? null)
    if (result.changes !== 1)
      throw new Error(`Stale or protected member ${old.id}`)
  }
  else {
    db.query(`
      INSERT INTO nsdap_members (${columns.join(', ')}, nara_page_id, review_status, uuid)
      VALUES (${columns.map(() => '?').join(', ')}, ?, 'unreviewed', ?)
    `).run(...values, row.nara_page_id, crypto.randomUUID())
  }
}

// An amendment is a full replacement of a prior machine reading. Require
// the exact previous evidence and retain it so every correction is traceable.
function amendCard(db: Database, row: Reading, record: NormalizedNsdapMember) {
  const old = row.replaces!
  const prior = loadCardReadings(db, row.nara_page_id).byPage.get(row.nara_page_id)
    ?.find(item => item.membership_number === old.membership_number)
  const member = db.query<NormalizedNsdapMember, [number]>('SELECT * FROM nsdap_members WHERE id = ?').get(old.id)
  const card = db.query<{ id: number, fields: string, transcribed_by: string }, [number, number, number]>(`
    SELECT id, fields, transcribed_by FROM nara_card_readings
    WHERE nara_page_id = ? AND position = ? AND membership_number = ?
  `).get(row.nara_page_id, row.position, old.membership_number)
  if (!prior || JSON.parse(prior.source_raw).position !== row.position || !member || !card || !card.transcribed_by.startsWith('htr:auto:')
    || old.source_raw !== prior.source_raw
    || (Object.keys(prior) as (keyof NormalizedNsdapMember)[]).some(key => member[key] !== prior[key]))
    throw new Error(`Stale or protected reading for member ${old.id}`)

  const evidence = JSON.parse(card.fields)
  const history = [...(evidence.history ?? []), { replaced_at: new Date().toISOString(), source_raw: prior.source_raw }]
  applyRecord(db, row, record)
  db.query(`
    UPDATE nara_card_readings SET membership_number = ?, surname = ?, given_name = ?, fields = ?,
      transcribed_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
  `).run(record.membership_number, record.surname, record.given_name,
    JSON.stringify({
      page_number: row.page_number, fields: row.fields, literal_lines: row.literal_lines, source_edits: row.source_edits,
      previous: evidence.previous, partial: evidence.partial, history,
    }), row.transcribed_by, card.id)
}

// Reviewers work from the entire frame. Keep both positions reserved
// until all claim metadata has been cleared.
export const frameClaimSql = '(claimed_by IS NOT NULL OR claimed_by_name IS NOT NULL OR claim_expires_at IS NOT NULL)'

export function importCardReadings(db: Database, input: unknown, dryRun = false): number {
  if (!Array.isArray(input) || input.length === 0)
    throw new Error('Expected a nonempty array of card readings')

  const rollback = new Error('Dry run')
  const run = db.transaction(() => {
    const readings: (Reading | Reference | RepeatFrame | CrossedCard | PartialCard)[] = [...input]
    // Apply explicit replacements before adding a second person whose real
    // number may have been assigned to the first person by the page parser.
    const priority = (row: typeof readings[number]) =>
      'kind' in row && row.kind === 'repeat' ? 2 : 'replaces' in row && row.replaces ? 0 : 1
    readings.sort((a, b) => priority(a) - priority(b))
    const source = db.query<Source, [number]>(`
      SELECT p.page_number, a.sha256 FROM nara_pages p
      JOIN nara_assets a ON a.id = p.nara_asset_id WHERE p.id = ? AND p.cross_reference IS NULL
        AND p.repeat_of IS NULL AND p.crossed_out_card IS NULL
    `)
    // Selection can predate a reservation. Only the owning workflow
    // can release a lease, even if its expiry has passed. Check both
    // sides of a proposed repeat under the same immediate transaction.
    const claim = db.query(`
      SELECT 1 FROM nara_pages p
      JOIN nara_assets a ON a.id = p.nara_asset_id
      LEFT JOIN nara_rolls r ON r.id = a.nara_roll_id
      WHERE p.id = ? AND (
        ${sourceReservedSql}
        OR EXISTS (SELECT 1 FROM htr_samples WHERE nara_page_id = p.id AND ${frameClaimSql})
      )
    `)
    const pages = new Set<number>()
    const positions = new Set<string>()
    for (const row of readings) {
      if (claim.get(row.nara_page_id))
        throw new Error(`Review claim on page ${row.nara_page_id}`)
      if ('kind' in row && row.kind !== 'partial') {
        if (row.kind === 'repeat') {
          const originals = 'original_page_id' in row ? [row] : Array.isArray(row.cards) ? row.cards : []
          for (const original of originals) {
            if (Number.isSafeInteger(original?.original_page_id) && claim.get(original.original_page_id))
              throw new Error(`Review claim on page ${original.original_page_id}`)
          }
          storeRepeat(db, row, source.get(row.nara_page_id))
        }
        else if (row.kind === 'crossed_out')
          storeCrossedCard(db, row, source.get(row.nara_page_id))
        else
          storeReference(db, row, source.get(row.nara_page_id))
        continue
      }
      const key = row.nara_page_id + ':' + row.position
      if (positions.has(key))
        throw new Error('Duplicate position ' + key)
      positions.add(key)
      pages.add(row.nara_page_id)
      if ('kind' in row) {
        storePartial(db, row, source.get(row.nara_page_id))
        continue
      }
      // A misspelled fields object would silently clear the entire reading.
      for (const key of Object.keys(row)) {
        if (key !== 'corroborates_position' && !readingKeys.has(key as keyof Reading))
          throw new Error('Unexpected reading property: ' + key)
      }
      const record = normalizeReading(row, source.get(row.nara_page_id))
      checkEventYears(row)
      if (row.corroborates_position !== undefined && (row.replaces !== undefined || row.resolves !== undefined))
        throw new Error('A corroborating form cannot replace a member or resolve a stamp')
      const partial = resolvePartial(db, row)
      if (row.replaces?.source_raw !== undefined) {
        amendCard(db, row, record)
        continue
      }
      // Keep the original page-level evidence private, separate from the
      // normalized fields and the later history of this specific position.
      const previous = row.replaces
        ? db.query('SELECT * FROM nsdap_members WHERE id = ? AND nara_page_id = ?').get(row.replaces.id, row.nara_page_id)
        : partial?.previous
      if (row.corroborates_position === undefined)
        applyRecord(db, row, record)
      db.query(`
        INSERT INTO nara_card_readings (nara_page_id, position, membership_number, surname, given_name,
          fields, asset_sha256, transcribed_by, uuid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.nara_page_id, row.position, record.membership_number, record.surname, record.given_name,
        JSON.stringify({
          page_number: row.page_number, fields: row.fields, literal_lines: row.literal_lines, source_edits: row.source_edits,
          corroborates_position: row.corroborates_position, previous, partial: partial?.reading,
        }), row.asset_sha256, row.transcribed_by, crypto.randomUUID())
    }

    const cards = loadCardReadings(db)
    for (const id of pages) {
      const unmatched = db.query(`
        SELECT id FROM nsdap_members m WHERE nara_page_id = ? AND review_status = 'unreviewed'
          AND NOT EXISTS (SELECT 1 FROM nara_card_readings c WHERE c.nara_page_id = m.nara_page_id
            AND c.membership_number = m.membership_number)
      `).get(id)
      if (unmatched)
        throw new Error(`Unaccounted member on page ${id}`)
      db.query('UPDATE nara_pages SET card_count = ?, card_candidates = NULL WHERE id = ?').run(cards.physicalByPage.get(id)?.length ?? 0, id)
    }
    if (dryRun)
      throw rollback
  })
  try {
    run.immediate()
  }
  catch (error) {
    if (error !== rollback)
      throw error
  }
  return input.length
}
