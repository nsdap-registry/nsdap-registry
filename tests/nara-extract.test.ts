import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { claimExtraction, completeExtraction, extractionPlan, savePage, startExtraction } from '../app/Lib/nara-extract'

let db: Database
const reading = { text: 'test', driver: 'zig-ocr' as const, script: 'deu', confidence: 87 }
beforeEach(() => {
  db = new Database(':memory:')
  const directory = join(import.meta.dir, '..', 'database', 'migrations')
  for (const file of readdirSync(directory).filter(name => name.endsWith('.sql')).sort())
    db.exec(readFileSync(join(directory, file), 'utf8'))
  db.run(`INSERT INTO nara_assets (id,storage_key,sha256,bytes,extract_status)
    VALUES (1,'archive.pdf',?,100,'pending')`, ['a'.repeat(64)])
})
afterEach(() => db.close())

test('recovery resumes only the missing PDF pages and fences the previous worker', () => {
  const [asset] = extractionPlan(db, {})
  const first = claimExtraction(db, asset)!
  expect(claimExtraction(db, asset)).toBeNull()
  expect(startExtraction(db, first, 2).size).toBe(0)
  savePage(db, first, 2, reading)
  db.run("UPDATE nara_assets SET extract_expires_at='2000-01-01T00:00:00Z'")
  const next = claimExtraction(db, extractionPlan(db, {})[0])!
  expect(startExtraction(db, next, 2)).toEqual(new Set([2]))
  expect(() => savePage(db, first, 1, reading)).toThrow()
  expect(() => completeExtraction(db, first)).toThrow()
  expect(completeExtraction(db, next)).toBe('partial')
  const last = claimExtraction(db, extractionPlan(db, {})[0])!
  startExtraction(db, last, 2)
  savePage(db, last, 1, null)
  expect(completeExtraction(db, last)).toBe('extracted')
  expect(extractionPlan(db, {})).toHaveLength(0)
  expect(db.query('SELECT status FROM nara_pages WHERE page_number=1').get()).toEqual({ status: 'needs_review' })
})

test('a new reservation, an existing reading or a changed checksum blocks page writes', () => {
  const lease = claimExtraction(db, extractionPlan(db, {})[0])!
  startExtraction(db, lease, 3)
  db.run("INSERT INTO nara_pages (id,nara_asset_id,page_number) VALUES (1,1,1)")
  db.run("INSERT INTO htr_samples (field,crop_key,nara_page_id,claimed_by) VALUES ('name','test',1,'volunteer')")
  expect(() => savePage(db, lease, 1, reading)).toThrow()
  savePage(db, lease, 2, reading)
  expect(() => savePage(db, lease, 2, null)).toThrow()
  db.run("UPDATE nara_assets SET sha256='changed'")
  expect(() => savePage(db, lease, 3, reading)).toThrow()
  expect(db.query('SELECT page_number,raw_text FROM nara_pages ORDER BY 1').all()).toEqual([
    { page_number: 1, raw_text: null }, { page_number: 2, raw_text: 'test' },
  ])
})

test('a failed frame stays in the retry queue even with an extra page outside the PDF', () => {
  const lease = claimExtraction(db, extractionPlan(db, {})[0])!
  db.run("INSERT INTO nara_pages (nara_asset_id,page_number,extracted_at,status) VALUES (1,99,CURRENT_TIMESTAMP,'ok')")
  startExtraction(db, lease, 2)
  savePage(db, lease, 1, reading)
  expect(completeExtraction(db, lease, 'page 2: render failed')).toBe('failed')
  expect(extractionPlan(db, {})).toHaveLength(0)
  const retry = claimExtraction(db, extractionPlan(db, { retry: true })[0])!
  expect(startExtraction(db, retry, 2)).toEqual(new Set([1]))
  expect(completeExtraction(db, retry)).toBe('partial')
})
