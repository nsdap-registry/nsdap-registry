import type { Database } from 'bun:sqlite'
import type { OcrResult } from './nsdap-ocr'

interface Scan {
  id: number
  object_id: string
  nara_roll_id: number
  page_number: number
  manifest_sha256: string
  source_url: string
  storage_key: string
  bucket: string
  bytes: number
  sha256: string
  collection: string
  roll_label: string
}

type Plan = ReturnType<typeof planScan>
type Lease = ReturnType<typeof claimScan>
const expiry = "strftime('%Y-%m-%dT%H:%M:%fZ','now','+10 minutes')"
const fingerprint = (value: unknown) => Bun.SHA256.hash(JSON.stringify(value), 'hex')

function source(db: Database, objectId: string) {
  const scan = db.query<Scan, [string]>(`
    SELECT s.*,r.na_id,r.collection,r.roll_label,r.object_count
    FROM nara_tiff_scans s JOIN nara_rolls r ON r.id=s.nara_roll_id
    WHERE s.object_id=? AND s.verified_at IS NOT NULL AND s.page_number BETWEEN 1 AND r.object_count
      AND r.pdf_url IS NULL AND r.pdf_bytes IS NULL AND r.harvest_status IN ('partial','stored')
      AND r.harvest_owner IS NULL AND r.harvest_expires_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM nara_assets a WHERE a.nara_roll_id=r.id)
  `).get(objectId)
  if (!scan || !/^[1-9]\d*$/.test(objectId) || !/^[a-f0-9]{64}$/.test(scan.sha256)
    || !/^[a-f0-9]{64}$/.test(scan.manifest_sha256) || !/^(MFKL|MFOK)$/.test(scan.collection)
    || !/^[A-Z]\d{4}$/.test(scan.roll_label) || !scan.bucket || !(scan.bytes > 0))
    throw new Error('Missing, busy or invalid TIFF original')
  const series = 'A3340-' + scan.collection
  const folder = series + '-' + scan.roll_label
  const valid = [4, 5].some((digits) => {
    const key = `rg-242/12044361/${series}/${folder}/${folder}-${String(scan.page_number).padStart(digits, '0')}.tif`
    return scan.storage_key === 'nara/' + key && scan.source_url === 'https://catalog.archives.gov/medialz/dc-metro/' + key
  })
  if (!valid)
    throw new Error('TIFF page and source disagree')
  return scan
}

export function planScan(db: Database, objectId: string, retry = false) {
  const scan = source(db, objectId)
  const state = db.query<{
    status: string
    owner: string | null
    expires_at: string | null
    expired: number
    source_sha256: string
    nara_page_id: number | null
  }, [number]>(`SELECT *, julianday(expires_at)<=julianday('now') AS expired
    FROM nara_tiff_extractions WHERE nara_tiff_scan_id=?`).get(scan.id)
  if (state && (state.source_sha256 !== scan.sha256 || state.nara_page_id !== null
    || !(state.status === 'extracting' && state.owner && state.expired
      || retry && state.status === 'failed' && state.owner === null && state.expires_at === null)))
    throw new Error('TIFF extraction is unavailable')
  return { scan, retry, token: fingerprint({ scan, state, retry }) }
}

export function claimScan(db: Database, plan: Plan, token: string) {
  return db.transaction(() => {
    const { scan, token: current } = planScan(db, plan.scan.object_id, plan.retry)
    if (plan.token !== token || current !== token)
      throw new Error('TIFF preview changed')
    const owner = crypto.randomUUID()
    db.run(`INSERT INTO nara_tiff_extractions (nara_tiff_scan_id,source_sha256,status,owner,expires_at,uuid)
      VALUES (?,?,'extracting',?,${expiry},?)
      ON CONFLICT(nara_tiff_scan_id) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at,
        status='extracting',reason=NULL,updated_at=CURRENT_TIMESTAMP`,
    [scan.id, scan.sha256, owner, crypto.randomUUID()])
    return { scan, owner }
  }).immediate()
}

const owned = `nara_tiff_scan_id=? AND source_sha256=? AND owner=? AND status='extracting'
  AND nara_page_id IS NULL AND julianday(expires_at)>julianday('now')`

function update(db: Database, lease: Lease, fields: string, args: (number | string | null)[]) {
  const { scan, owner } = lease
  if (fingerprint(source(db, scan.object_id)) !== fingerprint(scan))
    throw new Error('TIFF source changed')
  const result = db.run(`UPDATE nara_tiff_extractions SET ${fields},updated_at=CURRENT_TIMESTAMP WHERE ${owned}`,
    [...args, scan.id, scan.sha256, owner])
  if (result.changes !== 1)
    throw new Error('TIFF extraction claim lost')
}

export function renewScan(db: Database, lease: Lease) {
  db.transaction(() => update(db, lease, `expires_at=${expiry}`, [])).immediate()
}

export function failScan(db: Database, lease: Lease, reason: string) {
  db.transaction(() => update(db, lease, "status='failed',reason=?,owner=NULL,expires_at=NULL", [reason.slice(0, 500)])).immediate()
}

export function finishScan(db: Database, lease: Lease, result: OcrResult | null, version: string) {
  return db.transaction(() => {
    update(db, lease, `expires_at=${expiry}`, [])
    const page = db.run(`INSERT INTO nara_pages (page_number,ocr_driver,ocr_confidence,raw_text,script,extracted_at,status,uuid)
      VALUES (?,'zig-ocr',?,?,?,?, 'needs_review',?)`, [lease.scan.page_number, result?.confidence ?? null,
      result?.text ?? null, result?.script ?? null, new Date().toISOString(), crypto.randomUUID()])
    const id = Number(page.lastInsertRowid)
    update(db, lease, "status='extracted',nara_page_id=?,engine_version=?,owner=NULL,expires_at=NULL", [id, version])
    return id
  }).immediate()
}
