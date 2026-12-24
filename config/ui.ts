import type { UiConfig } from '@stacksjs/types'
import app from './app'

/**
 * STX Configuration for Stacks
 * Note: Dashboard mode overrides these settings via serve() options
 */
export default {
  root: 'resources',
  pagesDir: 'views',
  componentsDir: 'components',
  layoutsDir: 'views/layouts',
  partialsDir: 'partials',
  stateDir: 'storage/framework/stx',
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
