import { useSearchEngine } from '@stacksjs/search-engine'

const INDEX = 'nsdap_members'

const SORT_MAP: Record<string, Record<string, 'asc' | 'desc'>> = {
  surname: { surname: 'asc' },
  admission: { admission_date: 'desc' },
  birth: { birth_date: 'asc' },
  number: { membership_number: 'asc' },
  newest: { created_at: 'desc' },
}

export default new Action({
  name: 'SearchMembersAction',
  description: 'Search NSDAP membership records via the configured search engine (Typesense)',
  method: 'GET',

  async handle(request: RequestInstance) {
    const q = String(request.get('q') ?? '').trim()
    const surname = String(request.get('surname') ?? '').trim()
    const givenName = String(request.get('givenName') ?? request.get('given_name') ?? '').trim()
    const birthPlace = String(request.get('birthPlace') ?? request.get('birth_place') ?? '').trim()
    const profession = String(request.get('profession') ?? '').trim()
    const localGroup = String(request.get('localGroup') ?? request.get('local_group') ?? '').trim()
    const membershipNumber = request.get('membershipNumber') ?? request.get('membership_number')
    const birthYearFrom = request.get('birthYearFrom') ? Number(request.get('birthYearFrom')) : undefined
    const birthYearTo = request.get('birthYearTo') ? Number(request.get('birthYearTo')) : undefined
    const sort = String(request.get('sort') ?? 'surname')
    const limit = Math.min(Number(request.get('limit') ?? 25), 200)
    const pageParam = Number(request.get('page') ?? 0)
    const offset = pageParam > 0
      ? (pageParam - 1) * limit
      : Number(request.get('offset') ?? 0)
    const page = pageParam > 0 ? pageParam : Math.floor(offset / limit) + 1

    const filterParts: string[] = []
    if (membershipNumber) filterParts.push(`membership_number:=${Number(membershipNumber)}`)
    if (birthPlace) filterParts.push(`birth_place:=\`${birthPlace.replace(/`/g, '\\`')}\``)
    if (profession) filterParts.push(`profession:=\`${profession.replace(/`/g, '\\`')}\``)
    if (localGroup) filterParts.push(`local_group:=\`${localGroup.replace(/`/g, '\\`')}\``)
    if (birthYearFrom != null) filterParts.push(`birth_date:>=\`${birthYearFrom}-01-01\``)
    if (birthYearTo != null) filterParts.push(`birth_date:<=\`${birthYearTo}-12-31\``)

    const textParts = [q, surname, givenName].filter(Boolean)
    const query = textParts.length ? textParts.join(' ') : '*'

    const useSearch = NsdapMember.traits?.useSearch
    const queryBy = typeof useSearch === 'object' && useSearch.searchable?.length
      ? useSearch.searchable
      : ['surname', 'given_name', 'profession', 'birth_place', 'residence', 'local_group', 'remarks']

    let result
    try {
      result = await useSearchEngine().search(INDEX, {
        query,
        page,
        perPage: limit,
        queryBy,
        filter_by: filterParts.length ? filterParts.join(' && ') : undefined,
        sort: SORT_MAP[sort] ?? SORT_MAP.surname,
      })
    }
    catch (err) {
      return response.json({
        data: [],
        meta: { total: 0, limit, offset, sort, error: (err as Error).message },
      }, 503)
    }

    const hits = result.hits ?? []
    const total = result.estimatedTotalHits ?? hits.length

    return response.json({
      data: hits,
      meta: { total, limit, offset, page, sort },
    })
  },
})
