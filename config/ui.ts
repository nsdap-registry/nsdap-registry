import type { UiConfig } from '@stacksjs/types'
import app from './app'

/**
 * STX Configuration for Stacks
 *
 * `defaultViews: false` disables unused framework scaffold views (login,
 * pricing, subscribe, etc.) so this public archival registry only mounts and
 * warms its own views under `resources/views/`.
 */
export default {
  root: 'resources',
  pagesDir: 'views',
  componentsDir: 'components',
  layoutsDir: 'views/layouts',
  stateDir: 'storage/framework/stx',
  defaultViews: false,
  strict: true,
  inlineGeneratedCssBytes: 200_000,
  lazyIslandRuntime: true,
  defaultTitle: app.name,
  app: {
    head: { title: app.name },
  },
  seo: {
    enabled: true,
    socialPreview: true,
    defaultConfig: {
      title: app.name,
      description: app.description || app.name,
    },
  },
} satisfies UiConfig
