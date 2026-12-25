import type { Database as SqliteDatabase } from 'bun:sqlite'
import { isAbsolute } from 'node:path'
import process from 'node:process'
import { searchEngine } from '@stacksjs/config'
import { projectPath } from '@stacksjs/path'
import { useSearchEngine } from '@stacksjs/search-engine'
import { Database } from 'bun:sqlite'

export const NSDAP_SEARCH_COLLECTION = 'nsdap_members'
const DEFAULT_SEARCHHQ_POOL_URL = 'https://pool.searchhq.org'

export interface MemberSearchParams {
  q: string
  surname: string
  givenName: string
  birthPlace: string
  profession: string
  localGroup: string
  membershipNumber?: number
  birthYearFrom?: number
  birthYearTo?: number
  sort: string
  limit: number
  page: number
}

export interface MemberSearchResult {
  data: Record<string, unknown>[]
  meta: {
    total: number
    limit: number
    offset: number
    page: number
    sort: string
    source?: 'searchhq' | 'typesense' | 'database'
    warning?: string
  }
}

export interface SearchDatabaseOptions {
  database?: SqliteDatabase
  fetchImpl?: typeof fetch
  searchHq?: SearchHqConnection | null
}

export interface SearchHqConnection {
  baseUrl: string
  readKey: string
  ingestKey: string
  namespace?: string
}

export interface SearchHqSyncResult {
  collection: string
  total: number
  put: number
  failed: number
  refused: number
  errors: unknown[]
}

const SORT_MAP: Record<string, { column: string, dir: 'ASC' | 'DESC', searchHqSort: string }> = {
  surname: { column: 'surname', dir: 'ASC', searchHqSort: 'surname_sort' },
  admission: { column: 'admission_date', dir: 'DESC', searchHqSort: '-admission_year' },
  birth: { column: 'birth_date', dir: 'ASC', searchHqSort: 'birth_year_asc' },
  number: { column: 'membership_number', dir: 'ASC', searchHqSort: 'membership_number' },
  newest: { column: 'created_at', dir: 'DESC', searchHqSort: '-membership_number' },
}

const SUGGEST_COLUMNS: Record<string, readonly string[]> = {
  q: ['surname', 'given_name', 'profession', 'birth_place', 'residence', 'local_group'],
  surname: ['surname'],
  givenName: ['given_name'],
  given_name: ['given_name'],
  birthPlace: ['birth_place'],
  birth_place: ['birth_place'],
  localGroup: ['local_group'],
  local_group: ['local_group'],
  profession: ['profession'],
  membershipNumber: ['membership_number'],
  membership_number: ['membership_number'],
}

/** Collection definition for SearchHQ (`zig-search`) with German stemming. */
export const NSDAP_SEARCHHQ_SCHEMA = {
  id: 'id',
  fields: [
    'surname',
    'given_name',
    'profession',
    'birth_place',
    'residence',
    'local_group',
    'remarks',
  ],
  text: { stem: 'de' },
  columns: [
    { name: 'membership_number', type: 'int' },
    { name: 'birth_year', type: 'int' },
    { name: 'birth_year_asc', type: 'int' },
    { name: 'admission_year', type: 'int' },
    { name: 'extraction_confidence', type: 'int' },
    { name: 'surname_sort', type: 'keyword' },
    { name: 'birth_date', type: 'keyword' },
    { name: 'admission_date', type: 'keyword' },
    { name: 'birth_place', type: 'keyword' },
    { name: 'birth_place_lc', type: 'keyword' },
    { name: 'profession', type: 'keyword' },
    { name: 'profession_lc', type: 'keyword' },
    { name: 'local_group', type: 'keyword' },
    { name: 'local_group_lc', type: 'keyword' },
    { name: 'review_status', type: 'keyword' },
  ],
} as const

export function isKnownSuggestField(field: string): boolean {
  return Object.hasOwn(SUGGEST_COLUMNS, field)
}

export function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, char => `\\${char}`)
}

