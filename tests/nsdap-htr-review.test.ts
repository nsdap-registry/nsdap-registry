import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { originalFrames } from '../app/Lib/nsdap-card-queue'
import { publishNameRecrop, renderNameRecrop } from '../app/Lib/nsdap-htr-recrop'
import { applyNameReviews, nameReviewSources, frameReviewStrips, recropSource } from '../app/Lib/nsdap-htr-review'
import { samplePlan } from '../app/Lib/nsdap-sample-plan'
import { confirmedSamples, transcriptionProgress } from '../app/Lib/nsdap-transcription'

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
  const rows = nameReviewSources(db, root, 0, 2)
  expect(rows).toHaveLength(2)
  expect(rows[0]).not.toHaveProperty('machine_guess')
  expect(rows[0]).toMatchObject({ id: 1, page_number: 73, card_position: null })
  expect(nameReviewSources(db, root, 1, 1)[0]?.id).toBe(2)
  const input = [{ ...rows[0], bad_crop: 'Name clipped' }, { ...rows[1], transcription: 'Bär Anna' }]
  expect(applyNameReviews(db, root, input, true)).toEqual({ done: 1, bad_crop: 1 })
  expect(nameReviewSources(db, root, 0, 2)).toHaveLength(2)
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

test('roll selection precedes pagination and rejects mixed review files atomically', () => {
  db.run("INSERT INTO nara_assets(id,storage_key,sha256) VALUES(2,'second.pdf',?)", ['b'.repeat(64)])
  db.run('INSERT INTO nara_pages(id,nara_asset_id,page_number) VALUES(9,2,73)')
  db.run('UPDATE htr_samples SET nara_page_id=9 WHERE id=2')
  const list = (asset: number, after = 0) => nameReviewSources(db, root, after, 1, 'pending', 'name', asset)
  expect(list(2)).toEqual([nameReviewSources(db, root, 0, 2)[1]])
  expect(list(2, 2)).toEqual([])
  expect(list(1, 1)).toEqual([])
  const input = [...list(2), ...list(1)].map(row => ({ ...row, transcription: 'Bär Anna' }))
  const apply = (asset: number, dryRun: boolean) => applyNameReviews(db, root, input, dryRun, 'pending', 'name', asset)
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => list(invalid)).toThrow('asset')
    expect(() => apply(invalid, false)).toThrow('asset')
  }
  for (const dryRun of [true, false]) {
    expect(() => apply(2, dryRun)).toThrow('Unavailable name sample 1')
    expect(nameReviewSources(db, root, 0, 2)).toHaveLength(2)
  }
  input.pop()
  expect(apply(2, false)).toEqual({ done: 1, bad_crop: 0 })
  expect(nameReviewSources(db, root, 0, 2, 'recheck', 'name', 1)).toEqual([])
  expect(nameReviewSources(db, root, 0, 2, 'recheck', 'name', 2)).toMatchObject([{ id: 2 }])
})

test('expired leases and deferrals return to blind review without overriding a renewed claim', () => {
  db.exec(`
    UPDATE htr_samples SET claimed_by='old', claimed_by_name='Anna', claim_expires_at='2020-09-01T12:00:00.000Z' WHERE id=1;
    UPDATE htr_samples SET deferred_until='2020-09-01T12:00:00.000Z' WHERE id=2;
  `)
  const rows = nameReviewSources(db, root, 0, 5)
  expect(rows.map(row => row.id)).toEqual([1, 2])
  expect(JSON.stringify(rows)).not.toMatch(/Anna|claimed_by|deferred_until/)
  const edits = rows.map(row => ({ ...row, transcription: 'Bär Eva' }))
  for (const expiry of ['2099-06-01', 'invalid', '']) {
    db.run('UPDATE htr_samples SET claim_expires_at=? WHERE id=2', [expiry])
    expect(() => applyNameReviews(db, root, edits, false)).toThrow(/Unavailable/)
    expect(db.query('SELECT claimed_by,status FROM htr_samples WHERE id=1').values()).toEqual([['old', 'pending']])
  }
  db.run('UPDATE htr_samples SET claim_expires_at=NULL WHERE id=2')
  expect(applyNameReviews(db, root, edits, false)).toEqual({ done: 2, bad_crop: 0 })
  expect(db.query('SELECT claimed_by,claimed_by_name,claim_expires_at,deferred_until FROM htr_samples').values())
    .toEqual([[null, null, null, null], [null, null, null, null]])
})

