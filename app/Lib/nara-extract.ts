import type { Database } from 'bun:sqlite'
import type { OcrResult } from './nsdap-ocr'
import { frameClaimSql } from './nsdap-card-readings'

interface Asset {
  id: number
  storage_key: string
  sha256: string
  bytes: number
  extract_status: string
  extract_owner: string | null
  extract_expires_at: string | null
}

interface Extraction {
  asset: Asset
  owner: string
  total: number
}

const expires = "strftime('%Y-%m-%dT%H:%M:%fZ','now','+10 minutes')"
const available = `((extract_status IN ('pending','partial','failed','extracted')
  AND extract_owner IS NULL AND extract_expires_at IS NULL)
  OR (extract_status='extracting' AND extract_owner IS NOT NULL
    AND julianday(extract_expires_at) <= julianday('now')))`
const source = 'id=? AND sha256=? AND bytes=? AND storage_key=?'
const owned = `${source} AND extract_status='extracting' AND extract_owner=?
  AND julianday(extract_expires_at) > julianday('now')`

function identity(asset: Asset) {
  return [asset.id, asset.sha256, asset.bytes, asset.storage_key]
}

export function extractionPlan(db: Database, options: { asset?: string, collection?: string, retry?: boolean, limit?: number }) {
  const asset = options.asset === undefined ? null : Number(options.asset)
  const limit = options.limit === undefined ? null : Number(options.limit)
  for (const value of [asset, limit]) {
    if (value !== null && (!Number.isSafeInteger(value) || value < 1))
      throw new Error('Invalid asset or limit')
  }
  return db.query<Asset, [number | null, number | null, number, string | null, string | null, number]>(`
    SELECT id, sha256, bytes, storage_key, extract_status, extract_owner, extract_expires_at
    FROM nara_assets WHERE ${available}
      AND id = coalesce(?, id)
      AND (? IS NOT NULL OR (extract_status <> 'extracted' AND (? OR extract_status <> 'failed')))
      AND (? IS NULL OR nara_roll_id IN (SELECT id FROM nara_rolls WHERE collection=?))
    ORDER BY id LIMIT ?
  `).all(asset, asset, options.retry ? 1 : 0, options.collection ?? null, options.collection?.toUpperCase() ?? null, limit ?? -1)
}

export function claimExtraction(db: Database, asset: Asset): Extraction | null {
  if (!/^[a-f0-9]{64}$/.test(asset.sha256) || !(asset.bytes > 0))
    throw new Error('Missing asset digest or length')
  const owner = crypto.randomUUID()
  const result = db.run(`UPDATE nara_assets SET extract_status='extracting', extract_owner=?,
    extract_expires_at=${expires}, updated_at=CURRENT_TIMESTAMP WHERE ${source} AND ${available}
    AND extract_status=? AND extract_owner IS ? AND extract_expires_at IS ?`,
  [owner, ...identity(asset), asset.extract_status, asset.extract_owner, asset.extract_expires_at])
  return result.changes === 1 ? { asset, owner, total: 0 } : null
}

export function renewExtraction(db: Database, lease: Extraction) {
  const result = db.run(`UPDATE nara_assets SET extract_expires_at=${expires} WHERE ${owned}
    AND (?=0 OR page_count=?)`, [...identity(lease.asset), lease.owner, lease.total, lease.total])
  if (result.changes !== 1)
    throw new Error('Lost extraction lease or changed source')
}

const covered = "extracted_at IS NOT NULL AND status IN ('ok','needs_review')"

export function startExtraction(db: Database, lease: Extraction, total: number) {
  if (!Number.isSafeInteger(total) || total < 1)
    throw new Error('Invalid PDF page count')
  const result = db.run(`UPDATE nara_assets SET page_count=?, extract_expires_at=${expires}
    WHERE ${owned} AND (page_count IS NULL OR page_count=?)`,
  [total, ...identity(lease.asset), lease.owner, total])
  if (result.changes !== 1)
    throw new Error('Lost extraction lease or different PDF length')
  lease.total = total
  return extractedPages(db, lease.asset.id, total)
}

export function extractedPages(db: Database, assetId: number, total: number) {
  const rows = db.query<{ page_number: number }, [number, number]>(`
    SELECT page_number FROM nara_pages WHERE nara_asset_id=? AND page_number BETWEEN 1 AND ? AND ${covered}
  `).all(assetId, total)
  return new Set(rows.map(row => row.page_number))
}

/** A blank OCR result is still a frame to inspect. The caller must distinguish
 * a successful empty read from a renderer or engine failure. */
export function savePage(db: Database, lease: Extraction, page: number, result: OcrResult | null, status = 'needs_review') {
  if (!Number.isInteger(page) || page < 1 || page > lease.total)
    throw new Error('Page outside verified PDF')
  db.transaction(() => {
    renewExtraction(db, lease)
    const write = db.run(`INSERT INTO nara_pages
      (nara_asset_id,page_number,ocr_driver,ocr_confidence,raw_text,script,extracted_at,status,card_count,uuid)
      VALUES (?,?,?,?,?,?,?,?,0,?)
      ON CONFLICT(nara_asset_id,page_number) DO UPDATE SET
        ocr_driver=excluded.ocr_driver, ocr_confidence=excluded.ocr_confidence, raw_text=excluded.raw_text,
        script=excluded.script, extracted_at=excluded.extracted_at, status=excluded.status, updated_at=CURRENT_TIMESTAMP
      WHERE nara_pages.extracted_at IS NULL AND coalesce(nara_pages.raw_text,'')=''
        AND nara_pages.card_candidates IS NULL AND nara_pages.cross_reference IS NULL
        AND nara_pages.repeat_of IS NULL AND nara_pages.partial_cards IS NULL AND nara_pages.crossed_out_card IS NULL
        AND NOT EXISTS (SELECT 1 FROM htr_samples WHERE nara_page_id=nara_pages.id AND ${frameClaimSql})
        AND NOT EXISTS (SELECT 1 FROM nara_card_readings WHERE nara_page_id=nara_pages.id)
        AND NOT EXISTS (SELECT 1 FROM nsdap_members WHERE nara_page_id=nara_pages.id)`,
    [lease.asset.id, page, result?.driver ?? null, result?.confidence ?? null, result?.text ?? null,
      result?.script ?? null, new Date().toISOString(), result ? status : 'needs_review', crypto.randomUUID()])
    if (write.changes !== 1)
      throw new Error(`Page ${page} has other evidence or a reservation`)
  }).immediate()
}

export function completeExtraction(db: Database, lease: Extraction, error?: string) {
  return db.transaction(() => {
    renewExtraction(db, lease)
    const row = db.query<{ n: number }, [number, number]>(`
      SELECT COUNT(DISTINCT page_number) AS n FROM nara_pages WHERE nara_asset_id=?
        AND page_number BETWEEN 1 AND ? AND typeof(page_number)='integer' AND ${covered}
    `).get(lease.asset.id, lease.total)
    const status = error !== undefined ? 'failed' : lease.total > 0 && row?.n === lease.total ? 'extracted' : 'partial'
    const result = db.run(`UPDATE nara_assets SET extract_status=?, extract_error=?, extract_owner=NULL,
      extract_expires_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE ${owned}`,
    [status, error?.slice(0, 500) ?? null, ...identity(lease.asset), lease.owner])
    if (result.changes !== 1)
      throw new Error('Lost extraction lease')
    return status
  }).immediate()
}
