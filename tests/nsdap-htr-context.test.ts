import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { nameContext } from '../app/Lib/nsdap-htr-context'

const sample = { field: 'name', nara_page_id: 11 }

test('an empty or non-name batch never opens the roll tables', () => {
  const db = new Database(':memory:')
  try {
    for (const batch of [[], [{ ...sample, field: 'number' }], [{ ...sample, nara_page_id: null }]]) {
      const context = nameContext(db, batch, new Set(['Winter']))
      expect(context.pageMetaById.size).toBe(0)
      expect([...context.knownSurnames]).toEqual(['Winter'])
    }
  }
  finally {
    db.close()
  }
})

test('keep global spelling protection and full local evidence only for selected names', () => {
  const db = new Database(':memory:')
  try {
    db.run(`
      CREATE TABLE nara_rolls (id INTEGER PRIMARY KEY, roll_label TEXT);
      CREATE TABLE nara_assets (id INTEGER PRIMARY KEY, nara_roll_id INTEGER);
      CREATE TABLE nara_pages (id INTEGER PRIMARY KEY, nara_asset_id INTEGER, page_number INTEGER, raw_text TEXT, repeat_of INTEGER);
      CREATE TABLE htr_samples (nara_page_id INTEGER, status TEXT);
      INSERT INTO nara_rolls VALUES (1,' älter'), (2,'B'), (3,'C');
      INSERT INTO nara_assets VALUES (1,1), (2,2), (3,3);
      INSERT INTO htr_samples VALUES (11,'pending'), (11,'pending'), (12,'pending'), (21,'pending'), (31,'done');
    `)
    for (const [id, surname] of [[11, 'Äcker'], [12, 'Äcker'], [13, 'Äpfel'], [14, 'Äste'], [21, 'Bergmann'], [31, 'Christmann']] as const) {
      db.run('INSERT INTO nara_pages VALUES (?,?,?,?,?)', [
        id, Math.floor(id / 10), id % 10, `Name: ${surname} Karl\nKramer Emil\nGeburtsort und Anschrift`, id === 14 ? 11 : null,
      ])
    }
    const result = nameContext(db, [sample, sample, { field: 'number', nara_page_id: 21 }], new Set(['Winter']))
    expect([...result.pageMetaById]).toEqual([[11, { assetId: 1, pageNumber: 1, rollInitial: 'Ä' }]])
    expect([...result.knownSurnames].sort()).toEqual(['Bergmann', 'Winter', 'Äcker', 'Äpfel'])
    expect([...result.rollPages.keys()]).toEqual([1])
    expect([...result.rollPages.get(1)!.keys()]).toEqual([1, 2, 3])
    expect([...result.rollAnchors.keys()]).toEqual([1])
    expect(result.rollAnchors.get(1)?.map(row => row.key)).toEqual(['acker', 'acker', 'apfel'])
    expect([...result.rollSurnameCounts.get(1)!]).toEqual([['Äcker', 2], ['Äpfel', 1]])
    expect([...result.samePageSurnames.keys()]).toEqual(['1:1'])
    expect([...result.samePageSurnames.get('1:1')!]).toEqual(['Äcker', 'Kramer'])
    db.run("UPDATE htr_samples SET status='done' WHERE nara_page_id=11")
    expect(nameContext(db, [sample], new Set()).pageMetaById.size).toBe(0)
  }
  finally {
    db.close()
  }
})
