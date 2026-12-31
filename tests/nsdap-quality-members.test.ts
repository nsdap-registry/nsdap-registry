import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { importCardReadings } from '../app/Lib/nsdap-card-readings'
import { auditPages } from '../app/Lib/nsdap-quality'
import { auditMembers } from '../app/Lib/nsdap-quality-members'

let db: Database
const first = {
  nara_page_id: 8, page_number: 73, position: 1, asset_sha256: 'a'.repeat(64),
  membership_number: 1234567, surname: 'Private', given_name: 'Fixture',
  transcribed_by: 'test-reader', fields: { birth_date: '3.2.09', admission_date: '1.5.33', residence: 'Private place' },
}

beforeEach(() => {
  db = new Database(':memory:')
  const dir = join(import.meta.dir, '..', 'database', 'migrations')
  for (const file of readdirSync(dir).filter(name => name.endsWith('.sql')).sort())
    db.exec(readFileSync(join(dir, file), 'utf8'))
  db.exec(`
    INSERT INTO nara_rolls(id,na_id,collection,roll_label) VALUES(1,42,'MFKL','Z0001');
    INSERT INTO nara_assets(id,storage_key,sha256,nara_roll_id,page_count,verified_at)
      VALUES(1,'test.pdf','${first.asset_sha256}',1,100,'2020-01-01');
    INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(8,1,73),(9,1,74);
  `)
})
afterEach(() => db.close())

test('walks member IDs even when no page can lead back to them', () => {
  importCardReadings(db, [first])
  db.exec(`
    PRAGMA foreign_keys=OFF;
    INSERT INTO nsdap_members(id,nara_page_id,membership_number,surname,given_name)
      VALUES(10,NULL,1234568,'Private','Fixture'),(14,99,1234569,'Private','Fixture');
    PRAGMA query_only=ON;
  `)
  expect(auditPages(db, 0, 10).findings).toEqual([])
  expect(auditMembers(db, 0, 1)).toMatchObject({ version: 1, scanned: 1, nextAfter: 1, hasMore: true, findings: [] })
  const next = auditMembers(db, 1, 2)
  expect(next).toMatchObject({ scanned: 2, nextAfter: 14, hasMore: false, findings: [
    { memberId: 10, pageId: null, rule: 'missing-link', severity: 'critical' },
    { memberId: 14, pageId: 99, rule: 'missing-page', severity: 'critical' },
  ] })
  expect(auditMembers(db, 14, 1).nextAfter).toBe(14)
  for (const value of [-1, 1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => auditMembers(db, value, 1)).toThrow()
    expect(() => auditMembers(db, 0, value)).toThrow()
  }
  for (const limit of [0, 251])
    expect(() => auditMembers(db, 0, limit)).toThrow()
})

test('distinguishes literal evidence from normalized fields and excludes private content', () => {
  importCardReadings(db, [first, { ...first, position: 2, corroborates_position: 1 }])
  db.exec("UPDATE nsdap_members SET source_raw=json_pretty(source_raw)")
  expect(auditMembers(db, 0, 1).findings).toEqual([])
  db.exec(`
    UPDATE nsdap_members SET source_raw=json_set(source_raw,'$.position',2,'$.birth_date','03.02.1909'),
      birth_date='1910-01-01', residence='Other place', review_status='corrected';
    UPDATE nara_assets SET extract_expires_at='old';
  `)
  expect(auditPages(db, 0, 10).findings).toEqual([])
  const report = auditMembers(db, 0, 1)
  expect(report.findings).toMatchObject([
    { rule: 'member-fields', fields: ['birth_date', 'residence'], claimed: true, position: 1, reviewed: true },
    { rule: 'member-evidence', claimed: true, position: 1, reviewed: true },
  ])
  expect(JSON.stringify(report)).not.toMatch(/Private|Fixture|Other place|test-reader|1234567|1910|1909/)
  expect(new Set(report.findings.map(f => f.key)).size).toBe(2)
  expect(auditMembers(db, 0, 1)).toEqual(report)
})

