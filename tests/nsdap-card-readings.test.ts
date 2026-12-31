import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareCardNames } from '../app/Lib/nsdap-card-names'
import { indexLocatedCard, stageCandidates } from '../app/Lib/nsdap-card-index'
import { cardReviewQueue, originalFrames, originalFrameSelection } from '../app/Lib/nsdap-card-queue'
import { importCardReadings, loadCardReadings } from '../app/Lib/nsdap-card-readings'
import { stampPlan } from '../app/Lib/nsdap-card-stamp-plan'
import { normalizeNsdapRecord } from '../app/Lib/nsdap-normalize'
import { hasReferenceSlipHints } from '../app/Lib/nsdap-reference-slips'
import { sampleDirectory, samplePlan } from '../app/Lib/nsdap-sample-plan'
import { memberProvenance, toSearchDocument } from '../app/Lib/nsdap-search'

let db: Database
const first = {
  nara_page_id: 8, page_number: 73, position: 1, asset_sha256: 'a'.repeat(64),
  membership_number: 1234567, surname: 'Beispiel', given_name: 'Anna',
  transcribed_by: 'htr:auto:visual-audit', fields: { birth_date: '3.2.09' },
  replaces: { id: 20, membership_number: 7654321, surname: 'Beispiel', given_name: 'Anne' },
}
const second = {
  ...first, position: 2, membership_number: 7654321,
  fields: { birth_date: '4.5.11' }, replaces: undefined,
}

beforeEach(() => {
  db = new Database(':memory:')
  const dir = join(import.meta.dir, '..', 'database', 'migrations')
  for (const filename of readdirSync(dir).filter(name => name.endsWith('.sql')).sort())
    db.exec(readFileSync(join(dir, filename), 'utf8'))
  db.run("INSERT INTO nara_assets(id,storage_key,sha256) VALUES(1,'test.pdf',?)", [first.asset_sha256])
  db.exec(`
    INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(8,1,73);
    INSERT INTO nsdap_members(id,nara_page_id,membership_number,surname,given_name,profession,review_status)
      VALUES(20,8,7654321,'Beispiel','Anne','Wrong','unreviewed');
  `)
})

afterEach(() => db.close())

test('original frames follow PDF order even without OCR, strips or registered pages', () => {
  db.exec(`
    UPDATE nara_assets SET page_count=75;
    INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(2,1,75);
  `)
  const before = db.query('SELECT total_changes()').get()
  const frames = originalFrames(db, 1, 73, 10)
  expect(frames).toEqual([8, null, 2].map((id, i) => ({
    nara_page_id: id, page_number: 73 + i, asset_sha256: first.asset_sha256,
  })))
  expect(originalFrames(db, 1, 73, 1)).toEqual(frames.slice(0, 1))
  expect(originalFrames(db, 1, 76, 1)).toEqual([])
  for (const value of [0, -1, 1.2, Number.NaN, Infinity]) {
    expect(() => originalFrames(db, 1, value, 5)).toThrow()
    expect(() => originalFrames(db, 1, 73, value)).toThrow()
  }
  expect(() => originalFrames(db, 2, 73, 5)).toThrow()
  expect(db.query('SELECT total_changes()').get()).toEqual(before)
  db.run("UPDATE nara_assets SET sha256='invalid'")
  expect(() => originalFrames(db, 1, 73, 5)).toThrow()
})

test('blind missing readings cover each unclaimed page and only absent physical positions', () => {
  db.exec(`
    UPDATE nara_assets SET page_count=82;
    INSERT INTO nara_assets(id,storage_key,sha256,page_count) SELECT 2,'other.pdf',sha256,82 FROM nara_assets WHERE id=1;
    INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES
      (19,1,74),(30,1,76),(4,1,78),(6,2,77),(31,1,79),(32,1,80),(33,1,81),(34,1,82),(35,1,83);
  `)
  importCardReadings(db, [first])
  db.exec(`
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription) VALUES
      (8,'name','a','done',1,'Located'),(8,'name','b','done',2,'Hidden'),
      (19,'name','c','done',2,'Lower'),(19,'name','d','done',1,'Upper'),
      (19,'name','e','done',1,'Duplicate'),(30,'name','f','pending',1,NULL),
      (30,'name','g','done',NULL,'Unplaced'),(30,'profession','h','done',2,'Other');
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription)
      SELECT id,'name','strip-' || id,'done',1,'Label' FROM nara_pages WHERE id NOT IN (8,19,30);
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,claimed_by) VALUES (31,'name','claim','pending','reader');
    UPDATE htr_samples SET transcription=' ' WHERE nara_page_id=32;
    UPDATE nara_pages SET cross_reference='{}' WHERE id=33;
    UPDATE nara_pages SET crossed_out_card='{}' WHERE id=34;
  `)
  const before = db.query('SELECT total_changes()').get()
  const mode = { missingReadings: true }
  const select = (start: number, limit: number) => originalFrames(db, 1, start, limit, mode)
  const frames = select(1, 10)
  expect(frames).toEqual([
    { nara_page_id: 8, page_number: 73, asset_sha256: first.asset_sha256, check_positions: [2] },
    { nara_page_id: 19, page_number: 74, asset_sha256: first.asset_sha256, check_positions: [1, 2] },
    { nara_page_id: 4, page_number: 78, asset_sha256: first.asset_sha256, check_positions: [1] },
  ])
  expect(select(74, 1)).toEqual(frames.slice(1, 2))
  expect(select(75, 2)).toEqual(frames.slice(2))
  expect(select(79, 1)).toEqual([])
  for (const opt of [{ single: true }, { recheckNames: true }, { completeNames: true }, { pendingNames: true }, { unlocated: true }, { field: 'name' }])
    expect(() => originalFrames(db, 1, 1, 2, { ...mode, ...opt })).toThrow()
  expect(db.query('SELECT total_changes()').get()).toEqual(before)
  db.run("UPDATE nara_pages SET repeat_of='{}' WHERE id=4")
  expect(select(75, 2)).toEqual([])
})

test('a claim on either half protects the whole frame through import', () => {
  db.exec(`
    UPDATE nara_assets SET page_count=73;
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription) VALUES
      (8,'name','lower','done',2,'Hidden'), (8,'profession','upper','pending',1,NULL);
  `)
  importCardReadings(db, [first])
  const missing = () => originalFrames(db, 1, 73, 1, { missingReadings: true })
  const single = () => originalFrames(db, 1, 73, 1, { single: true })
  for (const lease of ["claimed_by='reader'", "claimed_by_name='Reader'", "claim_expires_at='2099-01-01'"]) {
    expect(missing()).toHaveLength(1)
    expect(single()).toHaveLength(1)
    db.run(`UPDATE htr_samples SET ${lease} WHERE crop_key='upper'`)
    expect(missing()).toEqual([])
    expect(single()).toEqual([])
    for (const dryRun of [true, false])
      expect(() => importCardReadings(db, [second], dryRun)).toThrow(/claim/i)
    db.run('UPDATE htr_samples SET claimed_by=NULL, claimed_by_name=NULL, claim_expires_at=NULL')
  }
  expect(importCardReadings(db, [second])).toBe(1)
})

test('blind missing readings skip a partial stamp without hiding its neighbor', () => {
  db.exec(`
    UPDATE nara_assets SET page_count=74;
    INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(19,1,74);
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription) VALUES
      (8,'name','upper','done',1,'Hidden'),(8,'name','lower','done',2,'Hidden'),
      (19,'name','later','done',1,'Hidden');
  `)
  importCardReadings(db, [fadedStamp()])
  const select = () => originalFrames(db, 1, 1, 1, { missingReadings: true })
  expect(select()).toEqual([{ nara_page_id: 8, page_number: 73, asset_sha256: first.asset_sha256, check_positions: [2] }])
  db.run("UPDATE htr_samples SET status='bad_crop' WHERE crop_key='lower'")
  expect(select()).toEqual([{ nara_page_id: 19, page_number: 74, asset_sha256: first.asset_sha256, check_positions: [1] }])
  db.run('UPDATE nara_pages SET page_number=72 WHERE id=8')
  expect(select).toThrow('Source mismatch')
})

test('blind OCR gap review includes successful empty frames and hides evidence and reservations', () => {
  db.exec(`
    UPDATE nara_assets SET page_count=81;
    INSERT INTO nara_assets(id,storage_key,sha256,page_count) SELECT 2,'other.pdf',sha256,82 FROM nara_assets WHERE id=1;
    UPDATE nara_pages SET status='ok', ocr_driver='zig-ocr', raw_text='Hidden';
    INSERT INTO nara_pages(id,nara_asset_id,page_number,status,ocr_driver,raw_text) VALUES
      (9,1,74,'ok',NULL,NULL),(12,1,75,'needs_review','zig-ocr',' ' || char(9,10,13)),
      (13,1,76,'ok','', 'Hidden'),(14,1,77,'ok',NULL,NULL),
      (16,1,79,'needs_review','zig-ocr','Text'),(15,1,80,'ok','zig-ocr',NULL),
      (17,1,82,'ok',NULL,NULL),(18,2,81,'ok',NULL,NULL);
    INSERT INTO htr_samples(field,crop_key,nara_page_id,status,claimed_by_name) VALUES('name','busy',14,'pending','reader');
  `)
  const before = db.query('SELECT total_changes()').get()
  const select = (start: number, limit: number) => originalFrames(db, 1, start, limit, { missingOcr: true })
  const frames = [[9, 74], [12, 75], [13, 76], [15, 80]].map(([nara_page_id, page_number]) => ({
    nara_page_id, page_number, asset_sha256: first.asset_sha256,
  }))
  expect(select(1, 100)).toEqual(frames)
  expect(select(75, 2)).toEqual(frames.slice(1, 3))
  expect(select(77, 1)).toEqual(frames.slice(3))
  expect(select(81, 10)).toEqual([])
  for (const flag of ['single', 'missingReadings', 'pendingNames', 'completeNames', 'recheckNames'])
    expect(() => originalFrames(db, 1, 1, 1, { missingOcr: true, [flag]: true })).toThrow(/missing-ocr/)
  expect(db.query('SELECT total_changes()').get()).toEqual(before)
})

test('blind single-card review follows the roll and identifies only the opposite position', () => {
  db.exec(`
    UPDATE nara_assets SET page_count=79;
    INSERT INTO nara_assets(id,storage_key,sha256,page_count) SELECT 2,'other.pdf',sha256,80 FROM nara_assets WHERE id=1;
    INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES
      (19,1,74),(30,1,76),(4,1,78),(5,1,80),(6,2,77);
  `)
  importCardReadings(db, [first, ...([[19, 74], [30, 76], [4, 78], [5, 80], [6, 77]] as const).map(([id, page]) => ({
    ...second, nara_page_id: id, page_number: page, membership_number: 1000000 + id,
  }))])
  db.exec(`
    UPDATE nara_pages SET card_count=0;
    INSERT INTO htr_samples(field,crop_key,nara_page_id,status,claimed_by) VALUES('name','other',19,'pending','reader');
  `)
  const before = db.query('SELECT total_changes()').get()
  const select = (start: number, limit: number) => originalFrames(db, 1, start, limit, { single: true })
  const frames = select(1, 50)
  expect(frames).toEqual([
    { nara_page_id: 8, page_number: 73, asset_sha256: first.asset_sha256, check_position: 2 },
    { nara_page_id: 30, page_number: 76, asset_sha256: first.asset_sha256, check_position: 1 },
    { nara_page_id: 4, page_number: 78, asset_sha256: first.asset_sha256, check_position: 1 },
  ])
  expect(select(73, 2)).toEqual(frames.slice(0, 2))
  expect(select(74, 1)).toEqual(frames.slice(1, 2))
  expect(select(79, 1)).toEqual([])
  expect(() => originalFrames(db, 1, 73, 1, { single: true, pendingNames: true })).toThrow(/single/)
  expect(db.query('SELECT total_changes()').get()).toEqual(before)
  importCardReadings(db, [second])
  expect(select(1, 50)).toEqual(frames.slice(1))
  for (const column of ['repeat_of', 'cross_reference', 'crossed_out_card', 'partial_cards']) {
    db.run(`UPDATE nara_pages SET ${column}='{}' WHERE id=30`)
    expect(select(1, 1)).toEqual(frames.slice(2))
    db.run(`UPDATE nara_pages SET ${column}=NULL WHERE id=30`)
  }
})

test('pending name review walks each available PDF page once without opening any strips', () => {
  db.exec(`
    UPDATE nara_assets SET page_count=82;
    INSERT INTO nara_assets(id,storage_key,sha256,page_count) SELECT 2,'other.pdf',sha256,82 FROM nara_assets WHERE id=1;
    INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES
      (20,1,74),(4,1,75),(10,1,76),(12,1,77),(13,1,78),(14,1,81),(15,1,83),(16,2,79);
    INSERT INTO htr_samples(id,nara_page_id,field,status,crop_key) VALUES
      (1,20,'name','pending','claimed'),(2,4,'name','pending','top'),(3,4,'name','pending','bottom'),
      (4,10,'name','pending','deferred'),(5,12,'name','pending','derived'),(6,13,'geborene','pending','other'),
      (7,14,'name','done','complete'),(8,14,'name','pending','open'),(9,15,'name','pending','outside'),
      (10,16,'name','pending','another roll'),(11,8,'name','bad_crop','rejected');
    UPDATE htr_samples SET claimed_by='busy' WHERE id=1;
    UPDATE htr_samples SET deferred_until='2030-01-01' WHERE id=4;
    UPDATE htr_samples SET derived_from_membership=101 WHERE id=5;
    UPDATE htr_samples SET machine_guess='Hidden', field_ocr='Hidden', card_position=id-1 WHERE id IN (2,3);
  `)
  const before = db.query('SELECT total_changes()').get()
  const frames = originalFrames(db, 1, 73, 2, { pendingNames: true })
  expect(frames).toEqual([75, 81].map((page_number, i) => ({
    nara_page_id: i ? 14 : 4, page_number, asset_sha256: first.asset_sha256,
  })))
  expect(originalFrameSelection(db, 1, 73, 2, { pendingNames: true })).toEqual({ frames, pageCount: 82 })
  expect(originalFrames(db, 1, 73, 1, { pendingNames: true })).toEqual(frames.slice(0, 1))
  expect(originalFrames(db, 1, 76, 2, { pendingNames: true })).toEqual(frames.slice(1))
  expect(originalFrames(db, 1, 82, 2, { pendingNames: true })).toEqual([])
  expect(db.query('SELECT total_changes()').get()).toEqual(before)
})

test('blind rechecks paginate completed AI pages without opening strips or including volunteers', () => {
  db.exec(`
    UPDATE nara_assets SET page_count=77;
    INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(11,1,74),(12,1,75),(13,1,76),(14,1,77);
    INSERT INTO htr_samples(id,nara_page_id,field,status,crop_key,card_position) VALUES
      (1,8,'name','done','human',1),(2,11,'name','done','upper',1),(3,11,'name','done','lower',2),
      (4,12,'name','done','busy',NULL),(5,13,'geborene','done','birth',1),(6,14,'name','done','legacy',NULL);
    UPDATE htr_samples SET transcription='Hidden', transcribed_by='htr:auto:zig-ocr', transcribed_at='2026-05-01';
    UPDATE htr_samples SET transcribed_by='volunteer' WHERE id=1;
    UPDATE htr_samples SET claimed_by='busy' WHERE id=4;
    UPDATE htr_samples SET transcribed_by='htr:auto:visual-audit' WHERE id=6;
  `)
  const options = { recheckNames: true }
  const frames = originalFrames(db, 1, 73, 2, options)
  expect(frames).toEqual([74, 77].map((page_number, i) => ({
    nara_page_id: i ? 14 : 11, page_number, asset_sha256: first.asset_sha256,
  })))
  expect(originalFrames(db, 1, 75, 1, options)).toEqual(frames.slice(1))
  expect(originalFrames(db, 1, 73, 1, { ...options, unlocated: true })).toEqual(frames.slice(1))
  expect(originalFrames(db, 1, 73, 1, { ...options, field: 'geborene' })[0]?.page_number).toBe(76)
  expect(() => originalFrames(db, 1, 73, 1, { ...options, single: true })).toThrow(/single/)
  expect(() => originalFrames(db, 1, 73, 1, { ...options, pendingNames: true })).toThrow(/pending-names/)
})

