import type { Database } from 'bun:sqlite'
import type { CatalogRoll, NaraDigitalObject } from './nara-catalog'
import { tiffManifest } from './nara-tiff'

interface State {
  id: number
  harvest_status: string
  harvest_owner: string | null
  harvest_expires_at: string | null
}

interface Proof {
  sha256: string
  bytes: number
  bucket: string
}

type Scan = ReturnType<typeof tiffManifest>[number]
type Plan = ReturnType<typeof planTiffs>
type Lease = ReturnType<typeof claimTiffs>
const expiry = "strftime('%Y-%m-%dT%H:%M:%fZ','now','+5 minutes')"
const identity = `na_id=? AND collection=? AND roll_label=? AND title=? AND object_count=?
  AND pdf_url IS NULL AND pdf_bytes IS NULL
  AND NOT EXISTS (SELECT 1 FROM nara_assets a WHERE a.nara_roll_id=nara_rolls.id)`
const owned = `${identity} AND id=? AND harvest_status='downloading' AND harvest_owner=?
  AND julianday(harvest_expires_at)>julianday('now')`

function source(roll: CatalogRoll) {
  return [roll.na_id, roll.collection, roll.roll_label, roll.title, roll.object_count] as const
}

export function planTiffs(db: Database, unit: { roll: CatalogRoll, objects: NaraDigitalObject[] }) {
  const { roll, objects } = unit
  const files = tiffManifest(roll, objects)
  const manifest = Bun.SHA256.hash(JSON.stringify(files.map(f => [f.objectId, f.source, f.catalogBytes])), 'hex')
  const state = db.query<State, [number, string, string, string, number]>(`
    SELECT id,harvest_status,harvest_owner,harvest_expires_at FROM nara_rolls WHERE ${identity}
  `).get(...source(roll))
  if (!state)
    throw new Error('Catalog data changed or roll already has an asset')
  const rows = db.query<Proof & {
    manifest_sha256: string, page_number: number, object_id: string, source_url: string, storage_key: string, catalog_bytes: number,
  }, [number]>('SELECT * FROM nara_tiff_scans WHERE nara_roll_id=? ORDER BY page_number').all(state.id)
  for (const [i, row] of rows.entries()) {
    const file = files[i]
    if (!file || row.page_number !== file.page || row.object_id !== file.objectId || row.source_url !== file.source
      || row.manifest_sha256 !== manifest || row.storage_key !== file.key || row.catalog_bytes !== file.catalogBytes
      || !validProof(row) || row.bucket !== rows[0]!.bucket)
      throw new Error('TIFF checkpoint or manifest changed')
  }
  if (state.harvest_status === 'stored' && files.length !== rows.length)
    throw new Error('Stored TIFF roll is incomplete')
  return { roll, state, files, manifest, bucket: rows[0]?.bucket, pending: files.slice(rows.length) }
}

export function claimTiffs(db: Database, plan: Plan) {
  const { roll, state, files, pending } = plan
  const owner = crypto.randomUUID()
  const completed = files.length - pending.length
  const result = db.run(`UPDATE nara_rolls SET harvest_status='downloading', harvest_owner=?,
    harvest_expires_at=${expiry}, updated_at=CURRENT_TIMESTAMP WHERE ${identity} AND id=?
    AND harvest_status=? AND harvest_owner IS ? AND harvest_expires_at IS ?
    AND NOT EXISTS (SELECT 1 FROM nara_tiff_extractions e JOIN nara_tiff_scans s ON s.id=e.nara_tiff_scan_id
      WHERE s.nara_roll_id=nara_rolls.id AND e.status='extracting'
        AND coalesce(julianday(e.expires_at)>julianday('now'),1))
    AND (SELECT COUNT(*) FROM nara_tiff_scans s WHERE s.nara_roll_id=nara_rolls.id)=?
    AND NOT EXISTS (SELECT 1 FROM nara_tiff_scans s WHERE s.nara_roll_id=nara_rolls.id AND s.manifest_sha256<>?)
    AND ((harvest_status IN ('pending','partial','failed') AND harvest_owner IS NULL AND harvest_expires_at IS NULL)
      OR (harvest_status='downloading' AND harvest_owner IS NOT NULL AND julianday(harvest_expires_at)<=julianday('now')))`,
  [owner, ...source(roll), state.id, state.harvest_status, state.harvest_owner, state.harvest_expires_at, completed, plan.manifest])
  if (result.changes !== 1)
    throw new Error('TIFF roll unavailable or checkpoint changed')
  return { ...plan, owner, completed }
}

export function renewTiffs(db: Database, lease: Lease) {
  const result = db.run(`UPDATE nara_rolls SET harvest_expires_at=${expiry} WHERE ${owned}
    AND (SELECT COUNT(*) FROM nara_tiff_scans s WHERE s.nara_roll_id=nara_rolls.id)=?
    AND NOT EXISTS (SELECT 1 FROM nara_tiff_scans s WHERE s.nara_roll_id=nara_rolls.id AND s.manifest_sha256<>?)`,
  [...source(lease.roll), lease.state.id, lease.owner, lease.completed, lease.manifest])
  if (result.changes !== 1)
    throw new Error('Lost TIFF lease or changed source')
}

function validProof(proof: Proof) {
  return proof.bucket && /^[a-f0-9]{64}$/.test(proof.sha256) && Number.isSafeInteger(proof.bytes) && proof.bytes > 0
}

export function saveTiff(db: Database, lease: Lease, file: Scan, proof: Proof) {
  if (!validProof(proof) || (lease.bucket && proof.bucket !== lease.bucket) || file !== lease.files[lease.completed])
    throw new Error('Invalid TIFF checkpoint')
  db.transaction(() => {
    renewTiffs(db, lease)
    db.run(`INSERT INTO nara_tiff_scans (nara_roll_id, page_number, object_id, source_url, manifest_sha256,
      catalog_bytes, bucket, storage_key, bytes, sha256, verified_at, uuid) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [lease.state.id, file.page, file.objectId, file.source, lease.manifest, file.catalogBytes,
      proof.bucket, file.key, proof.bytes, proof.sha256, new Date().toISOString(), crypto.randomUUID()])
  }).immediate()
  lease.bucket = proof.bucket
  lease.completed++
}

export function releaseTiffs(db: Database, lease: Lease, error?: string) {
  const status = error !== undefined ? 'failed' : lease.completed === lease.files.length ? 'stored' : 'partial'
  db.transaction(() => {
    renewTiffs(db, lease)
    const result = db.run(`UPDATE nara_rolls SET harvest_status=?, harvest_owner=NULL, harvest_expires_at=NULL,
      harvest_error=?, updated_at=CURRENT_TIMESTAMP WHERE ${owned}`,
    [status, error?.slice(0, 200) ?? null, ...source(lease.roll), lease.state.id, lease.owner])
    if (result.changes !== 1)
      throw new Error('Lost TIFF lease')
  }).immediate()
  return status
}
