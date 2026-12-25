import type { MemberSearchParams } from '../../Lib/nsdap-search'
import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { parseBoundedInt, parseOptionalPositiveInt, searchMembers } from '../../Lib/nsdap-search'

export default new Action({
  name: 'SearchMembersAction',
  description: 'Search NSDAP membership records via Typesense with SQLite fallback',
  method: 'GET',

  async handle(request) {
    const params: MemberSearchParams = {
      q: String(request.get('q') ?? '').trim(),
      surname: String(request.get('surname') ?? '').trim(),
      givenName: String(request.get('givenName') ?? request.get('given_name') ?? '').trim(),
      birthPlace: String(request.get('birthPlace') ?? request.get('birth_place') ?? '').trim(),
      profession: String(request.get('profession') ?? '').trim(),
      localGroup: String(request.get('localGroup') ?? request.get('local_group') ?? '').trim(),
      membershipNumber: parseOptionalPositiveInt(request.get('membershipNumber') ?? request.get('membership_number')),
      birthYearFrom: parseOptionalPositiveInt(request.get('birthYearFrom') ?? request.get('birth_year_from')),
      birthYearTo: parseOptionalPositiveInt(request.get('birthYearTo') ?? request.get('birth_year_to')),
      sort: String(request.get('sort') ?? 'surname').trim() || 'surname',
      limit: parseBoundedInt(request.get('limit'), 25, 1, 200),
      page: parseBoundedInt(request.get('page'), 1, 1, 100_000),
    }

    const result = await searchMembers(params)
    return response.json(result)
  },
})
