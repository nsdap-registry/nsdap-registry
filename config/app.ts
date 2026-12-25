import type { AppConfig } from '@stacksjs/types'
import { env } from '@stacksjs/env'

function siteOrigin(): string {
  const raw = String(env.APP_URL || 'https://nsdap.stacksjs.com').trim()
  if (!raw || raw.includes('localhost'))
    return 'https://nsdap.stacksjs.com'
  return /^https?:\/\//i.test(raw) ? raw.replace(/\/+$/, '') : `https://${raw.replace(/\/+$/, '')}`
}

function localizedAlternates(path: string) {
  const origin = siteOrigin()
  const normalized = path.replace(/^\/en(?=\/|$)/, '') || '/'
  const enPath = normalized === '/' ? '/en' : `/en${normalized}`
  return [
    { hreflang: 'de', href: `${origin}${normalized}` },
    { hreflang: 'en', href: `${origin}${enPath}` },
    { hreflang: 'x-default', href: `${origin}${normalized}` },
  ]
}

/**
 * **Application Configuration**
 */
export default {
  name: env.APP_NAME ?? 'NSDAP Registry',
  description: 'Search and explore digitized NSDAP Zentralkartei membership records released by NARA.',
  env: env.APP_ENV ?? 'local',
  url: env.APP_URL ?? 'nsdap-registry.localhost',
  redirectUrls: [],
  debug: env.DEBUG ?? false,
  key: env.APP_KEY,

  maintenanceMode: env.APP_MAINTENANCE ?? false,
  comingSoonMode: false,
  comingSoonSecret: env.APP_COMING_SOON_SECRET ?? '',
  docMode: false,

  timezone: 'America/Los_Angeles',
  locale: 'de',
  fallbackLocale: 'en',
  cipher: 'aes-256-cbc',

  seo: {
    robots: {
      disallow: [
        '/transcribe',
        '/en/transcribe',
        '/review',
        '/en/review',
        '/labels',
        '/en/labels',
        '/notes',
        '/en/notes',
        '/disputes',
        '/en/disputes',
      ],
    },
    sitemap: {
      alternates: localizedAlternates,
      async entries() {
        try {
          const { getReadDatabase } = await import('../app/Lib/nsdap-search')
          const rows = getReadDatabase()
            .query<{ id: number, updated_at: string | null }, []>(
              'SELECT id, updated_at FROM nsdap_members ORDER BY id ASC LIMIT 5000',
            )
            .all()

          return rows.map(row => ({
            loc: `/members/${row.id}`,
            lastmod: row.updated_at ? String(row.updated_at).slice(0, 10) : undefined,
            changefreq: 'monthly' as const,
            priority: 0.6,
            alternates: localizedAlternates(`/members/${row.id}`),
          }))
        }
        catch {
          return []
        }
      },
    },
  },
} satisfies AppConfig