test('pending originals can be restricted to one surname field or unknown card positions', () => {
  db.exec(`
    UPDATE nara_assets SET page_count=77;
    INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(11,1,74),(12,1,75),(13,1,76),(14,1,77);
    INSERT INTO htr_samples(id,nara_page_id,field,status,crop_key,card_position) VALUES
      (1,8,'geborene','pending','upper',1),(2,8,'geborene','pending','lower',2),
      (3,11,'name','pending','name',NULL),(4,12,'verehelichte','pending','married',NULL),
      (5,13,'geborene','pending','claimed',NULL),(6,14,'geborene','pending','unknown',NULL);
    UPDATE htr_samples SET claimed_by='busy' WHERE id=5;
    UPDATE htr_samples SET field_ocr='Hidden', machine_guess='Hidden';
  `)
  const before = db.query('SELECT total_changes()').get()
  const pending = { pendingNames: true, field: 'geborene' }
  const birth = originalFrames(db, 1, 73, 2, pending)
  expect(birth).toEqual([73, 77].map((page_number, i) => ({
    nara_page_id: i ? 14 : 8, page_number, asset_sha256: first.asset_sha256,
  })))
  expect(originalFrames(db, 1, 73, 1, { ...pending, unlocated: true })).toEqual(birth.slice(1))
  expect(originalFrames(db, 1, 73, 1, { ...pending, field: 'verehelichte' })[0]?.page_number).toBe(75)
  expect(originalFrames(db, 1, 73, 1, { pendingNames: true, unlocated: true })[0]?.page_number).toBe(74)
  expect(() => originalFrames(db, 1, 73, 1, { ...pending, field: 'unknown' })).toThrow(/field|geborene/)
  expect(() => originalFrames(db, 1, 73, 1, { field: 'geborene' })).toThrow(/pending-names/)
  expect(() => originalFrames(db, 1, 73, 1, { unlocated: true })).toThrow(/pending-names/)
  expect(db.query('SELECT total_changes()').get()).toEqual(before)
})

test('stamp scans use only training labels and include unregistered target frames', () => {
  db.run("INSERT INTO nara_rolls(id,na_id,collection,roll_label,pdf_url) VALUES(1,123,'MFOK','A1','https://example.org/roll.pdf'),(2,124,'MFOK','A2','https://example.org/next.pdf')")
  db.run('UPDATE nara_assets SET nara_roll_id=1')
  db.run("INSERT INTO nara_assets(id,storage_key,nara_roll_id,sha256,page_count) VALUES(2,'next.pdf',2,?,4)", ['b'.repeat(64)])
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,2,3)')
  importCardReadings(db, [first, second])
  const scan = { scan: '2', start: 2, limit: 5 }
  const before = stampPlan(db, '1', scan)
  expect(stampPlan(db, '1', { ...scan, ocr: true })).toEqual(before)
  expect(before.targets?.map(f => f.nara_page_id)).toEqual([null, 9, null])
  expect(before.frames.map(f => f.id)).toEqual([8])
  expect([...before.byPage.keys()]).toEqual([8])
  expect(() => stampPlan(db, '1', { evaluate: '2' })).toThrow()
  expect(() => stampPlan(db, '1', { ...scan, evaluate: '2' })).toThrow()
  expect(() => stampPlan(db, '1', { ...scan, scan: '1' })).toThrow()
  expect(() => stampPlan(db, '1', { ...scan, scan: '2,1' })).toThrow()
  expect(() => stampPlan(db, '1', { ...scan, start: 0 })).toThrow()
  importCardReadings(db, [{ ...first, replaces: undefined, nara_page_id: 9, page_number: 3, asset_sha256: 'b'.repeat(64), membership_number: 1111111 }])
  db.exec(`
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription) VALUES
      (9,'name','top','done',1,'Private upper'),(9,'name','bottom','done',2,'Private lower');
  `)
  const missing = { ...scan, missingReadings: true, limit: 1 }
  const plan = stampPlan(db, '1', missing)
  expect(plan.targets).toEqual([{ nara_page_id: 9, page_number: 3, asset_sha256: 'b'.repeat(64), check_positions: [2] }])
  expect(plan.frames).toEqual(before.frames)
  expect(plan.byPage).toEqual(before.byPage)
  expect(stampPlan(db, '1', { ...missing, ocr: true })).toEqual(plan)
  expect(() => stampPlan(db, '1', { evaluate: '2', missingReadings: true })).toThrow(/scan/)
  db.run("UPDATE htr_samples SET transcription='Edited' WHERE nara_page_id=9")
  expect(stampPlan(db, '1', missing)).toEqual(plan)
  const evaluation = stampPlan(db, '1', { evaluate: '2' })
  expect(evaluation.byPage.get(9)).toHaveLength(1)
  expect(stampPlan(db, '1', { evaluate: '2', ocr: true })).toEqual(evaluation)
  db.run("UPDATE nara_card_readings SET fields='broken' WHERE nara_page_id=9")
  expect(stampPlan(db, '1', scan)).toEqual(before)
  expect(stampPlan(db, '1', { ...scan, ocr: true })).toEqual(before)
  expect(() => stampPlan(db, '1', { evaluate: '2' })).toThrow()
})

test('citations identify the matching card and never borrow confidence or a neighboring position', () => {
  db.run("INSERT INTO nara_rolls(id,na_id,collection,roll_label,pdf_url) VALUES(1,123,'MFOK','A1','https://example.org/roll.pdf#page=1')")
  db.run('UPDATE nara_assets SET nara_roll_id=1')
  db.run('UPDATE nara_pages SET ocr_confidence=99')
  expect(memberProvenance(20, db)).toMatchObject({ page: 73, position: null })
  importCardReadings(db, [first, second])
  const source = memberProvenance(20, db)
  expect(source).toMatchObject({ page: 73, position: 1, pdfUrl: 'https://example.org/roll.pdf#page=73' })
  expect(source).not.toHaveProperty('confidence')
  expect(memberProvenance(21, db)?.position).toBe(2)
  db.run("UPDATE nsdap_members SET given_name='Correction' WHERE id=20")
  expect(memberProvenance(20, db)?.position).toBeNull()
  db.run('UPDATE nara_pages SET page_number=74')
  expect(memberProvenance(21, db)?.position).toBeNull()
  db.run('UPDATE nara_pages SET page_number=73')
  db.run("UPDATE nara_assets SET sha256='changed'")
  expect(memberProvenance(21, db)?.position).toBeNull()
  expect(memberProvenance(99, db)).toBeNull()
})

test('same-name cards keep separate numbers, dates and provenance without inheriting page OCR', () => {
  importCardReadings(db, [second, first])
  const rows = db.query('SELECT * FROM nsdap_members ORDER BY id').all()
  expect(rows).toHaveLength(2)
  expect(rows[0]).toMatchObject({ id: 20, profession: null, given_name: 'Anna', membership_number: 1234567, birth_date: '1909-02-03', review_status: 'unreviewed', extraction_confidence: null })
  expect(rows[1]).toMatchObject({ membership_number: 7654321, birth_date: '1911-05-04' })
  const cards = loadCardReadings(db)
  expect(cards.byPage.get(8)?.map(row => row.membership_number)).toEqual([1234567, 7654321])
  expect(cards.numbers.has(7654321)).toBe(true)
  expect(cards.byPage.get(8)?.[0]?.source_raw).toContain('"position":1')
  expect(db.query('SELECT card_count FROM nara_pages').get()).toEqual({ card_count: 2 })
  db.run("UPDATE nara_assets SET sha256 = 'changed'")
  expect(() => loadCardReadings(db)).toThrow()
})

test('completed crop comparisons distinguish position, surname, ambiguity and formatting', () => {
  importCardReadings(db, [first, { ...second, given_name: 'Bärbel' }])
  db.exec(`
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription) VALUES
      (8,'name','a','done',1,'Beispiel Anna'),
      (8,'name','b','done',1,'Beispiel Bärbel'),
      (8,'name','c','done',2,'Bärbel, Beispiel'),
      (8,'name','d','done',2,'Beispiel'),
      (8,'name','e','done',NULL,'Beispiel'),
      (8,'name','f','done',NULL,'Beispiel Anna'),
      (8,'name','g','pending',1,NULL),
      (8,'profession','h','done',1,'Other');
  `)
  const report = compareCardNames(db)
  expect(report.total).toBe(6)
  expect(report.positioned).toMatchObject({ exact: 1, formatted: 1, different: 1, surname: 1 })
  expect(report.unpositioned).toMatchObject({ ambiguous: 1, exact: 1 })
  expect(report.details).toBeUndefined()
  const comparison = compareCardNames(db, true)
  expect(comparison.details?.[1]).toMatchObject({
    result: 'different',
    positions: [],
    readings: [{ position: 1, full: 'Beispiel Anna', partial: false }],
    otherPositions: [2],
  })
  expect(comparison.details?.[0]).not.toHaveProperty('otherPositions')
  expect(comparison.details?.[2]).not.toHaveProperty('readings')
  db.run("UPDATE nara_card_readings SET given_name='Anna' WHERE position=2")
  expect(compareCardNames(db).unpositioned.ambiguous).toBe(2)
  db.run('DELETE FROM nara_card_readings WHERE position=1')
  expect(compareCardNames(db, true).details?.[0]).toMatchObject({ card_position: 1, result: 'missing', positions: [], otherPositions: [2] })
})

test('dry runs validate the complete batch and leave the database unchanged', () => {
  importCardReadings(db, [first, second], true)
  expect(db.query('SELECT * FROM nara_card_readings').all()).toEqual([])
  expect(db.query('SELECT given_name FROM nsdap_members').all()).toEqual([{ given_name: 'Anne' }])
})

test('wrong frame, altered source, invalid fields and competing readings abort the batch', () => {
  for (const change of [
    { page_number: 74 }, { asset_sha256: 'b'.repeat(64) }, { position: 1 }, { position: -1 }, { position: 3 },
    { birth_date: '4.5.11' }, { field: { profession: 'Teacher' } }, { struck_number: 123456 },
    { membership_number: 1234567 }, { membership_number: '123x' }, { membership_number: -555 },
    { fields: { surname: 'Override' } }, { fields: { birth_date: '31.2.09' } },
  ]) {
    expect(() => importCardReadings(db, [first, { ...second, ...change }])).toThrow()
    expect(db.query('SELECT * FROM nara_card_readings').all()).toEqual([])
    expect(db.query('SELECT given_name FROM nsdap_members').get()).toEqual({ given_name: 'Anne' })
  }
})

test('refuses to overwrite a changed, reviewed or disputed record or silently orphan it', () => {
  expect(() => importCardReadings(db, [{ ...first, replaces: undefined }])).toThrow()
  expect(() => importCardReadings(db, [{ ...first, replaces: { ...first.replaces, surname: 'Changed' } }])).toThrow()
  db.run("UPDATE nsdap_members SET review_status='confirmed'")
  expect(() => importCardReadings(db, [first])).toThrow()
  db.run("UPDATE nsdap_members SET review_status='unreviewed'")
  db.run("INSERT INTO nsdap_disputes(nsdap_member_id,field,message) VALUES(20,'surname','review')")
  expect(() => importCardReadings(db, [first])).toThrow()
})

test('page-level guesses wait for review and a card import atomically clears them', () => {
  const page = { id: 8, card_count: 1, raw_text: null, card_candidates: null }
  const proposed = normalizeNsdapRecord({ ...first, given_name: 'X' })
  stageCandidates(db, page, [proposed], { dryRun: true, prune: true })
  const query = db.query('SELECT card_candidates FROM nara_pages')
  expect(query.get()).toEqual({ card_candidates: null })
  stageCandidates(db, page, [proposed], { dryRun: false, prune: true })
  expect(query.get()).toEqual({ card_candidates: '[' + proposed.source_raw + ']' })
  expect(db.query('SELECT given_name FROM nsdap_members').all()).toEqual([{ given_name: 'Anne' }])
  importCardReadings(db, [first])
  expect(query.get()).toEqual({ card_candidates: null })
  stageCandidates(db, page, [proposed], { dryRun: false, prune: true })
  expect(query.get()).toEqual({ card_candidates: null })
})

test('reindexing restores missing rows and protects disputed or superseded readings', () => {
  importCardReadings(db, [first])
  const record = loadCardReadings(db).byPage.get(8)![0]!
  expect(indexLocatedCard(db, 8, record, false)).toBe('unchanged')
  db.run('DELETE FROM nsdap_members')
  expect(indexLocatedCard(db, 8, record, false)).toBe('created')
  db.run('UPDATE nsdap_members SET birth_date = NULL')
  expect(indexLocatedCard(db, 8, record, false)).toBe('updated')
  db.run("INSERT INTO nsdap_disputes(nsdap_member_id,field,message) SELECT id,'surname','review' FROM nsdap_members")
  db.run("UPDATE nsdap_members SET given_name = 'X'")
  expect(indexLocatedCard(db, 8, record, false)).toBe('protected')
  db.run('DELETE FROM nsdap_disputes')
  db.run("UPDATE nara_card_readings SET given_name = 'Y'")
  expect(indexLocatedCard(db, 8, record, false)).toBe('protected')
  expect(db.query('SELECT given_name FROM nsdap_members').get()).toEqual({ given_name: 'X' })
})

test('pruning needs an unchanged source with no pending claims, reviews or disputes', () => {
  const page = { id: 8, card_count: 1, raw_text: null, card_candidates: null }
  const opts = { prune: true, dryRun: false }
  db.run('UPDATE nsdap_members SET extraction_confidence = 80')
  db.run("INSERT INTO htr_samples(field,crop_key,nara_page_id,status,claimed_by) VALUES('name','test',8,'pending','busy')")
  expect(stageCandidates(db, page, [], opts)).toBe(0)
  db.run("UPDATE htr_samples SET status='done', claimed_by=NULL")
  expect(stageCandidates(db, page, [], opts)).toBe(0)
  db.run('DELETE FROM htr_samples')
  db.run("INSERT INTO nsdap_disputes(nsdap_member_id,field,message) VALUES(20,'surname','review')")
  expect(stageCandidates(db, page, [], opts)).toBe(0)
  db.run('DELETE FROM nsdap_disputes')
  expect(stageCandidates(db, { ...page, raw_text: 'changed' }, [], opts)).toBe(0)
  expect(stageCandidates(db, page, [], { ...opts, dryRun: true })).toBe(1)
  expect(stageCandidates(db, page, [], opts)).toBe(1)
  expect(db.query('SELECT card_count FROM nara_pages').get()).toEqual({ card_count: 0 })
})

test('a membership number used to label another frame cannot be pruned or reassigned', () => {
  db.run('UPDATE nsdap_members SET extraction_confidence = 80')
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,1,75)')
  db.run(`INSERT INTO htr_samples(field,crop_key,nara_page_id,status,derived_from_membership)
    VALUES('name','derived',9,'done',7654321)`)
  const page = { id: 8, card_count: 1, raw_text: null, card_candidates: null }
  for (const dryRun of [true, false]) {
    expect(stageCandidates(db, page, [], { prune: true, dryRun })).toBe(0)
    expect(() => importCardReadings(db, [first, second], dryRun)).toThrow()
  }
  expect(db.query('SELECT given_name FROM nsdap_members').all()).toEqual([{ given_name: 'Anne' }])
  expect(db.query('SELECT * FROM nara_card_readings').all()).toEqual([])
  db.run('DELETE FROM htr_samples')
  importCardReadings(db, [first, second])
})

test('queue retains a lower-card name after locating the upper card and keeps sources separate', () => {
  db.run("INSERT INTO htr_samples(field,crop_key,nara_page_id,status,card_position,transcription) VALUES('name','lower.png',8,'done',2,'Other')")
  db.run(`UPDATE nara_pages SET card_candidates = '[{"surname":"Raw"}]'`)
  expect(cardReviewQueue(db, 0, 1)[0]).toMatchObject({
    nara_page_id: 8,
    proposals: [{ surname: 'Raw' }],
    names: [{ card_position: 2, transcription: 'Other' }],
    members: [{ id: 20, surname: 'Beispiel', position: null }],
  })
  expect(cardReviewQueue(db, 8, 1)).toEqual([])
  importCardReadings(db, [first])
  expect(cardReviewQueue(db, 0, 1)[0]?.proposals).toEqual([])
  importCardReadings(db, [second])
  expect(cardReviewQueue(db, 0, 1)).toEqual([])
})

