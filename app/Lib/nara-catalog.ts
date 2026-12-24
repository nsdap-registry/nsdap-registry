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
