import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditCoverage } from '../app/Lib/nsdap-quality-coverage'

let db: Database
const sha = 'a'.repeat(64)
beforeEach(() => {
  db = new Database(':memory:')
  const dir = join(import.meta.dir, '..', 'database', 'migrations')
  for (const name of readdirSync(dir).filter(file => file.endsWith('.sql')).sort())
    db.exec(readFileSync(join(dir, name), 'utf8'))
  db.exec(`
    INSERT INTO nara_rolls(id,na_id,collection,roll_label,object_count,pdf_url)
      VALUES(1,42,'MFOK','Z0001',7,'file.pdf'), (2,43,'MFKL','Z0002',3,NULL);
    INSERT INTO nara_assets(id,nara_roll_id,storage_key,source_url,sha256,page_count,verified_at)
      VALUES(1,1,'test.pdf','file.pdf','${sha}',6,'2020-01-01');
    INSERT INTO nara_pages(id,nara_asset_id,page_number,status,ocr_driver,raw_text)
      VALUES(20,1,2,'ok','test','Name: Private Geb.-Datum: Aufnahme beantragt am:'),
            (10,1,3,'ok','test','Mitgliedskarte ausgestellt am: 1 Mai 1939. Mitgl.-Buch ausgest. am:'),
            (21,1,4,'ok','test','Privater Text'), (22,1,5,'ok',NULL,NULL);
    INSERT INTO nara_card_readings(nara_page_id,position,asset_sha256,fields,membership_number,surname,given_name,transcribed_by)
      VALUES(21,1,'${sha}','{"page_number":4}',1111111,'Private','Test','reader'),
            (21,2,'${sha}','{"page_number":4,"corroborates_position":1}',1111111,'Private','Test','reader');
    INSERT INTO nsdap_members(nara_page_id,membership_number,surname,given_name)
      VALUES(21,1111111,'Private','Test');
  `)
})
afterEach(() => db.close())

test('walks actual ordinals including both end gaps and separates positions from index rows', () => {
  db.exec('PRAGMA query_only=ON')
  const a = auditCoverage(db, 42, 0, 3)
  expect(a).toMatchObject({
    naId: 42, asset: 1, total: 6, sha256: sha, nextPage: 3, hasMore: true,
    counts: { unregistered: 1, registered: 2, positioned: 0, members: 0 },
    pages: [
      { page: 1, state: 'unregistered' },
      { page: 2, pageId: 20, cue: 'form-without-reading' },
      { page: 3, pageId: 10, cue: 'card-issuance' },
    ],
  })
  const b = auditCoverage(db, 42, a.nextPage, 3)
  expect(b).toMatchObject({
    nextPage: 6, hasMore: false,
    counts: { registered: 2, positioned: 2, members: 1, unregistered: 1, noText: 1 },
    pages: [{ page: 4, positioned: 2, members: 1 }, { page: 5, hasText: false }, { page: 6, state: 'unregistered' }],
  })
  expect(JSON.stringify([a, b])).not.toMatch(/Private|1111111|Mai|reader/)
  expect(auditCoverage(db, 42, 6, 1)).toMatchObject({ nextPage: 6, hasMore: false, pages: [] })
  expect(auditCoverage(db, 42, 0, 6).pages).toEqual([...a.pages, ...b.pages])
})

test('withholds claims, preserves other evidence and needs distinct signals for a review cue', () => {
  db.exec(`
    INSERT INTO htr_samples(nara_page_id,field,crop_key,claimed_by_name) VALUES(20,'name','x','private');
    UPDATE nara_pages SET raw_text='Mitgliedskarte ausgestellt am: Mitgliedskarte ausgestellt am:' WHERE id=10;
    UPDATE nara_pages SET raw_text='Mitglieds Nr. Eingetreten Geboren', partial_cards='[{"reading":{"position":1}}]' WHERE id=22;
  `)
  const report = auditCoverage(db, 42, 1, 4)
  expect(report.counts).toMatchObject({ reserved: 1, registered: 3 })
  expect(report.pages[0]).toEqual({ page: 2, state: 'reserved' })
  expect(report.pages[3]).toMatchObject({ partial: true })
  expect(report.pages.some(p => p.cue)).toBe(false)
  db.exec("UPDATE nara_pages SET partial_cards=NULL WHERE id=22")
  expect(auditCoverage(db, 42, 4, 1).pages[0]?.cue).toBe('form-without-reading')
})

