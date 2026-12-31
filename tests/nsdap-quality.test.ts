import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { auditPages } from '../app/Lib/nsdap-quality'

let db: Database
const sha = 'a'.repeat(64)
beforeEach(() => {
  db = new Database(':memory:')
  const dir = join(import.meta.dir, '..', 'database', 'migrations')
  for (const name of readdirSync(dir).filter(file => file.endsWith('.sql')).sort())
    db.exec(readFileSync(join(dir, name), 'utf8'))
  db.exec(`
    INSERT INTO nara_rolls(id, na_id, collection, roll_label) VALUES (1, 42, 'MFOK', 'Z0001');
    INSERT INTO nara_assets(id, storage_key, sha256, nara_roll_id, page_count, verified_at)
      VALUES (1, 'test.pdf', '${sha}', 1, 100, '2020-01-01');
    INSERT INTO nara_pages(id, nara_asset_id, page_number, status, extracted_at, ocr_driver, raw_text)
      VALUES (1, 1, 11, 'ok', '2020-01-01', NULL, NULL),
             (4, 1, 12, 'needs_review', '2020-01-01', NULL, NULL),
             (7, 1, 13, 'ok', '2020-01-01', 'test', 'Private transcript');
  `)
})
afterEach(() => db.close())

test('walks page IDs including clean rows, without treating empty reviews as successful OCR', () => {
  db.exec('PRAGMA query_only=ON')
  const first = auditPages(db, 0, 2)
  expect(first).toMatchObject({ scanned: 2, nextAfter: 4, hasMore: true, findings: [
    { rule: 'ok-without-ocr', pageId: 1, page: 11, sha256: sha, status: 'open' },
  ] })
  const last = auditPages(db, first.nextAfter, 2)
  expect(last).toMatchObject({ scanned: 1, nextAfter: 7, hasMore: false, findings: [] })
  expect(JSON.stringify(last)).not.toContain('Private transcript')
  expect(auditPages(db, 7, 2).nextAfter).toBe(7)
  for (const value of [NaN, -1, 1.5, Infinity]) {
    expect(() => auditPages(db, value, 10)).toThrow()
    expect(() => auditPages(db, 0, value)).toThrow()
  }
  expect(() => auditPages(db, 0, 0)).toThrow()
  expect(() => auditPages(db, 0, 1001)).toThrow()
})

test('distinguishes film retake notices from leader checklists and finds context across a batch boundary', () => {
  db.exec(`
    UPDATE nara_pages SET raw_text = 'Film-Nr. Wiederholungen Wiederholt auf Film-Nr. DIN 1678', ocr_driver = 'test' WHERE id = 1;
    UPDATE nara_pages SET raw_text = 'WIEDERHOLUNG Die gültige Aufnahme erscheint unmittelbar hinter diesem Hinweis! Private transcript' WHERE id = 7;
    INSERT INTO nara_pages(id, nara_asset_id, page_number) VALUES (22, 1, 17);
    INSERT INTO htr_samples(nara_page_id, field, crop_key, claimed_by_name) VALUES(22,'name','x','private');
  `)
  db.exec('PRAGMA query_only=ON')
  const result = auditPages(db, 0, 3)
  expect(result.findings).toMatchObject([{
    rule: 'film-retake', pageId: 7, confidence: 'candidate',
    context: [
      { page: 11, pageId: 1 }, { page: 12, pageId: 4 },
      { page: 17, pageId: 22, claimed: true },
    ],
  }])
  expect(JSON.stringify(result).toLowerCase()).not.toContain('private')
  expect(auditPages(db, 4, 1).findings).toEqual(result.findings)
})