export function parseOptionalPositiveInt(raw: unknown): number | undefined {
  if (raw == null || raw === '')
    return undefined
  const trimmed = String(raw).trim()
  if (!/^\d+$/.test(trimmed))
    return undefined
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export function parseBoundedInt(raw: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed))
    return fallback
  return Math.min(Math.max(Math.trunc(parsed), min), max)
}

export function extractYearInt(isoOrRawDate: unknown): number | null {
  if (!isoOrRawDate)
    return null
  const match = String(isoOrRawDate).trim().match(/^(\d{4})\b/)
  if (!match?.[1])
    return null
  const year = Number(match[1])
  return Number.isInteger(year) && year >= 1800 && year <= 1960 ? year : null
}

/** Shape one `nsdap_members` row for indexing into SearchHQ (`zig-search`). */
export function toSearchDocument(row: Record<string, unknown>): Record<string, unknown> {
  const surname = String(row.surname ?? '').trim()
  const givenName = String(row.given_name ?? '').trim()
  const membershipNumber = Number(row.membership_number)
  const birthYear = extractYearInt(row.birth_date)
  const admissionYear = extractYearInt(row.admission_date)

  const profession = row.profession ? String(row.profession).trim() : ''
  const birthPlace = row.birth_place ? String(row.birth_place).trim() : ''
  const localGroup = row.local_group ? String(row.local_group).trim() : ''

  return {
    id: String(row.id ?? membershipNumber),
    uuid: row.uuid ? String(row.uuid) : undefined,
    membership_number: Number.isFinite(membershipNumber) ? membershipNumber : 0,
    surname,
    surname_sort: surname.toLowerCase(),
    given_name: givenName,
    profession,
    profession_lc: profession.toLowerCase(),
    birth_date: row.birth_date ? String(row.birth_date) : '',
    birth_year: birthYear ?? 0,
    birth_year_asc: birthYear ?? 9999,
    birth_place: birthPlace,
    birth_place_lc: birthPlace.toLowerCase(),
    admission_date: row.admission_date ? String(row.admission_date) : '',
    admission_year: admissionYear ?? 0,
    application_date: row.application_date ? String(row.application_date) : '',
    residence: row.residence ? String(row.residence) : '',
    local_group: localGroup,
    local_group_lc: localGroup.toLowerCase(),
    remarks: row.remarks ? String(row.remarks) : '',
    nara_source: row.nara_source ? String(row.nara_source) : '',
    extraction_confidence: Number(row.extraction_confidence ?? 0) || 0,
    review_status: row.review_status ? String(row.review_status) : 'unreviewed',
  }
}

/** Resolve active SearchHQ / zig-search connection from env, or null when unconfigured. */
export function resolveSearchHqConnection(): SearchHqConnection | null {
  const ingestKey = (process.env.SEARCHHQ_KEY || process.env.ZIG_SEARCH_API_KEY || '').trim()
  const readKey = (process.env.SEARCHHQ_READ_KEY || ingestKey).trim()

  if (!readKey && !ingestKey)
    return null

  const explicitUrl = (process.env.SEARCHHQ_URL || '').trim()
  let baseUrl = explicitUrl
    ? explicitUrl.replace(/\/+$/, '')
    : ''

  if (!baseUrl) {
    if (process.env.SEARCHHQ_KEY || process.env.SEARCHHQ_READ_KEY) {
      baseUrl = DEFAULT_SEARCHHQ_POOL_URL
    }
    else {
      const protocol = process.env.ZIG_SEARCH_PROTOCOL === 'https' ? 'https' : 'http'
      const host = process.env.ZIG_SEARCH_HOST || '127.0.0.1'
      const port = Number(process.env.ZIG_SEARCH_PORT || 8108)
      baseUrl = `${protocol}://${host}:${port}`
    }
  }

  return {
    baseUrl,
    readKey,
    ingestKey,
    namespace: process.env.ZIG_SEARCH_NAMESPACE?.trim() || undefined,
  }
}

