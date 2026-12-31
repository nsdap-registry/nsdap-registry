import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import {
  buildSearchHqFilter,
  clearSearchCache,
  escapeSqlLike,
  extractYearInt,
  formatMembersCsv,
  NSDAP_SEARCHHQ_SCHEMA,
  parseBoundedInt,
  parseOptionalPositiveInt,
  rerankExactMatches,
  resolveSortKey,
  searchEngineHealth,
  searchMembers,
  splitHighlightTokens,
  suggestMembers,
  syncMembersToSearchHQ,
  toSearchDocument,
} from '../app/Lib/nsdap-search'
import memberModel from '../app/Models/NsdapMember'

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
    source_raw TEXT,
    private_note TEXT,
    created_at TEXT
  )
`)

function seed(): void {
  clearSearchCache()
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
  insert.run('u-4', 829046, 'Abel', 'Otto', 'Bautechniker', null, 'Berlin', null, 'Berlin', 'Berlin', null, '2026-01-04')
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

  test('member serialization and database search keep raw card evidence private', async () => {
    const member = memberModel.make({ surname: 'TEST', source_raw: 'private' })
    expect(member.toJSON()).toMatchObject({ surname: 'TEST' })
    expect(member.toJSON()).not.toHaveProperty('source_raw')
    database.run("UPDATE nsdap_members SET source_raw='private', private_note='private'")
    const result = await searchMembers({ ...baseParams, q: 'Kalander' }, { database })
    expect(result.data[0]).toMatchObject({ uuid: 'u-1', surname: 'Kalander', membership_number: 6310369 })
    expect(result.data[0]).not.toHaveProperty('source_raw')
    expect(result.data[0]).not.toHaveProperty('private_note')
  })

  test('parses query integers defensively and resolves sort keys', () => {
    expect(parseOptionalPositiveInt('6310369')).toBe(6310369)
    expect(parseOptionalPositiveInt('abc')).toBeUndefined()
    expect(parseOptionalPositiveInt('-5')).toBeUndefined()
    expect(parseOptionalPositiveInt('0')).toBeUndefined()
    expect(parseBoundedInt('abc', 25, 1, 200)).toBe(25)
    expect(parseBoundedInt('-10', 25, 1, 200)).toBe(1)
    expect(parseBoundedInt('999', 25, 1, 200)).toBe(200)
    expect(resolveSortKey('', true)).toBe('relevance')
    expect(resolveSortKey('', false)).toBe('surname')
    expect(resolveSortKey('relevance', false)).toBe('surname')
    expect(resolveSortKey('birth', true)).toBe('birth')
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

  test('filters by birth year range, sorts NULL dates last, and computes SQLite facets', async () => {
    const range = await searchMembers({ ...baseParams, birthYearFrom: 1890, birthYearTo: 1900 }, { database })
    expect(range.meta.total).toBe(1)
    expect(range.data[0]?.surname).toBe('Gorsler')

    // Upper-bound-only birth year excludes undated rows in SQLite too.
    const upperOnly = await searchMembers({ ...baseParams, birthYearTo: 1900 }, { database })
    expect(upperOnly.data.map(r => r.surname)).toEqual(['Gorsler', 'Kalander'])

    // Sorting by birth puts real dates first and undated rows last.
    const byBirth = await searchMembers({ ...baseParams, sort: 'birth' }, { database })
    expect(byBirth.data.map(r => r.surname)).toEqual(['Kalander', 'Gorsler', 'Hoffmann', 'Abel'])

    // Sorting by admission puts newest admissions first and undated rows last.
    const byAdmission = await searchMembers({ ...baseParams, sort: 'admission' }, { database })
    expect(byAdmission.data.map(r => r.surname)).toEqual(['Kalander', 'Hoffmann', 'Gorsler', 'Abel'])

    const sortedByNumber = await searchMembers({ ...baseParams, sort: 'number' }, { database })
    expect(sortedByNumber.data.map(r => r.membership_number)).toEqual([829046, 1867173, 1914297, 6310369])

    const invalidSort = await searchMembers({ ...baseParams, sort: 'DROP TABLE nsdap_members' }, { database })
    expect(invalidSort.meta.sort).toBe('surname')
    expect(invalidSort.data.map(r => r.surname)).toEqual(['Abel', 'Gorsler', 'Hoffmann', 'Kalander'])

    const withFacets = await searchMembers({ ...baseParams }, { database, includeFacets: true })
    expect(withFacets.facets?.birth_place?.length).toBe(4)
    expect(withFacets.facets?.profession?.some(b => b.value === 'Bautechniker' && b.count === 1)).toBe(true)
  })

  test('provides typeahead suggestions from SQLite including membership number prefixes', async () => {
    expect(await suggestMembers('surname', 'kal', 10, { database })).toEqual(['Kalander'])
    expect(await suggestMembers('birthPlace', 'chem', 10, { database })).toEqual(['Chemnitz'])
    expect(await suggestMembers('membershipNumber', '1914', 10, { database })).toEqual(['1914297'])
    expect(await suggestMembers('unknownField', 'a', 10, { database })).toEqual([])
  })

  test('shapes member rows and syncs NDJSON batches into SearchHQ with German stemming', async () => {
    expect(NSDAP_SEARCHHQ_SCHEMA.text.stem).toBe('de')
    expect(NSDAP_SEARCHHQ_SCHEMA.fields).toContain('membership_number_text')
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
    expect(doc.surname_lc).toBe('kalander')
    expect(doc.given_name_lc).toBe('rudolf')
    expect(doc.birth_place_lc).toBe('gratwein')
    expect(doc.membership_number_text).toBe('6310369')
    expect(doc.admission_year).toBe(1938)
    expect(doc.surname_sort).toBe('kalander')
    expect(doc.extraction_confidence).toBeNull()
    expect(toSearchDocument({ extraction_confidence: null }).extraction_confidence).toBeNull()
    expect(toSearchDocument({ extraction_confidence: 0 }).extraction_confidence).toBe(0)
    expect(toSearchDocument({ extraction_confidence: 92 }).extraction_confidence).toBe(92)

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

  test('queries SearchHQ with CONTAINS filters, BM25 relevance, facets, field-scoped suggest, caching, and fallback', async () => {
    const conn = { baseUrl: 'https://pool.searchhq.org', readKey: 'read-k', ingestKey: 'write-k' }
    let fetchCount = 0

    const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      fetchCount++
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/v1/collections'))
        return new Response(JSON.stringify({ collections: [] }), { status: 200 })
      const reqBody = JSON.parse(String(init?.body ?? '{}'))
      if (reqBody.fields) {
        expect(reqBody.fields).toBe('surname')
        expect(reqBody.prefix).toBe(true)
        return new Response(JSON.stringify({
          hits: [{ document: { surname: 'Kalander' } }],
        }), { status: 200 })
      }
      expect(reqBody.q).toBe('Kalander')
      expect(reqBody.count).toBe(true)
      expect(reqBody.bm25).toBe(true)
      expect(reqBody.sort).toBeUndefined()
      expect(reqBody.facets).toBe('birth_place,local_group,profession')
      expect(reqBody.filter).toBe('surname_lc CONTAINS "kal" AND birth_place_lc CONTAINS "grat" AND birth_year >= 1885 AND birth_year <= 1905')
      return new Response(JSON.stringify({
        found: 1,
        hits: [{ document: { id: '1', surname: 'Kalander', given_name: 'Rudolf', membership_number: 6310369, source_raw: 'private' } }],
        facets: [
          { column: 'birth_place', values: [{ value: '', count: 5 }, { value: 'Gratwein', count: 1 }] },
          { column: 'profession', values: [{ value: 'Gend.Insp.', count: 1 }] },
        ],
      }), { status: 200 })
    }) as typeof fetch

    expect(buildSearchHqFilter({
      ...baseParams,
      surname: 'Kal',
      givenName: 'Rud',
      birthPlace: 'Grat',
      profession: 'Gend',
      localGroup: 'Grat',
      birthYearFrom: 1885,
      birthYearTo: 1905,
    })).toBe(
      'surname_lc CONTAINS "kal" AND given_name_lc CONTAINS "rud" AND birth_place_lc CONTAINS "grat" AND profession_lc CONTAINS "gend" AND local_group_lc CONTAINS "grat" AND birth_year >= 1885 AND birth_year <= 1905',
    )
    // Upper-bound-only birth year excludes missing birth_date rows (`birth_year = 0`).
    expect(buildSearchHqFilter({ ...baseParams, birthYearTo: 1910 }))
      .toBe('birth_year >= 1800 AND birth_year <= 1910')

    const res = await searchMembers(
      { ...baseParams, q: 'Kalander', surname: 'Kal', birthYearFrom: 1885, birthYearTo: 1905, birthPlace: 'Grat', sort: '' },
      { database, searchHq: conn, fetchImpl: okFetch, includeFacets: true },
    )
    expect(res.meta.source).toBe('searchhq')
    expect(res.meta.sort).toBe('relevance')
    expect(res.meta.total).toBe(1)
    expect(res.meta.cached).toBe(false)
    expect(res.data[0]?.surname).toBe('Kalander')
    expect(res.data[0]).not.toHaveProperty('source_raw')
    // Empty facet buckets are filtered out automatically.
    expect(res.facets?.birth_place).toEqual([{ value: 'Gratwein', count: 1 }])

    // Field-scoped SearchHQ suggest passes `fields: "surname"`.
    const suggestOptions = { database, searchHq: conn, fetchImpl: okFetch, useCache: true }
    expect(await suggestMembers('surname', 'kal', 10, suggestOptions)).toEqual(['Kalander'])
    expect(await suggestMembers('surname', 'kal', 10, suggestOptions)).toEqual(['Kalander'])
    expect(fetchCount).toBe(2)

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
    expect(fallback.data[0]).not.toHaveProperty('source_raw')
    expect(fallback.meta.warning).toContain('database results')
  })

  test('list and surname searches pick up corrections synced by a separate process', async () => {
    let number = 1234567
    let total = 1
    const options = {
      database,
      searchHq: { baseUrl: 'https://search.example', readKey: 'test', ingestKey: '' },
      useCache: true,
      fetchImpl: (async () => Response.json({
        found: total,
        hits: [{ document: { surname: 'Muster', membership_number: number } }],
      })) as typeof fetch,
    }
    const queries = [{ ...baseParams, sort: 'number' }, { ...baseParams, surname: 'Muster' }]
    for (const params of queries) {
      const result = await searchMembers(params, options)
      expect(result.data[0]?.membership_number).toBe(number)
      expect(result.meta.total).toBe(1)
    }
    // A CLI sync cannot clear the web process's cache.
    number = 1234568
    total = 2
    for (const params of queries) {
      const result = await searchMembers(params, options)
      expect(result.data[0]?.membership_number).toBe(number)
      expect(result.meta.total).toBe(2)
      expect(result.meta.cached).toBe(false)
    }
  })

  test('number searches and suggestions reflect corrections on the very next request', async () => {
    clearSearchCache()
    let number = 1234567
    const options = {
      database,
      searchHq: { baseUrl: 'https://search.example', readKey: 'test', ingestKey: '' },
      useCache: true,
      fetchImpl: (async () => Response.json({
        hits: number ? [{ document: { membership_number: number } }] : [],
      })) as typeof fetch,
    }
    const exact = { ...baseParams, membershipNumber: number }
    const numeric = { ...baseParams, q: String(number) }
    for (const params of [exact, numeric])
      expect((await searchMembers(params, options)).meta.total).toBe(1)
    expect(await suggestMembers('membershipNumber', '123', 5, options)).toEqual(['1234567'])
    number = 0
    for (const params of [exact, numeric])
      expect((await searchMembers(params, options)).meta.total).toBe(0)
    expect(await suggestMembers('membership_number', '123', 5, options)).toEqual([])
    number = 1234567
    expect((await searchMembers(exact, options)).meta.total).toBe(1)
  })

  test('splits highlight tokens safely and formats RFC-4180 CSV with formula neutralization', () => {
    expect(splitHighlightTokens('Preßburg', ['preß'])).toEqual([
      { text: 'Preß', match: true },
      { text: 'burg', match: false },
    ])
    expect(splitHighlightTokens('Kalander, Rudolf', ['rud', 'kal'])).toEqual([
      { text: 'Kal', match: true },
      { text: 'ander, ', match: false },
      { text: 'Rud', match: true },
      { text: 'olf', match: false },
    ])
    // Single-character terms do not produce noisy highlights.
    expect(splitHighlightTokens('Berlin', ['b'])).toEqual([{ text: 'Berlin', match: false }])

    const csv = formatMembersCsv([
      {
        membership_number: 6310369,
        surname: 'Kalander',
        given_name: 'Rudolf',
        birth_date: '1889-04-07',
        birth_place: 'Preßburg, "Nord"',
        profession: '=CMD()',
        remarks: '+123',
        review_status: 'unreviewed',
        extraction_confidence: 92,
        nara_source: 'NARA RG 242',
      },
    ])
    // UTF-8 BOM + escaped quotes + spreadsheet formula neutralization.
    expect(csv.startsWith('\uFEFFmembership_number,surname,')).toBe(true)
    expect(csv).toContain('"Preßburg, ""Nord"""')
    expect(csv).toContain("'=CMD()")
    expect(csv).toContain("'+123")
  })

  test('reranks exact surname, full-name, and membership-number hits above German-stemmed BM25 matches', () => {
    const docs = [
      { membership_number: 8645281, membership_number_text: '8645281', surname: 'Adam', given_name: 'Gerhard' },
      { membership_number: 921336, membership_number_text: '921336', surname: 'Adam', given_name: 'Franz' },
      { membership_number: 9197663, membership_number_text: '9197663', surname: 'Adamheit', given_name: '' },
      { membership_number: 7648152, membership_number_text: '7648152', surname: 'Adami', given_name: 'Karl' },
    ]
    const bySurname = rerankExactMatches(docs, 'Adamheit')
    expect(bySurname[0]?.surname).toBe('Adamheit')
    expect(bySurname[1]?.surname).toBe('Adam')

    const byFull = rerankExactMatches(docs, 'Adam Franz')
    expect(byFull[0]?.membership_number).toBe(921336)

    const byNumber = rerankExactMatches(docs, '7648152')
    expect(byNumber[0]?.surname).toBe('Adami')
  })
})

test('carry later events through search and CSV without exposing the source payload', () => {
  const events = {
    readmission_requested_at: '1932-04-02', readmission_approved_at: '1932-05-01',
    resignation_date: '1931-05-01', membership_deleted_at: '1931-06-01',
    expulsion_date: '1934-10-11', annulled_at: '1934-12-03',
    struck_off_reason: '+Nachtrag', withdrawn_at: '1935-01-12',
    wehrmacht_departure_at: '1939-08-01', arrival_from: 'Berlin', died_at: '1944-10-19',
  }
  const other = { id: 8, membership_number: 1234568, review_status: 'unreviewed', surname: 'Test' }
  const row = { ...other, id: 7, membership_number: 1234567, admission_date: '1931-01-01', source_raw: 'private', ...events }
  const doc = toSearchDocument(row)
  expect(doc).toMatchObject(events)
  expect(doc).not.toHaveProperty('source_raw')
  const csv = formatMembersCsv([doc, toSearchDocument(other)])
  expect(csv).toBe(formatMembersCsv([row, other]))
  expect(csv).not.toContain('private')
  const [columns, values, empty] = csv.trim().split('\r\n').map(line => line.split(','))
  for (const [key, value] of Object.entries(events)) {
    const index = columns.indexOf(key)
    expect(index).toBeGreaterThan(columns.indexOf('nara_source'))
    expect(values[index]).toBe(key === 'struck_off_reason' ? "'+Nachtrag" : value)
    expect(empty[index]).toBe('')
  }
})
