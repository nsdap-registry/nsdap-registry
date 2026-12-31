import type { Database } from 'bun:sqlite'
import { frameClaimSql } from './nsdap-card-readings'
import { scanReservedSql, sourceReservedSql } from './nsdap-quality-claims'

const rules = {
  'candidate-number-prefix': ['review', 'A proposed number stops before the end of a labeled digit sequence. Check stamp spacing, neighboring fields and other cards on the frame.'],
  'member-source': ['critical', 'Indexed identity lacks one matching primary card. Check the cited frame and correction history before publication.'],
  'short-high-confidence': ['review', 'Very short OCR at high confidence may capture a margin or fragment. Check the central exposure.'],
  'source': ['critical', 'Page cannot be traced to one verified original. Check the roll, digest and scan ordinal before using it.'],
  'card-source': ['critical', 'Card evidence disagrees with the page or PDF. Recheck position, page and digest before relying on the attribution.'],
  'film-retake': ['review', 'Possible retake notice. Compare the surrounding exposures, including reference slips. Never infer a repeat from adjacency.'],
  'ok-without-ocr': ['high', 'Successful page lacks text or driver. Inspect the original before classifying it as blank.'],
} as const

type Rule = keyof typeof rules

interface Page {
  id: number
  page_number: number
  nara_asset_id: number | null
  sha256: string | null
  na_id: number | null
  collection: string | null
  scan_id: number | null
  verified: string | null
  page_count: number | null
  scan_page: number | null
  extraction: string | null
  source_sha256: string | null
  reserved: number
  unsupported: number
  ocr_confidence: number | null
  bad_positions: string
  status: string | null
  ocr_driver: string | null
  raw_text: string | null
  card_candidates: string | null
}

const reservedSql = `(${sourceReservedSql} OR ${scanReservedSql}
  OR EXISTS(SELECT 1 FROM htr_samples WHERE nara_page_id = p.id AND ${frameClaimSql}))`

const qualityPageSql = `
  SELECT p.id, p.page_number, p.nara_asset_id, COALESCE(a.sha256, s.sha256) AS sha256, r.na_id, r.collection,
    COALESCE(a.verified_at, s.verified_at) AS verified, a.page_count,
    t.nara_tiff_scan_id AS scan_id, t.status AS extraction, t.source_sha256, s.page_number AS scan_page,
    ${reservedSql} AS reserved,
    (SELECT json_group_array(c.position ORDER BY c.position) FROM nara_card_readings c
      WHERE c.nara_page_id = p.id AND (a.sha256 IS NULL OR c.asset_sha256 IS NOT a.sha256
        OR c.position IS NULL OR c.position NOT IN (1, 2)
        OR CASE WHEN json_valid(c.fields) THEN json_extract(c.fields, '$.page_number') END IS NOT p.page_number)
    ) AS bad_positions,
    (SELECT count(*) FROM nsdap_members m WHERE m.nara_page_id = p.id AND 1 <> (
      SELECT count(*) FROM nara_card_readings c WHERE c.nara_page_id = p.id
        AND c.membership_number = m.membership_number AND c.asset_sha256 = a.sha256
        AND c.surname = m.surname AND c.given_name = m.given_name AND c.position IN (1, 2)
        AND CASE WHEN json_valid(c.fields) THEN json_extract(c.fields, '$.page_number') END = p.page_number
        AND CASE WHEN json_valid(c.fields) THEN json_type(c.fields, '$.corroborates_position') END IS NULL
    )) AS unsupported,
    p.status, p.ocr_driver, p.ocr_confidence, p.raw_text, p.card_candidates
  FROM nara_pages p
  LEFT JOIN nara_assets a ON a.id = p.nara_asset_id
  LEFT JOIN nara_tiff_extractions t ON t.nara_page_id = p.id
  LEFT JOIN nara_tiff_scans s ON s.id = t.nara_tiff_scan_id
  LEFT JOIN nara_rolls r ON r.id = COALESCE(a.nara_roll_id, s.nara_roll_id)
  WHERE p.id > ? ORDER BY p.id LIMIT ?`

// Film logs also mention repeats. Require the instruction or the heading
// together with a second signal, even when the OCR repeats a single line.
export function isRetakeNotice(text: string) {
  const words = text.toLowerCase().replace(/[^a-zäöüß0-9]+/g, ' ')
  return /\bwiederhol(?:ung|t)\b/.test(words)
    && /\b(?:filmaufnahme|vorhergehende aufnahme|gültige aufnahme|unmittelbar hinter diesem hinweis)\b/.test(words)
}

// Read past the parser's character limit independently. Require a line
// start for bare Nr. so that a film or street number cannot supply it.
function hasNumberPrefix(text: string, candidates: string) {
  let rows: unknown
  try {
    rows = JSON.parse(candidates)
  }
  catch {
    return false
  }
  if (!Array.isArray(rows))
    return false

  const numbers = new Set<string>()
  for (const row of rows) {
    const value = row?.membership_number
    if ((typeof value === 'string' || Number.isSafeInteger(value)) && /^[1-9][0-9]{4,6}$/.test(String(value)))
      numbers.add(String(value))
  }
  if (!numbers.size)
    return false

  const stamp = /(?:\bmitgl(?:ieds)?[. \t-]*|^[ \t]*)nr[.: \t-]*([1-9](?:[., \t]{0,3}[0-9]){5,7})(?![., \t]*\p{Nd})(?=$|[., \t])/gimu
  for (const match of text.matchAll(stamp)) {
    const digits = match[1]!.replace(/\D/g, '')
    for (let length = 5; length < digits.length; length++) {
      if (numbers.has(digits.slice(0, length)))
        return true
    }
  }
  return false
}