export function activeSearchDriver(): 'searchhq' | 'typesense' | 'database' {
  const configured = (process.env.SEARCH_ENGINE_DRIVER || '').trim().toLowerCase()
  if (configured === 'database')
    return 'database'
  if (configured === 'searchhq' || configured === 'zig-search')
    return 'searchhq'
  if (configured === 'typesense')
    return 'typesense'
  return resolveSearchHqConnection() ? 'searchhq' : 'database'
}

function searchHqHeaders(conn: SearchHqConnection, mode: 'read' | 'write', contentType = 'application/json'): Record<string, string> {
  const key = mode === 'write' ? conn.ingestKey : conn.readKey
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${key}`,
    'Content-Type': contentType,
  }
  if (conn.namespace)
    headers['X-Namespace'] = conn.namespace
  return headers
}

function escapeFilterValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export function buildSearchHqFilter(params: MemberSearchParams): string | undefined {
  const clauses: string[] = []

  if (params.membershipNumber != null && Number.isSafeInteger(params.membershipNumber) && params.membershipNumber > 0)
    clauses.push(`membership_number = ${params.membershipNumber}`)
  if (params.birthPlace.trim())
    clauses.push(`birth_place_lc = "${escapeFilterValue(params.birthPlace.trim().toLowerCase())}"`)
  if (params.profession.trim())
    clauses.push(`profession_lc = "${escapeFilterValue(params.profession.trim().toLowerCase())}"`)
  if (params.localGroup.trim())
    clauses.push(`local_group_lc = "${escapeFilterValue(params.localGroup.trim().toLowerCase())}"`)
  if (params.birthYearFrom != null && Number.isInteger(params.birthYearFrom)) {
    clauses.push(`birth_year >= ${params.birthYearFrom}`)
  }
  else if (params.birthYearTo != null && Number.isInteger(params.birthYearTo)) {
    // Missing birth dates are stored as `0`; exclude them when only an upper bound is requested.
    clauses.push('birth_year >= 1800')
  }
  if (params.birthYearTo != null && Number.isInteger(params.birthYearTo))
    clauses.push(`birth_year <= ${params.birthYearTo}`)

  return clauses.length > 0 ? clauses.join(' AND ') : undefined
}

export async function searchMembersViaSearchHQ(
  rawParams: MemberSearchParams,
  conn: SearchHqConnection,
  fetchImpl: typeof fetch = fetch,
): Promise<MemberSearchResult> {
  const limit = parseBoundedInt(rawParams.limit, 25, 1, 200)
  const page = parseBoundedInt(rawParams.page, 1, 1, 100_000)
  const offset = (page - 1) * limit
  const sortKey = Object.hasOwn(SORT_MAP, rawParams.sort) ? rawParams.sort : 'surname'
  const sort = SORT_MAP[sortKey] ?? SORT_MAP.surname!

  const queryParts = [rawParams.q, rawParams.surname, rawParams.givenName].map(s => s.trim()).filter(Boolean)
  const q = queryParts.join(' ')
  const filter = buildSearchHqFilter(rawParams)

  const res = await fetchImpl(`${conn.baseUrl}/v1/collections/${encodeURIComponent(NSDAP_SEARCH_COLLECTION)}/search`, {
    method: 'POST',
    headers: searchHqHeaders(conn, 'read'),
    body: JSON.stringify({
      q,
      limit,
      offset,
      typos: 1,
      ...(filter ? { filter } : {}),
      sort: sort.searchHqSort,
    }),
    signal: AbortSignal.timeout(5000),
  })

  if (!res.ok)
    throw new Error(`SearchHQ search failed (${res.status})`)

  const payload = await res.json() as {
    found?: number
    hits?: Array<{ document?: Record<string, unknown> }>
  }

  const hits = (payload.hits ?? []).map(hit => hit.document ?? {}).filter(doc => Object.keys(doc).length > 0)
  const total = Number(payload.found ?? hits.length)

  return {
    data: hits,
    meta: {
      total,
      limit,
      offset,
      page,
      sort: sortKey,
      source: 'searchhq',
    },
  }
}

export async function ensureNsdapSearchCollection(
  conn: SearchHqConnection,
  options: { recreate?: boolean, fetchImpl?: typeof fetch } = {},
): Promise<void> {
  if (!conn.ingestKey)
    throw new Error('SEARCHHQ_KEY (or ZIG_SEARCH_API_KEY) is required to manage collections.')

  const fetchImpl = options.fetchImpl ?? fetch
  const url = `${conn.baseUrl}/v1/collections/${encodeURIComponent(NSDAP_SEARCH_COLLECTION)}`

  if (options.recreate) {
    const del = await fetchImpl(url, {
      method: 'DELETE',
      headers: searchHqHeaders(conn, 'write'),
      signal: AbortSignal.timeout(10_000),
    })
    if (!del.ok && del.status !== 404)
      throw new Error(`SearchHQ collection delete failed (${del.status})`)
  }

  const res = await fetchImpl(url, {
    method: 'PUT',
    headers: searchHqHeaders(conn, 'write'),
    body: JSON.stringify(NSDAP_SEARCHHQ_SCHEMA),
    signal: AbortSignal.timeout(10_000),
  })

  // 409 Conflict means the collection already exists when not recreating.
  if (!res.ok && res.status !== 409) {
    const body = await res.text().catch(() => '')
    throw new Error(`SearchHQ collection setup failed (${res.status}): ${body.slice(0, 200)}`)
  }
}

export async function syncMembersToSearchHQ(
  rows: Array<Record<string, unknown>>,
  conn: SearchHqConnection,
  options: { batchSize?: number, recreate?: boolean, fetchImpl?: typeof fetch } = {},
): Promise<SearchHqSyncResult> {
  const fetchImpl = options.fetchImpl ?? fetch
  const batchSize = parseBoundedInt(options.batchSize, 500, 1, 5000)

  await ensureNsdapSearchCollection(conn, { recreate: options.recreate, fetchImpl })

  let put = 0
  let failed = 0
  let refused = 0
  const errors: unknown[] = []
  const url = `${conn.baseUrl}/v1/collections/${encodeURIComponent(NSDAP_SEARCH_COLLECTION)}/documents`

  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize).map(toSearchDocument)
    const body = `${batch.map(doc => JSON.stringify(doc)).join('\n')}\n`

    const res = await fetchImpl(url, {
      method: 'POST',
      headers: searchHqHeaders(conn, 'write', 'application/x-ndjson'),
      body,
      signal: AbortSignal.timeout(60_000),
    })

    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`SearchHQ document sync failed (${res.status}): ${text.slice(0, 200)}`)
    }

    const result = await res.json() as {
      put?: number
      failed?: number
      refused?: number
      errors?: unknown[]
    }

    put += Number(result.put ?? batch.length)
    failed += Number(result.failed ?? 0)
    refused += Number(result.refused ?? 0)
    if (Array.isArray(result.errors))
      errors.push(...result.errors)
  }

  return {
    collection: NSDAP_SEARCH_COLLECTION,
    total: rows.length,
    put,
    failed,
    refused,
    errors,
  }
}

/**
 * Best-effort incremental upsert of one or more member rows into SearchHQ
 * after writes (imports, disputes). Never throws so primary SQLite writes stay
 * authoritative when SearchHQ is unconfigured or transiently unavailable.
 */
export async function upsertMembersInSearchHQ(
  rows: Array<Record<string, unknown>>,
  options: { fetchImpl?: typeof fetch, searchHq?: SearchHqConnection | null } = {},
): Promise<boolean> {
  if (rows.length === 0)
    return false
  const conn = options.searchHq !== undefined ? options.searchHq : resolveSearchHqConnection()
  if (!conn?.ingestKey || activeSearchDriver() !== 'searchhq')
    return false

  try {
    await syncMembersToSearchHQ(rows, conn, { fetchImpl: options.fetchImpl })
    return true
  }
  catch (err) {
    console.warn('[nsdap-search] incremental SearchHQ upsert failed:', err)
    return false
  }
}

export async function searchEngineHealth(
  options: { fetchImpl?: typeof fetch, searchHq?: SearchHqConnection | null } = {},
): Promise<{ ok: boolean, driver: string, message?: string }> {
  const driver = activeSearchDriver()

  if (driver === 'database')
    return { ok: true, driver: 'database' }

  if (driver === 'searchhq') {
    const conn = options.searchHq !== undefined ? options.searchHq : resolveSearchHqConnection()
    if (!conn)
      return { ok: false, driver: 'searchhq', message: 'SearchHQ credentials not configured' }

    try {
      const res = await (options.fetchImpl ?? fetch)(`${conn.baseUrl}/v1/collections`, {
        method: 'GET',
        headers: searchHqHeaders(conn, 'read'),
        signal: AbortSignal.timeout(3000),
      })
      return res.ok
        ? { ok: true, driver: 'searchhq' }
        : { ok: false, driver: 'searchhq', message: `SearchHQ responded ${res.status}` }
    }
    catch {
      return { ok: false, driver: 'searchhq', message: 'SearchHQ is not reachable' }
    }
  }

  const { typesenseHealth } = await import('./typesense-dev')
  const ts = await typesenseHealth()
  return { ok: ts.ok, driver: 'typesense', message: ts.message }
}

function databasePath(): string {
  const configured = process.env.DB_DATABASE_PATH || 'database/stacks.sqlite'
  return isAbsolute(configured) ? configured : projectPath(configured)
}

function withReadDatabase<T>(provided: SqliteDatabase | undefined, operation: (database: SqliteDatabase) => T): T {
  const database = provided ?? new Database(databasePath(), { readonly: true, create: false })
  if (!provided)
    database.run('PRAGMA busy_timeout = 5000')

  try {
    return operation(database)
  }
  finally {
    if (!provided)
      database.close()
  }
}

function buildWhereClause(params: MemberSearchParams): { whereSql: string, bindings: Array<string | number> } {
  const clauses: string[] = []
  const bindings: Array<string | number> = []

  const addLike = (column: string, rawValue: string) => {
    const trimmed = rawValue.trim()
    if (!trimmed)
      return
    clauses.push(`${column} LIKE ? ESCAPE '\\'`)
    bindings.push(`%${escapeSqlLike(trimmed)}%`)
  }

  if (params.membershipNumber != null && Number.isSafeInteger(params.membershipNumber) && params.membershipNumber > 0) {
    clauses.push('membership_number = ?')
    bindings.push(params.membershipNumber)
  }

  addLike('birth_place', params.birthPlace)
  addLike('profession', params.profession)
  addLike('local_group', params.localGroup)
  addLike('surname', params.surname)
  addLike('given_name', params.givenName)

  const text = params.q.trim()
  if (text) {
    const pattern = `%${escapeSqlLike(text)}%`
    const cols = ['surname', 'given_name', 'profession', 'birth_place', 'residence', 'local_group', 'remarks']
    const parts = cols.map(col => `${col} LIKE ? ESCAPE '\\'`)
    for (let i = 0; i < cols.length; i++)
      bindings.push(pattern)

    if (/^\d+$/.test(text)) {
      parts.push('CAST(membership_number AS TEXT) LIKE ? ESCAPE \'\\\'')
      bindings.push(`${escapeSqlLike(text)}%`)
    }

    clauses.push(`(${parts.join(' OR ')})`)
  }

  if (params.birthYearFrom != null && Number.isInteger(params.birthYearFrom)) {
    clauses.push('birth_date >= ?')
    bindings.push(`${String(params.birthYearFrom).padStart(4, '0')}-01-01`)
  }

  if (params.birthYearTo != null && Number.isInteger(params.birthYearTo)) {
    clauses.push('birth_date <= ?')
    bindings.push(`${String(params.birthYearTo).padStart(4, '0')}-12-31`)
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    bindings,
  }
}

export function searchMembersViaDatabase(
  rawParams: MemberSearchParams,
  options: SearchDatabaseOptions = {},
): MemberSearchResult {
  const limit = parseBoundedInt(rawParams.limit, 25, 1, 200)
  const page = parseBoundedInt(rawParams.page, 1, 1, 100_000)
  const offset = (page - 1) * limit
  const sortKey = Object.hasOwn(SORT_MAP, rawParams.sort) ? rawParams.sort : 'surname'
  const sort = SORT_MAP[sortKey] ?? { column: 'surname', dir: 'ASC' as const }

  const { whereSql, bindings } = buildWhereClause(rawParams)

  return withReadDatabase(options.database, (database) => {
    const countRow = database
      .query<{ total: number }, Array<string | number>>(`SELECT COUNT(*) AS total FROM nsdap_members ${whereSql}`)
      .get(...bindings)
    const total = Number(countRow?.total ?? 0)

    const rows = database
      .query<Record<string, unknown>, Array<string | number>>(`
        SELECT *
        FROM nsdap_members
        ${whereSql}
        ORDER BY ${sort.column} ${sort.dir}, id ASC
        LIMIT ? OFFSET ?
      `)
      .all(...bindings, limit, offset)

    return {
      data: rows,
      meta: {
        total,
        limit,
        offset,
        page,
        sort: sortKey,
        source: 'database',
      },
    }
  })
}

async function searchViaTypesense(rawParams: MemberSearchParams): Promise<MemberSearchResult> {
  const limit = parseBoundedInt(rawParams.limit, 25, 1, 200)
  const page = parseBoundedInt(rawParams.page, 1, 1, 100_000)
  const sortKey = Object.hasOwn(SORT_MAP, rawParams.sort) ? rawParams.sort : 'surname'

  const filterParts: string[] = []
  if (rawParams.membershipNumber != null)
    filterParts.push(`membership_number:=${rawParams.membershipNumber}`)
  if (rawParams.birthPlace)
    filterParts.push(`birth_place:=\`${rawParams.birthPlace.replace(/`/g, '\\`')}\``)
  if (rawParams.profession)
    filterParts.push(`profession:=\`${rawParams.profession.replace(/`/g, '\\`')}\``)
  if (rawParams.localGroup)
    filterParts.push(`local_group:=\`${rawParams.localGroup.replace(/`/g, '\\`')}\``)

  const textParts = [rawParams.q, rawParams.surname, rawParams.givenName].filter(Boolean)
  const query = textParts.length ? textParts.join(' ') : '*'

  const useSearch = NsdapMember.traits?.useSearch
  const defaultSearchable = ['surname', 'given_name', 'profession', 'birth_place', 'residence', 'local_group', 'remarks']
  const queryBy = typeof useSearch === 'object' && useSearch.searchable?.length
    ? [...useSearch.searchable]
    : defaultSearchable

  const sortMap: Record<string, Record<string, 'asc' | 'desc'>> = {
    surname: { surname: 'asc' },
    admission: { admission_date: 'desc' },
    birth: { birth_date: 'asc' },
    number: { membership_number: 'asc' },
    newest: { created_at: 'desc' },
  }

  const result = await useSearchEngine().search(NSDAP_SEARCH_COLLECTION, {
    query,
    page,
    perPage: limit,
    queryBy,
    filter_by: filterParts.length ? filterParts.join(' && ') : undefined,
    sort: sortMap[sortKey] ?? sortMap.surname,
  })

  const hits = result.hits ?? []
  const total = result.estimatedTotalHits ?? hits.length
  const offset = (page - 1) * limit

  return {
    data: hits as Record<string, unknown>[],
    meta: {
      total,
      limit,
      offset,
      page,
      sort: sortKey,
      source: 'typesense',
    },
  }
}

