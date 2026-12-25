import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { getReadDatabase, searchEngineHealth } from '../../Lib/nsdap-search'

export default new Action({
  name: 'ReadyzAction',
  description: 'Verify database and search engine readiness',
  method: 'GET',

  async handle() {
    const started = performance.now()
    const checks: Record<string, string | number> = {}
    let ok = true

    try {
      const row = getReadDatabase().query<{ total: number }, []>('SELECT COUNT(*) AS total FROM nsdap_members').get()
      checks.db = 'ok'
      checks.members = Number(row?.total ?? 0)
    }
    catch (err) {
      ok = false
      console.error('[readyz] database check failed:', err)
      checks.db = 'unavailable'
    }

    try {
      const search = await searchEngineHealth()
      if (search.driver !== 'database') {
        checks[search.driver] = search.ok ? 'ok' : 'unavailable'
        if (!search.ok)
          ok = false
      }
    }
    catch (err) {
      console.error('[readyz] search engine check failed:', err)
      checks.search = 'unavailable'
      ok = false
    }

    checks.latency_ms = Number((performance.now() - started).toFixed(1))

    return response.json({ status: ok ? 'ok' : 'degraded', ...checks }, {
      status: ok ? 200 : 503,
      headers: {
        'Cache-Control': 'no-store',
      },
    })
  },
})
