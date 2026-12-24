import { response, route } from '@stacksjs/router'

/**
 * NSDAP Registry API routes.
 *
 * Framework routes load automatically from storage/framework/defaults/routes/.
 * Do not register `/` here — STX serves marketing and search views from resources/views/.
 */

route.get('/healthz', () => response.json({ status: 'ok' }))

route.get('/readyz', async () => {
  const checks: Record<string, string> = {}
  let ok = true

  try {
    const { db } = await import('@stacksjs/database')
    await db.selectFrom('nsdap_members').select(['id']).limit(1).execute()
    checks.db = 'ok'
  }
  catch (err) {
    ok = false
    checks.db = (err as Error).message
  }

  if ((process.env.SEARCH_ENGINE_DRIVER || 'typesense') === 'typesense') {
    try {
      const { typesenseHealth } = await import('../app/Lib/typesense-dev.ts')
      const ts = await typesenseHealth()
      checks.typesense = ts.ok ? 'ok' : (ts.message ?? 'unavailable')
      if (!ts.ok)
        ok = false
    }
    catch (err) {
      checks.typesense = (err as Error).message
      ok = false
    }
  }

  return response.json({ status: ok ? 'ok' : 'degraded', ...checks }, ok ? 200 : 503)
})

// `routes/api.ts` is already mounted under `/api` by the route registry — do not nest another `/api` prefix.
route.get('/nsdap/search', 'Actions/Nsdap/SearchMembersAction')
route.get('/nsdap/suggest', 'Actions/Nsdap/SearchMemberSuggestionsAction')
route.post('/nsdap/import', 'Actions/Nsdap/ImportMembersAction').middleware(['auth', 'role:admin'])
route.post('/nsdap/disputes', 'Actions/Nsdap/FileDisputeAction')
route.post('/nsdap/transcriptions', 'Actions/Nsdap/SaveTranscriptionAction')
