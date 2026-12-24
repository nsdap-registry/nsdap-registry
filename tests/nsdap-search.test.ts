import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
  escapeSqlLike,
  parseBoundedInt,
  parseOptionalPositiveInt,
  searchMembers,
  suggestMembers,
} from '../app/Lib/nsdap-search'

const database = new Database(':memory:')

database.run(`
  CREATE TABLE nsdap_members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uuid TEXT NOT NULL UNIQUE,
    membership_number INTEGER NOT NULL UNIQUE,
    surname TEXT NOT NULL,
    given_name TEXT NOT NULL,
    profession TEXT,
    birth_date TEXT,
    birth_place TEXT,
    admission_date TEXT,
    application_date TEXT,
    residence TEXT,
    local_group TEXT,
    remarks TEXT,
    created_at TEXT
  )
`)

function seed(): void {
  database.run('DELETE FROM nsdap_members')
  const insert = database.prepare(`
    INSERT INTO nsdap_members (
      uuid, membership_number, surname, given_name, profession,
      birth_date, birth_place, admission_date, residence, local_group, remarks, created_at
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
  `)
  insert.run('u-1', 6310369, 'Kalander', 'Rudolf', 'Gend.Insp.', '1889-04-07', 'Gratwein', '1938-05-01', 'Gratwein 7', 'Gratwein', null, '2026-01-01')
  insert.run('u-2', 1867173, 'Gorsler', 'Paul', 'Schlosser', '1896-09-25', 'Roehrsheim', '1933-05-01', 'Halberstadt', 'Halberstadt', '100% geprüft', '2026-01-02')
  insert.run('u-3', 1914297, 'Hoffmann', 'Karl', 'Lehrer', '1903-09-23', 'Chemnitz', '1937-05-01', 'Chemnitz', 'Chemnitz-West', null, '2026-01-03')
}

const baseParams = {
  q: '',
  surname: '',
  givenName: '',
  birthPlace: '',
  profession: '',
  localGroup: '',
  sort: 'surname',
  limit: 25,
  page: 1,
}

describe('nsdap-search database queries and suggestions', () => {
  beforeEach(() => seed())
  afterAll(() => database.close())

  test('parses query integers defensively', () => {
    expect(parseOptionalPositiveInt('6310369')).toBe(6310369)
    expect(parseOptionalPositiveInt('abc')).toBeUndefined()
    expect(parseOptionalPositiveInt('-5')).toBeUndefined()
    expect(parseOptionalPositiveInt('0')).toBeUndefined()
    expect(parseBoundedInt('abc', 25, 1, 200)).toBe(25)
    expect(parseBoundedInt('-10', 25, 1, 200)).toBe(1)
    expect(parseBoundedInt('999', 25, 1, 200)).toBe(200)
  })

  test('searches across keyword columns including membership number and escapes LIKE wildcards', async () => {
    const byKeyword = await searchMembers({ ...baseParams, q: 'Schlosser' }, { database })
    expect(byKeyword.meta.total).toBe(1)
    expect(byKeyword.data[0]?.surname).toBe('Gorsler')

    const byNumberPrefix = await searchMembers({ ...baseParams, q: '6310' }, { database })
    expect(byNumberPrefix.meta.total).toBe(1)
    expect(byNumberPrefix.data[0]?.surname).toBe('Kalander')

    // Literal `%` should only match the remark containing `100%`, not every row.
    expect(escapeSqlLike('100%_\\')).toBe('100\\%\\_\\\\')
    const literalPercent = await searchMembers({ ...baseParams, q: '100%' }, { database })
    expect(literalPercent.meta.total).toBe(1)
    expect(literalPercent.data[0]?.surname).toBe('Gorsler')
  })

  test('filters by birth year range, exact membership number, and sorts safely', async () => {
    const range = await searchMembers({ ...baseParams, birthYearFrom: 1890, birthYearTo: 1900 }, { database })
    expect(range.meta.total).toBe(1)
    expect(range.data[0]?.surname).toBe('Gorsler')

    const sortedByNumber = await searchMembers({ ...baseParams, sort: 'number' }, { database })
    expect(sortedByNumber.data.map(r => r.membership_number)).toEqual([1867173, 1914297, 6310369])

    const invalidSort = await searchMembers({ ...baseParams, sort: 'DROP TABLE nsdap_members' }, { database })
    expect(invalidSort.meta.sort).toBe('surname')
    expect(invalidSort.data.map(r => r.surname)).toEqual(['Gorsler', 'Hoffmann', 'Kalander'])
  })

  test('provides typeahead suggestions from SQLite including membership number prefixes', async () => {
    expect(await suggestMembers('surname', 'kal', 10, { database })).toEqual(['Kalander'])
    expect(await suggestMembers('birthPlace', 'chem', 10, { database })).toEqual(['Chemnitz'])
    expect(await suggestMembers('membershipNumber', '1914', 10, { database })).toEqual(['1914297'])
    expect(await suggestMembers('unknownField', 'a', 10, { database })).toEqual([])
  })
})
