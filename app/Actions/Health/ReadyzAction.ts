import { Action } from '@stacksjs/actions'
import { db } from '@stacksjs/database'
import { response } from '@stacksjs/router'
import { searchEngineHealth } from '../../Lib/nsdap-search'

export default new Action({
  name: 'ReadyzAction',
  description: 'Verify database and search engine readiness',
  method: 'GET',

  async handle() {
    const checks: Record<string, string> = {}
    let ok = true

    try {
      await db.selectFrom('nsdap_members').select(['id']).limit(1).execute()
      checks.db = 'ok'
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

    return response.json({ status: ok ? 'ok' : 'degraded', ...checks }, ok ? 200 : 503)
  },
})
