import { route } from '@stacksjs/router'

/**
 * This file is the entry point for your application's Buddy routes.
 *
 * @see https://stacksjs.com/docs/routing
 */

route.get('/versions', 'Actions/Buddy/VersionsAction')

// Admin-dashboard backends, explicitly gated by auth + admin role so
// operational job/schedule controls cannot be reached unauthenticated.
route.group({ middleware: ['auth', 'role:admin'] }, () => {
  route.post('/jobs/{id}/retry', 'Actions/Buddy/JobRetryAction')
  route.post('/jobs/{id}/cancel', 'Actions/Buddy/JobCancelAction')
  route.get('/schedule', 'Actions/Buddy/ScheduleListAction')
})
