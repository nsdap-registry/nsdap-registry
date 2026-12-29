import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { isSafeFieldPattern } from '../app/Actions/Transcribe/ManageLabelAction'
import {
  claimTranscription as claimWithInvite,
  confirmedSamples,
  createTranscriptionSession,
  importGroundTruth,
  pendingMachineSamples,
  readCookieFromHeader,
  readRollPages,
  readTranscriptionSession,
  saveMachineGuesses,
  saveMachineReading,
  saveTranscription as saveWithInvite,
  transcriptionInviteToken,
  transcriptionProgress,
} from '../app/Lib/nsdap-transcription'

const database = new Database(':memory:')
const now = new Date('2026-09-06T16:00:00.000Z')
const inviteSecret = 'a-test-secret-that-is-not-used-outside-this-suite'
const inviteToken = transcriptionInviteToken(inviteSecret)

function claimTranscription(workerToken: string, workerName: string, options: Parameters<typeof claimWithInvite>[2] = {}) {
  return claimWithInvite(workerToken, workerName, { inviteSecret, inviteToken, ...options })
}

function saveTranscription(options: Parameters<typeof saveWithInvite>[0]) {
  return saveWithInvite({ inviteSecret, inviteToken, ...options })
}

database.run(`
  CREATE TABLE htr_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid TEXT NOT NULL UNIQUE,
    field TEXT NOT NULL,
    crop_key TEXT NOT NULL UNIQUE,
    transcription TEXT,
    derived_from_membership INTEGER,
    machine_guess TEXT,
    card_position INTEGER,
    field_ocr TEXT,
    status TEXT,
    transcribed_at TEXT,
    claimed_by TEXT,
    claimed_by_name TEXT,
    claim_expires_at TEXT,
    transcribed_by TEXT,
    deferred_until TEXT,
    nara_page_id INTEGER,
    updated_at TEXT
  )
`)

database.run(`
  CREATE TABLE htr_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    target TEXT,
    status TEXT,
    created_at TEXT NOT NULL,
    uuid TEXT UNIQUE
  )
`)

function seedSamples(count = 3): void {
  database.run('DELETE FROM htr_samples')
  database.run('DELETE FROM htr_notes')
  database.run("DELETE FROM sqlite_sequence WHERE name = 'htr_samples'")

  const insert = database.prepare(`
    INSERT INTO htr_samples (uuid, field, crop_key, status)
    VALUES (?1, 'name', ?2, 'pending')
  `)

  for (let index = 1; index <= count; index++)
    insert.run(`sample-${index}`, `crops/${index}.png`)
}

