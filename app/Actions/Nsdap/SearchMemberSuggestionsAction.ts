import { Action } from '@stacksjs/actions'
import { searchEngine } from '@stacksjs/config'
import { response } from '@stacksjs/router'
import type { RequestInstance } from '@stacksjs/types'

const INDEX = 'nsdap_members'

const FIELD_MAP: Record<string, string> = {
  q: 'surname,given_name,profession,birth_place,residence,local_group',
  surname: 'surname',
  givenName: 'given_name',
  given_name: 'given_name',
  birthPlace: 'birth_place',
  birth_place: 'birth_place',
  profession: 'profession',
  membershipNumber: 'membership_number',
  membership_number: 'membership_number',
}

function typesenseConfig() {
  const host = searchEngine.typesense?.host || process.env.TYPESENSE_HOST || '127.0.0.1'
  const port = searchEngine.typesense?.port || Number(process.env.TYPESENSE_PORT || 8108)
  const protocol = searchEngine.typesense?.protocol || process.env.TYPESENSE_PROTOCOL || 'http'
  const apiKey = searchEngine.typesense?.apiKey || process.env.TYPESENSE_API_KEY || 'xyz'
  return { baseUrl: `${protocol}://${host}:${port}`, apiKey }
}

async function typesenseRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  const { baseUrl, apiKey } = typesenseConfig()
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-TYPESENSE-API-KEY': apiKey,
    },
    body: body == null ? undefined : JSON.stringify(body),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Typesense ${method} ${path} (${res.status}): ${text}`)
  }
  return await res.json() as T
}

function uniqueStrings(values: string[], limit: number): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const v = String(raw ?? '').trim()
    if (!v || seen.has(v)) continue
    seen.add(v)
    out.push(v)
    if (out.length >= limit) break
  }
  return out
}

async function searchSuggestions(queryBy: string, q: string, limit: number): Promise<string[]> {
  const fields = queryBy.split(',').map(f => f.trim()).filter(Boolean)
  const params = new URLSearchParams({
    q: q || '*',
    query_by: queryBy,
    per_page: String(Math.min(limit * 3, 50)),
    page: '1',
  })

  const result = await typesenseRequest<{
    hits?: Array<{ document: Record<string, unknown> }>
  }>('GET', `/collections/${INDEX}/documents/search?${params}`)

  const values: string[] = []
  for (const hit of result.hits ?? []) {
    const doc = hit.document ?? {}
    if (fields.length === 1) {
      const v = doc[fields[0]!]
      if (v != null) values.push(String(v))
    }
    else {
      for (const field of fields) {
        const v = doc[field]
        if (v != null) values.push(String(v))
      }
    }
  }

  return uniqueStrings(
    values.filter(v => !q || v.toLowerCase().includes(q.toLowerCase())),
    limit,
  )
}

export default new Action({
  name: 'SearchMemberSuggestionsAction',
  description: 'Typeahead suggestions from Typesense facets and prefix search',
  method: 'GET',

  async handle(request: RequestInstance) {
    const fieldKey = String(request.get('field') ?? '').trim()
    const q = String(request.get('q') ?? '').trim()
    const limit = Math.min(Math.max(Number(request.get('limit') ?? 12), 1), 30)

    const queryBy = FIELD_MAP[fieldKey]
    if (!queryBy) {
      return response.json({ suggestions: [], error: 'Unknown field' }, 400)
    }

    if (!q) {
      return response.json({ suggestions: [] })
    }

    try {
      const suggestions = await searchSuggestions(queryBy, q, limit)
      return response.json({ suggestions })
    }
    catch (err) {
      return response.json({
        suggestions: [],
        error: (err as Error).message,
      }, 503)
    }
  },
})