export async function searchMembers(
  params: MemberSearchParams,
  options: SearchDatabaseOptions = {},
): Promise<MemberSearchResult> {
  const searchHqConn = options.searchHq !== undefined ? options.searchHq : resolveSearchHqConnection()
  const driver = options.searchHq ? 'searchhq' : activeSearchDriver()

  if (driver === 'searchhq' && searchHqConn && (!options.database || options.searchHq)) {
    try {
      return await searchMembersViaSearchHQ(params, searchHqConn, options.fetchImpl)
    }
    catch (err) {
      console.warn('[nsdap-search] SearchHQ unavailable; falling back to SQLite:', err)
      const fallback = searchMembersViaDatabase(params, options)
      fallback.meta.warning = 'Full-text index temporarily unavailable; showing database results.'
      return fallback
    }
  }

  const needsDatabaseRanges = params.birthYearFrom != null || params.birthYearTo != null

  if (driver === 'typesense' && !options.database && !needsDatabaseRanges) {
    try {
      return await searchViaTypesense(params)
    }
    catch (err) {
      console.warn('[nsdap-search] Typesense unavailable; falling back to SQLite:', err)
      const fallback = searchMembersViaDatabase(params, options)
      fallback.meta.warning = 'Full-text index temporarily unavailable; showing database results.'
      return fallback
    }
  }

  return searchMembersViaDatabase(params, options)
}

