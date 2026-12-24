import type { SearchEngineConfig } from '@stacksjs/types'

function parsePoolEndpoint(rawUrl: string | undefined): { protocol: 'http' | 'https', host: string, port: number } {
  const fallback = {
    protocol: (process.env.ZIG_SEARCH_PROTOCOL === 'https' ? 'https' : 'http') as 'http' | 'https',
    host: process.env.ZIG_SEARCH_HOST || '127.0.0.1',
    port: Number(process.env.ZIG_SEARCH_PORT || 8108),
  }

  if (!rawUrl?.trim())
    return fallback

  try {
    const parsed = new URL(rawUrl.trim())
    const protocol = parsed.protocol === 'https:' ? 'https' : 'http'
    const port = parsed.port ? Number(parsed.port) : (protocol === 'https' ? 443 : 80)
    return { protocol, host: parsed.hostname, port }
  }
  catch {
    return fallback
  }
}

const searchHqKey = process.env.SEARCHHQ_KEY || process.env.SEARCHHQ_READ_KEY || ''
const pool = parsePoolEndpoint(searchHqKey ? (process.env.SEARCHHQ_URL || 'https://pool.searchhq.org') : undefined)
const rawDriver = process.env.SEARCH_ENGINE_DRIVER || (searchHqKey ? 'zig-search' : 'typesense')
const driver = (rawDriver === 'searchhq' ? 'zig-search' : rawDriver) as SearchEngineConfig['driver']

/**
 * **Search Engine Options**
 *
 * Connects to SearchHQ (hosted `zig-search`, configured via `buddy hq:connect searchhq`)
 * when `SEARCHHQ_KEY` / `SEARCHHQ_READ_KEY` are present, or falls back to local
 * `zig-search` / Typesense / SQLite.
 */
export default {
  driver,
  typesense: {
    host: process.env.TYPESENSE_HOST || '127.0.0.1',
    port: Number(process.env.TYPESENSE_PORT || 8108),
    protocol: process.env.TYPESENSE_PROTOCOL || 'http',
    apiKey: process.env.TYPESENSE_API_KEY || 'xyz',
  },
  zigSearch: {
    mode: 'server',
    host: pool.host,
    port: pool.port,
    protocol: pool.protocol,
    apiKey: searchHqKey || process.env.ZIG_SEARCH_API_KEY || '',
    namespace: process.env.ZIG_SEARCH_NAMESPACE || '',
  },
} satisfies SearchEngineConfig
