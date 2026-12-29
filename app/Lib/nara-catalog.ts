import type { Database } from 'bun:sqlite'
import { rollStorageKey } from './nara-storage'

/**
 * Client for the National Archives Catalog, scoped to the NSDAP series.
 *
 * ## Which endpoint, and why
 *
 * NARA documents an `api/v2` that needs a key mailed out by
 * `Catalog_API@nara.gov`. The catalog's own single-page app talks to
 * `/proxy/records/search` with no key at all, returning the same records, so
 * that is what this uses — a harvest that cannot start until an email comes
 * back is not a harvest.
 *
 * ## Parameters, established by probing rather than from docs
 *
 * - `ancestorNaId` (singular) selects a series' descendants. `ancestorNaIds`
 *   and `parentNaId` both answer `422 No search terms entered`.
 * - `page` is 1-based and pages are a **fixed 20 records**. `size` and `limit`
 *   are accepted and ignored — and `limit` is actively dangerous: it makes the
 *   host return the SPA's HTML shell with a `200`, which only fails once you
 *   try to parse it.
 * - `sort=naId` is **required for any full walk**, and is the subtlest thing
 *   here. Without it results come back in relevance order, and every roll in a
 *   series scores near-identically, so the tie-break is not stable across the
 *   whole range. Adjacent pages look perfectly clean while distant pages
 *   silently repeat records and skip others: a 273-page walk over 5,443 rolls
 *   returned 3,821 unique ones and reported success. `sort=naId` gives a total
 *   order, verified ascending across page boundaries with page 273 holding
 *   exactly the expected final 3 records.
 * - Responses are Elasticsearch-shaped: `body.hits.hits[]._source.record`.
 */

/** The series: "Records Relating to Membership in the NSDAP", RG 242. */
export const NSDAP_SERIES_NA_ID = 12044361

const BASE = 'https://catalog.archives.gov/proxy/records/search'

/** Fixed by the endpoint; not a knob we get to turn. */
export const PAGE_SIZE = 20

export interface NaraDigitalObject {
  objectFilename?: string
  objectUrl?: string
  objectFileSize?: number
  objectId?: string
  objectType?: string
}

export interface CatalogRoll {
  na_id: number
  /** `MFKL` (Zentralkartei) or `MFOK` (Ortsgruppenkartei). */
  collection: string
  /** Roll label within the collection, e.g. `G0169`. */
  roll_label: string
  title: string
  object_count: number
  pdf_url: string | null
  pdf_bytes: number | null
}

interface SearchResponse {
  body?: {
    hits?: {
      total?: { value?: number }
      hits?: Array<{ _source?: { record?: Record<string, unknown> } }>
    }
  }
  error?: { message?: string }
}

const CATALOG_TIMEOUT_MS = 30_000
const CATALOG_MAX_ATTEMPTS = 3