interface Neighbor {
  pageId: number
  page: number
  readings: number
  reference: number
  repeated: number
  reserved: number
}

function neighbors(db: Database, row: Page) {
  if (row.nara_asset_id === null)
    return undefined
  return db.query<Neighbor, [number, number, number, number]>(`
    SELECT p.id AS pageId, p.page_number AS page, p.cross_reference IS NOT NULL AS reference,
      p.repeat_of IS NOT NULL AS repeated,
      (SELECT count(*) FROM nara_card_readings c WHERE c.nara_page_id = p.id) AS readings,
      ${reservedSql} AS reserved
    FROM nara_pages p
    LEFT JOIN nara_assets a ON a.id = p.nara_asset_id
    LEFT JOIN nara_rolls r ON r.id = a.nara_roll_id
    LEFT JOIN nara_tiff_extractions t ON t.nara_page_id = p.id
    WHERE p.nara_asset_id = ? AND p.page_number BETWEEN ? AND ? AND p.id <> ?
    ORDER BY p.page_number`).all(row.nara_asset_id, row.page_number - 8, row.page_number + 8, row.id)
    .map(({ reserved, ...page }) => ({ ...page, claimed: !!reserved }))
}

function sourceProblems(row: Page) {
  const problems: string[] = []
  if (!row.na_id || !['MFKL', 'MFOK'].includes(row.collection ?? ''))
    problems.push('roll')
  if (!row.verified?.trim() || !/^[a-f0-9]{64}$/.test(row.sha256 ?? ''))
    problems.push('verification')
  if (!Number.isSafeInteger(row.page_number) || row.page_number < 1)
    problems.push('ordinal')
  if (row.nara_asset_id !== null) {
    if (row.extraction !== null)
      problems.push('multiple-sources')
    if (row.page_count === null || row.page_number > row.page_count)
      problems.push('pdf-range')
  }
  else if (!row.scan_id || row.scan_page !== row.page_number || row.extraction !== 'extracted' || row.source_sha256 !== row.sha256) {
    problems.push('tiff-link')
  }
  return problems
}

function finding(row: Page, rule: Rule, context?: ReturnType<typeof neighbors>) {
  const [severity, investigation] = rules[rule]
  return {
    scanId: row.scan_id, claimed: !!row.reserved,
    problems: rule === 'source' ? sourceProblems(row) : undefined,
    positions: rule === 'card-source' ? JSON.parse(row.bad_positions) as (number | null)[] : undefined,
    key: [rule, row.id, row.nara_asset_id, row.scan_id, row.sha256, row.page_number].join('/'),
    confidence: severity === 'review' ? 'candidate' : 'structural', context,
    rule, severity, investigation, status: 'open', pageId: row.id, page: row.page_number,
    asset: row.nara_asset_id, sha256: row.sha256, naId: row.na_id, collection: row.collection,
    evidence: {
      processingStatus: row.status, driver: row.ocr_driver, hasText: !!row.raw_text?.trim(),
      ocrConfidence: row.ocr_confidence, unsupportedMembers: row.unsupported,
    },
  }
}

export function auditPages(db: Database, after: number, limit: number) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new Error('Expected a nonnegative page ID and a limit from 1 to 1000')
  return db.transaction(() => auditBatch(db, after, limit))()
}

function auditBatch(db: Database, after: number, limit: number) {
  const rows = db.query<Page, [number, number]>(qualityPageSql).all(after, limit + 1)
  const hasMore = rows.length > limit
  if (hasMore)
    rows.pop()
  const findings: ReturnType<typeof finding>[] = []
  for (const row of rows) {
    if (sourceProblems(row).length)
      findings.push(finding(row, 'source'))
    if (row.bad_positions !== '[]')
      findings.push(finding(row, 'card-source'))
    if (row.unsupported)
      findings.push(finding(row, 'member-source'))
    const text = row.raw_text?.trim()
    if (text && (row.ocr_confidence ?? 0) >= 90 && text.length <= 16 && [...text].length <= 8)
      findings.push(finding(row, 'short-high-confidence'))
    if (text && row.card_candidates && !row.reserved && hasNumberPrefix(text, row.card_candidates))
      findings.push(finding(row, 'candidate-number-prefix'))
    if (text && isRetakeNotice(text))
      findings.push(finding(row, 'film-retake', neighbors(db, row)))
    if (row.status === 'ok' && (!text || !row.ocr_driver?.trim()))
      findings.push(finding(row, 'ok-without-ocr'))
  }
  return { version: 1, scanned: rows.length, nextAfter: rows.at(-1)?.id ?? after, hasMore, findings }
}
