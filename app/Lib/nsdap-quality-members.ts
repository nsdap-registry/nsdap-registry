import type { NormalizedNsdapMember } from './nsdap-normalize'
import { type Database, SQLiteError } from 'bun:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { frameClaimSql, loadCardReadings } from './nsdap-card-readings'
import { scanReservedSql, sourceReservedSql } from './nsdap-quality-claims'

const rules = {
  'missing-link': ['critical', 'Member has no source page ID. Trace the original import before attributing this identity.'],
  'missing-page': ['critical', 'Referenced page is missing. Check the asset and import history before relinking.'],
  'frame-disposition': ['critical', 'The frame has conflicting sources or another disposition. Check the original, repeat and reference evidence.'],
  'invalid-frame': ['critical', 'The frame failed card validation. Inspect every position, source digest and amendment on this page.'],
  'missing-primary': ['critical', 'No primary card on this page supports the indexed number. Check neighboring positions and replacements.'],
  'member-fields': ['critical', 'Indexed fields differ from the current primary reading. Check corrections and disputes before changing the index.'],
  'member-evidence': ['high', 'Stored source evidence is missing, malformed or different. Compare the literal reading and review history.'],
} as const

type Rule = keyof typeof rules

interface Member extends NormalizedNsdapMember {
  id: number
  nara_page_id: number | null
  page_id: number | null
  page_number: number | null
  asset_id: number | null
  reserved: number
  conflicting: number
  review_status: string | null
}

// Start with members. An inner join or a page cursor loses broken links.
// Keep one row per member even when more than one reservation exists.
const memberSql = `
  SELECT m.*, p.id AS page_id, p.page_number, p.nara_asset_id AS asset_id,
    (p.repeat_of IS NOT NULL OR p.cross_reference IS NOT NULL OR p.crossed_out_card IS NOT NULL
      OR (p.nara_asset_id IS NOT NULL AND EXISTS(SELECT 1 FROM nara_tiff_extractions WHERE nara_page_id = p.id))) AS conflicting,
    (${sourceReservedSql}
      OR EXISTS(SELECT 1 FROM nara_tiff_extractions t
        LEFT JOIN nara_tiff_scans s ON s.id = t.nara_tiff_scan_id
        LEFT JOIN nara_rolls r ON r.id = s.nara_roll_id
        WHERE t.nara_page_id = m.nara_page_id AND (${scanReservedSql} OR ${sourceReservedSql}))
      OR EXISTS(SELECT 1 FROM htr_samples WHERE nara_page_id = m.nara_page_id AND ${frameClaimSql})) AS reserved
  FROM nsdap_members m
  LEFT JOIN nara_pages p ON p.id = m.nara_page_id
  LEFT JOIN nara_assets a ON a.id = p.nara_asset_id
  LEFT JOIN nara_rolls r ON r.id = a.nara_roll_id
  WHERE m.id > ? ORDER BY m.id LIMIT ?`

function finding(member: Member, rule: Rule, position?: number, fields?: string[]) {
  const [severity, investigation] = rules[rule]
  return {
    key: [rule, member.id, member.nara_page_id, member.asset_id, member.page_number, position].join('/'),
    rule, severity, investigation, status: 'open', confidence: 'structural',
    memberId: member.id, pageId: member.nara_page_id, asset: member.asset_id, page: member.page_number,
    claimed: !!member.reserved, reviewed: member.review_status === 'confirmed' || member.review_status === 'corrected', position, fields,
  }
}

function sameEvidence(stored: string | null, expected: unknown) {
  if (!stored)
    return false
  try {
    return isDeepStrictEqual(JSON.parse(stored), expected)
  }
  catch (error) {
    if (error instanceof SyntaxError)
      return false
    throw error
  }
}

function inspect(db: Database, member: Member) {
  if (member.nara_page_id === null)
    return [finding(member, 'missing-link')]
  if (member.page_id === null)
    return [finding(member, 'missing-page')]

  const findings = member.conflicting ? [finding(member, 'frame-disposition')] : []
  let primary: NormalizedNsdapMember | undefined
  try {
    // Validate both positions and prior edits, but only a primary may
    // supply the index row. Never include a parser exception in the report.
    primary = loadCardReadings(db, member.page_id).byPage.get(member.page_id)
      ?.find(card => card.membership_number === member.membership_number)
  }
  catch (error) {
    if (error instanceof SQLiteError || !(error instanceof Error) || 'code' in error || error instanceof RangeError)
      throw error
    return [...findings, finding(member, 'invalid-frame')]
  }
  if (!primary)
    return [...findings, finding(member, 'missing-primary')]

  const evidence = JSON.parse(primary.source_raw)
  const fields = (Object.keys(primary) as (keyof NormalizedNsdapMember)[])
    .filter(key => key !== 'source_raw' && primary[key] !== member[key])
    .sort()
  if (fields.length)
    findings.push(finding(member, 'member-fields', evidence.position, fields))
  if (!sameEvidence(member.source_raw, evidence))
    findings.push(finding(member, 'member-evidence', evidence.position))
  return findings
}

export function auditMembers(db: Database, after: number, limit: number) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 250)
    throw new Error('Expected a nonnegative member ID and a limit from 1 to 250')
  return db.transaction(() => {
    const rows = db.query<Member, [number, number]>(memberSql).all(after, limit + 1)
    const hasMore = rows.length > limit
    if (hasMore)
      rows.pop()
    const findings = rows.flatMap(member => inspect(db, member))
    return { version: 1, scanned: rows.length, nextAfter: rows.at(-1)?.id ?? after, hasMore, findings }
  })()
}
