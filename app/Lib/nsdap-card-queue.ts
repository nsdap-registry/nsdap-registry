import type { Database } from 'bun:sqlite'
import { frameClaimSql, partialEvidence, repeatMatches, validateReference } from './nsdap-card-readings'
import { nameReviewPages } from './nsdap-htr-review'
import { referenceSlipCandidate } from './nsdap-reference-slips'

interface FrameOptions {
  missingOcr?: boolean
  single?: boolean
  missingReadings?: boolean
  pendingNames?: boolean
  recheckNames?: boolean
  completeNames?: boolean
  field?: string
  unlocated?: boolean
}

interface FramePage {
  id: number
  page_number: number
  check_position?: number
  check_positions?: number[]
}

// A completed name strip is evidence to check against its original
// card. Only reveal which positions still need an independent reading.
function missingReadingPages(db: Database, asset: number, start: number, last: number, limit: number, sha256: string) {
  const pages = db.query<{ id: number, page_number: number, first: number, last: number, partial_cards: string | null }, [number, number, number]>(`
    SELECT p.id, p.page_number, p.partial_cards, MIN(s.card_position) AS first, MAX(s.card_position) AS last
    FROM nara_pages p JOIN htr_samples s ON s.nara_page_id = p.id
    WHERE p.nara_asset_id = ? AND p.page_number BETWEEN ? AND ?
      AND p.repeat_of IS NULL
      AND p.cross_reference IS NULL AND p.crossed_out_card IS NULL
      AND s.field = 'name' AND s.status = 'done' AND s.card_position IN (1, 2)
      AND length(trim(s.transcription)) > 0
      AND NOT EXISTS (SELECT 1 FROM nara_card_readings c
        WHERE c.nara_page_id = p.id AND c.position = s.card_position)
      AND NOT EXISTS (SELECT 1 FROM htr_samples WHERE nara_page_id = p.id AND ${frameClaimSql})
    GROUP BY p.id ORDER BY p.page_number
  `).iterate(asset, start, last)
  const frames: FramePage[] = []
  for (const { id, page_number, first, last, partial_cards } of pages) {
    const positions = first === last ? [first] : [first, last]
    const partials = partialEvidence(partial_cards, id, { page_number, sha256 })
    const check_positions = positions.filter(p => !partials.some(item => item.reading.position === p))
    if (check_positions.length)
      frames.push({ id, page_number, check_positions })
    if (frames.length === limit)
      break
  }
  return frames
}

// A page count can be stale, and one member may have two corroborating
// cards. Count physical readings and keep the located identity hidden.
function singleCardPages(db: Database, asset: number, start: number, last: number, limit: number) {
  return db.query<FramePage, [number, number, number, number]>(`
    SELECT p.id, p.page_number, 3 - c.position AS check_position
    FROM nara_pages p JOIN nara_card_readings c ON c.nara_page_id = p.id
    WHERE p.nara_asset_id = ? AND p.page_number BETWEEN ? AND ?
      AND p.partial_cards IS NULL AND p.repeat_of IS NULL
      AND p.cross_reference IS NULL AND p.crossed_out_card IS NULL
      AND c.position IN (1, 2)
      AND NOT EXISTS (SELECT 1 FROM nara_card_readings other
        WHERE other.nara_page_id = p.id AND other.id <> c.id)
      AND NOT EXISTS (SELECT 1 FROM htr_samples WHERE nara_page_id = p.id AND ${frameClaimSql})
    ORDER BY p.page_number LIMIT ?
  `).all(asset, start, last, limit)
}

/** Walk physical PDF pages, including gaps in extraction. Never expose guesses to a blind reader. */
export function originalFrames(db: Database, asset: number, start: number, limit: number, options: FrameOptions = {}) {
  return originalFrameSelection(db, asset, start, limit, options).frames
}

export function frameNameReviewMode(options: FrameOptions) {
  if ([options.missingOcr, options.single, options.missingReadings, options.pendingNames, options.recheckNames, options.completeNames].filter(Boolean).length > 1)
    throw new Error('Choose one of --single, --missing-ocr, --missing-readings, --pending-names, --recheck-names or --complete-names')
  const mode = options.completeNames ? 'complete' : options.recheckNames ? 'recheck' : options.pendingNames ? 'pending' : undefined
  if (!mode && (options.field !== undefined || options.unlocated))
    throw new Error('--field and --unlocated require --pending-names or --recheck-names')
  return mode
}