function uniqueStrings(values: string[], limit: number): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const v = String(raw ?? '').trim()
    if (!v || seen.has(v))
      continue
    seen.add(v)
    out.push(v)
    if (out.length >= limit)
      break
  }
  return out
}

function rankSuggestions(values: string[], q: string, limit: number): string[] {
  const lower = q.trim().toLowerCase()
  const prefix: string[] = []
  const contains: string[] = []
  const seen = new Set<string>()

  for (const raw of values) {
    const v = String(raw ?? '').trim()
    if (!v || seen.has(v))
      continue
    const lc = v.toLowerCase()
    if (lower && !lc.includes(lower))
      continue
    seen.add(v)
    if (!lower || lc.startsWith(lower))
      prefix.push(v)
    else
      contains.push(v)
  }

  return [...prefix, ...contains].slice(0, limit)
}

async function suggestViaSearchHQ(
  columns: readonly string[],
  q: string,
  limit: number,
  conn: SearchHqConnection,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const res = await fetchImpl(`${conn.baseUrl}/v1/collections/${encodeURIComponent(NSDAP_SEARCH_COLLECTION)}/search`, {
    method: 'POST',
    headers: searchHqHeaders(conn, 'read'),
    body: JSON.stringify({
      q,
      limit: Math.min(limit * 4, 60),
      offset: 0,
      typos: 1,
    }),
    signal: AbortSignal.timeout(3000),
  })

  if (!res.ok)
    throw new Error(`SearchHQ suggest failed (${res.status})`)

  const result = await res.json() as { hits?: Array<{ document?: Record<string, unknown> }> }
  const values: string[] = []

  for (const hit of result.hits ?? []) {
    const doc = hit.document ?? {}
    for (const column of columns) {
      const value = doc[column]
      if (value != null)
        values.push(String(value))
    }
  }

  return rankSuggestions(values, q, limit)
}