test('checks the exact card source and position without exposing text or accepting stale hashes', () => {
  db.exec(`
    INSERT INTO nara_card_readings(nara_page_id,position,asset_sha256,fields,membership_number,surname,given_name,transcribed_by)
      VALUES(7,1,'${sha}','{"page_number":13}',1111111,'Private','Example','reader'),
            (7,2,'${sha}','{"page_number":12}',2222222,'Private','Example','reader');
    UPDATE nara_pages SET card_count=2 WHERE id=7;
  `)
  const result = auditPages(db, 4, 1)
  expect(result.findings).toMatchObject([{ rule: 'card-source', severity: 'critical', positions: [2] }])
  expect(JSON.stringify(result)).not.toContain('Private')
  db.exec("UPDATE nara_card_readings SET fields='not json' WHERE position=2")
  expect(auditPages(db, 4, 1).findings[0]?.positions).toEqual([2])
  db.exec("UPDATE nara_assets SET sha256='broken'")
  expect(auditPages(db, 4, 1).findings.map(item => item.rule)).toEqual(['source', 'card-source'])
})

test('verifies TIFF scan identity without requiring a PDF and distinguishes an empty recognition attempt', () => {
  db.exec(`
    INSERT INTO nara_tiff_scans(id,nara_roll_id,page_number,sha256,verified_at,object_id,source_url,manifest_sha256,catalog_bytes,bucket,storage_key,bytes)
      VALUES (1,1,13,'${sha}','2020-01-01','123','source','${sha}',1,'test','test.tif',1);
    INSERT INTO nara_tiff_extractions(nara_page_id,nara_tiff_scan_id,source_sha256,status,engine_version)
      VALUES(7,1,'${sha}','extracted','test');
    UPDATE nara_pages SET nara_asset_id=NULL, raw_text='  ' WHERE id=7;
  `)
  expect(auditPages(db, 4, 1).findings).toMatchObject([{ rule: 'ok-without-ocr', scanId: 1, sha256: sha }])
  db.exec("UPDATE nara_tiff_extractions SET expires_at='2000-01-01'")
  expect(auditPages(db, 4, 1).findings[0]?.claimed).toBe(true)
  db.exec("UPDATE nara_tiff_extractions SET expires_at=NULL, status='extracting'")
  expect(auditPages(db, 4, 1).findings[0]?.claimed).toBe(true)
  db.exec("UPDATE nara_tiff_extractions SET status='extracted'")
  db.exec("UPDATE nara_tiff_scans SET page_number=14")
  expect(auditPages(db, 4, 1).findings.map(item => item.rule)).toContain('source')
  db.exec("UPDATE nara_tiff_scans SET page_number=13; UPDATE nara_tiff_extractions SET source_sha256='changed'")
  expect(auditPages(db, 4, 1).findings.map(item => item.rule)).toContain('source')
})

test('requires primary card support on the indexed page and accounts for reservations', () => {
  db.exec(`
    INSERT INTO nsdap_members(id,nara_page_id,membership_number,surname,given_name)
      VALUES(1,7,1111111,'Private','Example');
    INSERT INTO nara_card_readings(nara_page_id,position,asset_sha256,fields,membership_number,surname,given_name,transcribed_by)
      VALUES(7,2,'${sha}','{"page_number":13,"corroborates_position":1}',1111111,'Private','Example','reader');
    INSERT INTO htr_samples(nara_page_id,field,crop_key,claim_expires_at) VALUES(7,'name','sample','unknown');
  `)
  const findings = () => auditPages(db, 4, 1).findings
  expect(findings()).toMatchObject([{ rule: 'member-source', claimed: true, severity: 'critical' }])
  expect(JSON.stringify(findings())).not.toContain('Private')
  db.exec(`UPDATE nara_card_readings SET fields='{"page_number":13}'`)
  expect(findings()).toEqual([])
  db.exec("UPDATE nsdap_members SET given_name='Different'")
  expect(findings().map(item => item.rule)).toContain('member-source')
})

test('flags short high-confidence output for inspection without equating confidence with accuracy', () => {
  db.exec("UPDATE nara_pages SET raw_text=' K ', ocr_confidence=97 WHERE id=7")
  expect(auditPages(db, 4, 1).findings).toMatchObject([{ rule: 'short-high-confidence', confidence: 'candidate' }])
  db.exec("UPDATE nara_pages SET raw_text='          ' WHERE id=7")
  expect(auditPages(db, 4, 1).findings.map(item => item.rule)).toEqual(['ok-without-ocr'])
})