test('literal card lines survive reload and revision without entering searchable text', () => {
  const lines = ['Name: Anna  B e i s p i e l ,', 'Nr. 1 234 567', 'Geb. 3.2.09.', 'Randvermerk']
  const reading = { ...first, literal_lines: lines }
  importCardReadings(db, [reading], true)
  expect(loadCardReadings(db).numbers.size).toBe(0)
  importCardReadings(db, [reading, second])
  const [upper, lower] = loadCardReadings(db).physicalByPage.get(8)!
  expect(JSON.parse(upper!.source_raw).literal_lines).toEqual(lines)
  expect(JSON.parse(lower!.source_raw)).not.toHaveProperty('literal_lines')
  const member = db.query('SELECT * FROM nsdap_members WHERE id=20').get() as Record<string, unknown>
  expect(member.source_raw).toBe(upper!.source_raw)
  expect(member).toMatchObject({ surname: first.surname, birth_date: '1909-02-03' })
  expect(JSON.stringify(toSearchDocument(member))).not.toContain('Randvermerk')
  const revision = { ...reading, literal_lines: lines.slice(0, 3), replaces: { id: 20, ...upper } }
  importCardReadings(db, [revision])
  const evidence = db.query<{ fields: string }, []>('SELECT fields FROM nara_card_readings WHERE position=1').get()!
  expect(JSON.parse(evidence.fields).history[0].source_raw).toBe(upper!.source_raw)
  expect(JSON.parse(loadCardReadings(db).byPage.get(8)![0]!.source_raw).literal_lines).toEqual(revision.literal_lines)
})

test('malformed literal evidence cancels the entire import', () => {
  for (const literal_lines of ['text', [], [null], [' '], ['one\ntwo'], ['a\0b'], ['x'.repeat(501)], Array(101).fill('x')]) {
    expect(() => importCardReadings(db, [first, { ...second, literal_lines }])).toThrow(/literal/)
    expect(loadCardReadings(db).numbers.size).toBe(0)
  }
})

test('source edits bind struck and replacement lines to one position without indexing the struck text', () => {
  const reading = {
    ...first,
    literal_lines: ['1.234.567', '6 432 100', 'Altfeld', 'Beispiel', 'Schneider', '2.2.09', '3.2.1909'],
    source_edits: [
      { field: 'membership_number', struck_line: 2, replacement_line: 1 },
      { field: 'surname', struck_line: 3, replacement_line: 4 },
      { field: 'profession', struck_line: 5 },
      { field: 'birth_date', struck_line: 6, replacement_line: 7 },
    ],
  }
  importCardReadings(db, [reading, second], true)
  expect(loadCardReadings(db).numbers.size).toBe(0)
  importCardReadings(db, [reading, second])
  const [upper, lower] = loadCardReadings(db).physicalByPage.get(8)!
  expect(JSON.parse(upper!.source_raw).source_edits).toEqual(reading.source_edits)
  expect(JSON.parse(lower!.source_raw)).not.toHaveProperty('source_edits')
  const member = db.query('SELECT * FROM nsdap_members WHERE id=20').get() as Record<string, unknown>
  expect(member.source_raw).toBe(upper!.source_raw)
  expect(member).toMatchObject({ membership_number: first.membership_number, surname: first.surname, profession: null })
  const indexed = JSON.stringify(toSearchDocument(member))
  for (const text of ['Altfeld', 'Schneider', '6432100', '6 432 100', 'source_edits'])
    expect(indexed).not.toContain(text)
  const revision = { ...reading, fields: { ...reading.fields, residence: 'Bonn' }, replaces: { id: 20, ...upper } }
  expect(() => importCardReadings(db, [{ ...revision, source_edits: undefined, membership_number: 6432100 }])).toThrow()
  importCardReadings(db, [revision])
  const evidence = db.query<{ fields: string }, []>('SELECT fields FROM nara_card_readings WHERE position=1').get()!
  expect(JSON.parse(evidence.fields)).toMatchObject({ source_edits: reading.source_edits, history: [{ source_raw: upper!.source_raw }] })
  db.run("UPDATE nara_card_readings SET fields=json_set(fields, '$.source_edits[0].struck_line', 1) WHERE position=1")
  expect(() => loadCardReadings(db)).toThrow()
})

test('an amendment cannot revive a struck phrase by changing case or spacing', () => {
  const fields = { ...first.fields, profession: 'Tischler' }
  const edit = { field: 'profession', struck_line: 2, replacement_line: 1 }
  const literal_lines = ['Tischler', 'Bäcker Meister']
  importCardReadings(db, [{ ...first, fields, literal_lines, source_edits: [edit] }])
  const prior = () => ({ id: 20, ...loadCardReadings(db).byPage.get(8)![0]! })
  const amended = { ...fields, residence: 'Bonn' }
  importCardReadings(db, [{ ...first, replaces: prior(), fields: amended }])
  const replaces = prior()
  for (const profession of ['BÄCKER MEISTER', 'Bäcker  Meister', 'Bäcker\u00A0Meister', 'Ba\u0308cker Meister']) {
    expect(() => importCardReadings(db, [{ ...first, replaces, fields: { ...amended, profession } }])).toThrow()
    expect(prior()).toEqual(replaces)
    const member = db.query('SELECT * FROM nsdap_members WHERE id=20').get() as Record<string, unknown>
    expect(toSearchDocument(member)).toMatchObject({ profession: 'Tischler', residence: 'Bonn' })
  }
  importCardReadings(db, [{ ...first, replaces, fields: { ...amended, profession: 'Bäcker-Meister' } }])
  expect(prior().profession).toBe('Bäcker-Meister')
  const evidence = db.query<{ fields: string }, []>('SELECT fields FROM nara_card_readings').get()!
  expect(JSON.parse(JSON.parse(evidence.fields).history[0].source_raw).literal_lines).toEqual(literal_lines)
})

test('a distinct spelling on a replacement line still requires exact evidence', () => {
  const reading = {
    ...first, literal_lines: ['VON HOF', 'von Hof'], surname: 'von Hof',
    source_edits: [{ field: 'surname', struck_line: 1, replacement_line: 2 }],
  }
  expect(() => importCardReadings(db, [{ ...reading, surname: 'Von Hof' }])).toThrow()
  importCardReadings(db, [reading])
  const replaces = { id: 20, ...loadCardReadings(db).byPage.get(8)![0]! }
  importCardReadings(db, [{ ...first, surname: 'von Hof', replaces, fields: { residence: 'Bonn' } }])
  expect(loadCardReadings(db).byPage.get(8)![0]!.surname).toBe('von Hof')
})

test('resolving a partial stamp requires evidence for a case-only replacement', () => {
  const edit = { field: 'profession', struck_line: 1 }
  const row = { ...fadedStamp(), literal_lines: ['BÜROGEHILFE'], source_edits: [edit] }
  importCardReadings(db, [row])
  const resolved = {
    ...first, replaces: undefined, resolves: row.number_pattern, fields: { profession: 'Bürogehilfe' },
  }
  expect(() => importCardReadings(db, [resolved])).toThrow('requires review')
  expect(cardReviewQueue(db, 0, 5, 'partial')[0]?.partials?.[0]?.reading).toEqual(row)
  importCardReadings(db, [{
    ...resolved, literal_lines: [...row.literal_lines, 'Bürogehilfe'],
    source_edits: [{ ...edit, replacement_line: 2 }],
  }])
  expect(loadCardReadings(db).byPage.get(8)![0]!.profession).toBe('Bürogehilfe')
})

test('an uppercase expansion cannot restore an earlier struck occupation on amendment', () => {
  const fields = { profession: 'Dreher' }
  const literal_lines = ['Gießer Meister', 'Dreher']
  const source_edits = [{ field: 'profession', struck_line: 1, replacement_line: 2 }]
  importCardReadings(db, [{ ...first, fields, literal_lines, source_edits }])
  const current = () => ({ id: 20, ...loadCardReadings(db).byPage.get(8)![0]! })
  importCardReadings(db, [{ ...first, replaces: current(), fields: { ...fields, residence: 'Bonn' } }])
  const replaces = current()
  for (const profession of ['GIESSER MEISTER', 'GIEẞER  MEISTER', 'giesser meister']) {
    expect(() => importCardReadings(db, [{ ...first, replaces, fields: { profession } }])).toThrow('requires review')
    expect(current()).toEqual(replaces)
  }
  importCardReadings(db, [{ ...first, replaces, fields: { profession: 'Giesser-Meister' } }])
  expect(current().profession).toBe('Giesser-Meister')
})

test('historical case expansions require the replacement line before indexing', () => {
  const row = {
    ...fadedStamp(),
    literal_lines: ['Gießer Meister', 'Schloſſplatz', 'GROSS BERLIN'],
    source_edits: [
      { field: 'profession', struck_line: 1 },
      { field: 'residence', struck_line: 2 },
      { field: 'local_group', struck_line: 3 },
    ],
  }
  importCardReadings(db, [row])
  const resolved = { ...first, replaces: undefined, resolves: row.number_pattern }
  for (const fields of [
    { profession: 'GIESSER  MEISTER' }, { profession: 'GIEẞER MEISTER' },
    { residence: 'SCHLOSSPLATZ' }, { local_group: 'Groß Berlin' }, { local_group: 'GROẞ BERLIN' },
  ])
    expect(() => importCardReadings(db, [{ ...resolved, fields }])).toThrow('requires review')
  const fields = { profession: 'Giesser Meister', residence: 'Schlossplatz', local_group: 'Groß Berlin' }
  const literal_lines = [...row.literal_lines, ...Object.values(fields)]
  const source_edits = row.source_edits.map(edit => ({ ...edit, replacement_line: edit.struck_line + 3 }))
  importCardReadings(db, [{ ...resolved, fields, literal_lines, source_edits }])
  const member = db.query('SELECT * FROM nsdap_members').get() as Record<string, unknown>
  expect(toSearchDocument(member)).toMatchObject(fields)
  expect(JSON.parse(String(member.source_raw)).literal_lines).toEqual(literal_lines)
})

test('a revised address preserves each crossed entry separately from the active lines', () => {
  const literal_lines = ['Elbweg 7', 'Dorfstr. 1', 'Bonn', 'Markt 4', 'Altstadt']
  const source_edits = [
    { field: 'residence', struck_lines: [1, 2], replacement_lines: [3, 4] },
    { field: 'local_group', struck_line: 5 },
  ]
  const fields = { residence: 'Bonn Markt 4' }
  const row = { ...first, fields, literal_lines, source_edits }
  expect(importCardReadings(db, [row], true)).toBe(1)
  expect(loadCardReadings(db).numbers.size).toBe(0)
  importCardReadings(db, [row])
  const current = () => ({ id: 20, ...loadCardReadings(db).byPage.get(8)![0]! })
  const replaces = current()
  expect(JSON.parse(replaces.source_raw)).toMatchObject({ literal_lines, source_edits })
  const hit = toSearchDocument(replaces)
  expect(hit.residence).toBe('Bonn Markt 4')
  for (const struck of ['Elbweg 7', 'Dorfstr. 1', 'Altstadt'])
    expect(JSON.stringify(hit)).not.toContain(struck)
  for (const residence of ['Elbweg 7', 'Dorfstr. 1', 'DORFSTR.  1']) {
    expect(() => importCardReadings(db, [{ ...first, fields: { residence }, replaces }])).toThrow()
    expect(current()).toEqual(replaces)
  }
  importCardReadings(db, [{ ...first, fields: { ...fields, profession: 'Postbeamter' }, replaces }])
  expect(current().residence).toBe('Bonn Markt 4')
})

test('a partial card with several struck addresses keeps each conflict on completion', () => {
  const partial = {
    ...fadedStamp(), literal_lines: ['A.', 'B.', 'C.'],
    source_edits: [{ field: 'residence', struck_lines: [1, 2, 3] }],
  }
  importCardReadings(db, [partial])
  const row = { ...first, resolves: partial.number_pattern, replaces: undefined }
  for (const residence of ['A.', 'b.', 'C.'])
    expect(() => importCardReadings(db, [{ ...row, fields: { residence } }])).toThrow()
  expect(importCardReadings(db, [row])).toBe(1)
})

for (const field of ['residence', 'local_group'] as const) {
  test('a later ' + field + ' cannot recombine earlier crossed lines without fresh evidence', () => {
    const literal_lines = ['Ost', 'Ost Straße', 'Weg 4', 'Stadt', 'Nord']
    const source_edits = [{ field, struck_lines: [1, 2, 3], replacement_lines: [4, 5] }]
    const fields = { [field]: 'Stadt Nord' }
    const current = () => ({ id: 20, ...loadCardReadings(db).byPage.get(8)![0]! })
    importCardReadings(db, [{ ...first, literal_lines, source_edits, fields }])
    importCardReadings(db, [{ ...first, fields: { ...fields, profession: 'Dreher' }, replaces: current() }])
    const replaces = current()
    for (const value of [
      'Ost Straße Weg 4', 'WEG 4  OST STRASSE', 'Ost Weg 4', 'Stadt Ost Straße Nord',
      'Ost Ost Straße Weg 4 Stadt Nord',
    ]) {
      for (const dry of [true, false])
        expect(() => importCardReadings(db, [{ ...first, fields: { [field]: value }, replaces }], dry)).toThrow('requires review')
      expect(current()).toEqual(replaces)
    }
    importCardReadings(db, [{ ...first, fields: { [field]: 'Ost Straße Weg 45' }, replaces }])
    expect(current()[field]).toBe('Ost Straße Weg 45')
    const attested = {
      ...first, fields: { [field]: 'Ost Straße Weg 4' }, replaces: current(),
      literal_lines: ['Stadt Nord', 'Ost Straße Weg 4'], source_edits: [{ field, struck_line: 1, replacement_line: 2 }],
    }
    expect(importCardReadings(db, [attested])).toBe(1)
    expect(current()[field]).toBe('Ost Straße Weg 4')
  })
}

test('pasting both prior address lines cannot resolve a partial card', () => {
  const partial = {
    ...fadedStamp(), literal_lines: ['Nord 8', 'Süd 9'], fields: { residence: 'Süd 9' },
    source_edits: [{ field: 'residence', struck_line: 1, replacement_line: 2 }],
  }
  importCardReadings(db, [partial])
  const row = { ...first, resolves: partial.number_pattern, replaces: undefined }
  for (const residence of ['Nord 8 Süd 9', 'Süd 9 Nord 8'])
    expect(() => importCardReadings(db, [{ ...row, fields: { residence } }])).toThrow('requires review')
  expect(importCardReadings(db, [{ ...row, fields: partial.fields }])).toBe(1)
})

test('multiple source lines must be distinct, unambiguous and confined to the cited field', () => {
  const edit = { field: 'residence', struck_lines: [1, 2], replacement_lines: [3, 4] }
  for (const change of [
    { struck_line: 5 }, { replacement_line: 5 }, { struck_lines: [] }, { replacement_lines: [] },
    { struck_lines: [2] }, { replacement_lines: [5] }, { struck_lines: [1, 1] },
    { struck_lines: [2, 1] }, { struck_lines: [1, 3] }, { struck_lines: [1, 2, 5] }, { replacement_lines: [4, 3] },
    { struck_lines: [0, 1] }, { struck_lines: [1, 6] }, { struck_lines: [1, '2'] },
    { struck_lines: null }, { replacement_lines: '3,4' },
  ]) {
    const row = {
      ...second, literal_lines: ['Weg 2', 'Weg 3', 'Bonn', 'Markt 4', 'Bonn Markt 4'],
      fields: { residence: 'Bonn Markt 4' }, source_edits: [{ ...edit, ...change }],
    }
    expect(() => importCardReadings(db, [first, row])).toThrow()
    expect(loadCardReadings(db).numbers.size).toBe(0)
  }
})

test('a list of lines cannot assemble an identity or reverse the documented address', () => {
  const fields = { residence: 'Bonn Süd' }
  const literal_lines = ['2345678', 'Süd', 'Bonn', '1234', '567']
  for (const edit of [
    { field: 'membership_number', struck_line: 1, replacement_lines: [4, 5] },
    { field: 'residence', struck_line: 1, replacement_lines: [3, 2] },
  ])
    expect(() => importCardReadings(db, [{ ...first, fields, literal_lines, source_edits: [edit] }])).toThrow()
  const source_edits = [{ field: 'residence', struck_line: 1, replacement_lines: [2, 3] }]
  importCardReadings(db, [{ ...first, literal_lines, source_edits, fields: { residence: 'Süd Bonn' } }])
  db.run("UPDATE nara_card_readings SET fields=json_set(fields, '$.source_edits[0].replacement_lines[1]', 2)")
  expect(() => loadCardReadings(db)).toThrow('Invalid source edits')
})

