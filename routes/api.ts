import { response, route } from '@stacksjs/router'

/**
 * NSDAP Registry API routes.
 *
 * Framework routes load automatically from storage/framework/defaults/routes/.
 * Do not register `/` here — STX serves marketing and search views from resources/views/.
 */

route.get('/healthz', () => response.json({ status: 'ok' }))

route.get('/readyz', async () => {
  try {
    const { db } = await import('@stacksjs/database')
    await db.selectFrom('nsdap_members').select(['id']).limit(1).execute()
    return response.json({ status: 'ok', db: 'ok' })
  }
  catch (err) {
    return response.json({ status: 'degraded', db: (err as Error).message }, 503)
  }
})

// `routes/api.ts` is already mounted under `/api` by the route registry — do not nest another `/api` prefix.
route.get('/nsdap/search', 'Actions/Nsdap/SearchMembersAction')
route.get('/nsdap/suggest', 'Actions/Nsdap/SearchMemberSuggestionsAction')
route.post('/nsdap/import', 'Actions/Nsdap/ImportMembersAction')
