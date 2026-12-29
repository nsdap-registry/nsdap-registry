import type { Database } from 'bun:sqlite'
import { rollStorageKey } from './nara-storage'

interface Roll {
  id: number
  na_id: number
  collection: string
  roll_label: string
  pdf_url: string
  pdf_bytes: number
  harvest_status: string
  harvest_owner: string | null
  harvest_expires_at: string | null
}

interface Lease {
  owner: string
  roll: Roll
  key: string
}

export interface PdfProof {
  sha256: string
  bytes: number
}

const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')"
const expiry = "strftime('%Y-%m-%dT%H:%M:%fZ','now','+5 minutes')"
// An old, unowned download or an invalid expiry needs manual investigation.
const available = `((harvest_status IN ('pending','failed') AND harvest_owner IS NULL AND harvest_expires_at IS NULL)
  OR (harvest_status = 'downloading' AND harvest_owner IS NOT NULL AND julianday(harvest_expires_at) <= julianday('now')))`

export function planHarvest(db: Database, options: { collection?: string, naId?: number, retry?: boolean, limit?: number }): Roll[] {
  const { collection, naId, retry, limit } = options
  for (const value of [naId, limit]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
      throw new Error('Expected a positive integer')
  }
  return db.query<Roll, [number, string | null, number | null, number]>(`
    SELECT id, na_id, collection, roll_label, pdf_url, pdf_bytes, harvest_status, harvest_owner, harvest_expires_at
    FROM nara_rolls WHERE pdf_url IS NOT NULL AND ${available}
      AND (? OR harvest_status <> 'failed') AND collection = coalesce(?, collection)
      AND na_id = coalesce(?, na_id) ORDER BY na_id LIMIT ?
  `).all(retry ? 1 : 0, collection?.toUpperCase() ?? null, naId ?? null, limit ?? -1)
}

const identity = 'id = ? AND na_id = ? AND collection = ? AND roll_label = ? AND pdf_url = ? AND pdf_bytes IS ?'
function source(roll: Roll) {
  return [roll.id, roll.na_id, roll.collection, roll.roll_label, roll.pdf_url, roll.pdf_bytes]
}

export function claimRoll(db: Database, roll: Roll): Lease | null {
  const key = rollStorageKey(roll.collection, roll.pdf_url)
  const owner = crypto.randomUUID()
  const result = db.run(`UPDATE nara_rolls SET harvest_status = 'downloading', harvest_owner = ?,
    harvest_expires_at = ${expiry}, updated_at = ${now}
    WHERE ${identity} AND ${available} AND harvest_status = ?
    AND harvest_owner IS ? AND harvest_expires_at IS ?`,
  [owner, ...source(roll), roll.harvest_status, roll.harvest_owner, roll.harvest_expires_at])
  return result.changes === 1 ? { owner, roll, key } : null
}

const owned = `${identity} AND harvest_status = 'downloading' AND harvest_owner = ?
  AND julianday(harvest_expires_at) > julianday('now')`

export function renewHarvest(db: Database, lease: Lease): boolean {
  return db.run(`UPDATE nara_rolls SET harvest_expires_at = ${expiry} WHERE ${owned}`,
    [...source(lease.roll), lease.owner]).changes === 1
}

function release(db: Database, lease: Lease, error: string | null) {
  const result = db.run(`UPDATE nara_rolls SET harvest_status = ?, harvest_owner = NULL,
    harvest_expires_at = NULL, harvest_error = ?, updated_at = ${now} WHERE ${owned}`,
  [error === null ? 'stored' : 'failed', error, ...source(lease.roll), lease.owner])
  if (result.changes !== 1)
    throw new Error('Lost harvest lease or changed source')
}

export function failHarvest(db: Database, lease: Lease, reason: string) {
  release(db, lease, reason.slice(0, 2000))
}

export function checkDestination(db: Database, lease: Lease) {
  if (db.query('SELECT 1 FROM nara_assets WHERE nara_roll_id = ? OR storage_key = ?').get(lease.roll.id, lease.key))
    throw new Error('Asset already registered for this roll or key')
}

export function finishHarvest(db: Database, lease: Lease, bucket: string, proof: PdfProof) {
  db.transaction(() => {
    checkDestination(db, lease)
    if (!bucket || !/^[a-f0-9]{64}$/.test(proof.sha256) || !Number.isSafeInteger(proof.bytes) || proof.bytes <= 0)
      throw new Error('Invalid PDF verification')
    release(db, lease, null)
    db.run(`INSERT INTO nara_assets (nara_roll_id, storage_key, bucket, sha256, bytes, source_url,
      content_type, downloaded_at, verified_at, extract_status, uuid)
      VALUES (?, ?, ?, ?, ?, ?, 'application/pdf', ${now}, ${now}, 'pending', ?)`,
    [lease.roll.id, lease.key, bucket, proof.sha256, proof.bytes, lease.roll.pdf_url, crypto.randomUUID()])
  }).immediate()
}
