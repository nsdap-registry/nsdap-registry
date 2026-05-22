import { loadFromDirectory } from '@stacksjs/i18n'
import { configure, setLocale, t } from '@stacksjs/i18n'
import { projectPath } from '@stacksjs/path'

export type RegistryLocale = 'de' | 'en'

const AVAILABLE: RegistryLocale[] = ['de', 'en']
let booted = false

export async function ensureRegistryI18n(): Promise<void> {
  if (booted) return

  await loadFromDirectory({
    directory: projectPath('locales'),
    extensions: ['.yaml', '.yml'],
  })

  configure({
    locale: 'de',
    fallbackLocale: 'en',
    availableLocales: AVAILABLE,
    warnMissing: process.env.APP_ENV !== 'production',
  })

  booted = true
}

export function resolveRegistryLocale(request?: Request): RegistryLocale {
  if (!request) return 'de'

  const url = new URL(request.url)
  const fromQuery = url.searchParams.get('locale')
  if (fromQuery === 'de' || fromQuery === 'en') return fromQuery

  const cookie = request.headers.get('cookie') ?? ''
  const match = cookie.match(/(?:^|;\s*)locale=(de|en)(?:;|$)/)
  if (match?.[1] === 'de' || match?.[1] === 'en') return match[1]

  const accept = (request.headers.get('accept-language') ?? '').toLowerCase()
  if (accept.startsWith('de') || accept.includes(',de')) return 'de'
  if (accept.startsWith('en') || accept.includes(',en')) return 'en'

  return 'de'
}

/** Load locale files, pick locale from the request, and activate the global `t()` helper. */
export async function bootstrapRegistryI18n(request?: Request): Promise<{
  locale: RegistryLocale
  t: typeof t
}> {
  await ensureRegistryI18n()
  const locale = resolveRegistryLocale(request)
  setLocale(locale)
  return { locale, t }
}

export function localePath(path: string, locale: RegistryLocale): string {
  const base = path.startsWith('/') ? path : `/${path}`
  const url = new URL(base, 'http://local')
  url.searchParams.set('locale', locale)
  return `${url.pathname}${url.search}`
}
