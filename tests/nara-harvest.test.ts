import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { catalogRevision, refreshRoll } from '../app/Lib/nara-catalog'
import { claimRoll, finishHarvest, planHarvest, renewHarvest } from '../app/Lib/nara-harvest'
import { archiveHoldings } from '../app/Lib/nsdap-search'

let db: Database
const url = 'https://catalog.archives.gov/medialz/dc-metro/rg-242/12044361/A3340-MFOK/A3340-MFOK-Z0082/A3340-MFOK-Z0082.pdf'
const proof = { bytes: 400796238, sha256: 'a'.repeat(64) }
beforeEach(() => {
  db = new Database(':memory:')
  const directory = join(import.meta.dir, '..', 'database', 'migrations')
  for (const file of readdirSync(directory).filter(name => name.endsWith('.sql')).sort())
    db.exec(readFileSync(join(directory, file), 'utf8'))
  db.run(`INSERT INTO nara_rolls (na_id, collection, roll_label, pdf_url, pdf_bytes, harvest_status)
    VALUES (604308705, 'MFOK', 'Z0082', ?, 400796224, 'pending')`, [url])
})
afterEach(() => db.close())

test('a stale plan cannot steal a live lease or publish after another worker recovers it', () => {
  const [roll] = planHarvest(db, { naId: 604308705 })
  const lease = claimRoll(db, roll)!
  expect(renewHarvest(db, lease)).toBe(true)
  expect(planHarvest(db, {})).toHaveLength(0)
  expect(claimRoll(db, roll)).toBeNull()
  db.run("UPDATE nara_rolls SET harvest_expires_at='2000-01-01T00:00:00.000Z'")
  expect(renewHarvest(db, lease)).toBe(false)
  const next = claimRoll(db, planHarvest(db, {})[0])!
  expect(next.owner).not.toBe(lease.owner)
  expect(() => finishHarvest(db, lease, 'archive', proof)).toThrow()
  finishHarvest(db, next, 'archive', proof)
  expect(planHarvest(db, { retry: true })).toHaveLength(0)
  expect(db.query('SELECT bytes, sha256, bucket FROM nara_assets').all()).toEqual([{ ...proof, bucket: 'archive' }])
})

test('catalog drift invalidates both the plan and a running worker', () => {
  const [roll] = planHarvest(db, {})
  db.run('UPDATE nara_rolls SET pdf_bytes = pdf_bytes + 1')
  expect(claimRoll(db, roll)).toBeNull()
  const lease = claimRoll(db, planHarvest(db, {})[0])!
  db.run("UPDATE nara_rolls SET pdf_url = 'changed'")
  expect(renewHarvest(db, lease)).toBe(false)
  expect(() => finishHarvest(db, lease, 'archive', proof)).toThrow()
  expect(db.query('SELECT id FROM nara_assets').all()).toHaveLength(0)
})

test('an asset added during the transfer cannot be replaced or registered twice', () => {
  const lease = claimRoll(db, planHarvest(db, {})[0])!
  db.run("INSERT INTO nara_assets (nara_roll_id,storage_key) VALUES (1,'preserved.pdf')")
  expect(() => finishHarvest(db, lease, 'archive', proof)).toThrow()
  expect(db.query('SELECT storage_key FROM nara_assets').all()).toEqual([{ storage_key: 'preserved.pdf' }])
  expect(renewHarvest(db, lease)).toBe(true)
})

test('holdings count TIFF scans once, including rolls without PDFs', () => {
  db.run('UPDATE nara_rolls SET object_count=2959')
  db.run(`INSERT INTO nara_rolls (na_id, collection, roll_label, object_count, harvest_status)
    VALUES (581685829, 'MFKL', 'A0147', 2964, 'failed')`)
  expect(archiveHoldings(db)).toEqual({ total: 2, zentralkartei: 1, ortsgruppenkartei: 1, stored: 0, scans: 5922 })
})

test('a catalog correction requires an unchanged, unclaimed file unit without an asset', () => {
  const [roll] = planHarvest(db, {})
  const update = {
    na_id: roll.na_id, collection: roll.collection, roll_label: roll.roll_label,
    title: 'A3340-MFOK: Number Z0082', pdf_url: url, pdf_bytes: roll.pdf_bytes, object_count: 2959,
  }
  const old = url.replaceAll('Z0082', 'Z0082%60')
  db.run('UPDATE nara_rolls SET pdf_url=?, object_count=2959', [old])
  const stale = catalogRevision(db, roll.na_id)
  expect(refreshRoll(db, stale, update, true)).toBe(true)
  expect(planHarvest(db, {})[0].pdf_url).toBe(old)
  expect(refreshRoll(db, stale, update, false)).toBe(true)
  expect(planHarvest(db, {})[0].pdf_url).toBe(url)
  expect(() => refreshRoll(db, stale, update, false)).toThrow()
  const current = catalogRevision(db, roll.na_id)
  const lease = claimRoll(db, roll)!
  expect(() => refreshRoll(db, current, update, false)).toThrow()
  finishHarvest(db, lease, 'archive', proof)
  expect(() => catalogRevision(db, roll.na_id)).toThrow()
})
