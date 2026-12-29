import type { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { reviewAvailability } from './nsdap-review'
import { independentReader } from './nsdap-transcription'

interface Source {
  field: string
  id: number
  uuid: string
  nara_page_id: number
  page_number: number
  asset_sha256: string
  card_position: number | null
  crop_key: string
  previous: string | null
}

type ReviewMode = 'pending' | 'recheck' | 'locate' | 'locate-pending' | 'complete'
type FrameMode = Extract<ReviewMode, 'pending' | 'recheck' | 'complete'>

function sources(mode: ReviewMode | 'recrop', field: string, asset?: number, unlocated = false) {
  if (asset !== undefined && (!Number.isSafeInteger(asset) || asset < 1))
    throw new Error('Expected a positive asset ID')
  if (!['name', 'geborene', 'verehelichte'].includes(field))
    throw new Error('Expected name, geborene or verehelichte')
  const completing = mode === 'complete' || mode === 'recrop'
  if (completing && (field !== 'name' || unlocated))
    throw new Error('Completion requires a positioned name strip')
  const pending = `h.status = 'pending' AND h.transcription IS NULL AND h.transcribed_by IS NULL AND h.transcribed_at IS NULL`
  const completed = `h.status = 'done' AND h.transcribed_at IS NOT NULL AND length(trim(h.transcription)) BETWEEN 1 AND 500`
  // Earlier zig-ocr labels and visual corrections can differ from the original
  // guess. Other providers promote the exact guess in saveMachineReading.
  const machine = `(h.transcribed_by IN ('htr:auto:zig-ocr', 'htr:auto:visual-audit')
    OR (h.machine_guess = h.transcription
      AND (h.transcribed_by GLOB 'htr:auto:?*' OR h.transcribed_by GLOB 'htr:ensemble:?*')))`
  const legacy = `h.card_position IS NULL AND h.crop_key = 'crops/' || p.nara_asset_id || '-p' || p.page_number || '-' || h.field || '.png'`
  const reader = independentReader('h.transcribed_by')
  const eligible = mode === 'recrop' ? `(${reader} OR ${machine})` : reader
  const filter = {
    pending,
    recheck: `${completed} AND ${machine}`,
    complete: `${completed} AND ${eligible} AND length(trim(h.transcribed_by)) > 0
      AND h.transcription = c.surname AND h.transcription NOT GLOB '*[ ,]*'
      AND length(trim(c.given_name)) > 0 AND c.asset_sha256 = a.sha256
      AND CASE WHEN json_valid(c.fields) THEN json_extract(c.fields, '$.page_number') END = p.page_number
      AND NOT EXISTS (
        SELECT 1 FROM nsdap_disputes d JOIN nsdap_members m ON m.id = d.nsdap_member_id
        WHERE m.membership_number = c.membership_number
      )`,
    locate: `${completed} AND ${legacy}`,
    'locate-pending': `${pending} AND ${legacy}`,
  }[mode === 'recrop' ? 'complete' : mode]
  // Bind the blind revision to the card used for corroboration. Never
  // return its name to a reader or use a different position on the page.
  const card = completing ? `, 'card', json_object('id', c.id, 'uuid', c.uuid, 'membership_number', c.membership_number,
    'given_name', c.given_name, 'transcribed_by', c.transcribed_by)` : ''
  return `
  SELECT ${mode === 'recrop' ? 'p.nara_asset_id,' : ''} h.field, h.id, h.uuid, h.nara_page_id, p.page_number, a.sha256 AS asset_sha256, h.card_position, h.crop_key,
    CASE WHEN h.status = 'done' THEN json_object('transcription', h.transcription, 'transcribed_by', h.transcribed_by,
      'transcribed_at', h.transcribed_at, 'card_position', h.card_position${card}) END AS previous
  FROM htr_samples h JOIN nara_pages p ON p.id = h.nara_page_id
  JOIN nara_assets a ON a.id = p.nara_asset_id
  ${completing ? 'JOIN nara_card_readings c ON c.nara_page_id = p.id AND c.position = h.card_position' : ''}
  WHERE h.field = ? AND (?2 IS NULL OR p.nara_asset_id = ?2) AND ${filter}
    AND ${reviewAvailability("'now'")}${unlocated ? ' AND h.card_position IS NULL' : ''}`
}

// A reader may preserve the typewriter's spaced surname and punctuation.
// Neither permits dropping a given name or changing a letter.
export function completesSurname(surname: string, given: string, text: string) {
  if (!/^\p{L}[\p{L}\p{M}'’-]*$/u.test(surname) || !/\p{L}{2}/u.test(given) || given !== given.trim())
    return false
  const endings = /\p{L}$/u.test(given) ? [given, given + '.', given + ','] : [given]
  return [surname, Array.from(surname).join(' ')].some(family =>
    [' ', ',', ', '].some(separator => endings.some(name => text === family + separator + name)))
}

function readStrip(root: string, source: Source) {
  if (!source.uuid || !/^crops\/[\w.-]+\.png$/.test(source.crop_key) || !/^[a-f0-9]{64}$/.test(source.asset_sha256)
    || ![null, 1, 2].includes(source.card_position))
    throw new Error('Invalid name source ' + source.id)
  const bytes = readFileSync(join(root, source.crop_key.slice(6)))
  if (!bytes.length)
    throw new Error('Empty name crop ' + source.id)
  const crop_sha256 = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
  return { id: source.id, bytes, crop_sha256 }
}

function evidence(row: Source, crop_sha256: string) {
  const { previous, field, ...source } = row
  const revision = previous ? { revision_sha256: new Bun.CryptoHasher('sha256').update(previous).digest('hex') } : {}
  // Keep existing name review files valid. Optional surname rows must identify the field.
  const identity = field === 'name' ? source : { ...source, field }
  return { ...identity, ...revision, crop_sha256 }
}

// Re-render only a completed surname with a cited full reading at
// the same position. A second sample must never lose its place.
export function recropSource(db: Database, root: string, id: number) {
  if (!Number.isSafeInteger(id) || id < 1)
    throw new Error('Expected a positive sample ID')
  const row = db.query<Source & { nara_asset_id: number }, [string, null, number]>(sources('recrop', 'name') + `
    AND h.id = ?3 AND p.cross_reference IS NULL AND p.repeat_of IS NULL
    AND p.crossed_out_card IS NULL AND p.partial_cards IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM htr_samples s WHERE s.id != h.id AND (
        (s.nara_page_id = p.id AND s.field = h.field AND (s.card_position IS NULL OR s.card_position = h.card_position))
        OR s.crop_key = 'crops/' || p.nara_asset_id || '-p' || p.page_number || '-c' || h.card_position || '-name.png'
        OR s.crop_key = 'crops/' || p.nara_asset_id || '-p' || p.page_number || '-name.png'
      )
    )
  `).get('name', null, id)
  if (!row?.previous || !row.card_position)
    throw new Error('Unavailable name sample ' + id)
  const { bytes, crop_sha256 } = readStrip(root, row)
  const review = { ...evidence(row, crop_sha256), nara_asset_id: row.nara_asset_id, card_position: row.card_position }
  return { bytes, review, previous: row.previous }
}

// Use the same eligibility checks as blind review, including active
// leases. Pagination counts physical pages even when both cards are open.
export function nameReviewPages(db: Database, asset: number, start: number, last: number, limit: number, field = 'name', unlocated = false, mode: FrameMode = 'pending') {
  return db.query<{ id: number, page_number: number }, [string, number, number, number, number]>(`
    SELECT DISTINCT nara_page_id AS id, page_number FROM (${sources(mode, field, asset, unlocated)})
    WHERE page_number BETWEEN ?3 AND ?4
    ORDER BY page_number LIMIT ?5
  `).all(field, asset, start, last, limit)
}

// Recheck claims after rendering. Hash the very bytes used for matching.
export function frameReviewStrips(db: Database, root: string, asset: number, frame: Pick<Source, 'page_number' | 'asset_sha256'> & { nara_page_id: number | null }, field = 'name', unlocated = false, mode: FrameMode = 'pending') {
  if (!frame.nara_page_id)
    return []
  return db.query<Source, [string, number, number]>(sources(mode, field, asset, unlocated) + ' AND p.id = ?3 ORDER BY h.id')
    .all(field, asset, frame.nara_page_id).map((row) => {
      if (row.page_number !== frame.page_number || row.asset_sha256 !== frame.asset_sha256)
        throw new Error('Original page changed during review ' + frame.page_number)
      const strip = readStrip(root, row)
      return { ...strip, review: evidence(row, strip.crop_sha256) }
    })
}

// Expose the strip and its identity without priming the reader with OCR.
export function nameReviewSources(db: Database, root: string, after: number, limit: number, mode: ReviewMode = 'pending', field = 'name', asset?: number, unlocated = false) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error('Expected a nonnegative cursor and a positive limit')
  return db.query<Source, [string, number | null, number, number]>(sources(mode, field, asset, unlocated) + ' AND h.id > ? ORDER BY h.id LIMIT ?')
    .all(field, asset ?? null, after, limit).map(row => evidence(row, readStrip(root, row).crop_sha256))
}

// AI readings stay separate from volunteer labels, even when they agree.
// The write lock keeps claims and sample publication out of the validation gap.
export function applyNameReviews(db: Database, root: string, input: unknown, dryRun: boolean, mode: ReviewMode = 'pending', field = 'name', asset?: number, unlocated = false) {
  if (!Array.isArray(input) || !input.length)
    throw new Error('Expected a nonempty array of name reviews')
  const counts = { done: 0, bad_crop: 0 }
  let absent = 0
  let located = 0
  const positionOnly = mode === 'locate' || mode === 'locate-pending'
  const rollback = new Error('Dry run')
  const run = db.transaction(() => {
    const now = new Date().toISOString()
    const find = db.query<Source, [string, number | null, number]>(sources(mode, field, asset, unlocated) + ' AND h.id = ?')
    // Only the original, unnumbered strip can be located during review.
    // Account for older imports keyed by filename without a page citation.
    const available = db.query(`
      SELECT 1 FROM nara_pages p WHERE p.id = ?1
        AND ?2 = 'crops/' || p.nara_asset_id || '-p' || p.page_number || '-' || ?5 || '.png'
        AND NOT EXISTS (
          SELECT 1 FROM htr_samples s WHERE s.id != ?3 AND (
            (s.nara_page_id = p.id AND s.field = ?5 AND (s.card_position IS NULL OR s.card_position = ?4))
            OR s.crop_key = 'crops/' || p.nara_asset_id || '-p' || p.page_number || '-c' || ?4 || '-' || ?5 || '.png'
          )
        )
    `)
    const release = 'claimed_by = NULL, claimed_by_name = NULL, claim_expires_at = NULL, deferred_until = NULL'
    const save = db.query(`
      UPDATE htr_samples SET status = ?1, transcription = ?2, transcribed_by = 'htr:auto:visual-audit',
        transcribed_at = ?3, updated_at = ?3, card_position = ?5, ${release} WHERE id = ?4
    `)
    const note = db.query(`
      INSERT INTO htr_notes (kind, body, target, status, created_at, uuid)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    const locate = db.query(`UPDATE htr_samples SET card_position = ?, updated_at = ?, ${release} WHERE id = ?`)
    for (const row of input) {
      if (!Number.isSafeInteger(row?.id))
        throw new Error('Expected a numeric sample ID')
      const sample = find.get(field, asset ?? null, row.id)
      if (!sample)
        throw new Error('Unavailable name sample ' + row.id)
      const current = evidence(sample, readStrip(root, sample).crop_sha256)
      const key = positionOnly ? 'observed_position'
        : 'absent' in row ? 'absent' : 'bad_crop' in row ? 'bad_crop' : 'transcription'
      if (Object.entries(current).some(([k, v]) => row[k] !== v)
        || Object.keys(row).some(k => k !== key && k !== 'observed_position' && !Object.hasOwn(current, k)))
        throw new Error('Mismatched name evidence ' + row.id)
      if ((positionOnly || 'observed_position' in row) && (key === 'bad_crop' || sample.card_position !== null
        || ![1, 2].includes(row.observed_position)
        || !available.get(sample.nara_page_id, sample.crop_key, sample.id, row.observed_position, field)))
        throw new Error('Invalid or occupied card position ' + row.id)
      if (positionOnly) {
        // A location is independent of the original contributor's reading.
        const body = JSON.stringify({ card_position: row.observed_position, reviewed_by: 'htr:auto:visual-audit',
          crop_sha256: current.crop_sha256, asset_sha256: current.asset_sha256 })
        note.run('crop_geometry', body, sample.crop_key, 'applied', now, crypto.randomUUID())
        locate.run(row.observed_position, now, row.id)
        located++
        continue
      }
      const value = row[key]
      const position = row.observed_position ?? sample.card_position
      if (field !== 'name' && key !== 'bad_crop' && !position)
        throw new Error('Missing optional surname position ' + row.id)
      if (key === 'absent') {
        if (mode !== 'pending' || field === 'name' || !['blank', 'birth_place', 'occupation'].includes(value))
          throw new Error('Invalid optional surname observation ' + row.id)
        const body = JSON.stringify({ field, absent: value, card_position: position, reviewed_by: 'htr:auto:visual-audit',
          crop_sha256: current.crop_sha256, asset_sha256: current.asset_sha256 })
        note.run('confirmation', body, sample.crop_key, 'applied', now, crypto.randomUUID())
        save.run('absent', null, now, row.id, position)
        absent++
        continue
      }
      if (typeof value !== 'string' || !value.trim() || value !== value.trim() || /[\r\n]/.test(value)
        || (key === 'bad_crop' ? value.length > 2000 : value.length > 500 || /[?\uFFFD]/.test(value) || !/\p{L}/u.test(value)))
        throw new Error('Invalid name review ' + row.id)
      if (sample.previous) {
        const { card, ...previous } = JSON.parse(sample.previous)
        const changed = value !== previous.transcription
        if (key !== 'transcription' || (!changed && !row.observed_position))
          throw new Error('Expected a corrected reading or a new position ' + row.id)
        if (mode === 'complete' && !completesSurname(previous.transcription, card.given_name, value))
          throw new Error('Full name does not match the cited card ' + row.id)
        const body = JSON.stringify({
          previous, transcription: value, card_position: position, reviewed_by: 'htr:auto:visual-audit',
          ...(card && { card_reading_id: card.id, revision_sha256: current.revision_sha256 }),
          asset_sha256: current.asset_sha256, crop_sha256: current.crop_sha256,
        })
        if (body.length > 2000)
          throw new Error('Name review history too long ' + row.id)
        note.run(changed ? 'misreading' : 'confirmation', body, sample.crop_key, 'applied', now, crypto.randomUUID())
        if (changed)
          save.run('done', value, now, row.id, position)
        else
          locate.run(position, now, row.id)
        counts.done++
      }
      else if (key === 'bad_crop') {
        save.run('bad_crop', null, now, row.id, sample.card_position)
        note.run('crop_geometry', value, sample.crop_key, 'open', now, crypto.randomUUID())
        counts.bad_crop++
      }
      else {
        save.run('done', value, now, row.id, position)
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
  if (positionOnly)
    return { ...counts, located }
  return field === 'name' ? counts : { ...counts, absent }
}