test('invalid, ambiguous or contradictory source edits roll back both positions', () => {
  const edit = { field: 'membership_number', struck_line: 1, replacement_line: 2 }
  for (const source_edits of [
    null, {}, [], [null], [edit, edit], [{ ...edit, struck_line: 0 }], [{ ...edit, struck_line: 1.5 }],
    [{ ...edit, replacement_line: 9 }], [{ ...edit, replacement_line: 1 }], [{ ...edit, unrelated: 'text' }],
    [{ ...edit, field: 'unsupported' }], [{ field: 'surname', struck_line: 1 }],
    [{ ...edit, struck_line: 2, replacement_line: 1 }], [{ ...edit, replacement_line: 3 }],
    [{ field: 'birth_date', struck_line: 4, replacement_line: 5 }],
    [edit, { field: 'profession', struck_line: 2 }],
  ]) {
    const reading = { ...second, literal_lines: ['123456', '7654321', '987654', '4.5.1911', '4.5.11'], source_edits }
    expect(() => importCardReadings(db, [first, reading])).toThrow()
    expect(loadCardReadings(db).numbers.size).toBe(0)
  }
  expect(() => importCardReadings(db, [{ ...first, source_edits: [edit] }])).toThrow()
})

test('a partial stamp cannot resolve to the struck number on its own card', () => {
  const row = {
    ...fadedStamp(), literal_lines: ['1 234 567'],
    source_edits: [{ field: 'membership_number', struck_line: 1 }],
  }
  importCardReadings(db, [row])
  const resolved = { ...first, replaces: undefined, resolves: row.number_pattern }
  expect(() => importCardReadings(db, [resolved])).toThrow()
  expect(cardReviewQueue(db, 0, 5, 'partial')[0]?.partials?.[0]?.reading).toEqual(row)
  importCardReadings(db, [{ ...resolved, membership_number: 1234568 }])
  const evidence = db.query<{ fields: string }, []>('SELECT fields FROM nara_card_readings WHERE position=1').get()!
  expect(JSON.parse(evidence.fields).partial.source_edits).toEqual(row.source_edits)
})

test('a revised machine reading retains the original evidence and rejects stale submissions', () => {
  db.run("UPDATE nsdap_members SET extraction_confidence = 83, source_raw = 'original OCR'")
  importCardReadings(db, [first])
  const prior = loadCardReadings(db).byPage.get(8)![0]!
  const revision = {
    ...first,
    membership_number: 1234569,
    fields: { ...first.fields, application_date: '6.4.37' },
    replaces: { id: 20, membership_number: first.membership_number, surname: first.surname, given_name: first.given_name, source_raw: prior.source_raw },
  }
  expect(() => importCardReadings(db, [{ ...revision, position: 2 }])).toThrow()
  expect(() => importCardReadings(db, [{ ...revision, replaces: { ...revision.replaces, source_raw: '{}' } }])).toThrow()
  importCardReadings(db, [revision], true)
  expect(loadCardReadings(db).numbers.has(first.membership_number)).toBe(true)
  importCardReadings(db, [revision])
  expect(loadCardReadings(db).byPage.get(8)![0]).toMatchObject({ membership_number: 1234569, application_date: '1937-04-06' })
  expect(db.query("SELECT json_extract(fields, '$.history[0].source_raw') AS previous FROM nara_card_readings").get())
    .toEqual({ previous: prior.source_raw })
  const evidence = db.query<{ fields: string }, []>('SELECT fields FROM nara_card_readings').get()!
  expect(JSON.parse(evidence.fields).previous).toMatchObject({
    id: 20, membership_number: 7654321, given_name: 'Anne', profession: 'Wrong',
    source_raw: 'original OCR', extraction_confidence: 83,
  })
  expect(prior.source_raw).not.toContain('original OCR')
  expect(() => importCardReadings(db, [revision])).toThrow()
})

test('revision cannot overwrite a volunteer, dispute or intervening field change', () => {
  importCardReadings(db, [first])
  function revise() {
    const prior = loadCardReadings(db).byPage.get(8)![0]!
    importCardReadings(db, [{ ...first, surname: 'Changed', replaces: { id: 20, ...prior } }])
  }
  db.run("UPDATE nsdap_members SET profession = 'Changed'")
  expect(revise).toThrow()
  db.run('UPDATE nsdap_members SET profession = NULL')
  db.run("INSERT INTO nsdap_disputes(nsdap_member_id,field,message) VALUES(20,'surname','review')")
  expect(revise).toThrow()
  db.run('DELETE FROM nsdap_disputes')
  db.run("UPDATE nara_card_readings SET transcribed_by='volunteer'")
  const prior = loadCardReadings(db).byPage.get(8)![0]!
  db.run('UPDATE nsdap_members SET source_raw = ?', [prior.source_raw])
  expect(revise).toThrow()
})

const slip = {
  kind: 'cross_reference', nara_page_id: 8, page_number: 73, asset_sha256: first.asset_sha256,
  surname: 'Beispiel', given_name: 'Anna', see_under: 'Antrag', transcribed_by: first.transcribed_by,
  fields: { birth_date: '3.2.09', birth_place: 'Berlin' },
}

const slipPair = {
  kind: 'reference_pair', nara_page_id: 8, page_number: 73, asset_sha256: first.asset_sha256,
  transcribed_by: first.transcribed_by,
  slips: [
    { position: 1, surname: 'Beispiel', given_name: 'Anna', see_under: 'A', fields: { birth_date: '3.2.09' } },
    { position: 2, surname: 'Beispiel', given_name: 'Anne', see_under: 'K', fields: { birth_place: 'Berlin' } },
  ],
}

test('reference slips preserve literal text separately for each position', () => {
  db.run('DELETE FROM nsdap_members')
  const lines = ['First name: Anna', 'Date of birth: 24/7/82', 'See under: A']
  const entry = { ...slip, fields: { birth_date: '24/7/82' }, literal_lines: lines }
  expect(importCardReadings(db, [entry], true)).toBe(1)
  for (const invalid of [null, 'text', [], ['a\nb'], ['\0'], [' '.repeat(5)], ['a'.repeat(501)], Array.from({ length: 101 }, () => 'a')]) {
    expect(() => importCardReadings(db, [{ ...slip, literal_lines: invalid }], true)).toThrow()
    const pair = { ...slipPair, slips: [slipPair.slips[0], { ...slipPair.slips[1], literal_lines: invalid }] }
    expect(() => importCardReadings(db, [pair], true)).toThrow()
  }
  const pair = {
    ...slipPair,
    slips: [{ ...slipPair.slips[0], fields: entry.fields, literal_lines: lines }, { ...slipPair.slips[1], literal_lines: ['See under: K'] }],
  }
  expect(importCardReadings(db, [pair])).toBe(1)
  expect(cardReviewQueue(db, 0, 1, 'references')[0]?.reference).toEqual(pair)
  expect(db.query('SELECT * FROM nsdap_members').all()).toEqual([])
})

test('a surname index reference preserves spelling variants without creating a person', () => {
  const index = {
    kind: 'surname_reference', nara_page_id: 8, page_number: 73, asset_sha256: first.asset_sha256,
    transcribed_by: first.transcribed_by, surname: 'Meier/Meyer', see_under: 'Phon. unter Meier',
  }
  expect(() => importCardReadings(db, [index])).toThrow()
  db.run('DELETE FROM nsdap_members')
  for (const edit of [
    { surname: '' }, { see_under: '' }, { transcribed_by: '' }, { asset_sha256: 'b'.repeat(64) },
    { page_number: 74 }, { kind: 'cross_reference' }, { given_name: 'Anna' }, { given_name: null },
    { fields: { birth_place: 'Berlin' } }, { position: 1 }, { membership_number: 1234 },
  ])
    expect(() => importCardReadings(db, [{ ...index, ...edit }], true)).toThrow()
  expect(importCardReadings(db, [index], true)).toBe(1)
  expect(cardReviewQueue(db, 0, 1, 'references')).toEqual([])
  expect(importCardReadings(db, [index])).toBe(1)
  expect(cardReviewQueue(db, 0, 1, 'references')[0]?.reference).toEqual(index)
  expect(samplePlan(db, 1, 'name', false).accepts(73)).toBe(false)
  expect(db.query('SELECT * FROM nsdap_members').all()).toEqual([])
  expect(loadCardReadings(db).numbers.size).toBe(0)
  db.run("UPDATE nara_pages SET cross_reference=json_set(cross_reference, '$.given_name', 'Anna')")
  expect(() => cardReviewQueue(db, 0, 1, 'references')).toThrow()
})

test('two reference slips preserve separate names and destinations on one frame', () => {
  db.run('DELETE FROM nsdap_members')
  db.run("INSERT INTO htr_samples(field,crop_key,nara_page_id,status,card_position) VALUES('name','crop.png',8,'bad_crop',2)")
  expect(importCardReadings(db, [slipPair], true)).toBe(1)
  expect(cardReviewQueue(db, 0, 1, 'references')).toEqual([])
  expect(importCardReadings(db, [slipPair])).toBe(1)
  expect(cardReviewQueue(db, 0, 1, 'references')[0]?.reference).toEqual(slipPair)
  expect(samplePlan(db, 1, 'name', false).accepts(73)).toBe(false)
  expect(loadCardReadings(db).numbers.size).toBe(0)
  expect(db.query('SELECT * FROM nsdap_members').all()).toEqual([])
  expect(() => importCardReadings(db, [slip])).toThrow()
  db.run("UPDATE nara_pages SET cross_reference=json_remove(cross_reference, '$.slips[1]')")
  expect(() => cardReviewQueue(db, 0, 1, 'references')).toThrow()
})

test('both reference positions must validate together against one source without a claim or member', () => {
  expect(() => importCardReadings(db, [slipPair])).toThrow()
  db.run('DELETE FROM nsdap_members')
  const [upper, lower] = slipPair.slips
  for (const edit of [
    { slips: [upper] }, { slips: [lower, upper] }, { slips: [upper, lower, lower] },
    { page_number: 72 }, { position: 1 }, { asset_sha256: '0'.repeat(64) }, { membership_number: 34567 },
    ...[{ position: 1 }, { surname: '' }, { see_under: '' }, { given_name: '' }, { membership_number: 789 },
      { page_number: 76 }, { fields: { birth_date: '31.2.01' } }, { fields: { profession: 'wrong' } }]
      .map(row => ({ slips: [upper, { ...lower, ...row }] })),
  ])
    expect(() => importCardReadings(db, [{ ...slipPair, ...edit }])).toThrow()
  db.run("INSERT INTO htr_samples(field,crop_key,nara_page_id,status,claimed_by) VALUES('name','crop.png',8,'pending','reader')")
  expect(() => importCardReadings(db, [slipPair])).toThrow()
  expect(db.query('SELECT cross_reference FROM nara_pages').get()).toEqual({ cross_reference: null })
})

test('paired English headings surface unconfirmed slips for whole-frame review', () => {
  db.run('DELETE FROM nsdap_members')
  db.exec(`
    UPDATE nara_pages SET raw_text='Date of birth: 3.2.09 Place of birtht. Berlin';
    INSERT INTO nara_pages(id,nara_asset_id,page_number,raw_text) VALUES
      (9,1,74,'First names: Anne ... See under: Antrag'),
      (10,1,75,'Date of birth. 1.1.02 SEE UNDER: K'),
      (11,1,76,'Name: Name First name: Test'),
      (12,1,77,'See under: L'),
      (13,1,78,'Date of birth: 12.1.05');
  `)
  expect(cardReviewQueue(db, 0, 10, 'slips').map(r => r.nara_page_id)).toEqual([8, 9, 10])
  expect(cardReviewQueue(db, 8, 1, 'slips')).toMatchObject([{ nara_page_id: 9, page_number: 74, asset_sha256: first.asset_sha256 }])
  expect(cardReviewQueue(db, 0, 10, 'references')).toEqual([])
  expect(cardReviewQueue(db, 0, 10)).toEqual([])
  importCardReadings(db, [slip])
  expect(cardReviewQueue(db, 0, 10, 'slips').map(r => r.nara_page_id)).toEqual([9, 10])
  expect(cardReviewQueue(db, 0, 10, 'references')[0]?.reference).toEqual(slip)
})

test('a slip discovered after rendering cannot publish a split name or replace a rejected strip', () => {
  db.run('DELETE FROM nsdap_members')
  const plan = samplePlan(db, 1, 'name', false)
  const repair = samplePlan(db, 1, 'name', false, true)
  expect(plan.accepts(73)).toBe(true)
  db.run("UPDATE nara_pages SET raw_text='Name:. First namet, Date of birtht. Place of birthi.'")
  expect(plan.publish({ page: 73, position: 1, staged: 'unused', directory: 'unused' })).toBe(false)
  expect(samplePlan(db, 1, 'geborene', false).accepts(73)).toBe(false)
  db.run("INSERT INTO htr_samples(nara_page_id,crop_key,field,status) VALUES(8,'crops/1-p73-name.png','name','bad_crop')")
  expect(repair.accepts(73)).toBe(false)
  db.run("UPDATE nara_pages SET raw_text='Name: Anna Date of birth: 12.1.05'")
  expect(repair.accepts(73)).toBe(true)
})

test('live OCR and saved text use the same reference slip hints', () => {
  db.run('DELETE FROM nsdap_members')
  for (const [text, expected] of [
    ['Name:. First namet, Date of birtht. Place of birthi.', true],
    ['First name: Anna See under: L', true],
    ['First namer ... Date of birthr ... Plano or barthr', true],
    ['FIRST NAME ... Place of birtht ...', true],
    ['77L DOCUMENT CENTER\nAPO 742 US-ARMY', true],
    ['2APO 7A2 US-ARIY', true],
    ['61F180200° APO Yh2 US-ARY.', true],
    ['APO 742 US-ARYAN', false],
    ['APO 712 US-ARMY', false],
    ['APO 742', false],
    ['DOCUMENT CENTER US-ARMY', false],
    ['Date of birth: 12.1.05', false],
    ['Place of birth: Berlin', false],
    ['SEE UNDER: Date of Birth', true],
    ['Name:, TiPSt name:, Date of bivthie Plane of binthi. See under!,', true],
    ['See under: K Date of admission', false],
    ['Name: Date of bivthie', false],
    ['Hinweis. Vorname: Anna Geb.Ort Berlin Siehe unter: L', true],
    ['HINWEIS. Name: Meier Siche unter: K', true],
    ['Hinweis. Name: Meier Geb.Datum', false],
    ['Siehe unter: L', false],
    ['Name: Anna First Name', false],
    ['Vor- und Zuname Geburtsort', false],
  ] as const) {
    db.run('UPDATE nara_pages SET raw_text=?', [text])
    expect(hasReferenceSlipHints(text)).toBe(expected)
    expect(samplePlan(db, 1, 'name', false).accepts(73)).toBe(!expected)
    expect(cardReviewQueue(db, 0, 1, 'slips').length).toBe(Number(expected))
  }
})

test('paired headings cannot displace a located reading or an existing member', () => {
  db.run("UPDATE nara_pages SET raw_text='Date of birth: See under: L'")
  expect(cardReviewQueue(db, 0, 10, 'slips')).toEqual([])
  importCardReadings(db, [first])
  expect(cardReviewQueue(db, 0, 10, 'slips')).toEqual([])
})

test('a reference slip preserves its own evidence and never supplies a member or OCR candidate', () => {
  db.run('DELETE FROM nsdap_members')
  db.run("INSERT INTO htr_samples(field,crop_key,nara_page_id,status,transcription) VALUES('name','crop.png',8,'done','Anna')")
  db.run("UPDATE nara_pages SET card_candidates = '[]'")
  expect(importCardReadings(db, [slip], true)).toBe(1)
  expect(cardReviewQueue(db, 0, 5)).toHaveLength(1)
  importCardReadings(db, [slip])
  expect(cardReviewQueue(db, 0, 5)).toEqual([])
  expect(cardReviewQueue(db, 0, 5, 'references')[0]).toMatchObject({ reference: slip, names: [{ transcription: 'Anna' }] })
  const page = { id: 8, card_count: 0, raw_text: null, card_candidates: null }
  stageCandidates(db, page, [normalizeNsdapRecord(second)], { prune: true, dryRun: false })
  expect(db.query('SELECT card_count, card_candidates FROM nara_pages').get()).toEqual({ card_count: 0, card_candidates: null })
  expect(db.query('SELECT * FROM nsdap_members').all()).toEqual([])
  expect(loadCardReadings(db).numbers.size).toBe(0)
  expect(() => importCardReadings(db, [second])).toThrow()
  expect(() => importCardReadings(db, [slip])).toThrow()
  db.run('UPDATE nara_pages SET page_number = 74')
  expect(() => cardReviewQueue(db, 0, 5, 'references')).toThrow('Source mismatch')
})