test('invalid evidence stays local to the affected page and never becomes a clean pass', () => {
  importCardReadings(db, [first, { ...first, nara_page_id: 9, page_number: 74, membership_number: 1234568 }])
  db.exec(`
    UPDATE nara_card_readings SET fields='broken' WHERE nara_page_id=8;
    UPDATE nsdap_members SET source_raw=NULL WHERE nara_page_id=9;
    INSERT INTO htr_samples(nara_page_id,field,crop_key,claimed_by_name) VALUES(8,'name','test','reader');
  `)
  expect(auditMembers(db, 0, 10).findings).toMatchObject([
    { rule: 'invalid-frame', pageId: 8, claimed: true },
    { rule: 'member-evidence', pageId: 9, claimed: false },
  ])
  db.exec('DROP TABLE nara_card_readings')
  expect(() => auditMembers(db, 0, 10)).toThrow()
})

test('rejects wrong identities, missing primary cards and conflicting dispositions', () => {
  importCardReadings(db, [first])
  db.exec("UPDATE nsdap_members SET surname='Other'")
  expect(auditMembers(db, 0, 1).findings).toMatchObject([{ rule: 'member-fields', fields: ['surname'], severity: 'critical' }])
  db.exec("UPDATE nsdap_members SET surname='Private'; UPDATE nara_pages SET repeat_of='{}' WHERE id=8")
  expect(auditMembers(db, 0, 1).findings).toMatchObject([{ rule: 'frame-disposition' }])
  db.exec('UPDATE nara_pages SET repeat_of=NULL; DELETE FROM nara_card_readings')
  expect(auditMembers(db, 0, 1).findings).toMatchObject([{ rule: 'missing-primary' }])
})

test('checks the second position and historical evidence independently of member order', () => {
  importCardReadings(db, [
    { ...first, position: 2 },
    { ...first, membership_number: 7654321, fields: { birth_date: '1.2.03' } },
  ])
  db.exec("UPDATE nsdap_members SET source_raw='malformed' WHERE id=1")
  expect(auditMembers(db, 0, 2).findings).toMatchObject([{ memberId: 1, position: 2, rule: 'member-evidence' }])
  db.exec(`
    UPDATE nara_card_readings SET fields=json_set(fields,'$.history',json('[{"source_raw":"broken"}]')) WHERE position=1;
    UPDATE nara_rolls SET harvest_status='downloading';
  `)
  expect(auditMembers(db, 0, 2).findings).toMatchObject([
    { memberId: 1, claimed: true, rule: 'invalid-frame' },
    { memberId: 2, claimed: true, rule: 'invalid-frame' },
  ])
})

test('checks reservations on the TIFF roll even with a conflicting PDF link', () => {
  importCardReadings(db, [first])
  db.exec(`
    INSERT INTO nara_rolls(id,na_id,collection,roll_label,harvest_owner) VALUES(2,43,'MFOK','A0001','busy');
    INSERT INTO nara_tiff_scans(id,nara_roll_id,page_number,sha256,verified_at,object_id,source_url,manifest_sha256,catalog_bytes,bucket,storage_key,bytes)
      VALUES(1,2,73,'${first.asset_sha256}','2020-01-01','123','source','${first.asset_sha256}',1,'test','test.tif',1);
    INSERT INTO nara_tiff_extractions(nara_page_id,nara_tiff_scan_id,source_sha256,status)
      VALUES(8,1,'${first.asset_sha256}','extracted');
  `)
  expect(auditMembers(db, 0, 1).findings).toMatchObject([{ rule: 'frame-disposition', claimed: true }])
  db.exec('UPDATE nara_pages SET nara_asset_id=NULL WHERE id=8')
  expect(auditMembers(db, 0, 1).findings).toMatchObject([{ rule: 'invalid-frame', claimed: true }])
  db.exec("UPDATE nara_rolls SET harvest_owner=NULL; UPDATE nara_tiff_extractions SET expires_at='old'")
  expect(auditMembers(db, 0, 1).findings[0]?.claimed).toBe(true)
})