describe('collaborative transcription leases', () => {
  beforeEach(() => seedSamples())

  test('loads OCR from the queue database in page order for just the requested roll', () => {
    const pages = new Database(':memory:')
    try {
      expect(() => readRollPages(24, pages)).toThrow('no such table')
      pages.run('CREATE TABLE nara_pages (nara_asset_id INTEGER, page_number INTEGER, raw_text TEXT, repeat_of TEXT)')
      pages.run(`INSERT INTO nara_pages (nara_asset_id, page_number, raw_text) VALUES
        (24, 8, 'Name: Müller'), (25, 1, 'Name: Zimmer'),
        (24, 3, 'Name: Aigner'), (24, 4, NULL), (24, 7, '')`)
      pages.run(`INSERT INTO nara_pages VALUES (24, 9, 'Name: Müller', '{"original_page_number":8}')`)
      expect(readRollPages(24, pages)).toEqual([
        { pageNumber: 3, rawText: 'Name: Aigner' },
        { pageNumber: 8, rawText: 'Name: Müller' },
      ])
      expect(readRollPages(24, pages, 40)).toEqual([])
      expect(readRollPages(26, pages)).toEqual([])
    }
    finally {
      pages.close()
    }
  })

  test('only machine readers receive field evidence for the selected card', () => {
    database.run("UPDATE htr_samples SET card_position = 2, field_ocr = 'Lower field' WHERE id = 1")
    const [sample] = pendingMachineSamples({ database, field: 'name', limit: 1, onlyUnguessed: true, now })
    expect(sample).toMatchObject({ id: 1, card_position: 2, field_ocr: 'Lower field' })
    const claimed = claimTranscription('worker', 'Test', { database, now })
    expect(claimed).not.toHaveProperty('field_ocr')
  })

  test('bulk imports preserve decisions, active leases, machine evidence and provenance', () => {
    database.run("UPDATE htr_samples SET status = 'done', transcription = 'Old', transcribed_by = 'Anna' WHERE id = 1")
    database.run("UPDATE htr_samples SET claimed_by = 'busy', claim_expires_at = '2026-09-07' WHERE id = 2")
    database.run("UPDATE htr_samples SET machine_guess = 'Guess' WHERE id = 3")
    const rows = [1, 2, 3, 4].map(id => ({
      field: 'name', crop_key: `crops/${id}.png`, transcription: 'New', transcribed_by: 'Lisa', status: 'done',
    }))
    const counts = { created: 1, updated: 1, skipped: 2 }
    expect(importGroundTruth(rows, { database, now, dryRun: true })).toEqual(counts)
    expect(confirmedSamples('name', database)).toHaveLength(1)
    expect(importGroundTruth(rows, { database, now })).toEqual(counts)
    expect(importGroundTruth(rows, { database, now }).skipped).toBe(4)
    expect(database.query('SELECT transcription, transcribed_by FROM htr_samples WHERE id=1').get()).toEqual({ transcription: 'Old', transcribed_by: 'Anna' })
    expect(database.query('SELECT claimed_by, transcription FROM htr_samples WHERE id=2').get()).toEqual({ claimed_by: 'busy', transcription: null })
    expect(database.query('SELECT machine_guess, transcription FROM htr_samples WHERE id=3').get()).toEqual({ machine_guess: 'Guess', transcription: 'New' })
  })

  test('conflicting labels for the same crop roll back the import', () => {
    const row = { field: 'name', crop_key: 'crops/1.png', transcription: 'First', status: 'done' }
    expect(() => importGroundTruth([row, { ...row, transcription: 'Second' }], { database, now })).toThrow()
    expect(confirmedSamples('name', database)).toEqual([])
  })
  afterAll(() => database.close())

  test('an invite becomes a signed browser session that rejects tampering', () => {
    const session = createTranscriptionSession(inviteToken, '  Änne  ', {
      inviteSecret,
      now,
      sessionSecret: inviteSecret,
    })

    expect(session).not.toBeNull()
    expect(readTranscriptionSession(session ?? '', { now, sessionSecret: inviteSecret })?.workerName).toBe('Änne')
    expect(readTranscriptionSession(`${session}tampered`, { now, sessionSecret: inviteSecret })).toBeNull()
  })

  test('machine labels cannot claim volunteer work or enter through a ground truth import', () => {
    const token = crypto.randomUUID()
    const row = { field: 'name', crop_key: 'crops/1.png', transcription: 'First', status: 'done' }
    for (const name of ['visual-audit', ' htr:auto:zig-ocr ', 'HTR:Ensemble:vision', 'htr:auto:']) {
      expect(createTranscriptionSession(inviteToken, name, { inviteSecret, now, sessionSecret: inviteSecret })).toBeNull()
      expect(claimTranscription(token, name, { database, now })).toBeNull()
      expect(() => importGroundTruth([row, { ...row, crop_key: 'crops/2.png', transcribed_by: name }], { database, now })).toThrow(/machine/i)
    }
    expect(confirmedSamples('name', database)).toEqual([])
    expect(claimTranscription(token, 'Anna: OCR team', { database, now })?.uuid).toBe('sample-1')
    database.run("UPDATE htr_samples SET claimed_by_name='htr:auto:vision' WHERE id=1")
    expect(saveTranscription({ database, id: 'sample-1', now, status: 'done', text: 'Test', workerToken: token }).ok).toBe(false)
    expect(database.query('SELECT status FROM htr_samples WHERE id=1').get()).toEqual({ status: 'pending' })
  })

  test('uninvited visitors cannot claim or save training data', () => {
    const workerToken = crypto.randomUUID()

    expect(claimWithInvite(workerToken, 'Visitor', {
      database,
      inviteSecret,
      inviteToken: 'not-the-family-invite',
      now,
    })).toBeNull()

    expect(saveWithInvite({
      database,
      id: 'sample-1',
      inviteSecret,
      inviteToken: 'not-the-family-invite',
      now,
      status: 'done',
      text: 'Poisoned label',
      workerToken,
    })).toEqual({ ok: false, reason: 'invalid' })
  })

  test('two devices receive different crops and keep their own live crop', () => {
    const anna = crypto.randomUUID()
    const karl = crypto.randomUUID()

    const annaFirst = claimTranscription(anna, 'Anna', { database, now })
    const karlFirst = claimTranscription(karl, 'Karl', { database, now })
    const annaRefresh = claimTranscription(anna, 'Anna', { database, now })

    expect(annaFirst?.uuid).toBe('sample-1')
    expect(karlFirst?.uuid).toBe('sample-2')
    expect(annaRefresh?.uuid).toBe('sample-1')
  })

  test('two independent database connections cannot lease the same crop', () => {
    const directory = mkdtempSync(join(tmpdir(), 'nsdap-lease-test-'))
    const path = join(directory, 'queue.sqlite')
    const firstConnection = new Database(path)

    firstConnection.run(`
      CREATE TABLE htr_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uuid TEXT NOT NULL UNIQUE,
        field TEXT NOT NULL,
        crop_key TEXT NOT NULL UNIQUE,
        transcription TEXT,
        status TEXT,
        transcribed_at TEXT,
        claimed_by TEXT,
        claimed_by_name TEXT,
        claim_expires_at TEXT,
        transcribed_by TEXT,
        deferred_until TEXT,
        nara_page_id INTEGER,
        updated_at TEXT
      )
    `)
    firstConnection.run("INSERT INTO htr_samples (uuid, field, crop_key, status) VALUES ('only-sample', 'name', 'crops/only.png', 'pending')")
    const secondConnection = new Database(path)

    try {
      const first = claimTranscription(crypto.randomUUID(), 'Anna', { database: firstConnection, now })
      const second = claimTranscription(crypto.randomUUID(), 'Karl', { database: secondConnection, now })

      expect(first?.uuid).toBe('only-sample')
      expect(second).toBeNull()
    }
    finally {
      secondConnection.close()
      firstConnection.close()
      rmSync(directory, { force: true, recursive: true })
    }
  })

  test('an expired tab cannot overwrite a crop reclaimed by another device', () => {
    const anna = crypto.randomUUID()
    const karl = crypto.randomUUID()
    const afterExpiry = new Date(now.getTime() + 46 * 60_000)

    expect(claimTranscription(anna, 'Anna', { database, now })?.uuid).toBe('sample-1')
    expect(claimTranscription(karl, 'Karl', { database, now: afterExpiry })?.uuid).toBe('sample-1')

    expect(saveTranscription({
      database,
      id: 'sample-1',
      now: afterExpiry,
      status: 'done',
      text: 'Alt',
      workerToken: anna,
    })).toEqual({ ok: false, reason: 'lease_lost' })

    expect(saveTranscription({
      database,
      id: 'sample-1',
      now: afterExpiry,
      status: 'done',
      text: 'Müller',
      workerToken: karl,
    })).toEqual({ ok: true, cropKey: 'crops/1.png', status: 'done' })

    const saved = database.query('SELECT transcription, transcribed_by FROM htr_samples WHERE uuid = ?').get('sample-1') as Record<string, string>
    expect(saved).toEqual({ transcription: 'Müller', transcribed_by: 'Karl' })
  })

  test('skip for now defers rather than permanently removing a crop', () => {
    seedSamples(1)
    const anna = crypto.randomUUID()
    const karl = crypto.randomUUID()

    claimTranscription(anna, 'Anna', { database, now })
    expect(saveTranscription({
      database,
      id: 'sample-1',
      now,
      status: 'skipped',
      workerToken: anna,
    }).ok).toBe(true)

    expect(claimTranscription(karl, 'Karl', { database, now })).toBeNull()

    const afterDeferral = new Date(now.getTime() + 16 * 60_000)
    expect(claimTranscription(karl, 'Karl', { database, now: afterDeferral })?.uuid).toBe('sample-1')
  })

  test('progress counts only nonempty confirmed readings as training pairs', () => {
    const anna = crypto.randomUUID()
    const karl = crypto.randomUUID()

    claimTranscription(anna, 'Anna', { database, now })
    saveTranscription({ database, id: 'sample-1', now, status: 'done', text: 'Schmidt', workerToken: anna })
    claimTranscription(karl, 'Karl', { database, now })
    saveTranscription({ database, id: 'sample-2', now, status: 'illegible', workerToken: karl })

    expect(transcriptionProgress({ database, now })).toEqual({
      absent: 0,
      available: 1,
      badCrops: 0,
      confirmed: 1,
      illegible: 1,
      inProgress: 0,
      pending: 1,
      total: 3,
    })
  })

  test('training progress excludes auto-promotions and membership-derived labels', () => {
    seedSamples(5)
    database.run("UPDATE htr_samples SET status = 'done', transcription = 'Ackermann', transcribed_by = 'Anna'")
    database.run("UPDATE htr_samples SET transcribed_by = 'htr:auto:zig-ocr' WHERE id = 1")
    database.run("UPDATE htr_samples SET transcribed_by = 'htr:ensemble:vision' WHERE id = 2")
    database.run("UPDATE htr_samples SET derived_from_membership = 123456 WHERE id = 3")
    database.run("UPDATE htr_samples SET transcription = '   ' WHERE id = 4")
    database.run("UPDATE htr_samples SET machine_guess = transcription WHERE id = 5")

    expect(transcriptionProgress({ database, now }).confirmed).toBe(1)
    expect(confirmedSamples('name', database).map(row => row.crop_key)).toEqual(['crops/5.png'])
    expect(confirmedSamples('profession', database)).toEqual([])
    database.run("UPDATE htr_samples SET transcribed_by = ' visual-audit ' WHERE id = 5")
    expect(transcriptionProgress({ database, now }).confirmed).toBe(0)
    expect(confirmedSamples('name', database)).toEqual([])
  })

  test('selects eligible readings before limiting a batch and revisits expired leases', () => {
    seedSamples(7)
    database.run("UPDATE htr_samples SET machine_guess = 'Adler' WHERE id = 1")
    database.run("UPDATE htr_samples SET claim_expires_at = '2027-01-01' WHERE id = 2")
    database.run("UPDATE htr_samples SET deferred_until = '2027-01-01' WHERE id = 3")
    database.run("UPDATE htr_samples SET field = 'profession' WHERE id = 4")
    database.run("UPDATE htr_samples SET transcription = 'Anna' WHERE id = 5")
    database.run("UPDATE htr_samples SET machine_guess = ' ', claim_expires_at = '2025-01-01' WHERE id = 6")
    const options = { database, now, field: 'name', limit: 1, onlyUnguessed: true }
    expect(pendingMachineSamples(options).map(row => row.id)).toEqual([6])
    expect(pendingMachineSamples({ ...options, field: '' }).map(row => row.id)).toEqual([4])
    expect(pendingMachineSamples({ ...options, onlyUnguessed: false }).map(row => row.id)).toEqual([1])
    expect(pendingMachineSamples({ ...options, limit: 10 }).map(row => row.id)).toEqual([6, 7])
  })

  test('saves a decoded batch without overwriting changed rows or counting cleared guesses', () => {
    seedSamples(8)
    database.run("UPDATE htr_samples SET machine_guess = 'Old' WHERE id = 6")
    const samples = pendingMachineSamples({ database, now, field: 'name', limit: 8, onlyUnguessed: false })
    database.run("UPDATE htr_samples SET machine_guess = 'New' WHERE id = 2")
    database.run("UPDATE htr_samples SET claim_expires_at = '2027-01-01' WHERE id = 3")
    database.run("UPDATE htr_samples SET crop_key = 'replacement.png' WHERE id = 4")
    database.run('UPDATE htr_samples SET card_position = 2 WHERE id = 5')
    database.run("UPDATE htr_samples SET field_ocr = 'Adler Karl' WHERE id = 7")
    database.run('UPDATE htr_samples SET nara_page_id = 8 WHERE id = 8')
    const guesses = samples.map(sample => ({ sample, text: sample.id === 6 ? null : 'Adler Hans' }))
    expect(saveMachineGuesses(guesses, { database, now })).toBe(1)
    expect(database.query('SELECT machine_guess FROM htr_samples ORDER BY id').values())
      .toEqual([['Adler Hans'], ['New'], [null], [null], [null], [null], [null], [null]])
    expect(database.query("SELECT COUNT(*) FROM htr_samples WHERE status = 'pending' AND transcription IS NULL").values()).toEqual([[8]])
  })

  test('rolls back a whole batch if a write fails', () => {
    const rows = pendingMachineSamples({ database, now, field: 'name', limit: 3, onlyUnguessed: true })
    database.run("CREATE TEMP TRIGGER reject_guess BEFORE UPDATE ON htr_samples WHEN NEW.id = 2 BEGIN SELECT RAISE(ABORT, 'write failed'); END")
    try {
      expect(() => saveMachineGuesses(rows.map(sample => ({ sample, text: 'Adler Hans' })), { database, now })).toThrow('write failed')
      expect(database.query('SELECT COUNT(machine_guess) FROM htr_samples').values()).toEqual([[0]])
    }
    finally {
      database.run('DROP TRIGGER reject_guess')
    }
  })

  test('a clipped surname stays a suggestion across all machine readers', () => {
    const [sample] = pendingMachineSamples({ database, now, field: 'name', limit: 1, onlyUnguessed: true })
    for (const reader of ['htr:auto:zig-ocr', 'htr:auto:vision', 'htr:ensemble:vision']) {
      for (const reading of ['Adler', 'Adler,', 'A d l e r', 'Adler .'])
        expect(saveMachineReading(sample!, reading, reader, { database, now })).toBe(false)
    }
    expect(saveMachineReading(sample!, 'Adler', null, { database, now })).toBe(true)
    expect(database.query('SELECT status, machine_guess, transcription FROM htr_samples WHERE id=1').get())
      .toEqual({ status: 'pending', machine_guess: 'Adler', transcription: null })
  })

  test('in-flight recognition cannot replace a live claim, a human decision or a newer guess', () => {
    const token = crypto.randomUUID()
    const samples = pendingMachineSamples({ database, now, field: 'name', limit: 2, onlyUnguessed: true })
    const write = () => saveMachineReading(samples[0]!, 'Albert Walter', 'htr:auto:zig-ocr', { database, now })
    claimTranscription(token, 'Anna', { database, now })
    expect(write()).toBe(false)
    expect(saveTranscription({ database, id: 'sample-1', now, status: 'done', text: 'Albert Walther', workerToken: token }).ok).toBe(true)
    expect(write()).toBe(false)
    expect(confirmedSamples('name', database)[0]?.transcription).toBe('Albert Walther')

    const other = samples[1]!
    expect(saveMachineReading(other, 'Arendt', null, { database, now })).toBe(true)
    expect(saveMachineReading(other, 'Arndt Karl', 'htr:auto:zig-ocr', { database, now })).toBe(false)
    expect(saveMachineReading({ ...other, machine_guess: 'Arendt' }, 'Arendt Karl', 'htr:auto:zig-ocr', { database, now })).toBe(true)
    expect(database.query('SELECT status, transcription, transcribed_by FROM htr_samples WHERE id = 2').get())
      .toEqual({ status: 'done', transcription: 'Arendt Karl', transcribed_by: 'htr:auto:zig-ocr' })
    expect(confirmedSamples('name', database)).toHaveLength(1)
  })

  test('a bad crop and its repair note are committed together', () => {
    const anna = crypto.randomUUID()
    claimTranscription(anna, 'Anna', { database, now })

    expect(saveTranscription({
      badCropNote: 'The left edge clips the surname.',
      database,
      id: 'sample-1',
      now,
      status: 'bad_crop',
      workerToken: anna,
    }).ok).toBe(true)

    expect(database.query('SELECT kind, body, target, status FROM htr_notes').get()).toEqual({
      body: 'The left edge clips the surname.',
      kind: 'crop_geometry',
      status: 'open',
      target: 'crops/1.png',
    })
    expect(transcriptionProgress({ database, now }).badCrops).toBe(1)
  })

  test('completed ground truth must be one nonempty bounded line', () => {
    const anna = crypto.randomUUID()
    claimTranscription(anna, 'Anna', { database, now })

    expect(saveTranscription({
      database,
      id: 'sample-1',
      now,
      status: 'done',
      text: 'first line\nsecond line',
      workerToken: anna,
    })).toEqual({ ok: false, reason: 'invalid' })

    expect(database.query('SELECT status, transcription FROM htr_samples WHERE uuid = ?').get('sample-1')).toEqual({
      status: 'pending',
      transcription: null,
    })

    expect(saveTranscription({
      database,
      id: 'sample-1',
      now,
      status: 'done',
      text: 'x'.repeat(501),
      workerToken: anna,
    })).toEqual({ ok: false, reason: 'invalid' })
  })

  test('rejects sessions with extra segments or non-finite expiresAt', () => {
    const valid = createTranscriptionSession(inviteToken, 'Anna', {
      inviteSecret,
      now,
      sessionSecret: inviteSecret,
    })
    expect(valid).not.toBeNull()
    expect(readTranscriptionSession(`${valid}.extra`, { now, sessionSecret: inviteSecret })).toBeNull()

    const badPayload = Buffer.from(JSON.stringify({
      workerName: 'Anna',
      workerToken: crypto.randomUUID(),
      expiresAt: 'not-a-number',
    })).toString('base64url')
    const sig = createHmac('sha256', inviteSecret).update(badPayload).digest('base64url')
    expect(readTranscriptionSession(`${badPayload}.${sig}`, { now, sessionSecret: inviteSecret })).toBeNull()
  })

  test('reads cookies defensively without throwing on malformed percent-encoding', () => {
    expect(readCookieFromHeader('a=1; nsdap_transcriber=hello%20world; b=2', 'nsdap_transcriber')).toBe('hello world')
    expect(readCookieFromHeader('nsdap_transcriber=%E0%A4%A', 'nsdap_transcriber')).toBe('')
    expect(readCookieFromHeader(null, 'nsdap_transcriber')).toBe('')
  })

  test('rejects invalid or ReDoS-prone custom HTR field patterns', () => {
    expect(isSafeFieldPattern('^(?:zu)?name[.:;,]*$')).toBe(true)
    expect(isSafeFieldPattern('[unclosed')).toBe(false)
    expect(isSafeFieldPattern('(a+)+$')).toBe(false)
    expect(isSafeFieldPattern('')).toBe(false)
  })
})