test('an unnumbered reference requires a matching source and cannot conceal a member or a second card', () => {
  expect(() => importCardReadings(db, [slip])).toThrow()
  db.run('DELETE FROM nsdap_members')
  for (const invalid of [
    { page_number: 1 }, { asset_sha256: 'f'.repeat(64) }, { see_under: ' ' }, { membership_number: 123456 },
    { fields: { birth_date: '31.2.03' } }, { fields: { profession: 'wrong' } }, { transcribed_by: '' },
  ])
    expect(() => importCardReadings(db, [{ ...slip, ...invalid }])).toThrow()
  expect(() => importCardReadings(db, [second, slip])).toThrow()
  expect(() => importCardReadings(db, [slip, second])).toThrow()
  expect(db.query('SELECT cross_reference FROM nara_pages').get()).toEqual({ cross_reference: null })
  expect(db.query('SELECT * FROM nsdap_members').all()).toEqual([])
  db.run("INSERT INTO htr_samples(field,crop_key,nara_page_id,status,card_position) VALUES('name','lower.png',8,'done',2)")
  expect(() => importCardReadings(db, [slip])).toThrow()
  db.run("UPDATE htr_samples SET card_position = 1, claimed_by = 'reviewer'")
  expect(() => importCardReadings(db, [slip])).toThrow()
})

test('a frame with a single reading remains discoverable even with no positioned crops', () => {
  expect(cardReviewQueue(db, 0, 5, 'single')).toEqual([])
  importCardReadings(db, [first])
  db.run('UPDATE nara_pages SET card_count=0')
  expect(cardReviewQueue(db, 0, 5, 'single')).toMatchObject([
    { nara_page_id: 8, members: [{ id: 20, position: 1 }] },
  ])
  expect(cardReviewQueue(db, 8, 5, 'single')).toEqual([])
  importCardReadings(db, [second])
  expect(cardReviewQueue(db, 0, 5, 'single')).toEqual([])
})

test('neighbor review requires a completed name on the other physical card, even for identical names', () => {
  db.exec(`
    INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,1,74);
    INSERT INTO htr_samples(field,crop_key,nara_page_id,status,card_position,transcription) VALUES
      ('name','upper',8,'done',1,'Beispiel Anna'), ('name','legacy',8,'done',NULL,'Other'),
      ('name','lower',8,'pending',2,NULL), ('profession','job',8,'done',2,'Teacher'),
      ('name','other',9,'done',1,'Beispiel Anna');
  `)
  importCardReadings(db, [first])
  const queue = (after = 0) => cardReviewQueue(db, after, 1, 'neighbors')
  expect(queue()).toEqual([])
  importCardReadings(db, [{ ...second, nara_page_id: 9, page_number: 74 }])
  expect(queue()).toMatchObject([{ nara_page_id: 9, members: [{ position: 2 }] }])
  db.run("UPDATE htr_samples SET status='done', transcription='   ' WHERE crop_key='lower'")
  expect(queue()).toMatchObject([{ nara_page_id: 9 }])
  db.run("UPDATE htr_samples SET transcription='Beispiel Anna', derived_from_membership=1234567 WHERE crop_key='lower'")
  expect(queue()).toMatchObject([{ nara_page_id: 9 }])
  db.run("UPDATE htr_samples SET derived_from_membership=NULL WHERE crop_key='lower'")
  expect(queue()).toMatchObject([{ nara_page_id: 8, members: [{ position: 1 }] }])
  expect(queue(8)).toMatchObject([{ nara_page_id: 9 }])
  expect(queue(9)).toEqual([])
  importCardReadings(db, [{ ...second, membership_number: 1234568 }])
  expect(queue()).toMatchObject([{ nara_page_id: 9 }])
})

test('neighbor review leaves already located partial stamps in the partial queue', () => {
  importCardReadings(db, [second, fadedStamp()])
  db.run("INSERT INTO htr_samples(field,crop_key,nara_page_id,status,card_position,transcription) VALUES('name','upper',8,'done',1,'Beispiel Anna')")
  expect(cardReviewQueue(db, 0, 1, 'neighbors')).toEqual([])
  expect(cardReviewQueue(db, 0, 1, 'partial')).toHaveLength(1)
})

test('sampling skips references and completed positions, keeping an unread neighbor eligible', () => {
  db.run(`UPDATE nara_pages SET extracted_at=CURRENT_TIMESTAMP, raw_text='Name: Example Test Nr. 1234567', card_count=1`)
  expect(samplePlan(db, 1, 'name', true).accepts(73)).toBe(false)
  importCardReadings(db, [first])
  const partial = samplePlan(db, 1, 'name', true)
  expect(partial.accepts(73)).toBe(true)
  expect(partial.accepts(73, null)).toBe(false)
  expect(partial.accepts(73, 1)).toBe(false)
  expect(partial.accepts(73, 2)).toBe(true)
  expect(partial.accepts(74)).toBe(false)
  expect(samplePlan(db, 1, 'profession', false).accepts(73)).toBe(false)
  importCardReadings(db, [second])
  expect(samplePlan(db, 1, 'name', false).accepts(73)).toBe(false)
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,1,74)')
  importCardReadings(db, [{ ...slip, nara_page_id: 9, page_number: 74 }])
  expect(samplePlan(db, 1, 'name', false).accepts(74)).toBe(false)
  expect(samplePlan(db, 1, 'name', false).accepts(75)).toBe(true)
})

const repeat = {
  kind: 'repeat', nara_page_id: 9, page_number: 75, asset_sha256: first.asset_sha256,
  original_page_id: 8, original_page_number: 73, transcribed_by: first.transcribed_by,
  cards: [first, second].map(({ position, membership_number, surname, given_name, fields }) =>
    ({ position, membership_number, surname, given_name, birth_date: fields.birth_date })),
}

test('a second exposure preserves both frames without duplicating people or reopening proposals', () => {
  db.run("INSERT INTO nara_pages(id,nara_asset_id,page_number,card_candidates) VALUES(9,1,75,'[]')")
  db.run("INSERT INTO htr_samples(nara_page_id,field,status,crop_key) VALUES(9,'name','done','other.png')")
  importCardReadings(db, [first])
  expect(() => importCardReadings(db, [repeat])).toThrow()
  importCardReadings(db, [repeat, second], true)
  expect(cardReviewQueue(db, 0, 10)).toHaveLength(1)
  importCardReadings(db, [repeat, second])
  expect(db.query('SELECT * FROM nsdap_members').all()).toHaveLength(2)
  expect(loadCardReadings(db).byPage.size).toBe(1)
  expect(cardReviewQueue(db, 0, 10)).toHaveLength(0)
  expect(cardReviewQueue(db, 0, 10, 'repeats')).toMatchObject([{ repeat, matches: true }])
  expect(compareCardNames(db).unpositioned.repeat).toBe(1)
  expect(samplePlan(db, 1, 'name', false).accepts(75)).toBe(false)
  const page = { id: 9, card_count: 2, raw_text: null, card_candidates: null }
  stageCandidates(db, page, [normalizeNsdapRecord(first)], { prune: true, dryRun: false })
  expect(db.query('SELECT card_count, card_candidates FROM nara_pages WHERE id=9').get()).toEqual({ card_count: 2, card_candidates: null })
  expect(() => importCardReadings(db, [repeat])).toThrow()
  expect(() => importCardReadings(db, [{ ...slip, nara_page_id: 9, page_number: 75 }])).toThrow()
  expect(() => importCardReadings(db, [{ ...second, nara_page_id: 9, page_number: 75, membership_number: 555 }])).toThrow()
  db.run("UPDATE nara_card_readings SET surname='Amended' WHERE position=2")
  expect(cardReviewQueue(db, 0, 10, 'repeats')).toMatchObject([{ matches: false }])
})

function splitExposure() {
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,1,75),(10,1,77)')
  importCardReadings(db, [first, { ...second, nara_page_id: 10, page_number: 77, position: 1 }])
  const [upper, lower] = repeat.cards
  return {
    kind: repeat.kind, nara_page_id: 9, page_number: 75, asset_sha256: repeat.asset_sha256,
    transcribed_by: repeat.transcribed_by,
    cards: [
      { ...upper!, original_page_id: 8, original_page_number: 73 },
      { ...lower!, original_page_id: 10, original_page_number: 77 },
    ],
  }
}

test('a pair rephotographed separately keeps both source pages and one index record per card', () => {
  const pair = splitExposure()
  expect(importCardReadings(db, [pair], true)).toBe(1)
  expect(cardReviewQueue(db, 0, 5, 'repeats')).toEqual([])
  importCardReadings(db, [pair])
  expect(cardReviewQueue(db, 0, 5, 'repeats')).toMatchObject([{ repeat: pair, matches: true }])
  expect(db.query('SELECT card_count FROM nara_pages WHERE id=9').get()).toEqual({ card_count: 2 })
  expect(db.query('SELECT * FROM nsdap_members').all()).toHaveLength(2)
  expect(loadCardReadings(db).byPage.has(9)).toBe(false)
  db.run("UPDATE nara_card_readings SET surname='Changed' WHERE nara_page_id=10")
  expect(cardReviewQueue(db, 0, 5, 'repeats')).toMatchObject([{ matches: false }])
})

test('a pair rephotographed separately requires two distinct complete single-card originals', () => {
  const pair = splitExposure()
  const upper = pair.cards[0]!
  const lower = pair.cards[1]!
  for (const change of [
    { original_page_id: 8 }, { original_page_number: 77 }, { cards: [upper] },
    { cards: [upper, repeat.cards[1]] }, { cards: [upper, { ...upper, position: 2 }] },
    { cards: [lower, upper] }, { cards: [upper, { ...lower, original_page_number: 73 }] },
    { cards: [upper, { ...lower, birth_date: '3.2.09' }] }, { cards: [upper, { ...lower, number_pattern: '765432?' }] },
  ])
    expect(() => importCardReadings(db, [{ ...pair, ...change }])).toThrow('Invalid repeat')
  db.run("INSERT INTO nara_assets(id,storage_key,sha256) SELECT 2,'other.pdf',sha256 FROM nara_assets WHERE id=1")
  db.run('UPDATE nara_pages SET nara_asset_id=2 WHERE id=10')
  expect(() => importCardReadings(db, [pair])).toThrow('Invalid repeat')
  db.run('UPDATE nara_pages SET nara_asset_id=1 WHERE id=10')
  db.run("INSERT INTO htr_samples(nara_page_id,field,crop_key,card_position) VALUES(10,'name','lower.png',2)")
  expect(() => importCardReadings(db, [pair])).toThrow('Invalid repeat')
  db.run('DELETE FROM htr_samples')
  importCardReadings(db, [{ ...second, membership_number: 246810 }])
  expect(() => importCardReadings(db, [pair])).toThrow('Invalid repeat')
})

test('a pair rephotographed separately respects reservations on either original', () => {
  const pair = splitExposure()
  for (const id of [8, 10]) {
    db.run("INSERT INTO htr_samples(nara_page_id,field,crop_key,claimed_by) VALUES(?,'name','reserved.png','reader')", [id])
    for (const dryRun of [true, false])
      expect(() => importCardReadings(db, [pair], dryRun)).toThrow('Review claim on page ' + id)
    db.run('DELETE FROM htr_samples')
  }
  expect(cardReviewQueue(db, 0, 5, 'repeats')).toEqual([])
})

test('a repeated pair preserves an incomplete stamp without guessing a second number', () => {
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,1,75)')
  const partial = fadedStamp()
  const { membership_number, ...identity } = repeat.cards[0]!
  const stamp = { ...identity, number_pattern: partial.number_pattern }
  const mixed = { ...repeat, cards: [stamp, repeat.cards[1]] }
  const input = [mixed, partial, second]
  expect(importCardReadings(db, input, true)).toBe(3)
  expect(cardReviewQueue(db, 0, 5, 'repeats')).toEqual([])
  expect(cardReviewQueue(db, 0, 5, 'partial')).toEqual([])
  importCardReadings(db, input)
  expect(loadCardReadings(db).numbers).toEqual(new Set([second.membership_number]))
  expect(db.query('SELECT card_count FROM nara_pages WHERE id=9').get()).toEqual({ card_count: 1 })
  expect(cardReviewQueue(db, 0, 5, 'partial')).toMatchObject([{ partials: [{ reading: partial }] }])
  expect(cardReviewQueue(db, 0, 5, 'repeats')).toMatchObject([{ repeat: mixed, matches: true, members: [] }])
  expect(samplePlan(db, 1, 'name', false).accepts(75)).toBe(false)
  importCardReadings(db, [{ ...first, membership_number, replaces: undefined, resolves: stamp.number_pattern }])
  expect(cardReviewQueue(db, 0, 5, 'repeats')).toMatchObject([{ repeat: mixed, matches: false }])
  expect(loadCardReadings(db).numbers.size).toBe(2)
})

test('a partial repeat requires the exact pattern, person, date, position and numbered neighbor', () => {
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,1,75)')
  const { membership_number, ...reading } = second
  const partial = { ...reading, kind: 'partial', number_pattern: '76543?1' }
  const stamp = {
    position: 2, surname: partial.surname, given_name: partial.given_name,
    number_pattern: partial.number_pattern, birth_date: partial.fields.birth_date,
  }
  importCardReadings(db, [first, partial])
  for (const change of [
    { position: 1 }, { number_pattern: '76543??' }, { number_pattern: '7654321' },
    { membership_number }, { given_name: 'B' }, { surname: 'C' }, { birth_date: undefined },
    { birth_date: '3.2.09' }, { number: membership_number },
  ]) {
    const cards = [repeat.cards[0], { ...stamp, ...change }]
    expect(() => importCardReadings(db, [{ ...repeat, cards }])).toThrow()
  }
  expect(() => importCardReadings(db, [repeat])).toThrow()
  expect(() => importCardReadings(db, [{ ...repeat, cards: [repeat.cards[0]] }])).toThrow()
  const mixed = { ...repeat, cards: [repeat.cards[0], stamp] }
  db.run("INSERT INTO htr_samples(nara_page_id,field,crop_key,claimed_by) VALUES(8,'name','other.png','person')")
  expect(() => importCardReadings(db, [mixed])).toThrow('Review claim')
  db.run('DELETE FROM htr_samples')
  importCardReadings(db, [mixed])
  expect(cardReviewQueue(db, 0, 5, 'repeats')).toMatchObject([{ repeat: mixed, matches: true }])
})

test('a pair of partial stamps alone cannot identify a repeat', () => {
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,1,75)')
  const upper = fadedStamp()
  const lower = { ...upper, position: 2, replaces: undefined, number_pattern: '76543?1' }
  const cards = [upper, lower].map(({ position, number_pattern, surname, given_name, fields }) =>
    ({ position, number_pattern, surname, given_name, birth_date: fields.birth_date }))
  importCardReadings(db, [upper, lower])
  expect(() => importCardReadings(db, [{ ...repeat, cards }])).toThrow('Invalid repeat')
})

test('a repeat cannot hide a conflicting pattern alongside a complete number', () => {
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,1,75)')
  importCardReadings(db, [first, second])
  const cards = [{ ...repeat.cards[0], number_pattern: '123456?' }, repeat.cards[1]]
  expect(() => importCardReadings(db, [{ ...repeat, cards }])).toThrow()
  expect(() => importCardReadings(db, [{ ...repeat, number_pattern: '123456?' }])).toThrow()
})

