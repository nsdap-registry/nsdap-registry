import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { claimScan, failScan, finishScan, planScan, renewScan } from '../app/Lib/nara-tiff-extract'

let db: Database
const digest = 'b'.repeat(64)
const reading = { driver: 'zig-ocr' as const, text: 'Untouched.\n', confidence: 97, script: 'deu' }
beforeEach(() => {
  db = new Database(':memory:')
  const directory = join(import.meta.dir, '..', 'database', 'migrations')
  for (const file of readdirSync(directory).filter(name => name.endsWith('.sql')).sort())
    db.exec(readFileSync(join(directory, file), 'utf8'))
  db.run(`INSERT INTO nara_rolls (id,na_id,collection,roll_label,object_count,harvest_status)
    VALUES (1,100,'MFKL','A0001',2,'partial')`)
  const key = 'nara/rg-242/12044361/A3340-MFKL/A3340-MFKL-A0001/A3340-MFKL-A0001-00002.tif'
  db.run(`INSERT INTO nara_tiff_scans (nara_roll_id,page_number,object_id,source_url,manifest_sha256,
    catalog_bytes,bucket,storage_key,bytes,sha256,verified_at) VALUES (1,2,'102',?,?,80,'originals',?,100,?,CURRENT_TIMESTAMP)`,
  [key.replace('nara/', 'https://catalog.archives.gov/medialz/dc-metro/'), 'a'.repeat(64), key, digest])
})
afterEach(() => db.close())

test('a stale TIFF preview, racing claim or changed source cannot write a page', () => {
  const plan = planScan(db, '102')
  expect(() => claimScan(db, plan, '0'.repeat(64))).toThrow()
  const lease = claimScan(db, plan, plan.token)
  expect(() => claimScan(db, plan, plan.token)).toThrow()
  expect(() => planScan(db, '102', true)).toThrow()
  renewScan(db, lease)
  db.run('UPDATE nara_tiff_scans SET page_number=1')
  expect(() => finishScan(db, lease, reading, 'v1')).toThrow()
  expect(db.query('SELECT id FROM nara_pages').get()).toBeNull()
})

test('expired TIFF work is recoverable and the prior worker cannot finish or fail it', () => {
  const plan = planScan(db, '102')
  const old = claimScan(db, plan, plan.token)
  db.run("UPDATE nara_tiff_extractions SET expires_at='2001-01-01'")
  const retry = planScan(db, '102')
  const lease = claimScan(db, retry, retry.token)
  expect(() => finishScan(db, old, reading, 'v1')).toThrow()
  expect(() => failScan(db, old, 'failed')).toThrow()
  finishScan(db, lease, reading, 'v2')
  expect(() => planScan(db, '102', true)).toThrow()
  expect(db.query(`SELECT p.page_number,p.nara_asset_id,p.status,p.raw_text,e.source_sha256,e.engine_version,e.owner
    FROM nara_pages p JOIN nara_tiff_extractions e ON p.id=e.nara_page_id`).get()).toEqual({
    page_number: 2, nara_asset_id: null, status: 'needs_review', raw_text: reading.text,
    source_sha256: digest, engine_version: 'v2', owner: null,
  })
})

test('failure requires explicit retry and empty text is not evidence of a blank frame', () => {
  const plan = planScan(db, '102')
  failScan(db, claimScan(db, plan, plan.token), 'download')
  expect(() => planScan(db, '102')).toThrow()
  const retry = planScan(db, '102', true)
  const lease = claimScan(db, retry, retry.token)
  finishScan(db, lease, null, 'v3')
  expect(db.query('SELECT status, raw_text, card_count FROM nara_pages').get())
    .toEqual({ status: 'needs_review', raw_text: null, card_count: null })
  expect(() => finishScan(db, lease, null, 'v3')).toThrow()
})

test('an existing source or manifest mismatch invalidates approval before claiming', () => {
  const plan = planScan(db, '102')
  db.run('UPDATE nara_tiff_scans SET manifest_sha256=?', ['c'.repeat(64)])
  expect(() => claimScan(db, plan, plan.token)).toThrow()
  db.run("UPDATE nara_rolls SET harvest_owner='other'")
  expect(() => planScan(db, '102')).toThrow()
})

test('a failed link rolls back the page alongside the extraction checkpoint', () => {
  const plan = planScan(db, '102')
  const lease = claimScan(db, plan, plan.token)
  db.run(`CREATE TRIGGER reject_link BEFORE UPDATE OF nara_page_id ON nara_tiff_extractions
    BEGIN SELECT RAISE(ABORT, 'conflict'); END`)
  expect(() => finishScan(db, lease, reading, 'v1')).toThrow('conflict')
  expect(db.query('SELECT id FROM nara_pages').get()).toBeNull()
  renewScan(db, lease)
})
