import type { Database } from 'bun:sqlite'
import { parseCard, splitCards } from './nsdap-card-parse'
import { frameClaimSql } from './nsdap-card-readings'
import { scanReservedSql, sourceReservedSql } from './nsdap-quality-claims'
import { normalizeNsdapRecord } from './nsdap-normalize'

interface Source {
  sha256: string
  naId: number
  collection: 'MFKL' | 'MFOK'
  roll: string
}

interface Page {
  pageId: number
  page: number
  reserved: number
  evidence: number
  eligible: number
  text: string | null
  confidence: number | null
}

// Match the raw proposal path in nsdap:index. Neither variant is
// independent evidence. A newly admitted proposal can still be wrong.
function proposal(page: Page, text: string, source: Source, minimum: number, initial?: string) {
  const parsed = parseCard(text, page.confidence ?? 0, source.collection, initial)
  if (!parsed || parsed.parse_confidence < minimum)
    return
  try {
    return normalizeNsdapRecord(parsed)
  }
  catch {
    // Invalid dates, numbers or names also fail normalization in the index.
    return
  }
}

function difference(withCode: ReturnType<typeof proposal>, withoutCode: ReturnType<typeof proposal>) {
  if (!withCode)
    return withoutCode ? 'suppressed' : undefined
  if (!withoutCode)
    return 'introduced'
  if (withCode.membership_number !== withoutCode.membership_number)
    return 'number-changed'
  if (withCode.surname === withoutCode.surname && withCode.given_name === withoutCode.given_name)
    return
  return withCode.surname === withoutCode.given_name && withCode.given_name === withoutCode.surname
    ? 'reordered'
    : 'name-changed'
}

export function auditFiling(db: Database, asset: number, after: number, limit: number, minimum: number) {
  if (!Number.isSafeInteger(asset) || asset < 1 || !Number.isSafeInteger(after) || after < 0
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 250 || !Number.isFinite(minimum) || minimum < 0 || minimum > 100)
    throw new Error('Expected an asset, nonnegative page cursor, limit 1 to 250 and confidence 0 to 100')

  // Release the read transaction before running either parser.
  const { source, rows } = db.transaction(() => {
    const source = db.query<Source, [number]>(`
      SELECT a.sha256, r.na_id AS naId, r.collection, r.roll_label AS roll
      FROM nara_assets a JOIN nara_rolls r ON r.id = a.nara_roll_id
      WHERE a.id = ? AND NOT ${sourceReservedSql}
        AND TRIM(a.verified_at) <> '' AND r.collection IN ('MFKL','MFOK')`).get(asset)
    if (!source || !/^[a-f0-9]{64}$/.test(source.sha256) || !/^[A-Z]\d{4}[A-Z]?$/.test(source.roll) || !source.naId)
      throw new Error('Expected a verified, unreserved PDF with a known roll code')
    const rows = db.query<Page, [number, number, number]>(`
      SELECT p.id AS pageId, p.page_number AS page, p.raw_text AS text, p.ocr_confidence AS confidence,
        (${scanReservedSql} OR EXISTS(SELECT 1 FROM htr_samples WHERE nara_page_id=p.id AND ${frameClaimSql})) AS reserved,
        (t.id IS NOT NULL OR p.cross_reference IS NOT NULL OR p.repeat_of IS NOT NULL OR p.crossed_out_card IS NOT NULL
          OR p.partial_cards IS NOT NULL OR p.card_count > 0
          OR EXISTS(SELECT 1 FROM nara_card_readings WHERE nara_page_id=p.id)
          OR EXISTS(SELECT 1 FROM nsdap_members WHERE nara_page_id=p.id)) AS evidence,
        p.status IN ('ok','needs_review') AS eligible
      FROM nara_pages p LEFT JOIN nara_tiff_extractions t ON t.nara_page_id=p.id
      WHERE p.nara_asset_id=? AND p.page_number > ?
      ORDER BY p.page_number LIMIT ?`).all(asset, after, limit + 1)
    return { source, rows }
  })()

  const hasMore = rows.length > limit
  if (hasMore)
    rows.pop()
  const skipped = { reserved: 0, evidence: 0, ineligible: 0 }
  const findings = []
  let evaluated = 0
  for (const row of rows) {
    if (row.reserved)
      skipped.reserved++
    else if (row.evidence)
      skipped.evidence++
    else if (!row.eligible || !row.text?.trim())
      skipped.ineligible++
    else {
      evaluated++
      for (const [index, text] of splitCards(row.text).entries()) {
        const withCode = proposal(row, text, source, minimum, source.roll[0])
        const withoutCode = proposal(row, text, source, minimum)
        const kind = difference(withCode, withoutCode)
        if (kind) {
          const revision = Bun.SHA256.hash(JSON.stringify([row.text, row.confidence]), 'hex')
          findings.push({ pageId: row.pageId, page: row.page, segment: index + 1, kind, revision })
        }
      }
    }
  }
  return {
    version: 1, asset, ...source, minimum, scanned: rows.length, evaluated, skipped,
    nextPage: rows.at(-1)?.page ?? after, hasMore, findings,
  }
}