test('a repeated exposure needs matching positions, identities, dates and source with no live review', () => {
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,1,75)')
  importCardReadings(db, [first, second])
  for (const change of [
    { page_number: 71 }, { asset_sha256: 'b'.repeat(64) }, { original_page_number: 74 },
    { cards: [] }, { cards: [repeat.cards[0]] }, { cards: [repeat.cards[0], repeat.cards[0]] },
    { transcribed_by: '' }, { replaces: first.replaces }, { original_page_id: 9 },
  ])
    expect(() => importCardReadings(db, [{ ...repeat, ...change }])).toThrow()
  for (const change of [{ position: 2 }, { membership_number: 7654321 }, { given_name: 'B' }, { surname: 'C' }, { birth_date: '4.2.09' }])
    expect(() => importCardReadings(db, [{ ...repeat, cards: [{ ...repeat.cards[0], ...change }, repeat.cards[1]] }])).toThrow()
  db.run("INSERT INTO htr_samples(nara_page_id,field,crop_key,claimed_by) VALUES(9,'name','other.png','person')")
  expect(() => importCardReadings(db, [repeat])).toThrow()
  db.run('DELETE FROM htr_samples')
  db.run("INSERT INTO nsdap_members(nara_page_id,membership_number,surname,given_name) VALUES(9,888,'Test','B')")
  expect(() => importCardReadings(db, [repeat])).toThrow()
  expect(db.query('SELECT repeat_of FROM nara_pages WHERE id=9').get()).toEqual({ repeat_of: null })
})

test('only an unclaimed bad legacy crop allows a new positioned name crop', () => {
  const plan = samplePlan(db, 1, 'name', false)
  db.run("INSERT INTO htr_samples(nara_page_id,crop_key,field,status) VALUES(8,'crops/1-p73-name.png','name','pending')")
  for (const status of ['pending', 'done', 'illegible', 'skipped']) {
    db.run('UPDATE htr_samples SET status = ?', [status])
    expect(plan.accepts(73)).toBe(false)
    expect(plan.accepts(73, 2)).toBe(false)
  }
  db.run("UPDATE htr_samples SET status='bad_crop', claimed_by='reviewer'")
  expect(plan.accepts(73)).toBe(false)
  db.run('UPDATE htr_samples SET claimed_by=NULL')
  expect(plan.accepts(73)).toBe(true)
  expect(plan.accepts(73, null)).toBe(false)
  expect(plan.accepts(73, 1)).toBe(true)
  importCardReadings(db, [first])
  expect(plan.accepts(73, 1)).toBe(false)
  expect(plan.accepts(73, 2)).toBe(true)
  db.run("INSERT INTO htr_samples(crop_key,field,status) VALUES('crops/1-p73-c2-name.png','name','done')")
  expect(plan.accepts(73, 2)).toBe(false)
  expect(plan.accepts(73)).toBe(false)
})

test('unpositioned samples cannot duplicate positioned readings or crops', () => {
  const plan = samplePlan(db, 1, 'name', false)
  db.run("INSERT INTO htr_samples(nara_page_id,crop_key,card_position,field,status) VALUES(8,'crops/alt-name.png',1,'name','pending')")
  expect(plan.accepts(73, null)).toBe(false)
  expect(plan.accepts(73, 1)).toBe(false)
  expect(plan.accepts(73, 2)).toBe(true)
  expect(samplePlan(db, 1, 'birth_place', false).accepts(73)).toBe(true)
  expect(samplePlan(db, 2, 'name', false).accepts(73)).toBe(true)
})

test('optional surname sampling preserves located fields while protecting unlocated work', () => {
  const birth = samplePlan(db, 1, 'geborene', false)
  const married = samplePlan(db, 1, 'verehelichte', false)
  expect(birth.accepts(73, null)).toBe(false)
  db.run("INSERT INTO htr_samples(nara_page_id,crop_key,field,status) VALUES(8,'crops/1-p73-geborene.png','geborene','pending')")
  expect(birth.accepts(73, 2)).toBe(false)
  db.run("UPDATE htr_samples SET card_position=1, status='absent'")
  expect(birth.accepts(73)).toBe(true)
  expect(birth.accepts(73, 1)).toBe(false)
  expect(birth.accepts(73, 2)).toBe(true)
  expect(married.accepts(73, 1)).toBe(true)
  db.run("INSERT INTO htr_samples(crop_key,field,status) VALUES('crops/1-p73-c2-geborene.png','geborene','pending')")
  expect(birth.accepts(73)).toBe(false)
  expect(married.accepts(73, 2)).toBe(true)
})

test('only an explicit retry can replace a rejected optional surname in the same field', () => {
  const directory = mkdtempSync(join(tmpdir(), 'surname-repair-'))
  try {
    expect(() => samplePlan(db, 1, 'profession', false, true)).toThrow()
    const staged = join(directory, 'stage.png')
    writeFileSync(join(directory, '1-p73-geborene.png'), 'clipped')
    writeFileSync(join(directory, '1-p73-c1-geborene.png'), 'upper')
    db.run(`INSERT INTO htr_samples(nara_page_id,crop_key,field,status,card_position) VALUES
      (8,'crops/1-p73-geborene.png','geborene','bad_crop',NULL),
      (8,'crops/1-p73-c1-geborene.png','geborene','absent',1),
      (8,'crops/1-p73-c2-verehelichte.png','verehelichte','done',2)`)
    const repair = samplePlan(db, 1, 'geborene', false, true)
    expect(samplePlan(db, 1, 'geborene', false).accepts(73)).toBe(false)
    expect(samplePlan(db, 1, 'verehelichte', false, true).accepts(73)).toBe(false)
    expect(repair.accepts(73, null)).toBe(false)
    expect(repair.accepts(73, 1)).toBe(false)
    expect(repair.accepts(73, 2)).toBe(true)
    const input = { page: 73, position: 2, staged, directory } as const
    writeFileSync(staged, 'clipped')
    expect(repair.publish(input)).toBe(false)
    writeFileSync(staged, 'complete row')
    db.run("UPDATE htr_samples SET claimed_by='reader' WHERE status='bad_crop'")
    expect(repair.publish(input)).toBe(false)
    db.run("UPDATE htr_samples SET claimed_by=NULL WHERE status='bad_crop'")
    expect(repair.publish(input)).toBe(true)
    expect(repair.accepts(73)).toBe(false)
    expect(db.query('SELECT status, card_position, crop_key FROM htr_samples WHERE field=? ORDER BY id').all('geborene')).toEqual([
      { status: 'bad_crop', card_position: null, crop_key: 'crops/1-p73-geborene.png' },
      { status: 'absent', card_position: 1, crop_key: 'crops/1-p73-c1-geborene.png' },
      { status: 'pending', card_position: 2, crop_key: expect.stringMatching(/^crops\/1-p73-c2-geborene-r[a-f0-9]{64}\.png$/) },
    ])
  }
  finally {
    rmSync(directory, { recursive: true })
  }
})

test('sampling keeps publishing to shared storage after its release is pruned', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sample-deploy-'))
  try {
    const shared = join(root, 'shared')
    await sampleDirectory(shared)
    const release = join(root, 'release')
    symlinkSync(shared, release, 'dir')
    const directory = await sampleDirectory(release)
    rmSync(release)
    const staged = join(mkdtempSync(join(directory, '.sampling-')), 'strip.png')
    writeFileSync(staged, 'crop bytes')
    const plan = samplePlan(db, 1, 'name', false)
    expect(plan.publish({ page: 74, position: 1, staged, directory, fieldOcr: '', machineGuess: '' })).toBe(true)
    expect(readFileSync(join(shared, '1-p74-c1-name.png'), 'utf8')).toBe('crop bytes')
    expect(existsSync(release)).toBe(false)
  }
  finally {
    rmSync(root, { recursive: true })
  }
})

test('two samplers can only publish one crop and cannot change its bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sample-test-'))
  try {
    const left = samplePlan(db, 1, 'name', false)
    const right = samplePlan(db, 1, 'name', false)
    expect(left.accepts(74, 1)).toBe(true)
    expect(right.accepts(74, 1)).toBe(true)
    const staged = join(dir, 'staged.png')
    const input = { page: 74, position: 1, staged, directory: dir, fieldOcr: 'first', machineGuess: 'guess' } as const
    writeFileSync(staged, 'first image')
    expect(left.publish(input)).toBe(true)
    rmSync(staged)
    writeFileSync(staged, 'second image')
    expect(right.publish({ ...input, fieldOcr: 'second' })).toBe(false)
    expect(readFileSync(join(dir, '1-p74-c1-name.png'), 'utf8')).toBe('first image')
    expect(db.query(`SELECT p.page_number, h.card_position, h.field_ocr, h.machine_guess, h.status
      FROM htr_samples h JOIN nara_pages p ON p.id=h.nara_page_id`).all()).toEqual([
      { page_number: 74, card_position: 1, field_ocr: 'first', machine_guess: 'guess', status: 'pending' },
    ])
    expect(right.publish({ ...input, position: 2 })).toBe(true)
    expect(db.query('SELECT count(*) AS n FROM nara_pages WHERE page_number=74').get()).toEqual({ n: 1 })
  }
  finally {
    rmSync(dir, { recursive: true })
  }
})

test('a stale render or a conflicting file cannot create a dangling sample or stub', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sample-test-'))
  try {
    const plan = samplePlan(db, 1, 'name', false)
    const staged = join(dir, 'staged.png')
    const input = { page: 73, position: 1, staged, directory: dir } as const
    writeFileSync(staged, 'new')
    expect(plan.accepts(73, 1)).toBe(true)
    importCardReadings(db, [first])
    expect(plan.publish(input)).toBe(false)
    expect(existsSync(join(dir, '1-p73-c1-name.png'))).toBe(false)
    const existing = join(dir, '1-p74-c1-name.png')
    writeFileSync(existing, 'original')
    expect(() => plan.publish({ ...input, page: 74 })).toThrow()
    expect(readFileSync(existing, 'utf8')).toBe('original')
    expect(db.query('SELECT id FROM htr_samples').all()).toEqual([])
    expect(db.query('SELECT id FROM nara_pages WHERE page_number=74').get()).toBeNull()
  }
  finally {
    rmSync(dir, { recursive: true })
  }
})

test('card history is normalized, attributed to one position and preserved through reindex', () => {
  const fields = {
    readmission_requested_at: '2.6.37', readmission_approved_at: '3.8.37',
    resignation_date: '9.1.36', membership_deleted_at: '10.1.36',
    expulsion_date: '5. Sept. 1940', annulled_at: '23.4.41',
    struck_off_reason: 'Verzogen', withdrawn_at: '11.5.41', wehrmacht_departure_at: '20.8.39',
    arrival_from: 'Köln', died_at: '29.2.44',
  }
  importCardReadings(db, [{ ...first, fields }, second])
  const [upper, lower] = loadCardReadings(db).byPage.get(8)!
  expect(upper).toMatchObject({
    readmission_requested_at: '1937-06-02', readmission_approved_at: '1937-08-03',
    resignation_date: '1936-01-09', membership_deleted_at: '1936-01-10',
    expulsion_date: '1940-09-05', annulled_at: '1941-04-23',
    struck_off_reason: 'Verzogen', withdrawn_at: '1941-05-11', wehrmacht_departure_at: '1939-08-20',
    arrival_from: 'Köln', died_at: '1944-02-29',
  })
  expect(JSON.parse(upper!.source_raw)).toMatchObject(fields)
  for (const key of Object.keys(fields))
    expect(lower![key as keyof typeof fields]).toBeNull()
  expect(indexLocatedCard(db, 8, upper!, false)).toBe('unchanged')
})

test('party dates outside the registry period need review on import, including dry runs', () => {
  for (const fields of [
    { admission_date: '1.1.46.' }, { application_date: '1. Mai 1919' },
    { readmission_requested_at: '19.1.00' }, { readmission_approved_at: '1.5.1946.' },
    { resignation_date: '1920-01-01', expulsion_date: '1946-01-01' },
    { membership_deleted_at: '25/9/98' }, { annulled_at: '5 Okt 1847' },
    { withdrawn_at: '1.1.1947' }, { wehrmacht_departure_at: '7.9.99' }, { died_at: '1.1.46.' },
  ]) {
    for (const dryRun of [true, false]) {
      expect(() => importCardReadings(db, [first, { ...second, fields }], dryRun)).toThrow('requires review')
      expect(db.query('SELECT * FROM nara_card_readings').all()).toEqual([])
      expect(db.query('SELECT membership_number FROM nsdap_members').all()).toEqual([{ membership_number: 7654321 }])
    }
  }
})

test('the event period does not change births, literal dates or explicit later death annotations', () => {
  const fields = { birth_date: '1.1.46.', application_date: '1.1.20', admission_date: '1.1.45.', died_at: '1.1.1946.' }
  const literal_lines = ['1.1.46.', '1.1.20', '1.1.45.', '1.1.1946.', '1.5.47.']
  importCardReadings(db, [{ ...first, fields, literal_lines }])
  const [record] = loadCardReadings(db).byPage.get(8)!
  expect(record).toMatchObject({
    birth_date: '1846-01-01', application_date: '1920-01-01', admission_date: '1945-01-01', died_at: '1946-01-01',
  })
  expect(JSON.parse(record!.source_raw)).toMatchObject({ ...fields, literal_lines })
})

test('an old event year can be corrected without losing its source history', () => {
  importCardReadings(db, [{ ...first, fields: { admission_date: '1.1.36.' } }])
  // Simulate a date accepted under the older birth-year expansion rule.
  db.run("UPDATE nara_card_readings SET fields=json_set(fields, '$.fields.admission_date', '1.1.46.')")
  db.run("UPDATE nsdap_members SET admission_date='1846-01-01', source_raw=json_set(source_raw, '$.admission_date', '1.1.46.')")
  const prior = loadCardReadings(db).byPage.get(8)![0]!
  const replaces = { id: 20, membership_number: first.membership_number, surname: first.surname, given_name: first.given_name, source_raw: prior.source_raw }
  const row = { ...first, replaces, literal_lines: ['1.1.46.'], fields: {} }
  expect(() => importCardReadings(db, [{ ...row, fields: { admission_date: '1.1.46.' } }])).toThrow('requires review')
  importCardReadings(db, [row])
  const current = loadCardReadings(db).byPage.get(8)![0]!
  expect(current.admission_date).toBeNull()
  expect(JSON.parse(current.source_raw).literal_lines).toEqual(row.literal_lines)
  expect(db.query("SELECT json_extract(fields, '$.history[0].source_raw') AS prior FROM nara_card_readings").get()).toEqual({ prior: prior.source_raw })
})

test('an ambiguous date on a partial card stays literal pending review', () => {
  const partial = { ...fadedStamp(), literal_lines: ['1.1.46.'] }
  for (const dryRun of [true, false]) {
    expect(() => importCardReadings(db, [{ ...partial, fields: { expulsion_date: '1.1.46.' } }], dryRun)).toThrow('expulsion_date')
    expect(cardReviewQueue(db, 0, 5, 'partial')).toEqual([])
  }
  importCardReadings(db, [partial])
  expect(cardReviewQueue(db, 0, 5, 'partial')[0]?.partials?.[0]?.reading).toEqual(partial)
})

test('invalid event dates abort the whole import, including ISO dates', () => {
  for (const fields of [
    { died_at: '29.2.43' }, { withdrawn_at: '1940-04-31' }, { expulsion_date: '32.1.36' },
    { admission_date: '20 Okt 1042' }, { birth_date: '2901-02-14' },
  ]) {
    expect(() => importCardReadings(db, [first, { ...second, fields }])).toThrow('Invalid card date')
    expect(db.query('SELECT * FROM nara_card_readings').all()).toEqual([])
  }
})

const crossed = {
  ...first,
  kind: 'crossed_out',
  struck_number: first.membership_number,
  struck_date: '1.5.33',
  annotation: 'Aufn. abgel.',
  replaces: { ...first.replaces, source_raw: 'original' },
  position: undefined,
  membership_number: undefined,
}

function cancelledFrame() {
  db.run("UPDATE nsdap_members SET extraction_confidence=74, source_raw='original'")
  db.run("INSERT INTO htr_samples(field,crop_key,nara_page_id,status,transcription) VALUES('name','crop.png',8,'done','Anna')")
  return JSON.parse(JSON.stringify(crossed))
}

