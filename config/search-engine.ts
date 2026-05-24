import type { SearchEngineConfig } from '@stacksjs/types'

/**
 * **Search Engine Options**
 *
 * Typesense is provisioned via Pantry (`typesense.org` in config/deps.ts).
 */
export default {
  driver: (process.env.SEARCH_ENGINE_DRIVER as 'typesense' | 'meilisearch' | 'algolia' | 'opensearch') || 'typesense',
  typesense: {
    host: process.env.TYPESENSE_HOST || '127.0.0.1',
    port: Number(process.env.TYPESENSE_PORT || 8108),
    protocol: process.env.TYPESENSE_PROTOCOL || 'http',
    apiKey: process.env.TYPESENSE_API_KEY || 'xyz',
  },
} satisfies SearchEngineConfig
