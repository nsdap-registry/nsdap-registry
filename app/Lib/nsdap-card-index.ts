import type { Database } from 'bun:sqlite'
import type { NormalizedNsdapMember } from './nsdap-normalize'
import { loadCardReadings } from './nsdap-card-readings'

export interface IndexFrame {
  id: number
  card_count: number | null
  card_candidates: string | null
  raw_text: string | null
}

interface IndexOptions {
  prune: boolean
  dryRun: boolean
}

/** Unpositioned names and page OCR are leads for review. Only a reading
 * of the physical card supports writing an identity to the public index. */
export function stageCandidates(db: Database, page: IndexFrame, candidates: NormalizedNsdapMember[], options: IndexOptions) {
  const json = candidates.length ? JSON.stringify(candidates.map(row => JSON.parse(row.source_raw))) : null
  if (!options.dryRun && json !== page.card_candidates) {
    db.query(`
      UPDATE nara_pages SET card_candidates = ?
      WHERE id = ? AND raw_text IS ? AND card_candidates IS ? AND cross_reference IS NULL AND repeat_of IS NULL AND crossed_out_card IS NULL
        AND NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE nara_page_id = nara_pages.id)
    `).run(json, page.id, page.raw_text, page.card_candidates)
  }
  if (!options.prune || json || !page.card_count)
    return 0

  // A new reading, lease or dispute can arrive during a multi-hour run.
  // Only prune a stale parser row on the unchanged page we actually saw.
  const predicate = `
    WHERE nara_page_id = ? AND review_status = 'unreviewed'
      AND extraction_confidence IS NOT NULL
      AND EXISTS (SELECT 1 FROM nara_pages p WHERE p.id = nsdap_members.nara_page_id
        AND p.raw_text IS ? AND p.cross_reference IS NULL AND p.repeat_of IS NULL AND p.crossed_out_card IS NULL)
      AND NOT EXISTS (SELECT 1 FROM nsdap_disputes WHERE nsdap_member_id = nsdap_members.id)
      AND NOT EXISTS (SELECT 1 FROM htr_samples WHERE derived_from_membership = nsdap_members.membership_number)
      AND NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE nara_page_id = nsdap_members.nara_page_id)
      AND NOT EXISTS (SELECT 1 FROM htr_samples WHERE nara_page_id = nsdap_members.nara_page_id
        AND (status = 'done' OR claimed_by IS NOT NULL))`
  if (options.dryRun)
    return db.query(`SELECT id FROM nsdap_members ${predicate}`).all(page.id, page.raw_text).length
  return db.transaction(() => {
    const count = db.query(`DELETE FROM nsdap_members ${predicate}`).run(page.id, page.raw_text).changes
    if (count)
      db.query('UPDATE nara_pages SET card_count = (SELECT count(*) FROM nsdap_members WHERE nara_page_id = ?) WHERE id = ?').run(page.id, page.id)
    return count
  }).immediate()
}

export function indexLocatedCard(db: Database, pageId: number, record: NormalizedNsdapMember, dryRun: boolean) {
  if (JSON.parse(record.source_raw).corroborates_position !== undefined)
    return 'protected'
  const existing = db.query<NormalizedNsdapMember & { id: number, protected: number, extraction_confidence: number | null }, [number, number]>(`
    SELECT m.*, (review_status IS NOT 'unreviewed' OR nara_page_id IS NOT ?2
      OR EXISTS (SELECT 1 FROM nsdap_disputes d WHERE d.nsdap_member_id = m.id)) AS protected
    FROM nsdap_members m WHERE membership_number = ?1
  `).get(record.membership_number, pageId)
  if (existing?.protected)
    return 'protected'
  if (existing && existing.extraction_confidence === null
    && (Object.keys(record) as (keyof NormalizedNsdapMember)[]).every(k => record[k] === existing[k]))
    return 'unchanged'
  if (dryRun)
    return existing ? 'updated' : 'created'

  // Reload the source under the write lock before restoring a missing or
  // changed index row. Another importer may have amended this card.
  return db.transaction(() => {
    const current = loadCardReadings(db, pageId).byPage.get(pageId)
    if (!current?.some(row => row.source_raw === record.source_raw))
      return 'protected'

    const columns = Object.keys(record)
    const values = Object.values(record)
    if (!existing) {
      const result = db.query(`
        INSERT INTO nsdap_members (${columns.join(', ')}, nara_page_id, review_status, uuid)
        VALUES (${columns.map(() => '?').join(', ')}, ?, 'unreviewed', ?)
        ON CONFLICT(membership_number) DO NOTHING
      `).run(...values, pageId, crypto.randomUUID())
      return result.changes ? 'created' : 'protected'
    }
    const result = db.query(`
      UPDATE nsdap_members SET ${columns.map(key => `${key} = ?`).join(', ')},
        extraction_confidence = NULL, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND nara_page_id = ? AND membership_number = ? AND review_status = 'unreviewed'
        AND NOT EXISTS (SELECT 1 FROM nsdap_disputes WHERE nsdap_member_id = nsdap_members.id)
    `).run(...values, existing.id, pageId, record.membership_number)
    return result.changes ? 'updated' : 'protected'
  }).immediate()
}