export function originalFrameSelection(db: Database, asset: number, start: number, limit: number, options: FrameOptions = {}) {
  if (![asset, start, limit].every(n => Number.isSafeInteger(n) && n > 0))
    throw new Error('Expected positive integer asset, start and limit')
  const mode = frameNameReviewMode(options)
  return db.transaction(() => {
    const source = db.query<{ sha256: string, page_count: number }, [number]>(
      'SELECT sha256, page_count FROM nara_assets WHERE id = ?',
    ).get(asset)
    if (!source || !/^[a-f0-9]{64}$/.test(source.sha256) || !Number.isSafeInteger(source.page_count) || source.page_count < 1)
      throw new Error('Expected a registered PDF with checksum and page count')
    const last = Math.min(source.page_count, start + limit - 1)
    let pages: FramePage[]
    if (options.missingOcr)
      pages = db.query<FramePage, [number, number, number, number]>(`
        SELECT p.id, p.page_number FROM nara_pages p
        WHERE p.nara_asset_id = ? AND p.page_number BETWEEN ? AND ?
          AND (trim(coalesce(p.ocr_driver, ''), char(9,10,11,12,13,32)) = ''
            OR trim(coalesce(p.raw_text, ''), char(9,10,11,12,13,32)) = '')
          AND NOT EXISTS (SELECT 1 FROM htr_samples WHERE nara_page_id = p.id AND ${frameClaimSql})
        ORDER BY p.page_number LIMIT ?
      `).all(asset, start, source.page_count, limit)
    else if (options.single)
      pages = singleCardPages(db, asset, start, source.page_count, limit)
    else if (options.missingReadings)
      pages = missingReadingPages(db, asset, start, source.page_count, limit, source.sha256)
    else if (mode)
      pages = nameReviewPages(db, asset, start, source.page_count, limit, options.field, options.unlocated, mode)
    else
      pages = db.query<FramePage, [number, number, number]>(`
        SELECT id, page_number FROM nara_pages WHERE nara_asset_id = ? AND page_number BETWEEN ? AND ?
      `).all(asset, start, last)
    const byPage = new Map(pages.map(page => [page.page_number, page]))
    if (byPage.size !== pages.length)
      throw new Error('Ambiguous PDF page registration')
    const numbers = mode || options.missingOcr || options.single || options.missingReadings ? [...byPage.keys()] : Array.from({ length: Math.max(0, last - start + 1) }, (_, offset) => start + offset)
    const frames = numbers.map((page) => {
      const row = byPage.get(page)
      return {
        nara_page_id: row?.id ?? null,
        page_number: page,
        asset_sha256: source.sha256,
        ...(row?.check_positions ? { check_positions: row.check_positions } : {}),
        ...(row?.check_position ? { check_position: row.check_position } : {}),
      }
    })
    return { frames, pageCount: source.page_count }
  })()
}

interface ReviewPage {
  nara_page_id: number
  page_number: number
  asset_sha256: string
  storage_key: string
  card_candidates: string | null
  cross_reference: string | null
  repeat_of: string | null
  crossed_out_card: string | null
  partial_cards: string | null
}

/** A page proposal and a crop may refer to different people. Keep the two
 * sources separate even if both have the same surname and given name. */