test('a changed crop, source or lease rolls back the whole batch', () => {
  const rows = nameReviewSources(db, root, 0, 2).map(row => ({ ...row, transcription: 'Test Anna' }))
  for (const change of [
    "claimed_by='volunteer'", "claim_expires_at='2099-12-31'", "deferred_until='2099-12-31'",
    "status='done'", "transcription='Edited'", "transcribed_by='Volunteer'", 'derived_from_membership=3',
    'card_position=1', "crop_key='crops/new.png'", "field='birth_place'", "uuid='changed'",
  ]) {
    db.run('SAVEPOINT change')
    db.run('UPDATE htr_samples SET ' + change + ' WHERE id = 2')
    expect(() => applyNameReviews(db, root, rows, false)).toThrow()
    expect(db.query('SELECT status FROM htr_samples WHERE id = 1').get()).toEqual({ status: 'pending' })
    expect(nameReviewSources(db, root, 0, 1)).toHaveLength(1)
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

function legacyReview() {
  writeFileSync(join(root, '1-p73-name.png'), 'original')
  db.run("UPDATE htr_samples SET crop_key='crops/1-p73-name.png' WHERE id=1")
  return { ...nameReviewSources(db, root, 0, 1)[0], transcription: 'Bär Anna', observed_position: 1 }
}

test('locating a legacy strip leaves only the opposite card open for sampling', () => {
  db.run('DELETE FROM htr_samples WHERE id=2')
  const row = legacyReview()
  const plan = samplePlan(db, 1, 'name', false)
  expect(plan.accepts(73, 2)).toBe(false)
  for (const observed_position of [1, 2]) {
    db.run('SAVEPOINT card')
    const input = [{ ...row, observed_position }]
    applyNameReviews(db, root, input, true)
    expect(plan.accepts(73, 2)).toBe(false)
    applyNameReviews(db, root, input, false)
    expect(db.query('SELECT card_position, crop_key, transcription FROM htr_samples').get())
      .toEqual({ card_position: observed_position, crop_key: row.crop_key, transcription: row.transcription })
    expect(plan.accepts(73, observed_position)).toBe(false)
    expect(plan.accepts(73, 3 - observed_position)).toBe(true)
    db.run('ROLLBACK TO card')
    db.run('RELEASE card')
  }
})

test('legacy positions require an original strip, a clear reading and a free slot', () => {
  const [unknown, located] = nameReviewSources(db, root, 0, 2)
  for (const row of [unknown, located])
    expect(() => applyNameReviews(db, root, [{ ...row, transcription: 'Bär Anna', observed_position: 1 }], false)).toThrow()
  const row = legacyReview()
  for (const observed_position of [null, false, '1', 0, 1.5, 3, 2])
    expect(() => applyNameReviews(db, root, [{ ...row, observed_position }], false)).toThrow()
  const [strip] = nameReviewSources(db, root, 0, 1)
  expect(() => applyNameReviews(db, root, [{ ...strip, observed_position: 1, bad_crop: 'Clipped' }], false)).toThrow()
  expect(() => applyNameReviews(db, root, [{ ...located, transcription: 'Mann Hans' }, { ...row, observed_position: 2 }], false)).toThrow()
  expect(nameReviewSources(db, root, 0, 2)).toHaveLength(2)
  db.run('UPDATE htr_samples SET card_position=NULL WHERE id=2')
  expect(() => applyNameReviews(db, root, [row], false)).toThrow()
  db.run("UPDATE htr_samples SET nara_page_id=NULL, crop_key='crops/1-p73-c1-name.png' WHERE id=2")
  expect(() => applyNameReviews(db, root, [row], false)).toThrow()
  db.run("UPDATE htr_samples SET nara_page_id=8, crop_key='crops/2.png', field='birth_place' WHERE id=2")
  expect(applyNameReviews(db, root, [row], false).done).toBe(1)
})

function partialLabels() {
  db.run(`UPDATE htr_samples SET card_position=id, status='done', transcription='Bär',
    transcribed_by='Anna', transcribed_at='2026-06-01'`)
  for (const id of [1, 2]) {
    db.run(`INSERT INTO nara_card_readings
      (nara_page_id,position,membership_number,surname,given_name,fields,asset_sha256,transcribed_by,uuid)
      VALUES(8,?,?,'Bär',?,'{"page_number":73}',?,'card reader',?)`,
    [id, 123456 + id, id === 1 ? 'Peter' : 'Eva Maria', 'a'.repeat(64), crypto.randomUUID()])
  }
}

test('original PDF completion review matches both positions without exposing the card text', () => {
  partialLabels()
  db.run('UPDATE nara_assets SET page_count=80')
  const options = { completeNames: true }
  const frames = originalFrames(db, 1, 1, 5, options)
  expect(frames).toEqual([{ nara_page_id: 8, page_number: 73, asset_sha256: 'a'.repeat(64) }])
  const strips = () => frameReviewStrips(db, root, 1, frames[0]!, 'name', false, 'complete').map(r => r.review)
  const expected = nameReviewSources(db, root, 0, 2, 'complete')
  expect(strips()).toEqual(expected)
  db.run("UPDATE htr_samples SET claimed_by='busy' WHERE id=1")
  expect(strips()).toEqual(expected.slice(1))
  db.run("DELETE FROM nara_card_readings WHERE position=2")
  expect(strips()).toEqual([])
  expect(originalFrames(db, 1, 1, 5, options)).toEqual([])
  for (const flag of ['single', 'pendingNames', 'recheckNames', 'unlocated'])
    expect(() => originalFrames(db, 1, 1, 5, { ...options, [flag]: true })).toThrow()
})

test('completion checks the whole line against the same position and retains contributor history', () => {
  partialLabels()
  const list = () => nameReviewSources(db, root, 0, 10, 'complete')
  const rows = list()
  expect(rows.map(r => r.id)).toEqual([1, 2])
  expect(JSON.stringify(rows)).not.toMatch(/Bär|Peter|Eva|Anna|card reader|123457/)
  expect(rows[0]?.revision_sha256).toBeString()
  expect(nameReviewSources(db, root, 0, 10, 'recheck')).toEqual([])
  expect(() => nameReviewSources(db, root, 0, 10, 'complete', 'geborene')).toThrow()
  expect(() => nameReviewSources(db, root, 0, 10, 'complete', 'name', 1, true)).toThrow()
  const input = [{ ...rows[0], transcription: 'B ä r Peter' }, { ...rows[1], transcription: 'Bär, Eva Maria.' }]
  const apply = (data: unknown, dryRun = false) => applyNameReviews(db, root, data, dryRun, 'complete')
  for (const transcription of ['Bär', 'Bär Eva', 'Bär Peter', 'Bär Evamaria', 'B är Eva Maria', 'Bär Eva Maria Dr.', 'Bar Eva Maria']) {
    expect(() => apply([input[0], { ...rows[1], transcription }])).toThrow()
    expect(list()).toEqual(rows)
  }
  expect(() => apply([{ ...rows[1], bad_crop: 'Missing' }])).toThrow()
  expect(() => apply([{ ...input[1], observed_position: 2 }])).toThrow()
  expect(apply(input, true)).toEqual({ done: 2, bad_crop: 0 })
  expect(list()).toEqual(rows)
  expect(db.query('SELECT * FROM htr_notes').get()).toBeNull()
  expect(apply(input)).toEqual({ done: 2, bad_crop: 0 })
  expect(list()).toEqual([])
  expect(confirmedSamples('name', db)).toEqual([])
  expect(db.query('SELECT transcription,transcribed_by,machine_guess FROM htr_samples ORDER BY id').all())
    .toEqual(input.map(row => ({ transcription: row.transcription, transcribed_by: 'htr:auto:visual-audit', machine_guess: 'Wrong' })))
  const notes = db.query<{ body: string }, []>("SELECT body FROM htr_notes WHERE status='applied' ORDER BY id").all()
  expect(notes).toHaveLength(2)
  expect(JSON.parse(notes[1]!.body)).toMatchObject({
    previous: { transcription: 'Bär', transcribed_by: 'Anna', transcribed_at: '2026-06-01', card_position: 2 },
    transcription: 'Bär, Eva Maria.', asset_sha256: 'a'.repeat(64), crop_sha256: rows[1]!.crop_sha256,
    card_reading_id: 2, revision_sha256: rows[1]!.revision_sha256,
  })
  expect(db.query('SELECT given_name FROM nara_card_readings ORDER BY position').all()).toEqual([{ given_name: 'Peter' }, { given_name: 'Eva Maria' }])
  expect(db.query('SELECT * FROM nsdap_members').get()).toBeNull()
  expect(() => apply(input)).toThrow()
})

test('completion rejects changed card evidence, leases and anything beyond a lone surname', () => {
  partialLabels()
  const list = () => nameReviewSources(db, root, 0, 10, 'complete')
  const rows = list()
  const input = [{ ...rows[0], transcription: 'Bär Peter' }]
  for (const change of [
    "htr_samples SET claimed_by='busy'", "htr_samples SET transcription='Bär Paul'", 'htr_samples SET card_position=NULL',
    "htr_samples SET transcribed_by='htr:auto:zig-ocr'", "htr_samples SET transcribed_by='Leo'",
    "nara_card_readings SET fields='{}'", "nara_card_readings SET fields='bad json'", "nara_card_readings SET surname='Bar'",
    "nara_card_readings SET given_name=NULL", "nara_card_readings SET given_name='Fritz'", "nara_card_readings SET asset_sha256='old'",
    "nara_card_readings SET transcribed_by='new reader'", "nara_card_readings SET membership_number=888999",
  ]) {
    db.run('SAVEPOINT modified')
    db.run('UPDATE ' + change + ' WHERE id=1')
    expect(list()).not.toEqual(rows)
    expect(() => applyNameReviews(db, root, input, false, 'complete')).toThrow()
    db.run('ROLLBACK TO modified')
    db.run('RELEASE modified')
  }
  db.run("UPDATE htr_samples SET transcription='Bär Eva' WHERE id=1")
  db.run("UPDATE nara_card_readings SET surname='Bär Eva' WHERE id=1")
  expect(nameReviewSources(db, root, 0, 1, 'complete', 'name', 1)).toEqual([rows[1]!])
  db.run("INSERT INTO nsdap_members(membership_number,surname,given_name) VALUES(123458,'Bär','Eva Maria')")
  db.run("INSERT INTO nsdap_disputes(nsdap_member_id,field,message) VALUES(1,'given_name','Requires review')")
  expect(list()).toEqual([])
  expect(() => applyNameReviews(db, root, [{ ...rows[1], transcription: 'Bär Eva Maria' }], false, 'complete')).toThrow()
})

test('blind rechecks preserve the previous AI reading and exclude volunteer work', () => {
  legacyReview()
  db.run("UPDATE htr_samples SET status='done', transcription='Alt Anna', transcribed_by='htr:auto:zig-ocr', transcribed_at='2026-03-01' WHERE id=1")
  db.run("UPDATE htr_samples SET status='done', transcription='Neu Karl', transcribed_by='volunteer', transcribed_at='2026-03-02' WHERE id=2")
  const rows = nameReviewSources(db, root, 0, 5, 'recheck')
  expect(rows).toHaveLength(1)
  expect(JSON.stringify(rows)).not.toContain('Alt Anna')
  expect(rows[0]).toHaveProperty('revision_sha256')
  const input = [{ ...rows[0], transcription: 'Neu Anna', observed_position: 1 }]
  expect(() => applyNameReviews(db, root, input, false)).toThrow()
  expect(() => applyNameReviews(db, root, [{ ...rows[0], bad_crop: 'Wrong' }], false, 'recheck')).toThrow()
  expect(() => applyNameReviews(db, root, [{ ...rows[0], transcription: 'Alt Anna' }], false, 'recheck')).toThrow()
  for (const change of [
    "transcription='Changed'", "transcribed_by='volunteer'", "transcribed_by='htr:auto:visual-audit'",
    "transcribed_at='later'", "claimed_by='active'", 'derived_from_membership=1',
  ]) {
    db.run('SAVEPOINT changed')
    db.run('UPDATE htr_samples SET ' + change + ' WHERE id=1')
    expect(() => applyNameReviews(db, root, input, false, 'recheck')).toThrow()
    db.run('ROLLBACK TO changed')
    db.run('RELEASE changed')
  }
  applyNameReviews(db, root, input, true, 'recheck')
  expect(db.query('SELECT body FROM htr_notes').get()).toBeNull()
  applyNameReviews(db, root, input, false, 'recheck')
  expect(db.query('SELECT transcription, transcribed_by, machine_guess, card_position FROM htr_samples WHERE id=1').get())
    .toEqual({ transcription: 'Neu Anna', transcribed_by: 'htr:auto:visual-audit', machine_guess: 'Wrong', card_position: 1 })
  const note = db.query<{ body: string }, []>("SELECT body FROM htr_notes WHERE kind='misreading' AND status='applied'").get()
  expect(JSON.parse(note!.body)).toMatchObject({ previous: { transcription: 'Alt Anna', transcribed_by: 'htr:auto:zig-ocr', transcribed_at: '2026-03-01', card_position: null } })
  expect(() => applyNameReviews(db, root, input, false, 'recheck')).toThrow()
})

test('blind rechecks include promoted vision and ensemble readings with matching machine evidence', () => {
  db.run("UPDATE htr_samples SET status='done', transcription='Alt Anna', machine_guess='Alt Anna', transcribed_at='2026-05-01'")
  db.run("UPDATE htr_samples SET transcribed_by='htr:auto:vision-v2' WHERE id=1")
  db.run("UPDATE htr_samples SET transcribed_by='htr:ensemble:vision-v3' WHERE id=2")
  const list = () => nameReviewSources(db, root, 0, 2, 'recheck')
  const rows = list()
  expect(rows.map(r => r.id)).toEqual([1, 2])
  expect(JSON.stringify(rows)).not.toMatch(/vision-v|Alt Anna/)
  expect(confirmedSamples('name', db)).toEqual([])
  const edits = rows.map(row => ({ ...row, transcription: 'Neu Anna' }))
  db.run("UPDATE htr_samples SET machine_guess='Other' WHERE id=2")
  expect(list()).toEqual(rows.slice(0, 1))
  expect(() => applyNameReviews(db, root, edits, false, 'recheck')).toThrow(/Unavailable/)
  db.run("UPDATE htr_samples SET machine_guess='Alt Anna' WHERE id=2")
  for (const reader of ['htr:auto:', 'htr:ensemble:', 'HTR:AUTO:vision', 'htr:automatic:vision', 'Anna']) {
    db.run('UPDATE htr_samples SET transcribed_by=? WHERE id=2', [reader])
    expect(list()).toEqual(rows.slice(0, 1))
  }
  db.run("UPDATE htr_samples SET transcribed_by='htr:ensemble:vision-v3' WHERE id=2")
  expect(applyNameReviews(db, root, edits, false, 'recheck')).toEqual({ done: 2, bad_crop: 0 })
  expect(list().map(r => r.id)).toEqual([1, 2])
  expect(confirmedSamples('name', db)).toEqual([])
})

test('a location alone retains the reader and timestamp', () => {
  legacyReview()
  db.run("UPDATE htr_samples SET status='done', transcription='Alt Anna', transcribed_by='htr:auto:zig-ocr', transcribed_at='2026-03-01' WHERE id=1")
  const [row] = nameReviewSources(db, root, 0, 1, 'recheck')
  applyNameReviews(db, root, [{ ...row, transcription: 'Alt Anna', observed_position: 1 }], false, 'recheck')
  expect(db.query('SELECT card_position, transcribed_by, transcribed_at FROM htr_samples WHERE id=1').get())
    .toEqual({ card_position: 1, transcribed_by: 'htr:auto:zig-ocr', transcribed_at: '2026-03-01' })
  expect(db.query('SELECT kind, status FROM htr_notes').get()).toEqual({ kind: 'confirmation', status: 'applied' })
})

test('a verified position can leave uncertain text pending and free the other card', () => {
  const list = () => nameReviewSources(db, root, 0, 5, 'locate-pending')
  expect(list()).toEqual([])
  legacyReview()
  db.run('DELETE FROM htr_samples WHERE id=2')
  const [row] = list()
  expect(row).toEqual(nameReviewSources(db, root, 0, 1)[0])
  const located = { ...row, observed_position: 2 }
  const apply = (input: unknown, dryRun = false) => applyNameReviews(db, root, input, dryRun, 'locate-pending')
  for (const extra of [{ transcription: 'Bär' }, { absent: 'blank' }, { bad_crop: 'Clipped' }])
    expect(() => apply([{ ...located, ...extra }])).toThrow()
  expect(() => apply([located, located])).toThrow()
  db.run("UPDATE htr_samples SET claimed_by='reader'")
  expect(() => apply([located])).toThrow()
  db.run("UPDATE htr_samples SET claim_expires_at='2020-09-01T12:00:00.000Z'")
  expect(apply([located], true)).toEqual({ done: 0, bad_crop: 0, located: 1 })
  expect(db.query('SELECT claimed_by FROM htr_samples').get()).toEqual({ claimed_by: 'reader' })
  expect(list()).toEqual([row])
  expect(db.query('SELECT * FROM htr_notes').all()).toEqual([])
  apply([located])
  expect(list()).toEqual([])
  expect(db.query('SELECT claimed_by,claim_expires_at FROM htr_samples').values()).toEqual([[null, null]])
  expect(nameReviewSources(db, root, 0, 1)).toEqual([{ ...row, card_position: 2 }])
  expect(db.query('SELECT status, machine_guess, transcription, transcribed_by, transcribed_at FROM htr_samples').get())
    .toEqual({ status: 'pending', machine_guess: 'Wrong', transcription: null, transcribed_by: null, transcribed_at: null })
  expect(db.query('SELECT kind, status FROM htr_notes').all()).toEqual([{ kind: 'crop_geometry', status: 'applied' }])
  const plan = samplePlan(db, 1, 'name', false)
  expect(plan.accepts(73, 1)).toBe(true)
  expect(plan.accepts(73, 2)).toBe(false)
  expect(() => applyNameReviews(db, root, [{ ...row, transcription: 'Bär' }], false)).toThrow()
})

test('position-only review cannot edit confirmed text or claim credit for it', () => {
  legacyReview()
  db.run("UPDATE htr_samples SET status='done', transcription='Bär', transcribed_by='volunteer', transcribed_at='2026-03-01'")
  const original = confirmedSamples('name', db)
  const rows = nameReviewSources(db, root, 0, 5, 'locate')
  expect(rows).toHaveLength(1)
  expect(JSON.stringify(rows)).not.toContain('volunteer')
  const [row] = rows
  const located = { ...row, observed_position: 1 }
  for (const invalid of [row, { ...located, observed_position: 2 }, { ...located, transcription: 'Bär' }, { ...located, bad_crop: 'Clipped' }])
    expect(() => applyNameReviews(db, root, [invalid], false, 'locate')).toThrow()
  expect(applyNameReviews(db, root, [located], true, 'locate')).toEqual({ done: 0, bad_crop: 0, located: 1 })
  expect(nameReviewSources(db, root, 0, 5, 'locate')).toEqual(rows)
  applyNameReviews(db, root, [located], false, 'locate')
  expect(nameReviewSources(db, root, 0, 5, 'locate')).toEqual([])
  expect(confirmedSamples('name', db)).toEqual(original)
  expect(db.query('SELECT kind, status FROM htr_notes').get()).toEqual({ kind: 'crop_geometry', status: 'applied' })
  expect(() => applyNameReviews(db, root, [located], false, 'locate')).toThrow()
})

test('optional surnames have independent positions and a documented absence is never a label', () => {
  for (const field of ['geborene', 'verehelichte']) {
    const key = '1-p73-' + field + '.png'
    writeFileSync(join(root, key), field)
    db.run(`INSERT INTO htr_samples(uuid,nara_page_id,crop_key,field,machine_guess,status)
      VALUES(?,8,?,?,'Berlin','pending')`, [crypto.randomUUID(), 'crops/' + key, field])
    const rows = nameReviewSources(db, root, 0, 10, 'pending', field)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ field, crop_key: 'crops/' + key })
    expect(rows[0]).not.toHaveProperty('machine_guess')
    const review = { ...rows[0], observed_position: 2, absent: 'birth_place' }
    expect(() => applyNameReviews(db, root, [review], false)).toThrow()
    for (const change of [
      { absent: 'unknown' }, { field: 'name' }, { transcription: 'Berlin' }, { observed_position: null },
    ])
      expect(() => applyNameReviews(db, root, [{ ...review, ...change }], false, 'pending', field)).toThrow()
    expect(() => applyNameReviews(db, root, [{ ...rows[0], absent: 'blank' }], false, 'pending', field)).toThrow()
    expect(() => applyNameReviews(db, root, [{ ...rows[0], transcription: 'Huber' }], false, 'pending', field)).toThrow()
    expect(applyNameReviews(db, root, [review], true, 'pending', field)).toEqual({ done: 0, bad_crop: 0, absent: 1 })
    expect(nameReviewSources(db, root, 0, 10, 'pending', field)).toEqual(rows)
    db.run("UPDATE htr_samples SET claimed_by='volunteer' WHERE field=?", [field])
    expect(() => applyNameReviews(db, root, [review], false, 'pending', field)).toThrow()
    db.run('UPDATE htr_samples SET claimed_by=NULL WHERE field=?', [field])
    applyNameReviews(db, root, [review], false, 'pending', field)
    expect(db.query('SELECT * FROM htr_samples WHERE field=?').get(field))
      .toMatchObject({ card_position: 2, status: 'absent', transcription: null, machine_guess: 'Berlin', transcribed_by: 'htr:auto:visual-audit' })
    const note = db.query<{ body: string }, [string]>("SELECT body FROM htr_notes WHERE target=? AND status='applied'").get(review.crop_key)
    expect(JSON.parse(note!.body)).toMatchObject({ field, absent: 'birth_place', card_position: 2, crop_sha256: review.crop_sha256 })
    expect(confirmedSamples(field, db)).toEqual([])
  }
  expect(transcriptionProgress({ database: db })).toMatchObject({ absent: 2, pending: 2, confirmed: 0 })
  expect(() => nameReviewSources(db, root, 0, 5, 'pending', 'profession')).toThrow()
  legacyReview()
  const [name] = nameReviewSources(db, root, 0, 1)
  expect(() => applyNameReviews(db, root, [{ ...name, observed_position: 1, absent: 'blank' }], false)).toThrow()
})

function reviewCli(command = 'nsdap:htr:review') {
  const database = join(root, 'review.sqlite')
  db.run('VACUUM INTO ?', [database])
  const file = join(root, 'blind review.json')
  const run = (...args: string[]) => {
    const child = Bun.spawnSync(['./buddy', command, ...args], {
      cwd: join(import.meta.dir, '..'),
      env: { ...Bun.env, DB_DATABASE_PATH: database, NSDAP_CROP_DIR: root },
    })
    if (child.exitCode !== 0)
      throw new Error(child.stderr.toString() + child.stdout.toString())
    return JSON.parse(child.stdout.toString())
  }
  return { run, file }
}

test('review CLI reads a single file path and requires explicit apply', () => {
  const { run, file } = reviewCli()
  expect(run('--asset', '2')).toEqual([])
  const rows = run('--asset', '1', '--after', '1', '--limit', '1')
  expect(rows).toEqual(nameReviewSources(db, root, 1, 1))
  writeFileSync(file, JSON.stringify([{ ...rows[0], transcription: 'Bär Anna' }]))
  expect(() => run('--asset', '2', '--file', file, '--apply')).toThrow()
  expect(run('--file', file)).toEqual({ applied: false, done: 1, bad_crop: 0 })
  expect(run('--file', file, '--apply')).toEqual({ applied: true, done: 1, bad_crop: 0 })
  expect(run('--after', '1')).toEqual([])
}, 30000)

test('unlocated reviews skip positioned cards before pagination and reject mixed files', () => {
  const review = legacyReview()
  db.run('UPDATE htr_samples SET id=3 WHERE id=1')
  const [known, unknown] = nameReviewSources(db, root, 0, 2)
  const { run, file } = reviewCli()
  expect(run('--unlocated', '--asset', '1', '--limit', '1')).toEqual([unknown])
  expect(nameReviewSources(db, root, 3, 1, 'pending', 'name', 1, true)).toEqual([])
  const input = [{ ...review, id: 3 }]
  const mixed = [...input, { ...known, transcription: 'Bär Eva' }]
  writeFileSync(file, JSON.stringify(mixed))
  expect(() => run('--unlocated', '--file', file, '--apply')).toThrow('Unavailable name sample 2')
  expect(run()).toEqual([known, unknown])
  expect(() => applyNameReviews(db, root, mixed, true, 'pending', 'name', 1, true)).toThrow('Unavailable name sample 2')
  expect(applyNameReviews(db, root, input, false, 'pending', 'name', 1, true)).toEqual({ done: 1, bad_crop: 0 })
  expect(nameReviewSources(db, root, 0, 2, 'recheck', 'name', 1, true)).toEqual([])
  expect(nameReviewSources(db, root, 0, 2, 'recheck')).toMatchObject([{ id: 3, card_position: 1 }])
}, 30000)

test('review CLI distinguishes rechecking a reading from locating it', () => {
  applyNameReviews(db, root, [{ ...nameReviewSources(db, root, 1, 1)[0], transcription: 'Bär Anna' }], false)
  const { run } = reviewCli()
  expect(run('--recheck')).toMatchObject([{ id: 2, revision_sha256: expect.any(String) }])
  expect(run('--locate')).toEqual([])
  expect(() => run('--locate', '--recheck')).toThrow()
}, 30000)

test('review CLI completes a positioned surname only through explicit completion review', () => {
  partialLabels()
  const { run, file } = reviewCli()
  const [row] = run('--complete-names', '--asset', '1', '--limit', '1')
  expect(row).toEqual(nameReviewSources(db, root, 0, 1, 'complete')[0])
  writeFileSync(file, JSON.stringify([{ ...row, transcription: 'Bär Peter' }]))
  expect(() => run('--complete-names', '--recheck')).toThrow('Choose')
  expect(() => run('--recheck', '--file', file)).toThrow('Unavailable')
  expect(run('--complete-names', '--file', file)).toEqual({ applied: false, done: 1, bad_crop: 0 })
  expect(run('--complete-names', '--file', file, '--apply')).toEqual({ applied: true, done: 1, bad_crop: 0 })
  expect(run('--complete-names').map((r: { id: number }) => r.id)).toEqual([2])
}, 30000)

test('review CLI separates pending positions from completed readings', () => {
  legacyReview()
  const { run, file } = reviewCli()
  const [row] = run('--locate-pending')
  expect(row).toMatchObject({ id: 1, card_position: null })
  for (const flag of ['--locate', '--recheck'])
    expect(() => run('--locate-pending', flag)).toThrow()
  writeFileSync(file, JSON.stringify([{ ...row, observed_position: 1 }]))
  expect(run('--locate-pending', '--file', file, '--apply')).toEqual({ applied: true, done: 0, bad_crop: 0, located: 1 })
  expect(run('--locate-pending')).toEqual([])
  expect(run()[0]).toEqual({ ...row, card_position: 1 })
}, 30000)

test('review CLI applies a birth surname to its own queue', () => {
  writeFileSync(join(root, '1-p73-geborene.png'), 'birth surname')
  db.run(`INSERT INTO htr_samples(uuid,nara_page_id,crop_key,field,status)
    VALUES(?,8,'crops/1-p73-geborene.png','geborene','pending')`, [crypto.randomUUID()])
  const { run, file } = reviewCli()
  const [birth] = run('--field', 'geborene')
  expect(birth).toMatchObject({ field: 'geborene', crop_key: 'crops/1-p73-geborene.png' })
  writeFileSync(file, JSON.stringify([{ ...birth, transcription: 'Bär', observed_position: 2 }]))
  expect(run('--field', 'geborene', '--file', file, '--apply')).toMatchObject({ applied: true, done: 1 })
  expect(run('--field', 'geborene')).toEqual([])
}, 30000)

test('original frame matching reads only eligible strips on this roll and page', () => {
  const list = (asset: number, page: number, unlocated = false) => frameReviewStrips(db, root, asset, {
    nara_page_id: page, page_number: 73, asset_sha256: 'a'.repeat(64),
  }, 'name', unlocated)
  expect(list(1, 8).map(s => s.id)).toEqual([1, 2])
  expect(list(1, 8).map(s => s.review)).toEqual(nameReviewSources(db, root, 0, 2))
  expect(list(2, 8)).toEqual([])
  expect(list(1, 7)).toEqual([])
  const [one] = list(1, 8, true)
  expect(one?.bytes.toString()).toBe('bytes1')
  expect(one?.crop_sha256).toBe(nameReviewSources(db, root, 0, 1)[0]?.crop_sha256)
  expect(one).not.toHaveProperty('machine_guess')
  db.run("UPDATE htr_samples SET claimed_by='someone' WHERE id=1")
  expect(list(1, 8, true)).toEqual([])
  expect(list(1, 8).map(s => s.id)).toEqual([2])
  db.run("UPDATE htr_samples SET crop_key='crops/../../outside.png' WHERE id=2")
  expect(() => list(1, 8)).toThrow('Invalid name source')
})

test('original frame rechecks bind the same blind revision and reject edits after rendering', () => {
  const frame = { nara_page_id: 8, page_number: 73, asset_sha256: 'a'.repeat(64) }
  const list = () => frameReviewStrips(db, root, 1, frame, 'name', false, 'recheck')
  db.run("UPDATE htr_samples SET status='done', transcription='Hidden', transcribed_at='2026-05-01', transcribed_by='htr:auto:zig-ocr'")
  db.run("UPDATE htr_samples SET transcribed_by='volunteer' WHERE id=1")
  const reviews = list().map(s => s.review)
  expect(reviews).toEqual(nameReviewSources(db, root, 0, 2, 'recheck'))
  expect(reviews).toHaveLength(1)
  expect(reviews[0]?.id).toBe(2)
  expect(reviews[0]?.revision_sha256).toMatch(/^[a-f0-9]{64}$/)
  expect(JSON.stringify(reviews)).not.toMatch(/Hidden|Wrong|zig-ocr/)
  const correction = [{ ...reviews[0], transcription: 'Bär Anna' }]
  expect(applyNameReviews(db, root, correction, true, 'recheck')).toMatchObject({ done: 1 })
  db.run("UPDATE htr_samples SET transcription='Changed' WHERE id=2")
  expect(() => applyNameReviews(db, root, correction, false, 'recheck')).toThrow(/Mismatched/)
  db.run("UPDATE htr_samples SET claimed_by='busy' WHERE id=2")
  expect(list()).toEqual([])
})

test('a rendered page cannot supply review evidence after a roll or page change', () => {
  const frame = { nara_page_id: 8, page_number: 73, asset_sha256: 'a'.repeat(64) }
  const list = () => frameReviewStrips(db, root, 1, frame, 'geborene')
  expect(list()).toEqual([])
  db.run("UPDATE htr_samples SET field='geborene' WHERE id=2")
  const review = list()[0]!.review
  expect(review).toMatchObject({ id: 2, field: 'geborene', card_position: 2, ...frame })
  expect(applyNameReviews(db, root, [{ ...review, transcription: 'Bär' }], true, 'pending', 'geborene')).toMatchObject({ done: 1 })
  db.run('UPDATE nara_pages SET page_number=74')
  expect(list).toThrow('changed')
  db.run('UPDATE nara_pages SET page_number=73')
  db.run('UPDATE nara_assets SET sha256=?', ['b'.repeat(64)])
  expect(list).toThrow('changed')
})

test('recrop sources require an uncontested card and an exclusive located surname', () => {
  partialLabels()
  const source = () => recropSource(db, root, 1)
  const original = source()
  expect({ ...original.review }).toMatchObject({ id: 1, nara_asset_id: 1, page_number: 73, card_position: 1,
    crop_sha256: Bun.SHA256.hash('bytes1', 'hex'), revision_sha256: expect.any(String) })
  expect(JSON.stringify(original.review)).not.toMatch(/Peter|Bär|Anna|123457|reader/)
  expect(original.bytes.toString()).toBe('bytes1')
  expect(() => recropSource(db, root, 0)).toThrow()
  expect(() => recropSource(db, root, 9)).toThrow()
  for (const sql of [
    "UPDATE htr_samples SET transcription='Bär Peter' WHERE id=1",
    "UPDATE htr_samples SET status='pending' WHERE id=1",
    "UPDATE htr_samples SET claimed_by='reader' WHERE id=1",
    "UPDATE htr_samples SET deferred_until='2099-01-01' WHERE id=1",
    'UPDATE htr_samples SET derived_from_membership=111111 WHERE id=1',
    'UPDATE htr_samples SET card_position=NULL WHERE id=1',
    'UPDATE htr_samples SET card_position=NULL WHERE id=2',
    'UPDATE htr_samples SET card_position=1 WHERE id=2',
    "UPDATE htr_samples SET nara_page_id=NULL, crop_key='crops/1-p73-c1-name.png' WHERE id=2",
    "UPDATE nara_pages SET repeat_of='other'",
    "UPDATE nara_pages SET partial_cards='[]'",
    "UPDATE nara_card_readings SET fields='{}'",
    "UPDATE nara_card_readings SET asset_sha256='old'",
    "UPDATE nara_card_readings SET given_name=NULL",
    "UPDATE htr_samples SET transcribed_by='htr:auto:vision' WHERE id=1",
    "INSERT INTO nsdap_members(id,membership_number,surname,given_name) VALUES(5,123457,'Bär','Peter'); INSERT INTO nsdap_disputes(nsdap_member_id,field,message) VALUES(5,'surname','check')",
  ]) {
    db.run('SAVEPOINT change')
    db.exec(sql)
    expect(source).toThrow(/Unavailable/)
    db.run('ROLLBACK TO change')
    db.run('RELEASE change')
  }
  db.run("UPDATE htr_samples SET transcribed_by='htr:auto:zig-ocr' WHERE id=1")
  expect(source().review.revision_sha256).not.toEqual(original.review.revision_sha256)
  expect(nameReviewSources(db, root, 0, 2, 'complete').map(r => r.id)).toEqual([2])
})

test('recrop preview rejects the wrong original before creating any image', async () => {
  partialLabels()
  const pdf = join(root, 'other.pdf')
  writeFileSync(pdf, 'other roll')
  await expect(renderNameRecrop(db, root, 1, pdf)).rejects.toThrow('PDF checksum mismatch')
  expect(db.query('SELECT status, transcription FROM htr_samples WHERE id=1').get()).toEqual({ status: 'done', transcription: 'Bär' })
  expect(db.query('SELECT * FROM htr_notes').get()).toBeNull()
  expect(readFileSync(join(root, '1.png'), 'utf8')).toBe('bytes1')
})

function recropFixture() {
  partialLabels()
  const { review } = recropSource(db, root, 1)
  const candidate = Buffer.from('wider')
  const draft = { candidate, review: { ...review, frame_sha256: 'd'.repeat(64), dpi: 200,
    original: { x: 20, y: 100, w: 160, h: 30 }, bounds: { x: 20, y: 100, w: 220, h: 36 },
    replacement_sha256: Bun.SHA256.hash(candidate, 'hex') } }
  const input = { ...draft.review, transcription: 'Bär Peter' }
  const key = '1-p73-c1-name-r' + input.replacement_sha256 + '.png'
  const run = (dryRun = false) => publishNameRecrop(db, root, draft, input, dryRun)
  return { draft, input, run, key }
}

test('recrop retains the old contributor and keeps the new reading outside training', () => {
  const { run, input, key } = recropFixture()
  expect(run(true)).toEqual({ applied: false, crop_key: 'crops/' + key })
  expect(db.query('SELECT status FROM htr_samples WHERE id=1').get()).toEqual({ status: 'done' })
  expect(readdirSync(root).sort()).toEqual(['1.png', '2.png'])
  expect(db.query('SELECT * FROM htr_notes').get()).toBeNull()
  expect(run()).toEqual({ applied: true, crop_key: 'crops/' + key })
  expect(readFileSync(join(root, key), 'utf8')).toBe('wider')
  expect(readFileSync(join(root, '1.png'), 'utf8')).toBe('bytes1')
  expect(db.query('SELECT * FROM htr_samples WHERE id=1').get()).toMatchObject({
    status: 'bad_crop', transcription: 'Bär', transcribed_by: 'Anna', transcribed_at: '2026-06-01', machine_guess: 'Wrong',
  })
  const published = db.query('SELECT * FROM htr_samples WHERE crop_key=?').get('crops/' + key)
  expect(published).toMatchObject({ status: 'done', transcription: 'Bär Peter', transcribed_by: 'htr:auto:visual-audit',
    card_position: 1, nara_page_id: 8, machine_guess: null })
  expect(confirmedSamples('name', db).map(s => s.crop_key)).toEqual(['crops/2.png'])
  const note = db.query<{ body: string }, []>("SELECT body FROM htr_notes WHERE kind='crop_geometry' AND status='applied' AND target='crops/1.png'").get()
  expect(JSON.parse(note!.body)).toMatchObject({ ...input, replacement_key: 'crops/' + key, card_reading_id: 1,
    previous: { transcribed_by: 'Anna', transcription: 'Bär', transcribed_at: '2026-06-01' } })
  expect(() => run()).toThrow(/Unavailable/)
})

test('recrop rejects edits to the preview, stale evidence and concurrent reservations', () => {
  const { draft, input, run } = recropFixture()
  for (const change of [{ bounds: { ...input.bounds, x: 50 } }, { original: null }, { id: 2 }, { dpi: 300 },
    { frame_sha256: 'old' }, { replacement_sha256: 'old' }, { revision_sha256: 'old' }, { observed_position: 1 },
    { transcription: 'Bär' }, { transcription: 'Bär Eva Maria' }, { transcription: 'Bär Peter?' }, { transcription: 5 }])
    expect(() => publishNameRecrop(db, root, draft, { ...input, ...change }, false)).toThrow()
  expect(() => publishNameRecrop(db, root, { ...draft, candidate: Buffer.from('changed') }, input, false)).toThrow()
  for (const sql of [
    "UPDATE nara_card_readings SET given_name='Karl'",
    "UPDATE htr_samples SET transcribed_by='Other' WHERE id=1",
    "UPDATE htr_samples SET claimed_by='reader' WHERE id=1",
    'UPDATE htr_samples SET card_position=1 WHERE id=2',
  ]) {
    db.run(sql)
    expect(() => run()).toThrow()
    db.run("UPDATE nara_card_readings SET given_name='Peter' WHERE position=1")
    db.run("UPDATE htr_samples SET transcribed_by='Anna', claimed_by=NULL, card_position=id")
  }
  writeFileSync(join(root, '1.png'), 'changed')
  expect(() => run()).toThrow()
  expect(readdirSync(root).sort()).toEqual(['1.png', '2.png'])
  expect(db.query('SELECT * FROM htr_notes').get()).toBeNull()
})

test('recrop publication rolls back without deleting an existing image', () => {
  const { run, key } = recropFixture()
  writeFileSync(join(root, key), 'existing')
  expect(() => run(true)).toThrow()
  expect(() => run()).toThrow()
  expect(readFileSync(join(root, key), 'utf8')).toBe('existing')
  rmSync(join(root, key))
  db.exec("CREATE TRIGGER reject_note BEFORE INSERT ON htr_notes BEGIN SELECT RAISE(ABORT,'note failed'); END")
  expect(() => run()).toThrow(/note failed/)
  expect(readdirSync(root).sort()).toEqual(['1.png', '2.png'])
  expect(db.query('SELECT status FROM htr_samples ORDER BY id').all()).toEqual([{ status: 'done' }, { status: 'done' }])
})

test('a recrop commit failure removes only its newly linked image', () => {
  const { run, key } = recropFixture()
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TEMP TABLE audit_guard (id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE audit_link (id INTEGER REFERENCES audit_guard(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER delayed_check AFTER INSERT ON htr_notes BEGIN INSERT INTO audit_link VALUES(1); END;
  `)
  expect(() => run()).toThrow(/FOREIGN KEY/)
  expect(db.inTransaction).toBe(false)
  expect(() => readFileSync(join(root, key))).toThrow()
  expect(readdirSync(root).sort()).toEqual(['1.png', '2.png'])
  expect(db.query('SELECT * FROM htr_notes').get()).toBeNull()
  expect(db.query('SELECT status FROM htr_samples ORDER BY id').all()).toEqual([{ status: 'done' }, { status: 'done' }])
})

test('recrop CLI requires an explicit choice between preview and reviewed input', () => {
  const { run } = reviewCli('nsdap:htr:recrop')
  for (const flags of [[], ['--apply'], ['--preview', 'strip.png', '--apply'], ['--file', 'input.json', '--preview', 'strip.png']])
    expect(() => run('--sample', '1', '--pdf', 'roll.pdf', ...flags)).toThrow(/Provide --sample/)
}, 30000)
