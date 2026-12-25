import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
  buildSearchHqFilter,
  escapeSqlLike,
  extractYearInt,
  NSDAP_SEARCHHQ_SCHEMA,
  parseBoundedInt,
  parseOptionalPositiveInt,
  searchEngineHealth,
  searchMembers,
  suggestMembers,
  syncMembersToSearchHQ,
  toSearchDocument,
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

  test('shapes member rows and syncs NDJSON batches into SearchHQ with German stemming', async () => {
    expect(NSDAP_SEARCHHQ_SCHEMA.text.stem).toBe('de')
    expect(extractYearInt('1889-04-07')).toBe(1889)
    expect(extractYearInt('invalid')).toBeNull()

    const doc = toSearchDocument({
      id: 1,
      membership_number: 6310369,
      surname: 'Kalander',
      given_name: 'Rudolf',
      birth_date: '1889-04-07',
      birth_place: 'Gratwein',
      admission_date: '1938-05-01',
    })
    expect(doc.birth_year).toBe(1889)
    expect(doc.birth_year_asc).toBe(1889)
    expect(doc.birth_place_lc).toBe('gratwein')
    expect(doc.admission_year).toBe(1938)
    expect(doc.surname_sort).toBe('kalander')

    // Missing birth dates sort last when sorting ascending by birth year.
    const undated = toSearchDocument({ id: 2, membership_number: 1000, surname: 'Abel', given_name: 'Otto' })
    expect(undated.birth_year).toBe(0)
    expect(undated.birth_year_asc).toBe(9999)

    const calls: Array<{ url: string, method: string, body: string, auth: string | null }> = []
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const headers = new Headers(init?.headers)
      calls.push({
        url,
        method: init?.method ?? 'GET',
        body: String(init?.body ?? ''),
        auth: headers.get('authorization'),
      })
      if (url.endsWith('/documents'))
        return new Response(JSON.stringify({ put: 2, failed: 0, refused: 0 }), { status: 200 })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    const conn = { baseUrl: 'https://pool.searchhq.org', readKey: 'read-k', ingestKey: 'write-k' }
    const sync = await syncMembersToSearchHQ([
      { id: 1, membership_number: 6310369, surname: 'Kalander', given_name: 'Rudolf', birth_date: '1889-04-07' },
      { id: 2, membership_number: 1867173, surname: 'Gorsler', given_name: 'Paul', birth_date: '1896-09-25' },
    ], conn, { fetchImpl: mockFetch, recreate: true })

    expect(sync.put).toBe(2)
    expect(calls.map(c => c.method)).toEqual(['DELETE', 'PUT', 'POST'])
    expect(calls[1]?.auth).toBe('Bearer write-k')
    expect(JSON.parse(calls[1]!.body).text.stem).toBe('de')
    expect(calls[2]!.body.trim().split('\n')).toHaveLength(2)
  })

  test('queries SearchHQ directly and falls back cleanly to SQLite when unreachable', async () => {
    const conn = { baseUrl: 'https://pool.searchhq.org', readKey: 'read-k', ingestKey: 'write-k' }

    const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/collections'))
        return new Response(JSON.stringify({ collections: [] }), { status: 200 })
      const reqBody = JSON.parse(String(init?.body ?? '{}'))
      expect(reqBody.filter).toBe('birth_place_lc = "gratwein" AND birth_year >= 1885 AND birth_year <= 1905')
      expect(reqBody.sort).toBe('surname_sort')
      return new Response(JSON.stringify({
        found: 1,
        hits: [{ document: { id: '1', surname: 'Kalander', given_name: 'Rudolf', membership_number: 6310369 } }],
      }), { status: 200 })
    }) as typeof fetch

    const res = await searchMembers(
      { ...baseParams, q: 'Kalander', birthYearFrom: 1885, birthYearTo: 1905, birthPlace: 'Gratwein' },
      { database, searchHq: conn, fetchImpl: okFetch },
    )
    expect(buildSearchHqFilter({ ...baseParams, birthYearFrom: 1885, birthYearTo: 1905, birthPlace: 'Gratwein' }))
      .toBe('birth_place_lc = "gratwein" AND birth_year >= 1885 AND birth_year <= 1905')
    // Upper-bound-only birth year excludes missing birth_date rows (`birth_year = 0`).
    expect(buildSearchHqFilter({ ...baseParams, birthYearTo: 1910 }))
      .toBe('birth_year >= 1800 AND birth_year <= 1910')
    expect(res.meta.source).toBe('searchhq')
    expect(res.meta.total).toBe(1)
    expect(res.data[0]?.surname).toBe('Kalander')

    const prevDriver = process.env.SEARCH_ENGINE_DRIVER
    process.env.SEARCH_ENGINE_DRIVER = 'searchhq'
    try {
      expect((await searchEngineHealth({ searchHq: conn, fetchImpl: okFetch })).ok).toBe(true)
    }
    finally {
      if (prevDriver === undefined) delete process.env.SEARCH_ENGINE_DRIVER
      else process.env.SEARCH_ENGINE_DRIVER = prevDriver
    }

    const failingFetch = (async () => new Response('down', { status: 503 })) as typeof fetch
    const fallback = await searchMembers(
      { ...baseParams, q: 'Kalander' },
      { database, searchHq: conn, fetchImpl: failingFetch },
    )
    expect(fallback.meta.source).toBe('database')
    expect(fallback.meta.total).toBe(1)
    expect(fallback.meta.warning).toContain('database results')
  })
})
