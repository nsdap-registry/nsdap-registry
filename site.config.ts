import { defineSiteConfig } from '@stacksjs/stx'

/**
 * STX dev-server i18n — locale-prefixed routes (`/en/search`) and the
 * `#lang-picker` SPA switcher. Server-side `t()` in `.stx` files uses the
 * same `locales/*.yml` files via `@stacksjs/i18n`.
 */
export default defineSiteConfig({
  name: 'NSDAP Registry',
  url: 'https://nsdap-registry.localhost',
  router: {
    interceptAllLinks: true,
    container: 'main',
    progressColor: '#7f1d1d',
  },
  i18n: {
    locales: ['de', 'en'],
    defaultLocale: 'de',
    translationsDir: 'locales',
    format: 'yaml',
    labels: { de: 'DE', en: 'EN' },
    pickerSelector: '#lang-picker',
  },
})