test('crossed-out numbers and admission dates move parser evidence out of the member index', () => {
  const row = cancelledFrame()
  const previous = db.query('SELECT * FROM nsdap_members').get()
  expect(importCardReadings(db, [row], true)).toBe(1)
  expect(db.query('SELECT * FROM nsdap_members').get()).toEqual(previous)
  importCardReadings(db, [row])
  expect(db.query('SELECT * FROM nsdap_members').all()).toEqual([])
  expect(cardReviewQueue(db, 0, 5, 'crossed')).toMatchObject([{
    crossed: { reading: row, previous }, names: [{ transcription: 'Anna' }],
  }])
  const page = { id: 8, card_count: 0, raw_text: null, card_candidates: null }
  stageCandidates(db, page, [normalizeNsdapRecord(second)], { prune: true, dryRun: false })
  expect(cardReviewQueue(db, 0, 5)).toEqual([])
  expect(samplePlan(db, 1, 'name', false).accepts(73)).toBe(false)
  expect(() => importCardReadings(db, [second])).toThrow()
  expect(() => importCardReadings(db, [slip])).toThrow()
  db.run('UPDATE nara_pages SET page_number=74')
  expect(() => cardReviewQueue(db, 0, 5, 'crossed')).toThrow('Source mismatch')
})

test('archival requires a single unreviewed parser row, exact prior evidence and no conflicting claims', () => {
  const row = cancelledFrame()
  for (const edit of [
    { struck_date: '31.2.33' }, { struck_number: 0 }, { annotation: '' },
    { page_number: 72 }, { membership_number: 123 }, { fields: { admission_date: '1.5.37' } },
    { replaces: { ...row.replaces, source_raw: 'stale' } }, { replaces: undefined },
  ])
    expect(() => importCardReadings(db, [{ ...row, ...edit }])).toThrow()
  for (const sql of [
    "UPDATE nsdap_members SET review_status='confirmed'",
    'UPDATE nsdap_members SET extraction_confidence=NULL',
    'UPDATE htr_samples SET card_position=2',
    "UPDATE htr_samples SET claimed_by='reviewer'",
    'UPDATE htr_samples SET derived_from_membership=7654321',
    "INSERT INTO nsdap_disputes(nsdap_member_id,field,message) VALUES(20,'surname','check')",
    "INSERT INTO nsdap_members(nara_page_id,membership_number,surname,given_name) VALUES(8,112233,'Test','Other')",
  ]) {
    db.run('SAVEPOINT protect')
    db.run(sql)
    expect(() => importCardReadings(db, [row])).toThrow()
    db.run('ROLLBACK TO protect')
    db.run('RELEASE protect')
  }
  expect(db.query('SELECT id FROM nsdap_members').all()).toEqual([{ id: 20 }])
})

test('a rejected legacy strip can recover distinct crops at both free positions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-repair-'))
  try {
    const staged = join(dir, 'stage.png')
    const legacy = join(dir, '1-p73-name.png')
    writeFileSync(legacy, 'birth row')
    db.run("INSERT INTO htr_samples(nara_page_id,crop_key,field,status) VALUES(8,'crops/1-p73-name.png','name','bad_crop')")
    const repair = samplePlan(db, 1, 'name', false, true)
    const input = { page: 73, position: 1, staged, directory: dir } as const
    expect(repair.accepts(73)).toBe(true)
    expect(repair.accepts(73, null)).toBe(false)
    writeFileSync(staged, 'birth row')
    expect(repair.publish(input)).toBe(false)
    writeFileSync(staged, 'upper name')
    for (const value of ["claimed_by='active'", "status='pending'", "transcription='saved'", 'nara_page_id=NULL']) {
      db.run('SAVEPOINT change')
      db.run('UPDATE htr_samples SET ' + value)
      expect(repair.publish(input)).toBe(false)
      db.run('ROLLBACK TO change')
      db.run('RELEASE change')
    }
    expect(repair.publish(input)).toBe(true)
    expect(repair.accepts(73, 1)).toBe(false)
    expect(repair.publish({ ...input, position: 2 })).toBe(false)
    rmSync(staged)
    writeFileSync(staged, 'lower name')
    expect(repair.publish({ ...input, position: 2 })).toBe(true)
    expect(repair.accepts(73)).toBe(false)
    expect(db.query('SELECT status, card_position FROM htr_samples ORDER BY id').all()).toEqual([
      { status: 'bad_crop', card_position: null },
      { status: 'pending', card_position: 1 },
      { status: 'pending', card_position: 2 },
    ])
    expect(readFileSync(legacy, 'utf8')).toBe('birth row')
  }
  finally {
    rmSync(dir, { recursive: true })
  }
})

test('a retry adds new evidence only to the rejected position and keeps its history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'repair-test-'))
  try {
    const staged = join(dir, 'stage.png')
    const plan = samplePlan(db, 1, 'name', false)
    const repair = samplePlan(db, 1, 'name', false, true)
    const input = { page: 73, position: 1, staged, directory: dir } as const
    expect(repair.accepts(73)).toBe(false)
    writeFileSync(staged, 'clipped')
    expect(plan.publish(input)).toBe(true)
    rmSync(staged)
    expect(repair.accepts(73)).toBe(false)
    db.run("UPDATE htr_samples SET status='bad_crop',transcribed_by='volunteer'")
    expect(plan.accepts(73, 1)).toBe(false)
    expect(repair.accepts(73)).toBe(true)
    expect(repair.accepts(73, null)).toBe(false)
    expect(repair.accepts(73, 2)).toBe(false)
    writeFileSync(staged, 'clipped')
    expect(repair.publish(input)).toBe(false)
    writeFileSync(staged, 'recovered')
    for (const value of ["claimed_by='active'", "claimed_by_name='reader'", "claim_expires_at='2099-01-01'", "deferred_until='2099-01-01'", "transcription='saved'", "status='done'", 'derived_from_membership=3']) {
      db.run('SAVEPOINT change')
      db.run('UPDATE htr_samples SET ' + value)
      expect(repair.publish(input)).toBe(false)
      db.run('ROLLBACK TO change')
      db.run('RELEASE change')
    }
    expect(repair.publish(input)).toBe(true)
    rmSync(staged)
    const records = db.query('SELECT crop_key, status, transcribed_by, card_position FROM htr_samples ORDER BY id').all()
    expect(records).toEqual([
      { crop_key: 'crops/1-p73-c1-name.png', status: 'bad_crop', transcribed_by: 'volunteer', card_position: 1 },
      { crop_key: expect.stringMatching(/^crops\/1-p73-c1-name-r[a-f0-9]{64}\.png$/), status: 'pending', transcribed_by: null, card_position: 1 },
    ])
    expect(readFileSync(join(dir, '1-p73-c1-name.png'), 'utf8')).toBe('clipped')
    expect(repair.accepts(73)).toBe(false)
    writeFileSync(staged, 'third')
    expect(repair.publish(input)).toBe(false)
    db.run("UPDATE htr_samples SET status='bad_crop'")
    writeFileSync(staged, 'recovered')
    expect(repair.publish(input)).toBe(false)
    writeFileSync(staged, 'third')
    importCardReadings(db, [first])
    expect(repair.publish(input)).toBe(false)
  }
  finally {
    rmSync(dir, { recursive: true })
  }
})

function fadedStamp() {
  db.run("UPDATE nsdap_members SET extraction_confidence=74, source_raw='original'")
  const { membership_number, ...reading } = first
  return {
    ...reading, kind: 'partial', number_pattern: String(membership_number).slice(0, -1) + '?',
    replaces: { ...reading.replaces, source_raw: 'original' },
  }
}

test('literal lines from an incomplete card survive resolution', () => {
  const row = { ...fadedStamp(), literal_lines: ['Anna', 'umgezogen'] }
  expect(() => importCardReadings(db, [{ ...row, literal_lines: [''] }])).toThrow()
  importCardReadings(db, [row])
  importCardReadings(db, [{ ...first, replaces: undefined, resolves: row.number_pattern }])
  const card = db.query<{ fields: string }, []>('SELECT fields FROM nara_card_readings WHERE position=1').get()
  expect(JSON.parse(card!.fields).partial.literal_lines).toEqual(row.literal_lines)
})

test('incomplete stamps preserve parser evidence and do not block a legible neighbor', () => {
  const row = fadedStamp()
  const previous = db.query('SELECT * FROM nsdap_members').get()
  expect(importCardReadings(db, [second, row], true)).toBe(2)
  expect(db.query('SELECT * FROM nsdap_members').all()).toEqual([previous])
  expect(cardReviewQueue(db, 0, 5, 'partial')).toEqual([])
  importCardReadings(db, [second, row])
  expect(db.query('SELECT membership_number FROM nsdap_members').all()).toEqual([{ membership_number: second.membership_number }])
  const queue = cardReviewQueue(db, 0, 5)
  expect(queue).toMatchObject([{ partials: [{ reading: row, previous }], members: [{ position: 2 }] }])
  expect(cardReviewQueue(db, 0, 5, 'partial')).toEqual(queue)
  expect(loadCardReadings(db).numbers).toEqual(new Set([second.membership_number]))
  const complete = { ...first, replaces: undefined, resolves: row.number_pattern }
  for (const edit of [{ resolves: undefined }, { resolves: '1??????' }, { given_name: 'Other' }, { membership_number: 8234567 }, { position: 2 }])
    expect(() => importCardReadings(db, [{ ...complete, ...edit }])).toThrow()
  expect(cardReviewQueue(db, 0, 5)).toEqual(queue)
  importCardReadings(db, [complete])
  expect(cardReviewQueue(db, 0, 5)).toEqual([])
  const evidence = db.query<{ fields: string }, []>('SELECT fields FROM nara_card_readings WHERE position=1').get()
  expect(JSON.parse(evidence!.fields)).toMatchObject({ partial: row, previous })
  expect(loadCardReadings(db).numbers.size).toBe(2)
  const member = db.query('SELECT id, membership_number, surname, given_name, source_raw FROM nsdap_members WHERE membership_number = ?').get(first.membership_number)
  importCardReadings(db, [{ ...first, replaces: member, fields: { birth_place: 'Berlin' } }])
  expect(JSON.parse(db.query<{ fields: string }, []>('SELECT fields FROM nara_card_readings WHERE position=1').get()!.fields))
    .toMatchObject({ partial: row, previous, history: [{ source_raw: expect.any(String), replaced_at: expect.any(String) }] })
})

test('partial cards cannot archive stale, claimed, disputed, derived or located identities', () => {
  const row = fadedStamp()
  for (const edit of [
    { number_pattern: '1234567' }, { number_pattern: '????' }, { number_pattern: '12?AB' },
    { membership_number: 123 }, { position: 0 }, { page_number: 74 }, { asset_sha256: 'b'.repeat(64) },
    { replaces: { ...row.replaces, source_raw: 'stale' } }, { replaces: undefined }, { field: {} },
  ])
    expect(() => importCardReadings(db, [{ ...row, ...edit }])).toThrow()
  for (const sql of [
    "UPDATE nsdap_members SET review_status='confirmed'",
    'UPDATE nsdap_members SET extraction_confidence=NULL',
    "INSERT INTO htr_samples(field,crop_key,nara_page_id,claimed_by) VALUES('name','claim',8,'reader')",
    "INSERT INTO htr_samples(field,crop_key,derived_from_membership) VALUES('name','derived',7654321)",
    "INSERT INTO nsdap_disputes(nsdap_member_id,field,message) VALUES(20,'surname','check')",
  ]) {
    db.run('SAVEPOINT guard')
    db.run(sql)
    expect(() => importCardReadings(db, [row])).toThrow()
    db.run('ROLLBACK TO guard')
    db.run('RELEASE guard')
  }
  importCardReadings(db, [first])
  expect(() => importCardReadings(db, [{ ...row, replaces: undefined }])).toThrow()
})

test('two open stamps stay separate from each other and whole-frame exceptions', () => {
  const row = fadedStamp()
  const lower = { ...row, position: 2, replaces: undefined, number_pattern: '?56789' }
  importCardReadings(db, [row, lower])
  expect(cardReviewQueue(db, 0, 5)[0]?.partials).toHaveLength(2)
  expect(() => importCardReadings(db, [lower])).toThrow()
  expect(() => importCardReadings(db, [slip])).toThrow()
  importCardReadings(db, [{ ...first, replaces: undefined, resolves: row.number_pattern }])
  expect(cardReviewQueue(db, 0, 5)[0]?.partials).toMatchObject([{ reading: { position: 2 } }])
  db.run('UPDATE nara_pages SET page_number=74')
  expect(() => cardReviewQueue(db, 0, 5, 'partial')).toThrow('Source mismatch')
})

test('a matching partial name cannot certify a member or be mistaken for a different neighbor', () => {
  importCardReadings(db, [fadedStamp(), { ...second, given_name: 'Eva' }])
  db.run(`INSERT INTO htr_samples(field,crop_key,nara_page_id,status,card_position,transcription)
    VALUES ('name','upper',8,'done',1,'Beispiel Anna'), ('name','unknown',8,'done',NULL,'Beispiel'),
           ('name','lower',8,'done',2,'Beispiel Eva'), ('name','unlocated',8,'done',NULL,'Beispiel Anna')`)
  const report = compareCardNames(db, true)
  expect(report.positioned).toMatchObject({ exact: 1, partial: 1 })
  expect(report.unpositioned).toMatchObject({ ambiguous: 1, partial: 1, different: 0 })
  expect(report.details?.[0]).toMatchObject({ result: 'partial', positions: [], partialPositions: [1] })
  expect(report.details?.[1]).toMatchObject({ result: 'ambiguous', positions: [2], partialPositions: [1] })
  db.run("UPDATE htr_samples SET transcription='Eva, Beispiel' WHERE crop_key='upper'")
  expect(compareCardNames(db, true).details?.[0]).toMatchObject({
    result: 'different',
    readings: [{ position: 1, full: 'Beispiel Anna', partial: true }],
    otherPositions: [2],
  })
  db.run("UPDATE htr_samples SET transcription='Beispiel Anna' WHERE crop_key='lower'")
  const mismatch = compareCardNames(db, true).details?.[2]
  expect(mismatch?.result).toBe('different')
  expect(mismatch?.positions).toEqual([])
  expect(mismatch?.otherPositions).toEqual([1])
})

test('name differences isolate literal ink for each cited reading and retain the totals', () => {
  importCardReadings(db, [{ ...first, given_name: 'Inge' }, { ...second, given_name: 'Bärbel' }])
  db.exec(`
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription) VALUES
      (8,'name','a','done',1,'Beispiel Jnge'),
      (8,'name','b','done',1,'Beispiel Inge.'),
      (8,'name','c','done',1,'Beispiel Inge'),
      (8,'name','d','done',1,'Beispiel'),
      (8,'name','e','done',2,'Beispiel Bärbe'),
      (8,'name','f','done',NULL,'Beispiel Bërbel');
  `)
  const before = db.query('SELECT total_changes()').get()
  const report = compareCardNames(db, 'differences')
  expect({ ...report, details: undefined }).toEqual(compareCardNames(db))
  expect(report.details?.map(row => row.crop_key)).toEqual(['a', 'b', 'e', 'f'])
  expect(report.details?.[0]).toMatchObject({
    result: 'different', nara_asset_id: 1, page_number: 73, asset_sha256: first.asset_sha256,
    readings: [{ position: 1, full: 'Beispiel Inge', difference: { strip: 'J', card: 'I' } }],
  })
  expect(report.details?.[1]?.readings?.[0]?.difference).toEqual({ strip: '.', card: '' })
  expect(report.details?.[2]?.readings?.[0]?.difference).toEqual({ strip: '', card: 'l' })
  expect(report.details?.[3]?.readings?.map(r => r.difference)).toEqual([
    { strip: 'Bërbel', card: 'Inge' }, { strip: 'ë', card: 'ä' },
  ])
  expect(report.details?.[3]?.transcription).toBe('Beispiel Bërbel')
  expect(db.query('SELECT total_changes()').get()).toEqual(before)
})

test('match a fully letterspaced surname without joining unrelated name parts', () => {
  importCardReadings(db, [first, { ...second, given_name: 'Bärbel' }])
  db.exec(`
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription) VALUES
      (8,'name','a','done',1,'B e i s p i e l Anna'),
      (8,'name','b','done',2,'Bärbel, B e i s p i e l ,'),
      (8,'name','c','done',1,'B e i s p i e l'),
      (8,'name','d','done',NULL,'B e i s p i e l'),
      (8,'name','e','done',2,'B e i s p i e l Anna'),
      (8,'name','f','done',1,'B e i s p i e l A nna'),
      (8,'name','g','done',1,'Beis piel Anna'),
      (8,'name','h','done',1,'B e i s p i e l Anna+'),
      (8,'name','i','done',1,'B,e,i,s,p,i,e,l Anna');
  `)
  const report = compareCardNames(db, true)
  expect(report.positioned).toMatchObject({ exact: 0, formatted: 2, surname: 1, different: 5 })
  expect(report.unpositioned.ambiguous).toBe(1)
  expect(report.details?.[4]).toMatchObject({ result: 'different', otherPositions: [1] })
  expect(report.details?.[0]?.transcription).toBe('B e i s p i e l Anna')
})