test('retake context inherits source reservations while individual claims stay on their own page', () => {
  db.exec(`
    UPDATE nara_pages SET raw_text='Wiederholung der vorhergehenden Filmaufnahme', ocr_driver='test' WHERE id=1;
    INSERT INTO htr_samples(nara_page_id,field,crop_key,claimed_by_name) VALUES(1,'name','x','private');
  `)
  const check = () => auditPages(db, 0, 1).findings[0]
  expect(check()).toMatchObject({ claimed: true, context: [{ claimed: false }, { claimed: false }] })
  db.exec("DELETE FROM htr_samples; UPDATE nara_assets SET extract_expires_at='2000-01-01'")
  const reserved = { claimed: true, context: [{ claimed: true }, { claimed: true }] }
  expect(check()).toMatchObject(reserved)
  db.exec("UPDATE nara_assets SET extract_expires_at=NULL, extract_status='extracting'")
  expect(check()).toMatchObject(reserved)
  db.exec("UPDATE nara_assets SET extract_status='extracted'; UPDATE nara_rolls SET harvest_expires_at='unknown'")
  expect(check()).toMatchObject(reserved)
  db.exec("UPDATE nara_rolls SET harvest_expires_at=NULL, harvest_status='downloading'")
  expect(check()).toMatchObject(reserved)
})

test('flags a staged number that stops inside a longer stamp without disclosing either reading', () => {
  const candidates = JSON.stringify([{ membership_number: '12345', surname: 'Private' }, { membership_number: 1001234 }])
  db.query('UPDATE nara_pages SET card_candidates=?, raw_text=? WHERE id=7')
    .run(candidates, 'Mitglieds-Nr. 1. 2. 3. 4. 5. 67 Eingetr. 1.5.1937\nNr. 1 0 0 1 2 3 4 5')
  db.exec('PRAGMA query_only=ON')
  const report = auditPages(db, 4, 1)
  expect(report.findings).toMatchObject([{ pageId: 7, rule: 'candidate-number-prefix', severity: 'review' }])
  expect(JSON.stringify(report)).not.toMatch(/Private|12345|1001234|Mitglieds/)
})

test('checks digit boundaries and skips reserved frames and unusable proposals', () => {
  const check = (text: string, json = '[{"membership_number":"12345"}]') => {
    db.query('UPDATE nara_pages SET card_candidates=?, raw_text=? WHERE id=7').run(json, text)
    return auditPages(db, 4, 1).findings.map(f => f.rule)
  }
  const cue = ['candidate-number-prefix']
  expect(check('Nr. 1   2   3   4   5', '[{"membership_number":"1234"}]')).toEqual(cue)
  expect(check('Mitgl.-Nr. 1  2  3  4  5  67')).toEqual(cue)
  expect(check('Name: Test\n Nr. 1 0 0 1 2 3 4 5', '[{"membership_number":1001234}]')).toEqual(cue)
  for (const text of [
    'Mitgl.-Nr. 12345 Eingetr. 1.5.37', 'Mitgl.-Nr. 12345\n67',
    'Nr. 123456789', 'Nr. 12345678٢', 'Nr. 1234567x', 'Nr. 9123456',
    'Film-Nr. 1234567', 'Wohnung Nr. 1234567', 'Nr. 12345 1.5.37',
  ])
    expect(check(text)).toEqual([])
  for (const json of ['[', '{}', '[null]', '[{"membership_number":"12345?"}]', '[{"membership_number":"1234567"}]'])
    expect(check('Nr. 1234567', json)).toEqual([])
  db.exec("INSERT INTO htr_samples(nara_page_id, field, crop_key, claimed_by_name) VALUES(7,'name','x','private')")
  expect(check('Nr. 1234567')).toEqual([])
})
