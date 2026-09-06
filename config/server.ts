import type { ServerConfig } from '@stacksjs/types'

/**
 * Which paths belong to the API process rather than the page server.
 *
 * The views process cannot consult the route table — routes are registered in
 * the API process, a separate process under `buddy dev` — so an app states its
 * non-`/api` routes here or they 404 from the page's own origin.
 */
export default {
  proxy: {
    // `/transcribe/crop/{id}` serves the cropped card image the transcription
    // screen displays. It is a GET on a path that does not start with `/api`,
    // which is exactly the case the page server does not forward on its own:
    // the page rendered correctly while every image on it 404'd.
    //
    // Scoped to `/transcribe/crop` rather than `/transcribe`, because this
    // hook runs before static file serving and before stx page resolution —
    // forwarding the whole prefix would shadow the `/transcribe` page itself
    // and hand the screen to a process that has no template for it.
    //
    // `/transcribe/save` needs no entry: it is a POST, and mutating verbs are
    // forwarded by default to the dedicated loopback API process.
    prefixes: ['/transcribe/crop'],
  },
} satisfies ServerConfig
