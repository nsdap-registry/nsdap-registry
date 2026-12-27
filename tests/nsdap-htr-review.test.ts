import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyNameReviews, pendingNameReviews } from '../app/Lib/nsdap-htr-review'
import { confirmedSamples } from '../app/Lib/nsdap-transcription'

let db: Database
let root: string

beforeEach(() => {
  db = new Database(':memory:')
  const dir = join(import.meta.dir, '..', 'database', 'migrations')
  for (const filename of readdirSync(dir).filter(name => name.endsWith('.sql')).sort())
    db.exec(readFileSync(join(dir, filename), 'utf8'))
  root = mkdtempSync(join(tmpdir(), 'nsdap-review-'))
  db.run("INSERT INTO nara_assets(id,storage_key,sha256) VALUES(1,'test.pdf',?)", ['a'.repeat(64)])
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(8,1,73)')
  for (const id of [1, 2]) {
    writeFileSync(join(root, id + '.png'), 'bytes' + id)
    db.run(`INSERT INTO htr_samples(id,uuid,nara_page_id,crop_key,field,machine_guess,status,card_position)
      VALUES(?,?,8,?,'name','Wrong','pending',?)`, [id, crypto.randomUUID(), 'crops/' + id + '.png', id === 2 ? 2 : null])
  }
})

afterEach(() => {
  db.close()
  rmSync(root, { recursive: true })
})

test('blind review preserves OCR and excludes its decisions from human training data', () => {
  const rows = pendingNameReviews(db, root, 0, 2)
  expect(rows).toHaveLength(2)
  expect(rows[0]).not.toHaveProperty('machine_guess')
  expect(rows[0]).toMatchObject({ id: 1, page_number: 73, card_position: null })
  expect(pendingNameReviews(db, root, 1, 1)[0]?.id).toBe(2)
  const input = [{ ...rows[0], bad_crop: 'Name clipped' }, { ...rows[1], transcription: 'Bär Anna' }]
  expect(applyNameReviews(db, root, input, true)).toEqual({ done: 1, bad_crop: 1 })
  expect(pendingNameReviews(db, root, 0, 2)).toHaveLength(2)
  expect(db.query('SELECT body FROM htr_notes').all()).toEqual([])
  applyNameReviews(db, root, input, false)
  expect(db.query('SELECT status, transcription, machine_guess, transcribed_by FROM htr_samples ORDER BY id').all()).toMatchObject([
    { status: 'bad_crop', transcription: null, machine_guess: 'Wrong', transcribed_by: 'htr:auto:visual-audit' },
    { status: 'done', transcription: 'Bär Anna', machine_guess: 'Wrong', transcribed_by: 'htr:auto:visual-audit' },
  ])
  expect(db.query('SELECT kind, target, body FROM htr_notes').get()).toEqual({ kind: 'crop_geometry', target: 'crops/1.png', body: 'Name clipped' })
  expect(confirmedSamples('name', db)).toEqual([])
  expect(() => applyNameReviews(db, root, input, false)).toThrow()
})

test('a changed crop, source or lease rolls back the whole batch', () => {
  const rows = pendingNameReviews(db, root, 0, 2).map(row => ({ ...row, transcription: 'Test Anna' }))
  for (const change of [
    "claimed_by='volunteer'", "claim_expires_at='2099-12-31'", "deferred_until='2099-12-31'",
    "status='done'", "transcription='Edited'", "transcribed_by='Volunteer'", 'derived_from_membership=3',
    'card_position=1', "crop_key='crops/new.png'", "field='birth_place'", "uuid='changed'",
  ]) {
    db.run('SAVEPOINT change')
    db.run('UPDATE htr_samples SET ' + change + ' WHERE id = 2')
    expect(() => applyNameReviews(db, root, rows, false)).toThrow()
    expect(db.query('SELECT status FROM htr_samples WHERE id = 1').get()).toEqual({ status: 'pending' })
    expect(pendingNameReviews(db, root, 0, 1)).toHaveLength(1)
    db.run('ROLLBACK TO change')
    db.run('RELEASE change')
  }
  for (const change of [
    { asset_sha256: 'b'.repeat(64) }, { page_number: 74 }, { nara_page_id: 9 }, { id: '2' },
    { crop_key: 'crops/../2.png' }, { bad_crop: 'Wrong strip' }, { transcription: '' },
    { transcription: 'One\nTwo' }, { transcription: 'Test ???' }, { position: 2 },
  ]) {
    expect(() => applyNameReviews(db, root, [rows[0], { ...rows[1], ...change }], false)).toThrow()
  }
  writeFileSync(join(root, '2.png'), 'different bytes')
  expect(() => applyNameReviews(db, root, rows, false)).toThrow()
  expect(db.query("SELECT id FROM htr_samples WHERE status='pending'").all()).toHaveLength(2)
})

test('review CLI reads a single file path and requires explicit apply', () => {
  const database = join(root, 'review.sqlite')
  db.run('VACUUM INTO ?', [database])
  const file = join(root, 'blind review.json')
  const run = (...args: string[]) => {
    const child = Bun.spawnSync(['./buddy', 'nsdap:htr:review', ...args], {
      cwd: join(import.meta.dir, '..'),
      env: { ...Bun.env, DB_DATABASE_PATH: database, NSDAP_CROP_DIR: root },
    })
    if (child.exitCode !== 0)
      throw new Error(child.stderr.toString() + child.stdout.toString())
    return JSON.parse(child.stdout.toString())
  }
  const rows = run('--after', '1', '--limit', '1')
  expect(rows).toEqual(pendingNameReviews(db, root, 1, 1))
  writeFileSync(file, JSON.stringify([{ ...rows[0], transcription: 'Bär Anna' }]))
  expect(run('--file', file)).toEqual({ applied: false, done: 1, bad_crop: 0 })
  expect(run('--file', file, '--apply')).toEqual({ applied: true, done: 1, bad_crop: 0 })
  expect(run('--after', '1')).toEqual([])
}, 30000)
