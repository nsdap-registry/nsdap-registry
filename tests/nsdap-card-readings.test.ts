import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { importCardReadings, loadCardReadings } from '../app/Lib/nsdap-card-readings'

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

test('dry runs validate the complete batch and leave the database unchanged', () => {
  importCardReadings(db, [first, second], true)
  expect(db.query('SELECT * FROM nara_card_readings').all()).toEqual([])
  expect(db.query('SELECT given_name FROM nsdap_members').all()).toEqual([{ given_name: 'Anne' }])
})

test('wrong frame, altered source, invalid fields and competing readings abort the batch', () => {
  for (const change of [
    { page_number: 74 }, { asset_sha256: 'b'.repeat(64) }, { position: 1 }, { position: -1 },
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
