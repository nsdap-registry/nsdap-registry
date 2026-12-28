import type { Database } from 'bun:sqlite'
import { linkSync, readFileSync, unlinkSync } from 'node:fs'
import { mkdir, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { referenceSlipCandidate } from './nsdap-reference-slips'

const printedNumRe = /(?:(?:mit[gq]?[l1it][a-zä]*|nr\.?:?|no\.?:?)\s*[.:,;!\szf-]{0,12}\(?\s*[1-9][0-9\s.,]{3,11}|(?:^|\n)[^\n]{0,16}\b[1-9]\d{5,7}\b(?=[%\s.,:;]{0,4}(?:au[ifjlm][nma]|gufn|auf|vum)|[^\n]{0,40}\n[^\n]{0,20}aufnahme\s+be[au]ntragt|[.\s,:;_-]{0,6}(?:[vy]or[\s.-]*u?n?d|w?i?z[uv]n?a?m)))/i

/** Resolve the release symlink once so pruning cannot redirect an active roll's writes. */
export async function sampleDirectory(directory: string) {
  await mkdir(directory, { recursive: true })
  return realpath(directory)
}

interface SampleFrame {
  id: number
  page_number: number
  extracted_at: string | null
  card_count: number
  raw_text: string | null
  excluded: number
  position: number | null
}

interface ExistingCrop {
  nara_page_id: number | null
  crop_key: string
  card_position: number | null
  replaceable: number
}

/** Recheck a single frame using indexed lookups, including uncited imports. */
export function samplePlan(db: Database, assetId: number, field: string, onlyCandidates: boolean, repairRejected = false) {
  const optionalSurname = field === 'geborene' || field === 'verehelichte'
  if (repairRejected && field !== 'name' && !optionalSurname)
    throw new Error('Only name and surname strips can be repaired')
  const frames = db.query<SampleFrame, [number, number]>(`
    SELECT p.id, p.page_number, p.extracted_at, p.card_count, p.raw_text,
      CASE WHEN p.cross_reference IS NOT NULL OR p.repeat_of IS NOT NULL OR p.crossed_out_card IS NOT NULL
        OR ${referenceSlipCandidate} THEN 1 ELSE 0 END AS excluded, c.position
    FROM nara_pages p LEFT JOIN nara_card_readings c ON c.nara_page_id = p.id
    WHERE p.nara_asset_id = ? AND p.page_number = ?
  `)
  const samples = db.query<ExistingCrop, [string, string, string, string, number, number, string]>(`
    SELECT nara_page_id, crop_key, card_position, (status = 'bad_crop' AND field = ?
      AND claimed_by IS NULL AND claimed_by_name IS NULL AND claim_expires_at IS NULL AND deferred_until IS NULL
      AND derived_from_membership IS NULL
      AND transcription IS NULL) AS replaceable
    FROM htr_samples WHERE crop_key IN (?, ?, ?) OR (
      nara_page_id = (SELECT id FROM nara_pages WHERE nara_asset_id = ? AND page_number = ?)
      AND field = ?)
  `)

  function keyFor(page: number, position: number | null) {
    return `crops/${assetId}-p${page}${position === null ? '' : `-c${position}`}-${field}.png`
  }

  function cropsFor(page: number) {
    return samples.all(field, keyFor(page, null), keyFor(page, 1), keyFor(page, 2), assetId, page, field)
  }

  // Undefined asks whether to render the frame. Null is an unlocated crop.
  function accepts(page: number, position?: number | null) {
    if (optionalSurname && position === null)
      return false
    const rows = frames.all(assetId, page)
    const frame = rows[0]
    const taken = new Set<number>()
    const rejected = new Set<number>()
    if (!frame && onlyCandidates)
      return false
    if (frame) {
      if (frame.excluded)
        return false
      for (const row of rows) {
        if (row.position !== null)
          taken.add(row.position)
      }
      if (!taken.size || field !== 'name') {
        const text = frame.raw_text?.trim() ?? ''
        if (frame.card_count || (frame.extracted_at && text.length < 15)
          || (onlyCandidates && (!frame.extracted_at || !printedNumRe.test(text))))
          return false
      }
    }
    const legacy = keyFor(page, null)
    const first = keyFor(page, 1)
    const second = keyFor(page, 2)
    const crops = cropsFor(page)
    for (const crop of crops) {
      const slot = crop.crop_key === first ? 1 : crop.crop_key === second ? 2 : crop.card_position
      if (slot === null) {
        // A volunteer's unlocated work may belong to either card. Only a
        // rejected legacy strip can be superseded, under a new key.
        if ((field !== 'name' && !repairRejected) || crop.crop_key !== legacy || !crop.replaceable)
          return false
        if (repairRejected) {
          if (crop.nara_page_id !== frame?.id)
            return false
          // An unlocated rejection only identifies the frame. Let the
          // layout detector supply positions and respect occupied slots.
          rejected.add(1)
          rejected.add(2)
        }
      }
      else if (repairRejected && crop.replaceable && crop.card_position === slot && crop.nara_page_id === frame?.id) {
        rejected.add(slot)
      }
      else {
        taken.add(slot)
      }
    }
    if (repairRejected)
      return [...rejected].some(slot => (position === undefined || slot === position) && !taken.has(slot))
    if (position === null || (field !== 'name' && !optionalSurname))
      return !taken.size && !crops.length
    if (position === undefined)
      return !taken.has(1) || !taken.has(2)
    return !taken.has(position)
  }

  function publish(input: {
    page: number
    position: 1 | 2 | null
    staged: string
    directory: string
    machineGuess?: string
    fieldOcr?: string
  }) {
    const { page, position } = input
    let cropKey = keyFor(page, position)
    let linked: string | undefined
    try {
      return db.transaction(() => {
        if (!accepts(page, position))
          return false
        // Each rejected strip and its notes remain at their original key.
        // Compare against every revision, including the unversioned first try.
        if (repairRejected) {
          const bytes = readFileSync(input.staged)
          if (!bytes.length)
            throw new Error('Empty replacement crop')
          for (const crop of cropsFor(page)) {
            if (bytes.equals(readFileSync(join(input.directory, basename(crop.crop_key)))))
              return false
          }
          const hash = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
          cropKey = cropKey.replace(/\.png$/, '-r' + hash + '.png')
        }
        const target = join(input.directory, basename(cropKey))
        db.query(`
          INSERT INTO nara_pages (nara_asset_id, page_number, card_count, status, uuid)
          VALUES (?, ?, 0, 'pending', ?) ON CONFLICT(nara_asset_id, page_number) DO NOTHING
        `).run(assetId, page, crypto.randomUUID())
        db.query(`
          INSERT INTO htr_samples (nara_page_id, field, card_position, field_ocr, crop_key, machine_guess, status, uuid)
          SELECT id, ?, ?, ?, ?, ?, 'pending', ? FROM nara_pages WHERE nara_asset_id = ? AND page_number = ?
        `).run(field, position, input.fieldOcr ?? null, cropKey, input.machineGuess || null, crypto.randomUUID(), assetId, page)
        // Publish complete bytes without replacing any existing image. The
        // pending row only becomes visible to transcribers after this succeeds.
        linkSync(input.staged, target)
        linked = target
        return true
      }).immediate()
    }
    catch (error) {
      if (linked)
        unlinkSync(linked)
      throw error
    }
  }

  return { accepts, publish }
}
