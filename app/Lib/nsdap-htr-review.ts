import type { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

interface Source {
  id: number
  uuid: string
  nara_page_id: number
  page_number: number
  asset_sha256: string
  card_position: number | null
  crop_key: string
}

const pending = `
  SELECT h.id, h.uuid, h.nara_page_id, p.page_number, a.sha256 AS asset_sha256, h.card_position, h.crop_key
  FROM htr_samples h JOIN nara_pages p ON p.id = h.nara_page_id
  JOIN nara_assets a ON a.id = p.nara_asset_id
  WHERE h.field = 'name' AND h.status = 'pending' AND h.transcription IS NULL
    AND h.transcribed_by IS NULL AND h.transcribed_at IS NULL AND h.derived_from_membership IS NULL
    AND h.claimed_by IS NULL AND h.claimed_by_name IS NULL AND h.claim_expires_at IS NULL
    AND h.deferred_until IS NULL`

function evidence(root: string, source: Source) {
  if (!source.uuid || !/^crops\/[\w.-]+\.png$/.test(source.crop_key) || !/^[a-f0-9]{64}$/.test(source.asset_sha256)
    || ![null, 1, 2].includes(source.card_position))
    throw new Error('Invalid name source ' + source.id)
  const bytes = readFileSync(join(root, source.crop_key.slice(6)))
  if (!bytes.length)
    throw new Error('Empty name crop ' + source.id)
  return { ...source, crop_sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex') }
}

// Expose the strip and its identity without priming the reader with OCR.
export function pendingNameReviews(db: Database, root: string, after: number, limit: number) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error('Expected a nonnegative cursor and a positive limit')
  return db.query<Source, [number, number]>(pending + ' AND h.id > ? ORDER BY h.id LIMIT ?')
    .all(after, limit).map(row => evidence(root, row))
}

// AI readings stay separate from volunteer labels, even when they agree.
// The write lock keeps claims and sample publication out of the validation gap.
export function applyNameReviews(db: Database, root: string, input: unknown, dryRun: boolean) {
  if (!Array.isArray(input) || !input.length)
    throw new Error('Expected a nonempty array of name reviews')
  const counts = { done: 0, bad_crop: 0 }
  const rollback = new Error('Dry run')
  const run = db.transaction(() => {
    const now = new Date().toISOString()
    const find = db.query<Source, [number]>(pending + ' AND h.id = ?')
    // Only the original, unnumbered strip can be located during review.
    // Account for older imports keyed by filename without a page citation.
    const available = db.query(`
      SELECT 1 FROM nara_pages p WHERE p.id = ?1
        AND ?2 = 'crops/' || p.nara_asset_id || '-p' || p.page_number || '-name.png'
        AND NOT EXISTS (
          SELECT 1 FROM htr_samples s WHERE s.id != ?3 AND (
            (s.nara_page_id = p.id AND s.field = 'name' AND (s.card_position IS NULL OR s.card_position = ?4))
            OR s.crop_key = 'crops/' || p.nara_asset_id || '-p' || p.page_number || '-c' || ?4 || '-name.png'
          )
        )
    `)
    const save = db.query(`
      UPDATE htr_samples SET status = ?1, transcription = ?2, transcribed_by = 'htr:auto:visual-audit',
        transcribed_at = ?3, updated_at = ?3, card_position = ?5 WHERE id = ?4
    `)
    const note = db.query(`
      INSERT INTO htr_notes (kind, body, target, status, created_at, uuid)
      VALUES ('crop_geometry', ?, ?, 'open', ?, ?)
    `)
    for (const row of input) {
      if (!Number.isSafeInteger(row?.id))
        throw new Error('Expected a numeric sample ID')
      const sample = find.get(row.id)
      if (!sample)
        throw new Error('Unavailable name sample ' + row.id)
      const current = evidence(root, sample)
      const key = 'bad_crop' in row ? 'bad_crop' : 'transcription'
      if (Object.entries(current).some(([k, v]) => row[k] !== v)
        || Object.keys(row).some(k => k !== key && k !== 'observed_position' && !Object.hasOwn(current, k)))
        throw new Error('Mismatched name evidence ' + row.id)
      if ('observed_position' in row && (key !== 'transcription' || sample.card_position !== null
        || ![1, 2].includes(row.observed_position)
        || !available.get(sample.nara_page_id, sample.crop_key, sample.id, row.observed_position)))
        throw new Error('Invalid or occupied card position ' + row.id)
      const value = row[key]
      if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[\r\n]/.test(value)
        || (key === 'bad_crop' ? value.length > 2000 : value.length > 500 || /[?\uFFFD]/.test(value) || !/\p{L}/u.test(value)))
        throw new Error('Invalid name review ' + row.id)
      if (key === 'bad_crop') {
        save.run('bad_crop', null, now, row.id, sample.card_position)
        note.run(value, sample.crop_key, now, crypto.randomUUID())
        counts.bad_crop++
      }
      else {
        save.run('done', value, now, row.id, row.observed_position ?? sample.card_position)
        counts.done++
      }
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
  return counts
}