function typesenseHttpConfig() {
  const host = searchEngine.typesense?.host || process.env.TYPESENSE_HOST || '127.0.0.1'
  const port = searchEngine.typesense?.port || Number(process.env.TYPESENSE_PORT || 8108)
  const protocol = searchEngine.typesense?.protocol || process.env.TYPESENSE_PROTOCOL || 'http'
  const apiKey = searchEngine.typesense?.apiKey || process.env.TYPESENSE_API_KEY || 'xyz'
  return { baseUrl: `${protocol}://${host}:${port}`, apiKey }
}

async function suggestViaTypesense(columns: readonly string[], q: string, limit: number): Promise<string[]> {
  const { baseUrl, apiKey } = typesenseHttpConfig()
  const params = new URLSearchParams({
    q: q || '*',
    query_by: columns.join(','),
    per_page: String(Math.min(limit * 3, 50)),
    page: '1',
  })

  const res = await fetch(`${baseUrl}/collections/${NSDAP_SEARCH_COLLECTION}/documents/search?${params}`, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      'X-TYPESENSE-API-KEY': apiKey,
    },
    signal: AbortSignal.timeout(3000),
  })

  if (!res.ok)
    throw new Error(`Typesense suggest failed (${res.status})`)

  const result = await res.json() as { hits?: Array<{ document?: Record<string, unknown> }> }
  const lower = q.toLowerCase()
  const values: string[] = []

  for (const hit of result.hits ?? []) {
    const doc = hit.document ?? {}
    for (const column of columns) {
      const value = doc[column]
      if (value != null)
        values.push(String(value))
    }
  }

  return uniqueStrings(
    values.filter(v => !lower || v.toLowerCase().includes(lower)),
    limit,
  )
}

