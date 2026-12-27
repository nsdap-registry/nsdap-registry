import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

test('fresh migrations include the collaborative transcription lease schema', () => {
  const database = new Database(':memory:')
  const migrationDir = join(import.meta.dir, '..', 'database', 'migrations')

  try {
    for (const filename of readdirSync(migrationDir).filter(name => name.endsWith('.sql')).sort())
      database.exec(readFileSync(join(migrationDir, filename), 'utf8'))

    const columns = database.query<{ name: string }, []>('PRAGMA table_info(htr_samples)').all().map(column => column.name)
    const indexes = database.query<{ name: string }, []>('PRAGMA index_list(htr_samples)').all().map(index => index.name)

    expect(columns).toContain('claimed_by')
    expect(columns).toContain('claimed_by_name')
    expect(columns).toContain('claim_expires_at')
    expect(columns).toContain('transcribed_by')
    expect(columns).toContain('deferred_until')
    expect(columns).toContain('card_position')
    expect(columns).toContain('field_ocr')
    expect(indexes).toContain('htr_samples_claim_index')
    const cardIndex = database.query("SELECT name FROM pragma_index_list('nara_card_readings') WHERE \"unique\"=1").all()
    expect(cardIndex).toContainEqual({ name: 'nara_card_readings_page_position_unique' })
    expect(database.query("SELECT \"notnull\" AS required FROM pragma_table_info('nsdap_members') WHERE name='given_name'").get())
      .toEqual({ required: 1 })
    expect(database.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
  }
  finally {
    database.close()
  }
})
