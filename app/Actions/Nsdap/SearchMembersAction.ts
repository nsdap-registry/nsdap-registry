import type { MemberSearchParams } from '../../Lib/nsdap-search'
import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { isMemberNumberLookup, parseBoundedInt, parseOptionalPositiveInt, resolveSortKey, searchMembers } from '../../Lib/nsdap-search'

export default new Action({
  name: 'SearchMembersAction',
  description: 'Search NSDAP membership records via SearchHQ with SQLite fallback',
  method: 'GET',

  async handle(request) {
    const q = String(request.get('q') ?? '').trim()
    const rawSort = String(request.get('sort') ?? '').trim()
    const includeFacets = ['1', 'true', 'yes'].includes(String(request.get('facets') ?? '').trim().toLowerCase())

    const params: MemberSearchParams = {
      q,
      surname: String(request.get('surname') ?? '').trim(),
      givenName: String(request.get('givenName') ?? request.get('given_name') ?? '').trim(),
      birthPlace: String(request.get('birthPlace') ?? request.get('birth_place') ?? '').trim(),
      profession: String(request.get('profession') ?? '').trim(),
      localGroup: String(request.get('localGroup') ?? request.get('local_group') ?? '').trim(),
      membershipNumber: parseOptionalPositiveInt(request.get('membershipNumber') ?? request.get('membership_number')),
      birthYearFrom: parseOptionalPositiveInt(request.get('birthYearFrom') ?? request.get('birth_year_from')),
      birthYearTo: parseOptionalPositiveInt(request.get('birthYearTo') ?? request.get('birth_year_to')),
      sort: resolveSortKey(rawSort, q.length > 0),
      limit: parseBoundedInt(request.get('limit'), 25, 1, 200),
      page: parseBoundedInt(request.get('page'), 1, 1, 100_000),
    }

    const result = await searchMembers(params, { includeFacets })
    const dur = result.meta.took_ms ?? 0
    return response.json(result, {
      headers: {
        'Cache-Control': isMemberNumberLookup(params) ? 'no-store' : 'public, max-age=15, stale-while-revalidate=60',
        'Server-Timing': `search;dur=${dur};desc="${result.meta.source ?? 'unknown'}"`,
      },
    })
  },
})