export function suggestMembersViaDatabase(
  fieldKey: string,
  q: string,
  rawLimit = 12,
  options: SearchDatabaseOptions = {},
): string[] {
  const columns = SUGGEST_COLUMNS[fieldKey]
  const trimmed = q.trim()
  if (!columns || !trimmed)
    return []

  const limit = parseBoundedInt(rawLimit, 12, 1, 30)
  const escaped = escapeSqlLike(trimmed)

  return withReadDatabase(options.database, (database) => {
    const collected: string[] = []

    for (const column of columns) {
      if (collected.length >= limit)
        break

      const remaining = limit - collected.length
      const rows = column === 'membership_number'
        ? database
            .query<{ val: string }, [string, number]>(`
              SELECT DISTINCT CAST(membership_number AS TEXT) AS val
              FROM nsdap_members
              WHERE CAST(membership_number AS TEXT) LIKE ? ESCAPE '\\'
              ORDER BY membership_number ASC
              LIMIT ?
            `)
            .all(`${escaped}%`, remaining)
        : database
            .query<{ val: string }, [string, number]>(`
              SELECT DISTINCT ${column} AS val
              FROM nsdap_members
              WHERE ${column} IS NOT NULL AND ${column} LIKE ? ESCAPE '\\'
              ORDER BY ${column} ASC
              LIMIT ?
            `)
            .all(`%${escaped}%`, remaining)

      for (const row of rows) {
        if (row.val)
          collected.push(row.val)
      }
    }

    return rankSuggestions(collected, trimmed, limit)
  })
}

