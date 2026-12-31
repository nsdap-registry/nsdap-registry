import type { Database } from 'bun:sqlite'
import { frameClaimSql } from './nsdap-card-readings'

interface Inventory {
  id: number
  collection: string
  asset: number | null
  sha256: string | null
  total: number
  reserved: number
  verified: number
}

interface Entry {
  page: number
  pageId: number | null
  scanId: number | null
  sha256: string
  reserved: number
  inconsistent: number
  positioned: number
  members: number
  partial: number
  reference: number
  repeat: number
  crossed: number
  candidates: number
  text: string | null
}

function inventory(db: Database, naId: number) {
  const rows = db.query<Inventory, [number]>(`
    SELECT r.id, r.collection, a.id AS asset, a.sha256,
      CASE WHEN a.id IS NULL THEN r.object_count ELSE a.page_count END AS total,
      (r.harvest_owner IS NOT NULL OR r.harvest_expires_at IS NOT NULL
        OR a.extract_owner IS NOT NULL OR a.extract_expires_at IS NOT NULL) AS reserved,
      CASE WHEN a.id IS NULL THEN r.pdf_url IS NULL AND r.pdf_bytes IS NULL
        ELSE a.source_url = r.pdf_url AND TRIM(a.verified_at) <> '' END AS verified
    FROM nara_rolls r LEFT JOIN nara_assets a ON a.nara_roll_id=r.id
    WHERE r.na_id=? LIMIT 2`).all(naId)
  const source = rows[0]
  if (rows.length !== 1 || !source?.verified || source.reserved || !['MFKL', 'MFOK'].includes(source.collection)
    || !Number.isSafeInteger(source.total) || source.total < 1
    || (source.asset !== null && !/^[a-f0-9]{64}$/.test(source.sha256 ?? '')))
    throw new Error('Expected one unreserved verified PDF with a page count or a TIFF-only catalog roll')
  return source
}

// Start at the source, not the page table. In particular, scan ordinals
// without any extraction row must still advance the same bounded cursor.
function entries(db: Database, source: Inventory, after: number, through: number) {
  const sql = source.asset === null
    ? `SELECT s.page_number AS page, s.id AS scanId, s.sha256,
        (t.owner IS NOT NULL OR t.expires_at IS NOT NULL) AS busy,
        (NULLIF(TRIM(s.verified_at),'') IS NULL OR (t.id IS NOT NULL AND
          (t.source_sha256 IS NOT s.sha256 OR (t.status IS 'extracted') <> (p.id IS NOT NULL)
          OR t.nara_page_id IS NOT p.id)) OR p.nara_asset_id IS NOT NULL
          OR (p.id IS NOT NULL AND p.page_number IS NOT s.page_number)) AS inconsistent, p.id AS pageId
      FROM nara_tiff_scans s LEFT JOIN nara_tiff_extractions t ON t.nara_tiff_scan_id=s.id
      LEFT JOIN nara_pages p ON p.id=t.nara_page_id
      WHERE s.nara_roll_id=? AND s.page_number>? AND s.page_number<=?`
    : `SELECT p.page_number AS page, NULL AS scanId, a.sha256,
        (t.owner IS NOT NULL OR t.expires_at IS NOT NULL) AS busy, t.id IS NOT NULL AS inconsistent, p.id AS pageId
      FROM nara_pages p JOIN nara_assets a ON a.id=p.nara_asset_id
      LEFT JOIN nara_tiff_extractions t ON t.nara_page_id=p.id
      WHERE p.nara_asset_id=? AND p.page_number>? AND p.page_number<=?`

  const rows = db.query<Entry, [number, number, number]>(`
    SELECT e.*, (e.busy OR EXISTS(SELECT 1 FROM htr_samples WHERE nara_page_id=e.pageId AND ${frameClaimSql})) AS reserved,
      (SELECT count(*) FROM nara_card_readings WHERE nara_page_id=e.pageId) AS positioned,
      (SELECT count(*) FROM nsdap_members WHERE nara_page_id=e.pageId) AS members,
      p.partial_cards IS NOT NULL AS partial, p.cross_reference IS NOT NULL AS reference,
      p.repeat_of IS NOT NULL AS repeat, p.crossed_out_card IS NOT NULL AS crossed,
      p.card_candidates IS NOT NULL AS candidates, p.raw_text AS text
    FROM (${sql}) e LEFT JOIN nara_pages p ON p.id=e.pageId`).all(source.asset ?? source.id, after, through)
  const byPage = new Map(rows.map(row => [row.page, row]))
  if (byPage.size !== rows.length || rows.some(row => !Number.isSafeInteger(row.page)))
    throw new Error('Ambiguous source ordinals')
  return byPage
}

