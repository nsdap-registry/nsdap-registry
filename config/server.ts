import type { ServerConfig } from '@stacksjs/types'

const PRIVATE_TOOL_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Robots-Tag': 'noindex, nofollow',
}

/**
 * Which paths belong to the API process rather than the page server, plus
 * per-route response headers preventing proxies/CDNs from caching private
 * family transcription sessions or query-driven form pages.
 */
export default {
  proxy: {
    // `/transcribe/crop/{id}` serves the cropped card image the transcription
    // screen displays. Scoped narrowly so `/transcribe` stays on the page server.
    prefixes: ['/transcribe/crop'],
  },

  headers: {
    '/transcribe': PRIVATE_TOOL_HEADERS,
    '/en/transcribe': PRIVATE_TOOL_HEADERS,
    '/review': PRIVATE_TOOL_HEADERS,
    '/en/review': PRIVATE_TOOL_HEADERS,
    '/labels': PRIVATE_TOOL_HEADERS,
    '/en/labels': PRIVATE_TOOL_HEADERS,
    '/notes': PRIVATE_TOOL_HEADERS,
    '/en/notes': PRIVATE_TOOL_HEADERS,
    '/disputes/*': PRIVATE_TOOL_HEADERS,
    '/en/disputes/*': PRIVATE_TOOL_HEADERS,
    '/search': { 'Cache-Control': 'no-cache, must-revalidate' },
    '/en/search': { 'Cache-Control': 'no-cache, must-revalidate' },
  },
} satisfies ServerConfig