export async function suggestMembers(
  fieldKey: string,
  q: string,
  rawLimit = 12,
  options: SearchDatabaseOptions = {},
): Promise<string[]> {
  const columns = SUGGEST_COLUMNS[fieldKey]
  const trimmed = q.trim()
  if (!columns || !trimmed)
    return []

  const limit = parseBoundedInt(rawLimit, 12, 1, 30)
  const isNumericField = columns.includes('membership_number')
  const searchHqConn = options.searchHq !== undefined ? options.searchHq : resolveSearchHqConnection()
  const driver = options.searchHq ? 'searchhq' : activeSearchDriver()

  if (driver === 'searchhq' && searchHqConn && !isNumericField && (!options.database || options.searchHq)) {
    try {
      return await suggestViaSearchHQ(columns, trimmed, limit, searchHqConn, options.fetchImpl)
    }
    catch (err) {
      console.warn('[nsdap-search] SearchHQ suggest unavailable; falling back to SQLite:', err)
      return suggestMembersViaDatabase(fieldKey, trimmed, limit, options)
    }
  }

  if (driver === 'typesense' && !options.database && !isNumericField) {
    try {
      return await suggestViaTypesense(columns, trimmed, limit)
    }
    catch (err) {
      console.warn('[nsdap-search] Typesense suggest unavailable; falling back to SQLite:', err)
      return suggestMembersViaDatabase(fieldKey, trimmed, limit, options)
    }
  }

  return suggestMembersViaDatabase(fieldKey, trimmed, limit, options)
}
