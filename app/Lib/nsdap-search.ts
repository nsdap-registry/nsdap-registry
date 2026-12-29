import type { Database as SqliteDatabase } from 'bun:sqlite'
import { isAbsolute } from 'node:path'
import process from 'node:process'
import { searchEngine } from '@stacksjs/config'
import { projectPath } from '@stacksjs/path'
import { useSearchEngine } from '@stacksjs/search-engine'
import { Database } from 'bun:sqlite'
import { cardEventFields } from './nsdap-normalize'

export const NSDAP_SEARCH_COLLECTION = 'nsdap_members'
const DEFAULT_SEARCHHQ_POOL_URL = 'https://pool.searchhq.org'
const SEARCHHQ_FACET_COLUMNS = ['birth_place', 'local_group', 'profession'] as const
const SEARCHHQ_FIELD_WEIGHTS = [4.0, 3.0, 2.0, 2.0, 1.5, 1.0, 0.5, 3.5] as const
const SEARCH_CACHE_TTL_MS = 15_000
const SEARCH_CACHE_STALE_MS = 120_000
const SEARCH_CACHE_MAX_ENTRIES = 256
const MAX_FACET_VALUES = 8

export interface HighlightSegment {
  text: string
  match: boolean
}

export interface SearchFacetBucket {
  value: string
  count: number
}

export type SearchFacets = Record<string, SearchFacetBucket[]>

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
  facets?: SearchFacets
  meta: {
    total: number
    limit: number
    offset: number
    page: number
    sort: string
    source?: 'searchhq' | 'typesense' | 'database'
    took_ms?: number
    cached?: boolean
    warning?: string
  }
}

