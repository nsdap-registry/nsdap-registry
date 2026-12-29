import type { Database } from 'bun:sqlite'
import { existsSync, linkSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { projectInkRowsBytes } from 'zig-ocr'
import { nameStripBounds } from './nsdap-card-divider'
import { readOriginalFrame } from './nsdap-card-frame'
import { readPngDimensionsFromBytes } from './nsdap-htr-preprocess'
import { completesSurname, recropSource } from './nsdap-htr-review'
import { availableLanguages, checkRollChecksum, ocrLanguages, renderFieldBytes } from './nsdap-ocr'
import { locateStrip, matchingInk, nameCoverage } from './nsdap-strip-match'

// Locate the old ink on the cited page before rendering a new line.
// Neither the OCR text nor the stored name is part of the blind review.
export async function renderNameRecrop(db: Database, root: string, id: number, pdf: string) {
  const { bytes, review } = recropSource(db, root, id)
  await checkRollChecksum(pdf, review.asset_sha256)
  const frame = await readOriginalFrame(pdf, review.page_number, ocrLanguages(await availableLanguages()), 200)
  if (!frame.ocr || frame.ocr.possible_reference)
    throw new Error('Expected an original membership card')
  const page = matchingInk(frame.bytes, frame.dpi)
  const old = matchingInk(bytes, 600)
  const match = page && old ? locateStrip(page, old, frame.dpi) : null
  const names = frame.ocr.names.filter(n => n.position === review.card_position)
  if (!match || names.length !== 1 || names[0]!.atFilmEdge)
    throw new Error('Cannot locate a complete name on the cited card')
  const { size } = frame.ocr
  const regions = frame.ocr.names.map(n => ({
    position: n.position,
    bounds: nameStripBounds(n.initialBounds ?? n.bounds, size,
      (area, bands, cutoff) => projectInkRowsBytes(frame.bytes, area, cutoff, bands)),
  }))
  const coverage = nameCoverage(match, review.card_position, regions)
  // Matching samples at 100 dpi can introduce a pixel of rounding.
  if (!coverage?.samePosition || Math.max(...Object.values(coverage.outside)) <= frame.dpi / 100)
    throw new Error('No extension of the matched name field')
  const bounds = regions.find(r => r.position === review.card_position)!.bounds
  const candidate = await renderFieldBytes(pdf, review.page_number, bounds, frame.dpi)
  const dimensions = candidate && readPngDimensionsFromBytes(candidate)
  if (!candidate || !dimensions || dimensions.width !== bounds.w * 3 || dimensions.height !== bounds.h * 3)
    throw new Error('Replacement name extends beyond the original page')
  await checkRollChecksum(pdf, review.asset_sha256)
  const replacement_sha256 = Bun.SHA256.hash(candidate, 'hex')
  if (replacement_sha256 === review.crop_sha256)
    throw new Error('Replacement matches the previous strip')
  return {
    candidate,
    review: { ...review, frame_sha256: frame.pngSha256, dpi: frame.dpi, original: match.bounds, bounds, replacement_sha256 },
  }
}

type Recrop = Awaited<ReturnType<typeof renderNameRecrop>>

// The PDF was read before the write lock. Compare the freshly rendered
// proposal with the review file, then check the live row and image again
// under the lock. The original sample stays at its original key.
export function publishNameRecrop(db: Database, root: string, draft: Recrop, input: unknown, dryRun: boolean) {
  if (db.inTransaction)
    throw new Error('Recrop requires its own transaction')
  if (!input || typeof input !== 'object' || !('transcription' in input))
    throw new Error('Provide the reviewed name line')
  const { transcription, ...submitted } = input
  const { candidate, review } = draft
  if (!isDeepStrictEqual(submitted, review) || Bun.SHA256.hash(candidate, 'hex') !== review.replacement_sha256)
    throw new Error('Mismatched recrop preview')
  const { original, bounds, frame_sha256, dpi, replacement_sha256, ...source } = review
  const name = `${source.nara_asset_id}-p${source.page_number}-c${source.card_position}-name-r${replacement_sha256}.png`
  const key = 'crops/' + name
  const directory = realpathSync(root)
  const target = join(directory, name)
  const rollback = new Error('Dry run')
  let linked = false
  const publish = db.transaction(() => {
    const current = recropSource(db, directory, source.id)
    if (!isDeepStrictEqual(source, current.review))
      throw new Error('Changed name source')
    const { card, ...previous } = JSON.parse(current.previous)
    if (typeof transcription !== 'string' || transcription.length > 500 || /[?\uFFFD\r\n]/.test(transcription)
      || !completesSurname(previous.transcription, card.given_name, transcription))
      throw new Error('Full name does not match the cited card')
    const reviewed_by = 'htr:auto:visual-audit'
    const uuid = crypto.randomUUID()
    const body = JSON.stringify({
      ...source, previous, card_reading_id: card.id, original, bounds, frame_sha256, dpi,
      replacement_key: key, replacement_uuid: uuid, replacement_sha256, transcription, reviewed_by,
    })
    if (body.length > 2000 || existsSync(target))
      throw new Error('Oversized audit note or existing replacement file')
    const now = new Date().toISOString()
    db.query(`UPDATE htr_samples SET status='bad_crop', updated_at=?, claimed_by=NULL, claimed_by_name=NULL,
      claim_expires_at=NULL, deferred_until=NULL WHERE id=?`).run(now, source.id)
    db.query(`INSERT INTO htr_samples
      (uuid, nara_page_id, field, card_position, crop_key, status, transcription, transcribed_by, transcribed_at)
      VALUES (?, ?, 'name', ?, ?, 'done', ?, ?, ?)`).run(uuid, source.nara_page_id, source.card_position, key, transcription, reviewed_by, now)
    db.query(`INSERT INTO htr_notes (kind, body, target, status, created_at, uuid)
      VALUES ('crop_geometry', ?, ?, 'applied', ?, ?)`).run(body, source.crop_key, now, crypto.randomUUID())
    if (dryRun)
      throw rollback
    // Link the complete PNG without overwriting an existing revision.
    const stage = mkdtempSync(join(directory, '.recrop-'))
    try {
      const file = join(stage, 'strip.png')
      writeFileSync(file, candidate, { flag: 'wx', mode: 0o600 })
      linkSync(file, target)
      linked = true
    }
    finally {
      rmSync(stage, { recursive: true, force: true })
    }
  })
  try {
    publish.immediate()
  }
  catch (error) {
    if (linked)
      unlinkSync(target)
    if (error !== rollback)
      throw error
  }
  return { applied: !dryRun, crop_key: key }
}
