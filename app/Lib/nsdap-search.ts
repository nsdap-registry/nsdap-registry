import { useSearchEngine } from '@stacksjs/search-engine'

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

const SORT_MAP: Record<string, { column: string, dir: 'asc' | 'desc' }> = {
  surname: { column: 'surname', dir: 'asc' },
  admission: { column: 'admission_date', dir: 'desc' },
  birth: { column: 'birth_date', dir: 'asc' },
  number: { column: 'membership_number', dir: 'asc' },
  newest: { column: 'created_at', dir: 'desc' },
}

function applyFilters(builder: ReturnType<typeof NsdapMember.query>, params: MemberSearchParams) {
  let query = builder

  if (params.membershipNumber != null)
    query = query.where('membership_number', params.membershipNumber)
  if (params.birthPlace)
    query = query.where('birth_place', params.birthPlace)
  if (params.profession)
    query = query.where('profession', params.profession)
  if (params.localGroup)
    query = query.where('local_group', params.localGroup)
  if (params.surname)
    query = query.where('surname', 'like', `%${params.surname}%`)
  if (params.givenName)
    query = query.where('given_name', 'like', `%${params.givenName}%`)

  const text = params.q.trim()
  if (text) {
    const pattern = `%${text}%`
    query = query.where((qb: any) => {
      for (const col of ['surname', 'given_name', 'profession', 'birth_place', 'residence', 'local_group', 'remarks'])
        qb = qb.orWhere(col, 'like', pattern)
      return qb
    })
  }

  if (params.birthYearFrom != null)
    query = query.where('birth_date', '>=', `${params.birthYearFrom}-01-01`)
  if (params.birthYearTo != null)
    query = query.where('birth_date', '<=', `${params.birthYearTo}-12-31`)

  return query
}

async function searchViaDatabase(params: MemberSearchParams): Promise<MemberSearchResult> {
  const offset = (params.page - 1) * params.limit
  const sort = SORT_MAP[params.sort] ?? SORT_MAP.surname!

  const filtered = applyFilters(NsdapMember.query(), params)
  const total = await filtered.count()
  const rows = await applyFilters(NsdapMember.query(), params)
    .orderBy(sort.column as 'surname', sort.dir)
    .limit(params.limit)
    .offset(offset)
    .get()

  return {
    data: (rows ?? []) as Record<string, unknown>[],
    meta: {
      total: typeof total === 'number' ? total : Number(total) || 0,
      limit: params.limit,
      offset,
      page: params.page,
      sort: params.sort,
      source: 'database',
    },
  }
}

async function searchViaTypesense(params: MemberSearchParams): Promise<MemberSearchResult> {
  const filterParts: string[] = []
  if (params.membershipNumber != null)
    filterParts.push(`membership_number:=${params.membershipNumber}`)
  if (params.birthPlace)
    filterParts.push(`birth_place:=\`${params.birthPlace.replace(/`/g, '\\`')}\``)
  if (params.profession)
    filterParts.push(`profession:=\`${params.profession.replace(/`/g, '\\`')}\``)
  if (params.localGroup)
    filterParts.push(`local_group:=\`${params.localGroup.replace(/`/g, '\\`')}\``)
  if (params.birthYearFrom != null)
    filterParts.push(`birth_date:>=\`${params.birthYearFrom}-01-01\``)
  if (params.birthYearTo != null)
    filterParts.push(`birth_date:<=\`${params.birthYearTo}-12-31\``)

  const textParts = [params.q, params.surname, params.givenName].filter(Boolean)
  const query = textParts.length ? textParts.join(' ') : '*'

  const useSearch = NsdapMember.traits?.useSearch
  const queryBy = typeof useSearch === 'object' && useSearch.searchable?.length
    ? useSearch.searchable
    : ['surname', 'given_name', 'profession', 'birth_place', 'residence', 'local_group', 'remarks']

  const sortMap: Record<string, Record<string, 'asc' | 'desc'>> = {
    surname: { surname: 'asc' },
    admission: { admission_date: 'desc' },
    birth: { birth_date: 'asc' },
    number: { membership_number: 'asc' },
    newest: { created_at: 'desc' },
  }

  const result = await useSearchEngine().search(INDEX, {
    query,
    page: params.page,
    perPage: params.limit,
    queryBy,
    filter_by: filterParts.length ? filterParts.join(' && ') : undefined,
    sort: sortMap[params.sort] ?? sortMap.surname,
  })

  const hits = result.hits ?? []
  const total = result.estimatedTotalHits ?? hits.length
  const offset = (params.page - 1) * params.limit

  return {
    data: hits as Record<string, unknown>[],
    meta: {
      total,
      limit: params.limit,
      offset,
      page: params.page,
      sort: params.sort,
      source: 'typesense',
    },
  }
}

export async function searchMembers(params: MemberSearchParams): Promise<MemberSearchResult> {
  const driver = process.env.SEARCH_ENGINE_DRIVER || 'typesense'

  if (driver === 'typesense') {
    try {
      return await searchViaTypesense(params)
    }
    catch (err) {
      const fallback = await searchViaDatabase(params)
      fallback.meta.warning = `Typesense unavailable (${(err as Error).message}); showing database results. Run \`./buddy search-engine:update\` after Typesense starts.`
      return fallback
    }
  }

  return searchViaDatabase(params)
}
