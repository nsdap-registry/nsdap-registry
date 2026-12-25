import { response, route } from '@stacksjs/router'

/**
 * NSDAP Registry API routes.
 *
 * Framework routes load automatically from `@stacksjs/defaults/routes/`.
 * Do not register `/` here — STX serves marketing and search views from resources/views/.
 */

route.get('/healthz', () => response.json({ status: 'ok' }))
route.get('/readyz', 'Actions/Health/ReadyzAction')

// `routes/api.ts` is already mounted under `/api` by the route registry — do not nest another `/api` prefix.
route.get('/nsdap/stats', 'Actions/Nsdap/RegistryStatsAction').rateLimit(60, 'minute')
route.get('/nsdap/search', 'Actions/Nsdap/SearchMembersAction').rateLimit(120, 'minute')
route.get('/nsdap/suggest', 'Actions/Nsdap/SearchMemberSuggestionsAction').rateLimit(180, 'minute')
route.get('/nsdap/export', 'Actions/Nsdap/ExportMembersAction').rateLimit(30, 'minute')
route.post('/nsdap/import', 'Actions/Nsdap/ImportMembersAction').middleware(['auth', 'role:admin']).rateLimit(30, 'minute')
route.post('/nsdap/disputes', 'Actions/Nsdap/FileDisputeAction').middleware('same-origin').skipCsrf().rateLimit(10, 'minute')
route.post('/nsdap/transcriptions', 'Actions/Nsdap/SaveTranscriptionAction').middleware('same-origin').skipCsrf().rateLimit(60, 'minute')