// Require different headings. Multiple passes can repeat one label or
// include a neighboring card. Never extract an event date from this cue.
function reviewCue(row: Entry) {
  if (!row.text || row.positioned >= 2 || row.partial || row.reference || row.repeat || row.crossed)
    return
  const words = row.text.toLowerCase().replaceAll('ſ', 's').replace(/[^a-zäöüß0-9]+/g, ' ')
  if (row.positioned === 1) {
    const eventForm = /\b(?:mitglieds nr|vor und zuname)\b/.test(words) && /\b(?:wohnort|geburtszeit|geburtsort)\b/.test(words)
    const applicationForm = /\bgeb (?:dat(?:um)?|ort)\b/.test(words) && /\b(?:austritt|aufnahme beantragt|wehrmacht)\b/.test(words)
    return eventForm && applicationForm ? 'mixed-forms' : undefined
  }
  if (/\bmitgliedskarte ausgestellt am\b/.test(words) && /\b(?:mitgl buch|registratur vorgang|laufschr nr)\b/.test(words))
    return 'card-issuance'
  if (/\bausgetreten\b/.test(words) && /\bwiedereingetr(?:eten)?\b/.test(words) && /\bortsgr\b/.test(words))
    return 'form-without-reading'
  if (/\b(?:geb dat(?:um)?|geburtszeit|geboren|mitglieds nr)\b/.test(words)
    && /\b(?:aufnahme beantragt|wiedereingetr|eingetreten|wiederaufn beantragt)\b/.test(words))
    return 'form-without-reading'
}

export function auditCoverage(db: Database, naId: number, after: number, limit: number) {
  if (!Number.isSafeInteger(naId) || naId < 1 || !Number.isSafeInteger(after) || after < 0
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 250)
    throw new Error('Expected a positive file unit ID, nonnegative ordinal cursor and limit from 1 to 250')
  const { source, nextPage, rows } = db.transaction(() => {
    const source = inventory(db, naId)
    if (after > source.total)
      throw new Error('Cursor exceeds source length')
    const nextPage = Math.min(after + limit, source.total)
    return { source, nextPage, rows: entries(db, source, after, nextPage) }
  })()

  const counts = { unavailable: 0, unregistered: 0, reserved: 0, inconsistent: 0, registered: 0, positioned: 0, members: 0, noText: 0 }
  const pages = []
  for (let page = after + 1; page <= nextPage; page++) {
    const row = rows.get(page)
    if (row?.reserved) {
      counts.reserved++
      pages.push({ page, state: 'reserved' })
      continue
    }
    const ref = { page, pageId: row?.pageId ?? null, scanId: row?.scanId ?? null, sha256: row?.sha256 ?? source.sha256 }
    if (!row && source.asset === null) {
      counts.unavailable++
      pages.push({ ...ref, state: 'unavailable' })
    }
    else if (row && (row.inconsistent || !/^[a-f0-9]{64}$/.test(row.sha256))) {
      counts.inconsistent++
      pages.push({ ...ref, state: 'inconsistent' })
    }
    else if (!row?.pageId) {
      counts.unregistered++
      pages.push({ ...ref, state: 'unregistered' })
    }
    else {
      counts.registered++
      counts.positioned += row.positioned
      counts.members += row.members
      if (!row.text?.trim())
        counts.noText++
      pages.push({
        ...ref, state: 'registered', positioned: row.positioned, members: row.members, hasText: !!row.text?.trim(),
        partial: !!row.partial, reference: !!row.reference, repeat: !!row.repeat, crossed: !!row.crossed,
        candidates: !!row.candidates, cue: reviewCue(row),
      })
    }
  }
  const { collection, asset, sha256, total } = source
  return { version: 1, naId, collection, asset, sha256, total, after, nextPage, hasMore: nextPage < total, counts, pages }
}
