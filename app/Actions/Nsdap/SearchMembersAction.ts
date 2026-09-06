import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import type { RequestInstance } from '@stacksjs/types'
import { searchMembers, type MemberSearchParams } from '../../Lib/nsdap-search'

export default new Action({
  name: 'SearchMembersAction',
  description: 'Search NSDAP membership records via Typesense with SQLite fallback',
  method: 'GET',

  async handle(request: RequestInstance) {
    const params: MemberSearchParams = {
      q: String(request.get('q') ?? '').trim(),
      surname: String(request.get('surname') ?? '').trim(),
      givenName: String(request.get('givenName') ?? request.get('given_name') ?? '').trim(),
      birthPlace: String(request.get('birthPlace') ?? request.get('birth_place') ?? '').trim(),
      profession: String(request.get('profession') ?? '').trim(),
      localGroup: String(request.get('localGroup') ?? request.get('local_group') ?? '').trim(),
      membershipNumber: request.get('membershipNumber') ?? request.get('membership_number')
        ? Number(request.get('membershipNumber') ?? request.get('membership_number'))
        : undefined,
      birthYearFrom: request.get('birthYearFrom') ? Number(request.get('birthYearFrom')) : undefined,
      birthYearTo: request.get('birthYearTo') ? Number(request.get('birthYearTo')) : undefined,
      sort: String(request.get('sort') ?? 'surname'),
      limit: Math.min(Number(request.get('limit') ?? 25), 200),
      page: Math.max(1, Number(request.get('page') ?? 1) || 1),
    }

    const result = await searchMembers(params)
    return response.json(result)
  },
})