export function cardReviewQueue(db: Database, after: number, limit: number, mode: 'open' | 'references' | 'slips' | 'single' | 'neighbors' | 'repeats' | 'crossed' | 'partial' = 'open') {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1)
    throw new Error('Expected a nonnegative cursor and a positive limit')
  return db.transaction(() => {
    let filter = `
      p.cross_reference IS NULL AND p.repeat_of IS NULL AND p.crossed_out_card IS NULL AND (
        p.card_candidates IS NOT NULL
        OR p.partial_cards IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM nsdap_members m
          WHERE m.nara_page_id = p.id AND m.review_status = 'unreviewed'
            AND NOT EXISTS (SELECT 1 FROM nara_card_readings c WHERE c.nara_page_id = p.id
              AND c.membership_number = m.membership_number)
        )
        OR EXISTS (
          SELECT 1 FROM htr_samples s
          WHERE s.nara_page_id = p.id AND s.field = 'name' AND s.status = 'done'
            AND NOT EXISTS (SELECT 1 FROM nara_card_readings c WHERE c.nara_page_id = p.id
              AND (s.card_position IS NULL OR s.card_position = c.position))
        )
      )`
    if (mode === 'references')
      filter = 'p.cross_reference IS NOT NULL'
    if (mode === 'slips')
      filter = referenceSlipCandidate
    if (mode === 'repeats')
      filter = 'p.repeat_of IS NOT NULL'
    if (mode === 'crossed')
      filter = 'p.crossed_out_card IS NOT NULL'
    if (mode === 'partial')
      filter = 'p.partial_cards IS NOT NULL'
    if (mode === 'single' || mode === 'neighbors') {
      // A first reading only resolves one physical position. A legacy
      // crop may instead have come from the other person on the frame.
      filter = `p.cross_reference IS NULL AND p.id IN (
        SELECT nara_page_id FROM nara_card_readings GROUP BY nara_page_id HAVING COUNT(*) = 1
      )`
      // Names can coincide on different cards. Require independent position
      // evidence and leave already located incomplete stamps to --partial.
      if (mode === 'neighbors') {
        filter += ` AND p.partial_cards IS NULL AND p.repeat_of IS NULL AND p.crossed_out_card IS NULL
          AND EXISTS (
            SELECT 1 FROM nara_card_readings c JOIN htr_samples s ON s.nara_page_id = c.nara_page_id
            WHERE c.nara_page_id = p.id AND s.card_position = 3 - c.position
              AND s.field = 'name' AND s.status = 'done' AND trim(s.transcription) <> ''
              AND s.derived_from_membership IS NULL
          )`
      }
    }
    const frames = db.query<ReviewPage, [number, number]>(`
      SELECT p.id AS nara_page_id, p.page_number, a.sha256 AS asset_sha256, a.storage_key,
        p.card_candidates, p.cross_reference, p.repeat_of, p.crossed_out_card, p.partial_cards
      FROM nara_pages p JOIN nara_assets a ON a.id = p.nara_asset_id
      WHERE p.id > ? AND ${filter} ORDER BY p.id LIMIT ?
    `).all(after, limit)
    const members = db.query(`
      SELECT m.id, m.membership_number, m.surname, m.given_name, m.review_status,
        EXISTS (SELECT 1 FROM nsdap_disputes d WHERE d.nsdap_member_id = m.id) AS disputed,
        c.position
      FROM nsdap_members m LEFT JOIN nara_card_readings c ON c.nara_page_id = m.nara_page_id
        AND c.membership_number = m.membership_number
        AND CASE WHEN json_valid(c.fields) THEN json_type(c.fields, '$.corroborates_position') END IS NULL
      WHERE m.nara_page_id = ? ORDER BY m.id
    `)
    const crops = db.query(`
      SELECT id, card_position, crop_key, transcription, transcribed_by FROM htr_samples
      WHERE nara_page_id = ? AND status = 'done' AND field = 'name' ORDER BY id
    `)
    return frames.map(({ card_candidates, cross_reference, repeat_of, crossed_out_card, partial_cards, ...frame }) => {
      const partials = partialEvidence(partial_cards, frame.nara_page_id, { page_number: frame.page_number, sha256: frame.asset_sha256 })
      const reference = cross_reference === null ? undefined : JSON.parse(cross_reference)
      const repeat = repeat_of === null ? undefined : JSON.parse(repeat_of)
      const crossed = crossed_out_card === null ? undefined : JSON.parse(crossed_out_card)
      const evidence = reference ?? repeat ?? crossed?.reading
      if ((cross_reference !== null || repeat_of !== null || crossed_out_card !== null) && (evidence?.nara_page_id !== frame.nara_page_id
        || evidence.page_number !== frame.page_number || evidence.asset_sha256 !== frame.asset_sha256))
        throw new Error(`Source mismatch on page ${frame.nara_page_id}`)
      if (reference)
        validateReference(reference, { page_number: frame.page_number, sha256: frame.asset_sha256 })
      return {
        ...frame,
        ...(partials.length ? { partials } : {}),
        ...(reference ? { reference } : {}),
        ...(crossed ? { crossed } : {}),
        ...(repeat ? { repeat, matches: repeatMatches(db, repeat) } : {}),
        proposals: card_candidates ? JSON.parse(card_candidates) : [],
        names: crops.all(frame.nara_page_id),
        members: members.all(frame.nara_page_id),
      }
    })
  })()
}
