import type { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { contributorName, withTranscriptionDatabase } from './nsdap-transcription'

interface ReviewRow {
  uuid: string
  crop_key: string
  field: string
  nara_page_id: number | null
  status: string
  transcription: string | null
  transcribed_by: string | null
  transcribed_at: string | null
  machine_guess: string | null
}

interface ReviewEdit {
  id: string
  revision: string
  workerName: string
  text: string
  status: string
}

// Match the transcription queue's expiry rules. A partial lease with no
// expiry needs inspection before anyone can safely take it over.
export function reviewAvailability(at: '?1' | "'now'") {
  return `derived_from_membership IS NULL
    AND ((claimed_by IS NULL AND claimed_by_name IS NULL AND claim_expires_at IS NULL)
      OR julianday(claim_expires_at) <= julianday(${at}))
    AND (deferred_until IS NULL OR julianday(deferred_until) <= julianday(${at}))`
}

const available = reviewAvailability('?1')

function snapshot(root: string, row: ReviewRow) {
  if (!/^(?:crops\/)?[\w.-]+\.png$/i.test(row.crop_key))
    return null
  let bytes
  try {
    bytes = readFileSync(join(root, row.crop_key.replace(/^crops\//, '')))
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return null
    throw error
  }
  if (!bytes.length)
    return null
  // Both queries read the complete row in schema order, including provenance,
  // OCR, position, timestamps and lease history. Only the digest goes in the form.
  const cropHash = Bun.SHA256.hash(bytes, 'hex')
  const revision = Bun.SHA256.hash(JSON.stringify([row, cropHash]), 'hex')
  return { revision, cropHash }
}

export function loadReview(db: Database, root: string, filter: string, offset: number, now = new Date()) {
  const at = now.toISOString()
  return db.transaction(() => {
    const rows = db.query<{ status: string, total: number }, [string]>(`
      SELECT status, COUNT(*) AS total FROM htr_samples WHERE ${available} GROUP BY status
    `).all(at)
    const counts: Record<string, number> = Object.fromEntries(rows.map(row => [row.status, row.total]))
    const allCount = rows.reduce((sum, row) => sum + row.total, 0)
    const total = filter ? (counts[filter] ?? 0) : allCount
    const index = Number.isSafeInteger(offset) ? Math.max(0, Math.min(offset, total - 1)) : 0
    const row = db.query<ReviewRow, [string, string, number]>(`
      SELECT * FROM htr_samples WHERE ${available} AND (?2 = '' OR status = ?2) ORDER BY id LIMIT 1 OFFSET ?3
    `).get(at, filter, index)
    const evidence = row && snapshot(root, row)
    const sample = row && evidence ? {
      uuid: row.uuid, field: row.field, crop_key: row.crop_key, nara_page_id: row.nara_page_id,
      status: row.status, machine_guess: row.machine_guess, transcription: row.transcription, ...evidence,
    } : null
    return { counts, allCount, total, index, sample, missing: Boolean(row && !evidence) }
  })()
}

export function saveReview(input: ReviewEdit, root: string, database?: Database, now = new Date()) {
  const reviewer = contributorName(input.workerName)
  const text = input.status === 'done' ? input.text.trim() : null
  if (!input.id || !reviewer || !['done', 'illegible'].includes(input.status)
    || (text !== null && (!text || text.length > 500 || /[\r\n]/.test(text))))
    return 'invalid'

  const at = now.toISOString()
  return withTranscriptionDatabase(database, db => db.transaction(() => {
    const row = db.query<ReviewRow, [string, string]>(`
      SELECT * FROM htr_samples WHERE ${available} AND uuid = ?2
    `).get(at, input.id)
    const evidence = row && snapshot(root, row)
    if (!row || !evidence || evidence.revision !== input.revision)
      return 'conflict'

    if (row.status !== 'pending' || row.transcription !== null) {
      const { status, transcription, transcribed_by, transcribed_at } = row
      const previous = { status, transcription, transcribed_by, transcribed_at }
      const body = JSON.stringify({ previous, reviewed_by: reviewer, crop_sha256: evidence.cropHash, status: input.status })
      if (body.length > 2000)
        return 'invalid'
      const same = status === input.status && transcription === text
      db.run(`INSERT INTO htr_notes(kind,body,target,status,created_at,uuid) VALUES(?,?,?,'applied',?,?)`,
        [same ? 'confirmation' : 'misreading', body, row.crop_key, at, crypto.randomUUID()])
    }
    db.run(`
      UPDATE htr_samples SET transcription=?, status=?, transcribed_by=?, transcribed_at=?, updated_at=?,
        claimed_by=NULL, claimed_by_name=NULL, claim_expires_at=NULL, deferred_until=NULL
      WHERE uuid=?
    `, [text, input.status, reviewer, at, at, input.id])
    return 'saved'
  }).immediate())
}
