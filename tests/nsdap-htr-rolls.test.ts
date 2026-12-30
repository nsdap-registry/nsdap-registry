import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { partitionAndSelectExemplars } from '../app/Lib/nsdap-htr-eval'
import { partitionConfirmedSamples } from '../app/Lib/nsdap-transcription'

function fixture() {
  const db = new Database(':memory:')
  db.run('CREATE TABLE nara_rolls (id INTEGER PRIMARY KEY, collection TEXT, roll_label TEXT)')
  db.run('CREATE TABLE nara_assets (id INTEGER PRIMARY KEY, nara_roll_id INTEGER, sha256 TEXT)')
  db.run('CREATE TABLE nara_pages (id INTEGER PRIMARY KEY, nara_asset_id INTEGER, page_number INTEGER)')
  db.run('CREATE TABLE nara_card_readings (nara_page_id INTEGER, position INTEGER, membership_number INTEGER)')
  db.run(`CREATE TABLE htr_samples (id INTEGER PRIMARY KEY, nara_page_id INTEGER, card_position INTEGER,
    crop_key TEXT, field TEXT, transcription TEXT, status TEXT, derived_from_membership INTEGER,
    transcribed_by TEXT, transcribed_at TEXT)`)
  for (let id = 1; id <= 80; id++) {
    db.run("INSERT INTO nara_rolls VALUES (?, 'MFOK', ?)", [id, 'A' + id])
    db.run('INSERT INTO nara_assets VALUES (?, ?, ?)', [id, id, id.toString(16).padStart(64, '0')])
    for (const page of [1, 2]) {
      const key = id * 10 + page
      db.run('INSERT INTO nara_pages VALUES (?, ?, ?)', [key, id, page])
      db.run(`INSERT INTO htr_samples VALUES (?, ?, 1, ?, 'name', 'Muster Eva', 'done', NULL, 'Reader', NULL)`,
        [key, key, `crops/${id}-p${page}-c1-name.png`])
    }
  }
  return db
}

test('every crop of a roll stays on one side across fields, filters and additional labels', () => {
  using db = fixture()
  const first = partitionConfirmedSamples('name', 15, db)
  expect(first.samples).toHaveLength(160)
  expect(new Set(first.samples.map(s => s.partition)).size).toBe(2)
  db.run("UPDATE htr_samples SET field='profession' WHERE id%10=2")
  const second = partitionConfirmedSamples('profession', 15, db)
  expect(second.samples).toHaveLength(80)
  for (const row of second.samples) {
    const peer = first.samples.find(s => s.crop_key === row.crop_key.replace('-p2-', '-p1-'))
    expect(row.partition).toBe(peer!.partition)
  }
  expect(() => partitionConfirmedSamples('', 0, db)).toThrow()
})

test('exclude missing provenance, machine labels and cross-split source or number collisions', () => {
  using db = fixture()
  const initial = partitionConfirmedSamples('', 15, db)
  const ids = (side: string) => initial.samples.filter(r => r.partition === side && r.crop_key.includes('-p1-'))
    .map(r => Number(r.crop_key.split('/')[1]!.split('-')[0]))
  const train = ids('training')
  const held = ids('evaluation')
  db.run('UPDATE nara_assets SET sha256=(SELECT sha256 FROM nara_assets WHERE id=?) WHERE id=?', [train[0]!, held[0]!])
  for (const id of [train[1]!, held[1]!])
    db.run('INSERT INTO nara_card_readings VALUES (?, 1, 123456)', [id * 10 + 1])
  db.run('UPDATE htr_samples SET nara_page_id=NULL WHERE id=?', [train[2]! * 10 + 1])
  db.run("UPDATE htr_samples SET transcribed_by='htr:auto:visual-audit' WHERE id=?", [train[3]! * 10 + 1])
  const result = partitionConfirmedSamples('', 15, db)
  expect(result.excluded).toBe(7)
  expect(result.samples).toHaveLength(152)
  for (const id of [train[0], held[0], train[1], held[1], train[2], train[3]])
    expect(result.samples.some(row => row.crop_key === `crops/${id}-p1-c1-name.png`)).toBe(false)
})

test('a validation-only selection never supplies exemplars or vocabulary', () => {
  const pairs = [{ cropKey: 'crops/1-p1-name.png', field: 'name', transcription: 'Muster Eva', cropPath: '1.png', partition: 'evaluation' as const }]
  const result = partitionAndSelectExemplars(pairs)
  expect(result.training).toEqual([])
  expect(result.exemplars).toEqual([])
  expect(result.evaluation).toEqual(pairs)
})

test('an unlocated label protects both positions even with a field filter', () => {
  using db = fixture()
  const { samples } = partitionConfirmedSamples('', 15, db)
  const training = samples.find(row => row.partition === 'training')!
  const held = samples.find(row => row.partition === 'evaluation')!
  db.run("UPDATE htr_samples SET card_position=NULL, field='profession' WHERE crop_key=?", [training.crop_key])
  db.run('INSERT INTO nara_card_readings SELECT nara_page_id, 2, 123456 FROM htr_samples WHERE crop_key=?', [training.crop_key])
  db.run('INSERT INTO nara_card_readings SELECT nara_page_id, 1, 123456 FROM htr_samples WHERE crop_key=?', [held.crop_key])
  expect(partitionConfirmedSamples('profession', 15, db)).toEqual({ samples: [], excluded: 1 })
  expect(partitionConfirmedSamples('name', 15, db).excluded).toBe(1)
  db.run('UPDATE htr_samples SET card_position=1 WHERE crop_key=?', [training.crop_key])
  expect(partitionConfirmedSamples('profession', 15, db).excluded).toBe(0)
})
