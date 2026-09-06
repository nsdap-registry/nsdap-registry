/**
 * Route Registry
 *
 * This file re-exports the default route registry.
 * Customize this file to add your own route files.
 *
 * @see https://docs.stacksjs.com/routing
 */

import type { RouteRegistry } from '@stacksjs/router'
import defaults from '../storage/framework/defaults/app/Routes'

export * from '../storage/framework/defaults/app/Routes'

export default {
  ...defaults,
  transcribe: { path: 'transcribe', prefix: '' },
} satisfies RouteRegistry
