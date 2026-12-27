import type { Database } from 'bun:sqlite'
import type { NormalizedNsdapMember } from './nsdap-normalize'
import { isValidCalendarDay, normalizeNsdapRecord } from './nsdap-normalize'

interface Identity {
  membership_number: number
  surname: string
  given_name: string
}

interface Reading extends Identity {
  nara_page_id: number
  page_number: number
  asset_sha256: string
  position: number
  transcribed_by: string
  fields?: Record<string, string>
  replaces?: Identity & { id: number }
}

interface Source {
  page_number: number
  sha256: string
}

const allowedFields = new Set([
  'profession', 'birth_date', 'birth_place', 'admission_date', 'application_date',
  'residence', 'local_group', 'remarks',
])

function validLine(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && !!value.trim() && !/[\r\n]/.test(value)
}

function normalizeReading(row: Reading, source: Source | null): NormalizedNsdapMember {
  if (!source || !Number.isSafeInteger(row.nara_page_id) || source.page_number !== row.page_number
    || !/^[a-f0-9]{64}$/.test(source.sha256) || source.sha256 !== row.asset_sha256)
    throw new Error(`Source mismatch on page ${row.nara_page_id}`)

  if (!Number.isSafeInteger(row.position) || row.position < 1 || !Number.isSafeInteger(row.membership_number) || row.membership_number < 1
    || !validLine(row.surname, 120) || !validLine(row.given_name, 120) || !validLine(row.transcribed_by, 80))
    throw new Error(`Invalid card on page ${row.nara_page_id}`)

  const fields = row.fields ?? {}
  if (typeof fields !== 'object' || Array.isArray(fields))
    throw new Error('Expected an object of fields')
  for (const [key, value] of Object.entries(fields)) {
    if (!allowedFields.has(key) || !validLine(value, 500))
      throw new Error(`Invalid card field: ${key}`)
  }

  // Start from the physical card alone. Even a plausible page-level date or
  // profession may belong to a different person on the same frame.
  const record = normalizeNsdapRecord({
    ...fields,
    membership_number: row.membership_number,
    surname: row.surname,
    given_name: row.given_name,
    nara_source: 'NARA RG 242, series 12044361',
    page_number: row.page_number,
    position: row.position,
    asset_sha256: row.asset_sha256,
    transcribed_by: row.transcribed_by,
  })
  for (const date of [record.birth_date, record.admission_date, record.application_date]) {
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date)
      || !isValidCalendarDay(Number(date.slice(8)), Number(date.slice(5, 7)), Number(date.slice(0, 4)))))
      throw new Error(`Invalid card date: ${date}`)
  }
  return record
}

export function loadCardReadings(db: Database, pageId?: number) {
  const numbers = new Set<number>()
  const byPage = new Map<number, NormalizedNsdapMember[]>()
  const rows = db.query<Omit<Reading, 'fields'> & Source & { fields: string }, number[]>(`
    SELECT c.*, p.page_number, a.sha256 FROM nara_card_readings c
    LEFT JOIN nara_pages p ON p.id = c.nara_page_id
    LEFT JOIN nara_assets a ON a.id = p.nara_asset_id
    ${pageId === undefined ? '' : 'WHERE c.nara_page_id = ?'}
    ORDER BY c.nara_page_id, c.position
  `).all(...(pageId === undefined ? [] : [pageId]))
  for (const row of rows) {
    const evidence = JSON.parse(row.fields)
    const record = normalizeReading({ ...row, page_number: evidence.page_number, fields: evidence.fields }, row)
    if (numbers.has(record.membership_number))
      throw new Error(`Conflicting card readings for number ${record.membership_number}`)
    numbers.add(record.membership_number)
    const page = byPage.get(row.nara_page_id) ?? []
    page.push(record)
    byPage.set(row.nara_page_id, page)
  }
  return { byPage, numbers }
}

// Only normalized keys, never input keys, become column names.
function applyRecord(db: Database, row: Reading, record: NormalizedNsdapMember) {
  const columns = Object.keys(record)
  const values = Object.values(record)
  const old = row.replaces
  if (old) {
    const result = db.query(`
      UPDATE nsdap_members SET ${columns.map(key => `${key} = ?`).join(', ')},
        extraction_confidence = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND nara_page_id = ? AND membership_number = ? AND surname = ? AND given_name = ?
        AND review_status = 'unreviewed'
        AND NOT EXISTS (SELECT 1 FROM nsdap_disputes WHERE nsdap_member_id = nsdap_members.id)
        AND NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE membership_number = nsdap_members.membership_number)
    `).run(...values, old.id, row.nara_page_id, old.membership_number, old.surname, old.given_name)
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

export function importCardReadings(db: Database, input: unknown, dryRun = false): number {
  if (!Array.isArray(input) || input.length === 0)
    throw new Error('Expected a nonempty array of card readings')

  const rollback = new Error('Dry run')
  const run = db.transaction(() => {
    const readings: Reading[] = [...input]
    // Apply explicit replacements before adding a second person whose real
    // number may have been assigned to the first person by the page parser.
    readings.sort((a, b) => Number(!!b.replaces) - Number(!!a.replaces))
    const source = db.query<Source, [number]>(`
      SELECT p.page_number, a.sha256 FROM nara_pages p
      JOIN nara_assets a ON a.id = p.nara_asset_id WHERE p.id = ?
    `)
    const pages = new Set<number>()
    for (const row of readings) {
      const record = normalizeReading(row, source.get(row.nara_page_id))
      applyRecord(db, row, record)
      db.query(`
        INSERT INTO nara_card_readings (nara_page_id, position, membership_number, surname, given_name,
          fields, asset_sha256, transcribed_by, uuid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.nara_page_id, row.position, record.membership_number, record.surname, record.given_name,
        JSON.stringify({ page_number: row.page_number, fields: row.fields }), row.asset_sha256, row.transcribed_by, crypto.randomUUID())
      pages.add(row.nara_page_id)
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
      db.query('UPDATE nara_pages SET card_count = ?, card_candidates = NULL WHERE id = ?').run(cards.byPage.get(id)!.length, id)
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
