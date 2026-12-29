import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { loadReview, saveReview } from '../app/Lib/nsdap-review'

let db: Database
let root: string
const now = new Date('2026-12-01T12:00:00.000Z')

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nsdap-review-'))
  db = new Database(join(root, 'review.sqlite'), { create: true })
  const dir = join(import.meta.dir, '..', 'database', 'migrations')
  for (const name of readdirSync(dir).filter(n => n.endsWith('.sql')).sort())
    db.exec(readFileSync(join(dir, name), 'utf8'))
  for (let id = 1; id <= 3; id++) {
    writeFileSync(join(root, id + '.png'), 'image' + id)
    db.run(`INSERT INTO htr_samples(id,uuid,crop_key,field,machine_guess,status)
      VALUES(?,?,?,'name','Guess','pending')`, [id, crypto.randomUUID(), 'crops/' + id + '.png'])
  }
})

afterEach(() => {
  db.close()
  rmSync(root, { recursive: true, force: true })
})

function edit() {
  const { sample } = loadReview(db, root, '', 0, now)
  return { id: sample!.uuid, revision: sample!.revision, workerName: 'Anna', text: 'Bär Eva', status: 'done' }
}

test('two open reviews cannot overwrite one another, even with the same timestamp', () => {
  const other = new Database(join(root, 'review.sqlite'))
  try {
    const first = edit()
    const second = { ...edit(), workerName: 'Lisa', text: 'Different' }
    expect(saveReview(first, root, db, now)).toBe('saved')
    expect(saveReview(second, root, other, now)).toBe('conflict')
    expect(db.query('SELECT transcription,transcribed_by,machine_guess FROM htr_samples WHERE id=1').get())
      .toEqual({ transcription: 'Bär Eva', transcribed_by: 'Anna', machine_guess: 'Guess' })
    const revised = { ...edit(), status: 'illegible', workerName: 'Lisa' }
    expect(saveReview(revised, root, other, now)).toBe('saved')
    expect(saveReview(revised, root, db, now)).toBe('conflict')
    expect(db.query('SELECT status,transcription FROM htr_samples WHERE id=1').get()).toEqual({ status: 'illegible', transcription: null })
    const note = db.query<{ body: string }, []>('SELECT body FROM htr_notes ORDER BY id DESC LIMIT 1').get()
    expect(JSON.parse(note!.body)).toMatchObject({ previous: { transcription: 'Bär Eva', transcribed_by: 'Anna' }, reviewed_by: 'Lisa' })
  }
  finally {
    other.close()
  }
})

test('queue counts and navigation exclude busy and deferred work, including claims acquired after display', () => {
  const input = edit()
  db.exec(`
    UPDATE htr_samples SET claimed_by='worker', claimed_by_name='Lisa', claim_expires_at='2026-12-01T12:01:00.000Z' WHERE id=1;
    UPDATE htr_samples SET deferred_until='2026-12-01T12:02:00.000Z' WHERE id=2;
  `)
  expect(saveReview(input, root, db, now)).toBe('conflict')
  expect(loadReview(db, root, 'pending', 5, now)).toMatchObject({ counts: { pending: 1 }, index: 0, sample: { crop_key: 'crops/3.png' } })
  expect(loadReview(db, root, 'done', 0, now).sample).toBeNull()
  const later = new Date('2026-12-01T12:03:00.000Z')
  const { sample, counts } = loadReview(db, root, 'pending', 0, later)
  expect(counts.pending).toBe(3)
  expect(saveReview(input, root, db, later)).toBe('conflict')
  expect(saveReview({ ...input, revision: sample!.revision }, root, db, later)).toBe('saved')
  expect(db.query('SELECT claimed_by,claimed_by_name,claim_expires_at FROM htr_samples WHERE id=1').values()).toEqual([[null, null, null]])
})

test('a revision binds the page, position, image, source text and reading', () => {
  const input = edit()
  for (const change of [
    "machine_guess='New'", "transcription='Other'", "field='geborene'", "field_ocr='New'",
    "status='illegible'", "transcribed_by='Karl'", 'card_position=2', "uuid='replacement'",
    "deferred_until='2027-01-01'", "claimed_by='incomplete'", 'derived_from_membership=123',
  ]) {
    db.exec('SAVEPOINT changed')
    db.exec('UPDATE htr_samples SET ' + change + ' WHERE id=1')
    expect(saveReview(input, root, db, now)).toBe('conflict')
    db.exec('ROLLBACK TO changed; RELEASE changed')
  }
  writeFileSync(join(root, '1.png'), 'changed')
  expect(saveReview(input, root, db, now)).toBe('conflict')
  unlinkSync(join(root, '1.png'))
  expect(saveReview(input, root, db, now)).toBe('conflict')
  expect(db.query('SELECT count(*) FROM htr_notes').values()).toEqual([[0]])
})

test('missing revisions, invalid submissions and failed history writes leave the reading intact', () => {
  const input = edit()
  for (const patch of [{ revision: '' }, { status: 'absent' }, { text: ' ' }, { text: 'a\nb' }, { workerName: 'htr:auto:vision' }])
    expect(saveReview({ ...input, ...patch }, root, db, now)).not.toBe('saved')
  expect(saveReview(input, root, db, now)).toBe('saved')
  const correction = { ...edit(), text: 'Another reading' }
  db.exec('DROP TABLE htr_notes')
  expect(() => saveReview(correction, root, db, now)).toThrow()
  expect(db.query('SELECT transcription FROM htr_samples WHERE id=1').values()).toEqual([['Bär Eva']])
})