test('accounts for TIFF inventory, mismatched page links and active extraction leases', () => {
  db.exec(`
    INSERT INTO nara_tiff_scans(id,nara_roll_id,page_number,sha256,verified_at,object_id,source_url,manifest_sha256,catalog_bytes,bucket,storage_key,bytes)
      VALUES(10,2,2,'${sha}','2020-01-01','123','source','${sha}',1,'test','scan.tif',1);
    INSERT INTO nara_tiff_extractions(nara_page_id,nara_tiff_scan_id,source_sha256,status,engine_version)
      VALUES(10,10,'${sha}','extracted','test');
  `)
  const run = () => auditCoverage(db, 43, 0, 3)
  expect(run().pages.map(p => p.state)).toEqual(['unavailable', 'inconsistent', 'unavailable'])
  db.exec('UPDATE nara_pages SET nara_asset_id=NULL, page_number=2 WHERE id=10')
  expect(run()).toMatchObject({ counts: { unavailable: 2, registered: 1 } })
  expect(run().pages[1]).toMatchObject({ scanId: 10, sha256: sha, pageId: 10, cue: 'card-issuance' })
  db.exec("UPDATE nara_tiff_extractions SET expires_at='2000-01-01'")
  expect(run().pages[1]).toEqual({ page: 2, state: 'reserved' })
  db.exec("UPDATE nara_tiff_extractions SET expires_at=NULL, status='extracting'")
  expect(run().pages[1]).toEqual({ page: 2, state: 'reserved' })
  db.exec("UPDATE nara_tiff_extractions SET status='extracted'")
  db.exec("UPDATE nara_tiff_extractions SET source_sha256='stale'")
  expect(run().pages[1]?.state).toBe('inconsistent')
  db.exec("UPDATE nara_tiff_extractions SET owner='private'")
  expect(run().pages[1]).toEqual({ page: 2, state: 'reserved' })
})

test('rejects unknown ranges, ambiguous sources and reservations', () => {
  for (const [naId, after, limit] of [[99, 0, 2], [42, -1, 2], [42, 7, 2], [42, 0, 0], [42, 0, 251], [NaN, 0, 1]])
    expect(() => auditCoverage(db, naId, after, limit)).toThrow()
  db.exec("UPDATE nara_assets SET extract_owner='private'")
  expect(() => auditCoverage(db, 42, 0, 2)).toThrow()
  db.exec("UPDATE nara_assets SET extract_owner=NULL, verified_at=NULL")
  expect(() => auditCoverage(db, 42, 0, 2)).toThrow()
  db.exec(`UPDATE nara_assets SET verified_at='2020-01-01';
    INSERT INTO nara_assets(nara_roll_id,storage_key,source_url,sha256,page_count,verified_at)
      VALUES(1,'other.pdf','file.pdf','${sha}',6,'2020-01-01')`)
  expect(() => auditCoverage(db, 42, 0, 2)).toThrow()
})

test('distinguishes mixed form headings from repeated OCR on one positioned card', () => {
  db.exec(`
    DELETE FROM nara_card_readings WHERE position=2;
    UPDATE nara_pages SET raw_text='Mitglieds Nr. Geburtsort Wohnort Mitglieds Nr. Geburtsort Wohnort' WHERE id=21;
    UPDATE nara_pages SET raw_text='Ausgetreten Wiedereingetr. Wohnung Ortsgr. Gau' WHERE id=20;
  `)
  const check = () => auditCoverage(db, 42, 3, 1).pages[0]?.cue
  expect(check()).toBeUndefined()
  db.exec("UPDATE nara_pages SET raw_text=raw_text || ' Geb.-Ort Austritt' WHERE id=21")
  expect(check()).toBe('mixed-forms')
  db.exec("UPDATE nara_pages SET cross_reference='{}' WHERE id=21")
  expect(check()).toBeUndefined()
  expect(auditCoverage(db, 42, 1, 1).pages[0]?.cue).toBe('form-without-reading')
})

test('defers a busy inventory even before an owner or expiry is available', () => {
  db.exec("UPDATE nara_assets SET extract_status='extracting'; UPDATE nara_rolls SET harvest_status='downloading' WHERE id=2")
  expect(() => auditCoverage(db, 42, 0, 2)).toThrow('unreserved')
  expect(() => auditCoverage(db, 43, 0, 2)).toThrow('unreserved')
})