async function search(params: Record<string, string | number>): Promise<SearchResponse> {
  const query = new URLSearchParams(
    Object.entries(params).map(([k, v]) => [k, String(v)]),
  )

  let lastError: Error | null = null

  for (let attempt = 1; attempt <= CATALOG_MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(`${BASE}?${query}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
      })

      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`NARA catalog responded ${res.status} ${res.statusText}`)
        if (attempt < CATALOG_MAX_ATTEMPTS) {
          await Bun.sleep(attempt * 1500)
          continue
        }
        throw lastError
      }

      if (!res.ok)
        throw new Error(`NARA catalog responded ${res.status} ${res.statusText}`)

      // A wrong parameter gets the SPA's HTML shell with a 200 rather than an
      // error, so the content type is the only reliable signal that this is a
      // record set and not a web page.
      const contentType = res.headers.get('content-type') ?? ''
      if (!contentType.includes('json')) {
        throw new Error(
          `NARA catalog returned ${contentType || 'an unknown content type'} instead of JSON. `
          + `This usually means an unsupported query parameter.`,
        )
      }

      const json = await res.json() as SearchResponse

      if (json.error)
        throw new Error(`NARA catalog error: ${json.error.message ?? 'unknown'}`)

      return json
    }
    catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      if (attempt < CATALOG_MAX_ATTEMPTS) {
        await Bun.sleep(attempt * 1500)
        continue
      }
      throw lastError
    }
  }

  throw lastError ?? new Error('NARA catalog request failed')
}

/** Title looks like `A3340-MFKL: Number G0169`. */
export function parseRollTitle(title: string): { collection: string, roll_label: string } {
  const match = title.match(/A3340-([A-Z]+)\s*:\s*Number\s*(\S+)/i)
  const collection = match?.[1]
  const rollLabel = match?.[2]

  if (collection && rollLabel)
    return { collection: collection.toUpperCase(), roll_label: rollLabel }

  return { collection: 'UNKNOWN', roll_label: title.trim() }
}

function toRoll(record: Record<string, unknown>): CatalogRoll | null {
  const na_id = Number(record.naId)
  if (!Number.isFinite(na_id))
    return null

  const title = String(record.title ?? '')
  const { collection, roll_label } = parseRollTitle(title)
  const objects = (record.digitalObjects ?? []) as NaraDigitalObject[]

  // One PDF per roll holds every frame on it; the ~3,000 sibling TIFFs are the
  // same pages one file at a time, and taking those instead would turn a
  // ~1.6 TB harvest into a ~251 TB one.
  const pdf = objects.find(o => String(o.objectType ?? '').includes('PDF'))

  return {
    na_id,
    collection,
    roll_label,
    title,
    object_count: objects.length,
    pdf_url: pdf?.objectUrl ?? null,
    pdf_bytes: pdf?.objectFileSize ?? null,
  }
}

/** Number of file units under a series, without pulling any of them. */
export async function countRolls(ancestorNaId: number = NSDAP_SERIES_NA_ID): Promise<number> {
  const json = await search({ ancestorNaId })
  return json.body?.hits?.total?.value ?? 0
}

/**
 * Every roll in the series, one page at a time.
 *
 * Yields per page rather than returning an array: each response carries the
 * roll's full digital-object list — ~3,000 entries — so accumulating all 273
 * pages before returning would hold roughly a million objects in memory to
 * produce 5,443 small rows.
 */
export async function* streamRolls(
  ancestorNaId: number = NSDAP_SERIES_NA_ID,
  options: { startPage?: number, onPage?: (page: number, total: number) => void } = {},
): AsyncGenerator<CatalogRoll[]> {
  const total = await countRolls(ancestorNaId)
  const pages = Math.ceil(total / PAGE_SIZE)

  for (let page = options.startPage ?? 1; page <= pages; page++) {
    // `sort` is not optional here: see the note at the top of the file. Paging
    // without it loses roughly a third of the series without ever erroring.
    const json = await search({ ancestorNaId, page, sort: 'naId' })
    const hits = json.body?.hits?.hits ?? []

    options.onPage?.(page, pages)

    const rolls = hits
      .map(hit => hit._source?.record)
      .filter((r): r is Record<string, unknown> => Boolean(r))
      .map(toRoll)
      .filter((r): r is CatalogRoll => r !== null)

    yield rolls
  }
}

/** Read an exact file unit instead of rescanning the series for a correction. */
export async function catalogObjects(naId: number) {
  const json = await search({ ancestorNaId: NSDAP_SERIES_NA_ID, naId })
  const hits = json.body?.hits
  const record = hits?.hits?.[0]?._source?.record
  const ancestors = record?.ancestors as { naId: number, levelOfDescription: string }[] | undefined
  if (hits?.total?.value !== 1 || hits.hits?.length !== 1 || !record || Number(record.naId) !== naId
    || !ancestors?.some(a => a.naId === NSDAP_SERIES_NA_ID && a.levelOfDescription === 'series'))
    throw new Error('Unexpected NARA file unit or series')
  const objects = record.digitalObjects as NaraDigitalObject[]
  if (!Array.isArray(objects))
    throw new Error('Missing catalog objects')
  const roll = toRoll(record)
  if (!roll)
    throw new Error('Invalid catalog record')
  return { roll, objects }
}

export async function catalogFileUnit(naId: number): Promise<CatalogRoll> {
  const { roll, objects } = await catalogObjects(naId)
  if (objects.filter(o => o.objectType?.includes('PDF')).length !== 1)
    throw new Error('Expected one catalog PDF')
  return roll
}

export function catalogRevision(db: Database, naId: number) {
  const row = db.query<CatalogRoll & { id: number, catalog_fetched_at: string | null }, [number]>(`
    SELECT id, na_id, collection, title, roll_label, pdf_url, pdf_bytes, object_count, catalog_fetched_at
    FROM nara_rolls r WHERE na_id = ? AND harvest_status = 'pending'
      AND harvest_owner IS NULL AND harvest_expires_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM nara_assets a WHERE a.nara_roll_id = r.id)
  `).get(naId)
  if (!row)
    throw new Error('Expected a pending, unclaimed roll without an asset')
  return row
}

export function refreshRoll(db: Database, previous: ReturnType<typeof catalogRevision>, roll: CatalogRoll, dryRun: boolean) {
  if (!roll.pdf_url || !roll.pdf_bytes || roll.pdf_bytes <= 0 || roll.collection !== previous.collection
    || roll.na_id !== previous.na_id || roll.object_count !== previous.object_count)
    throw new Error('File unit, collection or object count changed')
  const key = rollStorageKey(roll.collection, roll.pdf_url)
  const apply = db.transaction(() => {
    const current = catalogRevision(db, roll.na_id)
    if (JSON.stringify(current) !== JSON.stringify(previous))
      throw new Error('Catalog row changed while checking NARA')
    if (db.query('SELECT 1 FROM nara_assets WHERE storage_key = ?').get(key)
      || db.query('SELECT 1 FROM nara_rolls WHERE pdf_url = ? AND id <> ?').get(roll.pdf_url, current.id))
      throw new Error('PDF is already in use')
    const changed = current.pdf_url !== roll.pdf_url || current.pdf_bytes !== roll.pdf_bytes
      || current.title !== roll.title || current.roll_label !== roll.roll_label
    if (changed && !dryRun) {
      db.run(`UPDATE nara_rolls SET title = ?, roll_label = ?, pdf_url = ?, pdf_bytes = ?,
        catalog_fetched_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [roll.title, roll.roll_label, roll.pdf_url, roll.pdf_bytes, new Date().toISOString(), current.id])
    }
    return changed
  })
  return dryRun ? apply.deferred() : apply.immediate()
}
