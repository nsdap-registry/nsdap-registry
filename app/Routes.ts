/**
 * Route Registry
 *
 * This file re-exports the default route registry.
 * Customize this file to add your own route files.
 *
 * @see https://docs.stacksjs.com/routing
 */
import type { RouteRegistry } from '@stacksjs/router'
import defaults from '@stacksjs/defaults/app/Routes.ts'

export * from '@stacksjs/defaults/app/Routes.ts'

export default {
  ...defaults,
  transcribe: { path: 'transcribe', prefix: '' },
} satisfies RouteRegistry