test('allow a single joined pair among isolated surname letters', () => {
  importCardReadings(db, [{ ...first, given_name: 'Anna Maria' }, { ...second, surname: 'Aue' }])
  db.exec(`
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription) VALUES
      (8,'name','a','done',1,'B e i s p i el Anna Maria'),
      (8,'name','b','done',1,'Anna Maria, Be i s p i e l'),
      (8,'name','c','done',1,'B e i sp i e l'),
      (8,'name','d','done',1,'Be i s p i el Anna Maria'),
      (8,'name','e','done',1,'B e i s p i el AnnaMaria'),
      (8,'name','f','done',1,'B e i s p i,el Anna Maria'),
      (8,'name','g','done',1,'B e i s p i eI Anna Maria'),
      (8,'name','h','done',2,'Au e'),
      (8,'name','i','done',2,'B e i s p i el Anna Maria');
  `)
  const report = compareCardNames(db, true)
  expect(report.positioned).toMatchObject({ exact: 0, formatted: 2, surname: 1, different: 6 })
  expect(report.details?.[0]).toMatchObject({ result: 'formatted', transcription: 'B e i s p i el Anna Maria' })
  expect(report.details?.[8]).toMatchObject({ result: 'different', otherPositions: [1] })
})

test('compare one joined triplet among isolated letters only with the complete given name', () => {
  importCardReadings(db, [{ ...first, given_name: 'Anna Maria' }, { ...second, surname: 'Bauer' }])
  db.exec(`
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription) VALUES
      (8,'name','a','done',1,'Anna Maria, B e i s p iel'),
      (8,'name','b','done',1,'B e isp i e l Anna Maria'),
      (8,'name','c','done',NULL,'Bei s p i e l Anna Maria'),
      (8,'name','d','done',1,'B e i s p iel'),
      (8,'name','e','done',1,'B e i s p iel Anna'),
      (8,'name','f','done',1,'B e i s p iel Anna M aria'),
      (8,'name','g','done',1,'B e i s p ieI Anna Maria'),
      (8,'name','h','done',1,'B e i s piel Anna Maria'),
      (8,'name','i','done',1,'B e i s p iel A. Anna Maria'),
      (8,'name','j','done',2,'B a uer Anna'),
      (8,'name','k','done',2,'Anna Maria B e i s p iel');
  `)
  const report = compareCardNames(db, true)
  expect(report.positioned).toMatchObject({ formatted: 2, surname: 0, different: 8 })
  expect(report.details?.[0]).toMatchObject({ result: 'formatted', transcription: 'Anna Maria, B e i s p iel' })
  expect(report.details?.[2]).toMatchObject({ result: 'formatted', positions: [1] })
  expect(report.details?.[10]).toMatchObject({ result: 'different', otherPositions: [1] })
})

test('recognize one comma in a space between isolated surname letters on a full line', () => {
  importCardReadings(db, [first, { ...second, given_name: 'Bärbel' }])
  db.exec(`
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription) VALUES
      (8,'name','a','done',1,'B e i s,p i e l Anna'),
      (8,'name','b','done',2,'Bärbel, B e i s p i e,l'),
      (8,'name','c','done',NULL,'B,e i s p i e l Anna'),
      (8,'name','d','done',1,'B e i s,p i e l'),
      (8,'name','e','done',1,'B e,i s,p i e l Anna'),
      (8,'name','f','done',1,'B e i s, p i e l Anna'),
      (8,'name','g','done',1,'B e i s,p i e l Ann,a'),
      (8,'name','h','done',2,'B e i s,p i e l Anna'),
      (8,'name','i','done',1,'B e i s,p i e l Anna+');
  `)
  const report = compareCardNames(db, true)
  expect(report.positioned).toMatchObject({ exact: 0, formatted: 2, surname: 0, different: 6 })
  expect(report.details?.[0]).toMatchObject({ result: 'formatted', transcription: 'B e i s,p i e l Anna' })
  expect(report.details?.[2]).toMatchObject({ result: 'formatted', positions: [1] })
  expect(report.details?.[7]).toMatchObject({ result: 'different', otherPositions: [1] })
})

test('match a written surname particle in filing order only with the full name', () => {
  importCardReadings(db, [
    { ...first, surname: 'v. Beispiel', given_name: 'Anna Maria' },
    { ...second, surname: 'von Beispiel', given_name: 'Anna Maria' },
  ])
  db.exec(`
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription) VALUES
      (8,'name','a','done',1,'Beispiel v. Anna Maria'),
      (8,'name','b','done',1,'Beispiel, Anna Maria v.'),
      (8,'name','c','done',2,'Beispiel Anna Maria von'),
      (8,'name','d','done',1,'Beispiel Anna Maria von'),
      (8,'name','e','done',1,'Beispiel Maria Anna v.'),
      (8,'name','f','done',1,'Beispiel Anna Maria'),
      (8,'name','g','done',1,'Beispiel Anna Maria v'),
      (8,'name','h','done',1,'Beispiel v.'),
      (8,'name','i','done',NULL,'Beispiel Anna Maria v.'),
      (8,'name','j','done',1,'Beispiel Anna v. Maria');
  `)
  const report = compareCardNames(db, true)
  expect(report.positioned).toMatchObject({ exact: 0, formatted: 3, different: 6 })
  expect(report.details?.[3]).toMatchObject({ result: 'different', otherPositions: [2] })
  expect(report.details?.[8]).toMatchObject({ result: 'formatted', positions: [1] })
})

test('compare abbreviation spacing while preserving every period and initial', () => {
  importCardReadings(db, [{ ...first, given_name: 'Dr. Anna' }, { ...second, given_name: 'H.Karl' }])
  db.exec(`
    INSERT INTO htr_samples(nara_page_id,field,crop_key,status,card_position,transcription) VALUES
      (8,'name','a','done',1,'B e i s p i e l Dr.Anna'),
      (8,'name','b','done',2,'H. Karl Beispiel'),
      (8,'name','c','done',1,'Beispiel Dr. Anna'),
      (8,'name','d','done',1,'Beispiel Dr Anna'),
      (8,'name','e','done',1,'Beispiel Anna'),
      (8,'name','f','done',2,'Beispiel H.K arl'),
      (8,'name','g','done',2,'Beispiel K.Karl'),
      (8,'name','h','done',2,'Beispiel H.Karl.');
  `)
  const report = compareCardNames(db, true)
  expect(report.positioned).toMatchObject({ exact: 1, formatted: 2, different: 5 })
  expect(report.details?.[0]).toMatchObject({ result: 'formatted', transcription: 'B e i s p i e l Dr.Anna' })
})

test('two independently dated forms can document one member on the same page', () => {
  db.exec(`
    INSERT INTO nara_rolls(id,na_id,collection,roll_label) VALUES(1,123,'MFOK','A1');
    UPDATE nara_assets SET nara_roll_id=1;
    INSERT INTO htr_samples(id,nara_page_id,card_position,field,crop_key,status,transcription)
      VALUES(1,8,1,'name','upper.png','done','Beispiel Anna'),(2,8,2,'name','lower.png','done','Beispiel Anna');
  `)
  const primary = { ...first, position: 2, fields: { ...first.fields, admission_date: '1.8.1930', residence: 'Wien' } }
  const other = {
    ...second, position: 1, membership_number: first.membership_number, corroborates_position: 2,
    fields: { birth_date: '03.02.1909', admission_date: '01.08.30', residence: 'Berlin' },
  }
  expect(importCardReadings(db, [other, primary], true)).toBe(2)
  expect(db.query('SELECT COUNT(*) n FROM nara_card_readings').get()).toEqual({ n: 0 })
  expect(importCardReadings(db, [other, primary])).toBe(2)
  const readings = loadCardReadings(db)
  expect(readings.numbers.size).toBe(1)
  expect(readings.byPage.get(8)?.map(r => r.residence)).toEqual(['Wien'])
  expect(readings.physicalByPage.get(8)?.map(r => r.residence)).toEqual(['Berlin', 'Wien'])
  expect(db.query('SELECT card_count FROM nara_pages').get()).toEqual({ card_count: 2 })
  expect(db.query('SELECT residence FROM nsdap_members').all()).toEqual([{ residence: 'Wien' }])
  expect(compareCardNames(db).positioned.exact).toBe(2)
  expect(memberProvenance(20, db)?.position).toBe(2)
  expect(cardReviewQueue(db, 0, 10, 'single')).toEqual([])
  db.run("INSERT INTO nara_rolls(id,na_id,collection,roll_label) VALUES(2,124,'MFOK','A2')")
  db.run("INSERT INTO nara_assets(id,storage_key,nara_roll_id,sha256,page_count) VALUES(2,'b.pdf',2,?,1)", ['b'.repeat(64)])
  expect(stampPlan(db, '1', { scan: '2' }).byPage.get(8)).toHaveLength(2)
  const [upper, lower] = readings.physicalByPage.get(8)!
  expect(indexLocatedCard(db, 8, upper!, true)).toBe('protected')
  expect(indexLocatedCard(db, 8, upper!, false)).toBe('protected')
  expect(indexLocatedCard(db, 8, lower!, false)).toBe('unchanged')
  const replaces = { id: 20, membership_number: first.membership_number, surname: first.surname, given_name: first.given_name, source_raw: lower!.source_raw }
  expect(() => importCardReadings(db, [{ ...primary, position: 1, replaces }])).toThrow()
  expect(() => importCardReadings(db, [{ ...primary, given_name: 'Maria', replaces }])).toThrow()
  expect(db.query('SELECT given_name FROM nsdap_members').get()).toEqual({ given_name: 'Anna' })
  db.run("UPDATE nara_card_readings SET given_name='Marie' WHERE position=1")
  expect(() => loadCardReadings(db)).toThrow()
})

test('a shared number never implicitly merges identities or crosses frame boundaries', () => {
  const fields = { ...first.fields, admission_date: '1.8.1930' }
  const primary = { ...first, fields }
  const other = { ...second, membership_number: first.membership_number, fields, corroborates_position: 1 }
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,1,74)')
  for (const change of [
    { surname: 'Anders' }, { given_name: 'Anne' }, { membership_number: 777 },
    { fields: first.fields }, { fields: { ...fields, birth_date: '3.2.10' } },
    { fields: { ...fields, admission_date: '2.8.1930' } },
    { nara_page_id: 9, page_number: 74 }, { corroborates_position: 2 },
    { corroborates_position: null }, { corroborates_position: '1' }, { corroborates_position: undefined },
    { replaces: first.replaces },
  ]) {
    expect(() => importCardReadings(db, [primary, { ...other, ...change }])).toThrow()
    expect(loadCardReadings(db).numbers.size).toBe(0)
    expect(db.query('SELECT given_name FROM nsdap_members').get()).toEqual({ given_name: 'Anne' })
  }
  expect(() => importCardReadings(db, [other])).toThrow()
  expect(() => importCardReadings(db, [{ ...primary, replaces: undefined, corroborates_position: 2 }, other])).toThrow()
  importCardReadings(db, [primary])
  expect(() => importCardReadings(db, [{ ...other, replaces: first.replaces }])).toThrow()
  expect(() => importCardReadings(db, [{ ...other, resolves: '123?567' }])).toThrow()
  expect(importCardReadings(db, [other])).toBe(1)
  db.run('DELETE FROM nara_card_readings WHERE position=1')
  expect(() => loadCardReadings(db)).toThrow()
})

test('private differences show the remarks from each eligible card without accepting titles', () => {
  importCardReadings(db, [
    { ...fadedStamp(), fields: { remarks: 'Dr.' } },
    { ...second, given_name: 'Eva', fields: { remarks: 'Beispiel Eva, Frau' } },
  ])
  db.run(`INSERT INTO htr_samples(field,crop_key,nara_page_id,status,card_position,transcription)
    VALUES ('name','upper',8,'done',1,'Dr. Beispiel Anna'),
           ('name','lower',8,'done',2,'Beispiel Eva, Frau'),
           ('name','unknown',8,'done',NULL,'Beispiel Eva, Frau')`)
  const result = compareCardNames(db, 'differences')
  expect(result.positioned.different).toBe(2)
  expect(result.unpositioned.different).toBe(1)
  expect(result.details?.map(row => row.readings?.map(r => [r.position, r.partial, r.remarks]))).toEqual([
    [[1, true, 'Dr.']],
    [[2, false, 'Beispiel Eva, Frau']],
    [[2, false, 'Beispiel Eva, Frau'], [1, true, 'Dr.']],
  ])
  expect(compareCardNames(db, true).details?.[0]?.readings?.[0]).not.toHaveProperty('remarks')
  expect({ ...result, details: undefined }).toEqual(compareCardNames(db))
})

test('a source reservation after preview blocks the whole import until release', () => {
  db.exec(`
    DELETE FROM nsdap_members;
    INSERT INTO nara_rolls(id,na_id,collection,roll_label,pdf_url) VALUES(1,123,'MFOK','A1','https://example.org/roll.pdf');
    UPDATE nara_assets SET nara_roll_id=1;
    INSERT INTO nara_assets(id,storage_key,sha256) SELECT 2,'free.pdf',sha256 FROM nara_assets WHERE id=1;
    INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,2,75);
  `)
  const free = { ...second, nara_page_id: 9, page_number: 75, position: 1, membership_number: 4567890 }
  const batch = [free, { ...second, membership_number: 2345678 }]
  expect(importCardReadings(db, batch, true)).toBe(2)
  for (const reserve of [
    "UPDATE nara_assets SET extract_status='extracting' WHERE id=1",
    "UPDATE nara_assets SET extract_owner='worker' WHERE id=1",
    "UPDATE nara_assets SET extract_expires_at='2000-01-01' WHERE id=1",
    "UPDATE nara_rolls SET harvest_status='downloading'",
    "UPDATE nara_rolls SET harvest_owner='worker'",
    "UPDATE nara_rolls SET harvest_expires_at='2099-01-01'",
  ]) {
    db.run(reserve)
    for (const dryRun of [true, false])
      expect(() => importCardReadings(db, batch, dryRun)).toThrow(/claim.*8/i)
    expect(db.query('SELECT id FROM nsdap_members').all()).toEqual([])
    expect(db.query('SELECT id FROM nara_card_readings').all()).toEqual([])
    expect(importCardReadings(db, [free], true)).toBe(1)
    db.run("UPDATE nara_assets SET extract_status='extracted', extract_owner=NULL, extract_expires_at=NULL WHERE id=1")
    db.run("UPDATE nara_rolls SET harvest_status='stored', harvest_owner=NULL, harvest_expires_at=NULL")
  }
  expect(importCardReadings(db, batch)).toBe(2)
})

test('a downloading roll protects a paired exposure even if both lease fields are missing', () => {
  const pair = splitExposure()
  db.exec(`
    INSERT INTO nara_rolls(id,na_id,collection,roll_label,harvest_status) VALUES(1,123,'MFOK','A1','downloading');
    UPDATE nara_assets SET nara_roll_id=1;
  `)
  for (const dryRun of [true, false])
    expect(() => importCardReadings(db, [pair], dryRun)).toThrow(/claim.*9/i)
  expect(cardReviewQueue(db, 0, 5, 'repeats')).toEqual([])
  db.run("UPDATE nara_rolls SET harvest_status='stored'")
  expect(importCardReadings(db, [pair])).toBe(1)
})

test('repeated exposures wait for an outstanding claim on the original', () => {
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,1,75)')
  importCardReadings(db, [first, second])
  expect(importCardReadings(db, [repeat], true)).toBe(1)
  db.run("INSERT INTO htr_samples(nara_page_id,field,crop_key,claimed_by_name) VALUES(8,'name','original.png','Reader')")
  for (const dryRun of [true, false])
    expect(() => importCardReadings(db, [repeat], dryRun)).toThrow(/claim.*8/i)
  expect(db.query('SELECT repeat_of FROM nara_pages WHERE id=9').get()).toEqual({ repeat_of: null })
  db.run('UPDATE htr_samples SET claimed_by_name=NULL')
  expect(importCardReadings(db, [repeat])).toBe(1)
})
