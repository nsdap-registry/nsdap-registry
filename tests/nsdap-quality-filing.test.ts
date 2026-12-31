import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditFiling } from '../app/Lib/nsdap-quality-filing'

let db: Database
const sha = 'a'.repeat(64)
beforeEach(() => {
  db = new Database(':memory:')
  const dir = join(import.meta.dir, '..', 'database', 'migrations')
  for (const name of readdirSync(dir).filter(file => file.endsWith('.sql')).sort())
    db.exec(readFileSync(join(dir, name), 'utf8'))

  db.exec(`
    INSERT INTO nara_rolls(id, na_id, collection, roll_label) VALUES(1,42,'MFKL','A0002');
    INSERT INTO nara_assets(id,nara_roll_id,storage_key,sha256,page_count,verified_at)
      VALUES(1,1,'file.pdf','${sha}',10,'2026-01-01');
  `)
  for (const [index, name] of ['Winter Paul', 'Otto Anton', 'Albrecht Hans', 'Winter Paul'].entries()) {
    db.run(`INSERT INTO nara_pages(id,nara_asset_id,page_number,status,ocr_confidence,raw_text)
      VALUES(?,1,?,'ok',78,?)`, [20 - index, index * 2 + 1, 'Name: ' + name + '\nNr.: 1234567\nWohnung: Dorfstr. 12\nOrtsgr.: Cottbus'])
  }
  db.exec("INSERT INTO htr_samples(nara_page_id, field, crop_key, claimed_by_name) VALUES(17,'name','x','private')")
})
afterEach(() => db.close())

test('flags suppressed proposals and reversals by ordinal without disclosing identities or publishing either reading', () => {
  db.exec('PRAGMA query_only=ON')
  const report = auditFiling(db, 1, 0, 2, 70)
  expect(report).toMatchObject({
    scanned: 2, nextPage: 3, hasMore: true, evaluated: 2, asset: 1, sha256: sha, naId: 42,
    findings: [
      { page: 1, pageId: 20, kind: 'suppressed' },
      { page: 3, pageId: 19, kind: 'reordered' },
    ],
  })
  expect(JSON.stringify(report)).not.toMatch(/Winter|Otto|Anton|1234567|Cottbus/)
  expect(auditFiling(db, 1, report.nextPage, 2, 70)).toMatchObject({
    scanned: 2, nextPage: 7, hasMore: false, evaluated: 1, skipped: { reserved: 1 }, findings: [],
  })
  expect(auditFiling(db, 1, 7, 2, 70).nextPage).toBe(7)
})

test('counts existing evidence and respects reservations, missing text and review thresholds', () => {
  db.exec("UPDATE nara_pages SET partial_cards='[]' WHERE id=20; UPDATE nara_pages SET raw_text=NULL WHERE id=18")
  expect(auditFiling(db, 1, 0, 10, 100)).toMatchObject({
    evaluated: 1, skipped: { evidence: 1, ineligible: 1, reserved: 1 }, findings: [],
  })
  db.exec("UPDATE nara_assets SET extract_owner='private'")
  expect(() => auditFiling(db, 1, 0, 10, 70)).toThrow()
  db.exec('UPDATE nara_assets SET extract_owner=NULL, verified_at=NULL')
  expect(() => auditFiling(db, 1, 0, 10, 70)).toThrow()
})

test('rejects invalid bounds and unknown assets', () => {
  for (const [asset, after, limit, min] of [[9, 0, 10, 70], [1, -1, 1, 70], [1, 0, 251, 70], [1, 0, 0, 70], [1, 0, 1, NaN]])
    expect(() => auditFiling(db, asset, after, limit, min)).toThrow()
})

test('requires release of extraction and harvest reservations even without an owner', () => {
  const check = () => auditFiling(db, 1, 0, 1, 70)
  db.exec("UPDATE nara_assets SET extract_status='extracting'")
  expect(check).toThrow('unreserved')
  db.exec("UPDATE nara_assets SET extract_status='extracted', extract_expires_at='2000-01-01'")
  expect(check).toThrow('unreserved')
  db.exec("UPDATE nara_assets SET extract_expires_at=NULL; UPDATE nara_rolls SET harvest_expires_at='unknown'")
  expect(check).toThrow('unreserved')
  db.exec("UPDATE nara_rolls SET harvest_expires_at=NULL, harvest_status='downloading'")
  expect(check).toThrow('unreserved')
  db.exec("UPDATE nara_rolls SET harvest_status='stored'")
  expect(check().evaluated).toBe(1)
})

test('withholds conflicting TIFF links even after an extraction reservation clears', () => {
  db.exec(`
    INSERT INTO nara_tiff_scans(id,nara_roll_id,page_number,sha256,verified_at,object_id,source_url,manifest_sha256,catalog_bytes,bucket,storage_key,bytes)
      VALUES (1,1,1,'${sha}','2020-01-01','123','source','${sha}',1,'test','test.tif',1);
    INSERT INTO nara_tiff_extractions(nara_page_id,nara_tiff_scan_id,source_sha256,status,engine_version,expires_at)
      VALUES(20,1,'${sha}','extracted','test','unknown');
  `)
  const check = () => auditFiling(db, 1, 0, 1, 70)
  expect(check()).toMatchObject({ evaluated: 0, skipped: { reserved: 1 } })
  db.exec('UPDATE nara_tiff_extractions SET expires_at=NULL')
  expect(check()).toMatchObject({ evaluated: 0, skipped: { evidence: 1 } })
})

test('preserves a catalog roll suffix while applying the same filing initial', () => {
  const check = () => auditFiling(db, 1, 0, 2, 70)
  const baseline = check()
  db.run('UPDATE nara_rolls SET roll_label=?', ['A0002B'])
  expect(check()).toEqual({ ...baseline, roll: 'A0002B' })
  for (const label of ['A0002BB', 'A00022', 'A0002b', 'A0002 B', 'A002B']) {
    db.run('UPDATE nara_rolls SET roll_label=?', [label])
    expect(check).toThrow('known roll code')
  }
})