export interface SearchDatabaseOptions {
  database?: SqliteDatabase
  fetchImpl?: typeof fetch
  searchHq?: SearchHqConnection | null
  includeFacets?: boolean
  useCache?: boolean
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

const SORT_MAP: Record<string, { column: string, dir: 'ASC' | 'DESC', searchHqSort?: string }> = {
  relevance: { column: 'surname', dir: 'ASC' },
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
    'birth_place',
    'local_group',
    'profession',
    'residence',
    'remarks',
    'membership_number_text',
  ],
  text: { stem: 'de' },
  columns: [
    { name: 'membership_number', type: 'int' },
    { name: 'birth_year', type: 'int' },
    { name: 'birth_year_asc', type: 'int' },
    { name: 'admission_year', type: 'int' },
    { name: 'extraction_confidence', type: 'int' },
    { name: 'surname_sort', type: 'keyword' },
    { name: 'surname_lc', type: 'keyword' },
    { name: 'given_name_lc', type: 'keyword' },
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

interface CacheEntry<T> {
  value: T
  freshUntil: number
  staleUntil: number
}

const searchResponseCache = new Map<string, CacheEntry<MemberSearchResult>>()
const suggestResponseCache = new Map<string, CacheEntry<string[]>>()
const inFlightRefreshes = new Set<string>()
const readDatabases = new Map<string, SqliteDatabase>()

function getCached<T>(store: Map<string, CacheEntry<T>>, key: string): { value: T, stale: boolean } | null {
  const entry = store.get(key)
  if (!entry)
    return null
  const now = Date.now()
  if (now > entry.staleUntil) {
    store.delete(key)
    return null
  }
  // Refresh LRU order on hit.
  store.delete(key)
  store.set(key, entry)
  return { value: entry.value, stale: now > entry.freshUntil }
}

function setCached<T>(store: Map<string, CacheEntry<T>>, key: string, value: T): void {
  if (store.has(key))
    store.delete(key)
  else if (store.size >= SEARCH_CACHE_MAX_ENTRIES) {
    const oldest = store.keys().next().value
    if (oldest !== undefined)
      store.delete(oldest)
  }
  const now = Date.now()
  store.set(key, {
    value,
    freshUntil: now + SEARCH_CACHE_TTL_MS,
    staleUntil: now + SEARCH_CACHE_STALE_MS,
  })
}

export function clearSearchCache(): void {
  searchResponseCache.clear()
  suggestResponseCache.clear()
  inFlightRefreshes.clear()
}

/**
 * Split text into safe, plain-text highlight segments for any active query
 * terms (length >= 2) without generating raw HTML.
 */
export function splitHighlightTokens(text: string, rawTerms: ReadonlyArray<string>): HighlightSegment[] {
  const source = String(text ?? '')
  if (!source)
    return []

  const terms = [...new Set(
    rawTerms
      .flatMap(raw => String(raw ?? '').trim().split(/\s+/))
      .map(term => term.trim())
      .filter(term => term.length >= 2),
  )].sort((a, b) => b.length - a.length)

  if (terms.length === 0)
    return [{ text: source, match: false }]

  const escaped = terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const matcher = new RegExp(`(${escaped.join('|')})`, 'gi')
  const segments: HighlightSegment[] = []
  let cursor = 0

  for (const hit of source.matchAll(matcher)) {
    const index = hit.index ?? 0
    if (index > cursor)
      segments.push({ text: source.slice(cursor, index), match: false })
    segments.push({ text: hit[0], match: true })
    cursor = index + hit[0].length
  }

  if (cursor < source.length)
    segments.push({ text: source.slice(cursor), match: false })

  return segments.length > 0 ? segments : [{ text: source, match: false }]
}

const CSV_EXPORT_COLUMNS = [
  'membership_number',
  'surname',
  'given_name',
  'birth_date',
  'birth_place',
  'profession',
  'residence',
  'local_group',
  'admission_date',
  'application_date',
  'remarks',
  'review_status',
  'extraction_confidence',
  'nara_source',
  ...cardEventFields,
] as const

function escapeCsvCell(raw: unknown): string {
  let str = raw == null ? '' : String(raw)
  // Neutralize spreadsheet formula injection when opened in Excel / Sheets.
  if (/^[=+\-@\t\r]/.test(str))
    str = `'${str}`
  if (/[",\r\n]/.test(str))
    return `"${str.replace(/"/g, '""')}"`
  return str
}

/** Serialize member rows as UTF-8 BOM RFC-4180 CSV safe for Excel and archival tools. */
export function formatMembersCsv(rows: ReadonlyArray<Record<string, unknown>>): string {
  const header = CSV_EXPORT_COLUMNS.join(',')
  const lines = rows.map(row => CSV_EXPORT_COLUMNS.map(col => escapeCsvCell(row[col])).join(','))
  return `\uFEFF${[header, ...lines].join('\r\n')}\r\n`
}

/** A frame can contain two different people, sometimes with the same name.
 * Attach a position only when both the source and the identity still agree. */
export function memberProvenance(memberId: number, db = getReadDatabase()) {
  const row = db.query<{
    page_number: number
    sha256: string
    collection: string
    roll_label: string
    na_id: string
    pdf_url: string | null
    position: number | null
  }, [number]>(`
    SELECT p.page_number, a.sha256, r.collection, r.roll_label, r.na_id, r.pdf_url, c.position
    FROM nsdap_members m
    JOIN nara_pages p ON p.id = m.nara_page_id
    JOIN nara_assets a ON a.id = p.nara_asset_id
    JOIN nara_rolls r ON r.id = a.nara_roll_id
    LEFT JOIN nara_card_readings c ON c.nara_page_id = p.id
      AND c.membership_number = m.membership_number AND c.asset_sha256 = a.sha256
      AND c.surname = m.surname AND c.given_name = m.given_name
      AND CASE WHEN json_valid(c.fields) THEN json_extract(c.fields, '$.page_number') END = p.page_number
      AND CASE WHEN json_valid(c.fields) THEN json_type(c.fields, '$.corroborates_position') END IS NULL
    WHERE m.id = ?
  `).get(memberId)
  if (!row)
    return null
  return {
    page: row.page_number,
    position: row.position,
    sha256: row.sha256,
    rollLabel: `A3340-${row.collection}-${row.roll_label}`,
    catalogUrl: `https://catalog.archives.gov/id/${row.na_id}`,
    pdfUrl: row.pdf_url ? `${row.pdf_url.split('#')[0]}#page=${row.page_number}` : null,
  }
}

/** Single-JOIN lookup of `A3340-<collection>-<roll> · p<n>` for a page ID. */
export function getPageProvenanceRef(pageId: number, providedDb?: SqliteDatabase): string {
  if (!Number.isInteger(pageId) || pageId <= 0)
    return ''
  try {
    const db = providedDb ?? getReadDatabase()
    const row = db.query<{ collection: string, roll_label: string, page_number: number }, [number]>(`
      SELECT r.collection AS collection, r.roll_label AS roll_label, p.page_number AS page_number
      FROM nara_pages p
      JOIN nara_assets a ON a.id = p.nara_asset_id
      JOIN nara_rolls r ON r.id = a.nara_roll_id
      WHERE p.id = ?
      LIMIT 1
    `).get(pageId)
    if (!row)
      return ''
    return `A3340-${row.collection}-${row.roll_label} · p${row.page_number}`
  }
  catch {
    return ''
  }
}

export function isKnownSuggestField(field: string): boolean {
  return Object.hasOwn(SUGGEST_COLUMNS, field)
}

// A correction can move a number to a different card. Serving an old
// response while revalidating would still associate it with the wrong person.
export function isMemberNumberLookup(params: MemberSearchParams): boolean {
  return params.membershipNumber != null || /^\d+$/.test(params.q.trim())
}

export function isMemberNumberField(field: string): boolean {
  return isKnownSuggestField(field) && SUGGEST_COLUMNS[field]!.includes('membership_number')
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

export function resolveSortKey(rawSort: string | undefined, hasQuery: boolean): string {
  const trimmed = String(rawSort ?? '').trim().toLowerCase()
  if (!trimmed)
    return hasQuery ? 'relevance' : 'surname'
  if (!Object.hasOwn(SORT_MAP, trimmed))
    return hasQuery ? 'relevance' : 'surname'
  if (trimmed === 'relevance' && !hasQuery)
    return 'surname'
  return trimmed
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
  const validMembershipNumber = Number.isFinite(membershipNumber) && membershipNumber > 0 ? membershipNumber : 0
  const birthYear = extractYearInt(row.birth_date)
  const admissionYear = extractYearInt(row.admission_date)

  const profession = row.profession ? String(row.profession).trim() : ''
  const birthPlace = row.birth_place ? String(row.birth_place).trim() : ''
  const localGroup = row.local_group ? String(row.local_group).trim() : ''
  const events: Record<string, string> = {}
  for (const key of cardEventFields) {
    const value = String(row[key] ?? '').trim()
    if (value)
      events[key] = value
  }

  return {
    id: String(row.id ?? validMembershipNumber),
    uuid: row.uuid ? String(row.uuid) : undefined,
    membership_number: validMembershipNumber,
    membership_number_text: validMembershipNumber > 0 ? String(validMembershipNumber) : '',
    surname,
    surname_sort: surname.toLowerCase(),
    surname_lc: surname.toLowerCase(),
    given_name: givenName,
    given_name_lc: givenName.toLowerCase(),
    profession,
    profession_lc: profession.toLowerCase(),
    birth_date: row.birth_date ? String(row.birth_date) : '',
    birth_year: birthYear ?? 0,
    birth_year_asc: birthYear ?? 9999,
    birth_place: birthPlace,
    birth_place_lc: birthPlace.toLowerCase(),
    admission_date: row.admission_date ? String(row.admission_date) : '',
    admission_year: admissionYear ?? 0,
    ...events,
    application_date: row.application_date ? String(row.application_date) : '',
    residence: row.residence ? String(row.residence) : '',
    local_group: localGroup,
    local_group_lc: localGroup.toLowerCase(),
    remarks: row.remarks ? String(row.remarks) : '',
    nara_source: row.nara_source ? String(row.nara_source) : '',
    extraction_confidence: row.extraction_confidence == null ? null : Number(row.extraction_confidence),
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
  if (params.surname.trim())
    clauses.push(`surname_lc CONTAINS "${escapeFilterValue(params.surname.trim().toLowerCase())}"`)
  if (params.givenName.trim())
    clauses.push(`given_name_lc CONTAINS "${escapeFilterValue(params.givenName.trim().toLowerCase())}"`)
  if (params.birthPlace.trim())
    clauses.push(`birth_place_lc CONTAINS "${escapeFilterValue(params.birthPlace.trim().toLowerCase())}"`)
  if (params.profession.trim())
    clauses.push(`profession_lc CONTAINS "${escapeFilterValue(params.profession.trim().toLowerCase())}"`)
  if (params.localGroup.trim())
    clauses.push(`local_group_lc CONTAINS "${escapeFilterValue(params.localGroup.trim().toLowerCase())}"`)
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

function normalizeSearchHqFacets(
  rawFacets: Array<{ column?: string, values?: Array<{ value?: unknown, count?: unknown }> }> | undefined,
): SearchFacets | undefined {
  if (!Array.isArray(rawFacets) || rawFacets.length === 0)
    return undefined

  const out: SearchFacets = {}
  for (const facet of rawFacets) {
    const column = String(facet.column ?? '').trim()
    if (!column)
      continue
    const buckets: SearchFacetBucket[] = []
    for (const item of facet.values ?? []) {
      const value = String(item.value ?? '').trim()
      const count = Number(item.count ?? 0)
      if (!value || count <= 0)
        continue
      buckets.push({ value, count })
      if (buckets.length >= MAX_FACET_VALUES)
        break
    }
    if (buckets.length > 0)
      out[column] = buckets
  }

  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Rerank SearchHQ relevance hits so exact and prefix matches on membership
 * number, surname, or full name always outrank German-stemmed or typo-tolerant
 * hits (e.g. searching `Adamheit` puts `Adamheit` #1 instead of `Adam`, which
 * the German `-heit` stemmer maps to the same stem).
 */
export function rerankExactMatches(
  hits: Array<Record<string, unknown>>,
  query: string,
): Array<Record<string, unknown>> {
  const q = query.trim().toLowerCase()
  if (!q || hits.length <= 1)
    return hits

  const rankOf = (doc: Record<string, unknown>): number => {
    const num = String(doc.membership_number_text ?? doc.membership_number ?? '').trim().toLowerCase()
    const sur = String(doc.surname ?? '').trim().toLowerCase()
    const giv = String(doc.given_name ?? '').trim().toLowerCase()
    const full = giv ? `${sur} ${giv}` : sur
    const rev = giv ? `${giv} ${sur}` : sur
    const place = String(doc.birth_place ?? '').trim().toLowerCase()
    const lg = String(doc.local_group ?? '').trim().toLowerCase()

    if (num === q || sur === q || full === q || rev === q)
      return 0
    if (giv === q || place === q || lg === q)
      return 1
    if (sur.startsWith(q) || full.startsWith(q) || num.startsWith(q))
      return 2
    if (giv.startsWith(q) || place.startsWith(q) || lg.startsWith(q))
      return 3
    if (sur.includes(q) || giv.includes(q) || place.includes(q) || lg.includes(q))
      return 4
    return 5
  }

  return hits
    .map((doc, idx) => ({ doc, idx, rank: rankOf(doc) }))
    .sort((a, b) => (a.rank - b.rank) || (a.idx - b.idx))
    .map(entry => entry.doc)
}

export async function searchMembersViaSearchHQ(
  rawParams: MemberSearchParams,
  conn: SearchHqConnection,
  fetchImpl: typeof fetch = fetch,
  options: { includeFacets?: boolean, useCache?: boolean } = {},
): Promise<MemberSearchResult> {
  const started = performance.now()
  const limit = parseBoundedInt(rawParams.limit, 25, 1, 200)
  const page = parseBoundedInt(rawParams.page, 1, 1, 100_000)
  const offset = (page - 1) * limit
  const q = rawParams.q.trim()
  const sortKey = resolveSortKey(rawParams.sort, q.length > 0)
  const sort = SORT_MAP[sortKey] ?? SORT_MAP.surname!
  const filter = buildSearchHqFilter(rawParams)
  const includeFacets = Boolean(options.includeFacets)
  const canUseCache = !isMemberNumberLookup(rawParams) && (options.useCache ?? fetchImpl === fetch)

  const bodyObj: Record<string, unknown> = {
    q,
    limit,
    offset,
    typos: 1,
    prefix: true,
    count: true,
  }
  if (filter)
    bodyObj.filter = filter
  if (sortKey === 'relevance' && q) {
    bodyObj.bm25 = true
    bodyObj.field_weights = [...SEARCHHQ_FIELD_WEIGHTS]
  }
  else if (sort.searchHqSort) {
    bodyObj.sort = sort.searchHqSort
  }
  if (includeFacets)
    bodyObj.facets = SEARCHHQ_FACET_COLUMNS.join(',')

  const bodyJson = JSON.stringify(bodyObj)
  const cacheKey = `${conn.baseUrl}|${conn.namespace ?? ''}|${bodyJson}`

  const fetchFromSearchHq = async (): Promise<MemberSearchResult> => {
    const reqStarted = performance.now()
    const res = await fetchImpl(`${conn.baseUrl}/v1/collections/${encodeURIComponent(NSDAP_SEARCH_COLLECTION)}/search`, {
      method: 'POST',
      headers: searchHqHeaders(conn, 'read'),
      body: bodyJson,
      signal: AbortSignal.timeout(5000),
    })

    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`SearchHQ search failed (${res.status})`)
    }

    const payload = await res.json() as {
      found?: number
      hits?: Array<{ document?: Record<string, unknown> }>
      facets?: Array<{ column?: string, values?: Array<{ value?: unknown, count?: unknown }> }>
    }

    const rawHits = (payload.hits ?? []).map(hit => hit.document ?? {}).filter(doc => Object.keys(doc).length > 0)
    const hits = (sortKey === 'relevance' && q) ? rerankExactMatches(rawHits, q) : rawHits
    const total = Number(payload.found ?? hits.length)
    const facets = includeFacets ? normalizeSearchHqFacets(payload.facets) : undefined

    const fresh: MemberSearchResult = {
      data: hits,
      ...(facets ? { facets } : {}),
      meta: {
        total,
        limit,
        offset,
        page,
        sort: sortKey,
        source: 'searchhq',
        took_ms: Number((performance.now() - reqStarted).toFixed(1)),
        cached: false,
      },
    }

    if (canUseCache)
      setCached(searchResponseCache, cacheKey, fresh)

    return fresh
  }

  if (canUseCache) {
    const cached = getCached(searchResponseCache, cacheKey)
    if (cached) {
      if (cached.stale && !inFlightRefreshes.has(cacheKey)) {
        inFlightRefreshes.add(cacheKey)
        void fetchFromSearchHq()
          .catch(() => {})
          .finally(() => inFlightRefreshes.delete(cacheKey))
      }
      return {
        ...cached.value,
        meta: {
          ...cached.value.meta,
          took_ms: Number((performance.now() - started).toFixed(1)),
          cached: true,
        },
      }
    }
  }

  return fetchFromSearchHq()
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
    if (!del.ok && del.status !== 404) {
      await del.body?.cancel().catch(() => {})
      throw new Error(`SearchHQ collection delete failed (${del.status})`)
    }
    await del.body?.cancel().catch(() => {})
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
  await res.body?.cancel().catch(() => {})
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

  clearSearchCache()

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
  clearSearchCache()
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
      await res.body?.cancel().catch(() => {})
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

export function resolveDatabasePath(): string {
  const configured = process.env.DB_DATABASE_PATH || 'database/stacks.sqlite'
  return isAbsolute(configured) ? configured : projectPath(configured)
}

/**
 * Shared read-only SQLite connection per database file path.
 * Avoids repeated file-open + schema-parse overhead on read-heavy endpoints.
 */
export function getReadDatabase(dbPath = resolveDatabasePath()): SqliteDatabase {
  const existing = readDatabases.get(dbPath)
  if (existing)
    return existing
  const database = new Database(dbPath, { readonly: true, create: false })
  database.run('PRAGMA busy_timeout = 5000')
  readDatabases.set(dbPath, database)
  return database
}

function withReadDatabase<T>(provided: SqliteDatabase | undefined, operation: (database: SqliteDatabase) => T): T {
  const database = provided ?? getReadDatabase()
  return operation(database)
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
    clauses.push('birth_date IS NOT NULL AND birth_date != \'\' AND birth_date <= ?')
    bindings.push(`${String(params.birthYearTo).padStart(4, '0')}-12-31`)
  }

  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    bindings,
  }
}

function buildOrderBySql(sortKey: string, q: string): { sql: string, bindings: Array<string | number> } {
  if (sortKey === 'birth') {
    return {
      sql: 'CASE WHEN birth_date IS NULL OR birth_date = \'\' THEN 1 ELSE 0 END ASC, birth_date ASC, id ASC',
      bindings: [],
    }
  }
  if (sortKey === 'admission') {
    return {
      sql: 'CASE WHEN admission_date IS NULL OR admission_date = \'\' THEN 1 ELSE 0 END ASC, admission_date DESC, id ASC',
      bindings: [],
    }
  }
  if (sortKey === 'relevance' && q) {
    const escaped = escapeSqlLike(q)
    return {
      sql: `CASE
        WHEN LOWER(surname) = LOWER(?) THEN 0
        WHEN surname LIKE ? ESCAPE '\\' THEN 1
        WHEN given_name LIKE ? ESCAPE '\\' THEN 2
        ELSE 3
      END ASC, surname ASC, id ASC`,
      bindings: [q, `${escaped}%`, `${escaped}%`],
    }
  }
  const sort = SORT_MAP[sortKey] ?? SORT_MAP.surname!
  return { sql: `${sort.column} ${sort.dir}, id ASC`, bindings: [] }
}

function queryDatabaseFacets(
  database: SqliteDatabase,
  whereSql: string,
  bindings: Array<string | number>,
): SearchFacets | undefined {
  const out: SearchFacets = {}
  for (const column of SEARCHHQ_FACET_COLUMNS) {
    const nonEmptyClause = `${column} IS NOT NULL AND TRIM(${column}) != ''`
    const fullWhere = whereSql ? `${whereSql} AND ${nonEmptyClause}` : `WHERE ${nonEmptyClause}`
    const rows = database
      .query<{ value: string, count: number }, Array<string | number>>(`
        SELECT ${column} AS value, COUNT(*) AS count
        FROM nsdap_members
        ${fullWhere}
        GROUP BY ${column}
        ORDER BY count DESC, ${column} ASC
        LIMIT ${MAX_FACET_VALUES}
      `)
      .all(...bindings)

    if (rows.length > 0)
      out[column] = rows.map(row => ({ value: String(row.value), count: Number(row.count) }))
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function searchMembersViaDatabase(
  rawParams: MemberSearchParams,
  options: SearchDatabaseOptions = {},
): MemberSearchResult {
  const started = performance.now()
  const limit = parseBoundedInt(rawParams.limit, 25, 1, 200)
  const page = parseBoundedInt(rawParams.page, 1, 1, 100_000)
  const offset = (page - 1) * limit
  const q = rawParams.q.trim()
  const sortKey = resolveSortKey(rawParams.sort, q.length > 0)

  const { whereSql, bindings } = buildWhereClause(rawParams)
  const orderBy = buildOrderBySql(sortKey, q)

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
        ORDER BY ${orderBy.sql}
        LIMIT ? OFFSET ?
      `)
      .all(...bindings, ...orderBy.bindings, limit, offset)

    const facets = options.includeFacets ? queryDatabaseFacets(database, whereSql, bindings) : undefined

    return {
      data: rows,
      ...(facets ? { facets } : {}),
      meta: {
        total,
        limit,
        offset,
        page,
        sort: sortKey,
        source: 'database',
        took_ms: Number((performance.now() - started).toFixed(1)),
        cached: false,
      },
    }
  })
}

async function searchViaTypesense(rawParams: MemberSearchParams): Promise<MemberSearchResult> {
  const started = performance.now()
  const limit = parseBoundedInt(rawParams.limit, 25, 1, 200)
  const page = parseBoundedInt(rawParams.page, 1, 1, 100_000)
  const q = rawParams.q.trim()
  const sortKey = resolveSortKey(rawParams.sort, q.length > 0)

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
    ...(sortKey !== 'relevance' ? { sort: sortMap[sortKey] ?? sortMap.surname } : {}),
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
      took_ms: Number((performance.now() - started).toFixed(1)),
      cached: false,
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
      return await searchMembersViaSearchHQ(params, searchHqConn, options.fetchImpl, {
        includeFacets: options.includeFacets,
        useCache: options.useCache,
      })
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
  useCache?: boolean,
): Promise<string[]> {
  const searchFields = columns.map(col => col === 'membership_number' ? 'membership_number_text' : col)
  const canUseCache = useCache ?? (fetchImpl === fetch)
  const cacheKey = `${conn.baseUrl}|${conn.namespace ?? ''}|${searchFields.join(',')}|${q.toLowerCase()}|${limit}`

  const fetchSuggestions = async (): Promise<string[]> => {
    const res = await fetchImpl(`${conn.baseUrl}/v1/collections/${encodeURIComponent(NSDAP_SEARCH_COLLECTION)}/search`, {
      method: 'POST',
      headers: searchHqHeaders(conn, 'read'),
      body: JSON.stringify({
        q,
        fields: searchFields.join(','),
        prefix: true,
        limit: Math.min(limit * 4, 60),
        offset: 0,
        typos: columns.includes('membership_number') ? 0 : 1,
      }),
      signal: AbortSignal.timeout(3000),
    })

    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`SearchHQ suggest failed (${res.status})`)
    }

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

    const ranked = rankSuggestions(values, q, limit)
    if (canUseCache)
      setCached(suggestResponseCache, cacheKey, ranked)
    return ranked
  }

  if (canUseCache) {
    const cached = getCached(suggestResponseCache, cacheKey)
    if (cached) {
      if (cached.stale && !inFlightRefreshes.has(`suggest:${cacheKey}`)) {
        const refreshKey = `suggest:${cacheKey}`
        inFlightRefreshes.add(refreshKey)
        void fetchSuggestions()
          .catch(() => {})
          .finally(() => inFlightRefreshes.delete(refreshKey))
      }
      return cached.value
    }
  }

  return fetchSuggestions()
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

  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`Typesense suggest failed (${res.status})`)
  }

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
  const isNumericField = isMemberNumberField(fieldKey)
  const searchHqConn = options.searchHq !== undefined ? options.searchHq : resolveSearchHqConnection()
  const driver = options.searchHq ? 'searchhq' : activeSearchDriver()

  if (driver === 'searchhq' && searchHqConn && (!options.database || options.searchHq)) {
    try {
      return await suggestViaSearchHQ(columns, trimmed, limit, searchHqConn, options.fetchImpl, isNumericField ? false : options.useCache)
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

/** A roll PDF bundles the TIFF frames and is not an additional scan. */
export function archiveHoldings(db: SqliteDatabase) {
  return db.query<{
    total: number
    zentralkartei: number
    ortsgruppenkartei: number
    stored: number
    scans: number
  }, []>(`
    SELECT COUNT(*) AS total,
      COUNT(*) FILTER (WHERE collection = 'MFKL') AS zentralkartei,
      COUNT(*) FILTER (WHERE collection = 'MFOK') AS ortsgruppenkartei,
      COUNT(*) FILTER (WHERE harvest_status = 'stored') AS stored,
      COALESCE(SUM(MAX(0, object_count - CASE WHEN pdf_url IS NOT NULL THEN 1 ELSE 0 END)), 0) AS scans
    FROM nara_rolls
  `).get()!
}
