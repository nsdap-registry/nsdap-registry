import type { MemberSearchParams } from '../../Lib/nsdap-search'
import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import {
  formatMembersCsv,
  parseBoundedInt,
  parseOptionalPositiveInt,
  resolveSortKey,
  searchMembers,
} from '../../Lib/nsdap-search'

/**
 * Download filtered search results as CSV (default) or JSON for archival and
 * historical research, backed directly by SearchHQ with SQLite fallback.
 */
export default new Action({
  name: 'ExportMembersAction',
  description: 'Export filtered NSDAP membership search results as CSV or JSON',
  method: 'GET',

  async handle(request) {
    const q = String(request.get('q') ?? '').trim()
    const rawSort = String(request.get('sort') ?? '').trim()
    const format = String(request.get('format') ?? 'csv').trim().toLowerCase()

    if (format !== 'csv' && format !== 'json')
      return response.json({ error: 'Unsupported format. Use format=csv or format=json.' }, 400)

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
      limit: parseBoundedInt(request.get('limit'), 200, 1, 200),
      page: parseBoundedInt(request.get('page'), 1, 1, 100_000),
    }

    const result = await searchMembers(params)

    if (format === 'json') {
      return new Response(JSON.stringify(result, null, 2), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="nsdap-registry-export.json"',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }

    const csv = formatMembersCsv(result.data)
    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="nsdap-registry-export.csv"',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  },
})
