import process from 'node:process'
import { defineSiteConfig } from '@stacksjs/stx'

const rawSiteUrl = (process.env.STX_SITE_URL || process.env.APP_URL || 'https://nsdap.stacksjs.com').trim()
const siteUrl = /^https?:\/\//i.test(rawSiteUrl) ? rawSiteUrl.replace(/\/+$/, '') : `https://${rawSiteUrl.replace(/\/+$/, '')}`

/**
 * STX site configuration — locale-prefixed routes (`/en/search`), canonical
 * SEO URLs, and the `#lang-picker` SPA switcher. Server-side `t()` in `.stx`
 * files uses the same `locales/*.yml` files via `@stacksjs/i18n`.
 */
export default defineSiteConfig({
  name: 'NSDAP Registry',
  url: siteUrl,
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
