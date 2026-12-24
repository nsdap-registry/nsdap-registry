import type { Database as SqliteDatabase } from 'bun:sqlite'
import { isAbsolute } from 'node:path'
import process from 'node:process'
import { searchEngine } from '@stacksjs/config'
import { projectPath } from '@stacksjs/path'
import { useSearchEngine } from '@stacksjs/search-engine'
import { Database } from 'bun:sqlite'

const INDEX = 'nsdap_members'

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
    source?: 'typesense' | 'database'
    warning?: string
  }
}

export interface SearchDatabaseOptions {
  database?: SqliteDatabase
}

const SORT_MAP: Record<string, { column: string, dir: 'ASC' | 'DESC' }> = {
  surname: { column: 'surname', dir: 'ASC' },
  admission: { column: 'admission_date', dir: 'DESC' },
  birth: { column: 'birth_date', dir: 'ASC' },
  number: { column: 'membership_number', dir: 'ASC' },
  newest: { column: 'created_at', dir: 'DESC' },
}

const SUGGEST_COLUMNS: Record<string, readonly string[]> = {
  q: ['surname', 'given_name', 'profession', 'birth_place', 'residence', 'local_group'],
  surname: ['surname'],
  givenName: ['given_name'],
  given_name: ['given_name'],
  birthPlace: ['birth_place'],
  birth_place: ['birth_place'],
  profession: ['profession'],
  membershipNumber: ['membership_number'],
  membership_number: ['membership_number'],
}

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

  const result = await useSearchEngine().search(INDEX, {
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
  const driver = process.env.SEARCH_ENGINE_DRIVER || 'typesense'
  // Typesense string fields do not support numeric range filters (`>=`/`<=`),
  // so birth-year range queries always execute against SQLite.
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

  const res = await fetch(`${baseUrl}/collections/${INDEX}/documents/search?${params}`, {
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

    return uniqueStrings(collected, limit)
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
  const driver = process.env.SEARCH_ENGINE_DRIVER || 'typesense'
  // Typesense `query_by` only accepts string fields, not int64 `membership_number`.
  const isNumericField = columns.includes('membership_number')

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
