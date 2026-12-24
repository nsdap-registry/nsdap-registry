import process from 'node:process'
import { Action } from '@stacksjs/actions'
import { db } from '@stacksjs/database'
import { response } from '@stacksjs/router'
import { typesenseHealth } from '../../Lib/typesense-dev'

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

    if ((process.env.SEARCH_ENGINE_DRIVER || 'typesense') === 'typesense') {
      try {
        const ts = await typesenseHealth()
        checks.typesense = ts.ok ? 'ok' : 'unavailable'
        if (!ts.ok)
          ok = false
      }
      catch (err) {
        console.error('[readyz] typesense check failed:', err)
        checks.typesense = 'unavailable'
        ok = false
      }
    }

    return response.json({ status: ok ? 'ok' : 'degraded', ...checks }, ok ? 200 : 503)
  },
})
