import { response, route } from '@stacksjs/router'
import { Buffer } from 'node:buffer'
import { htrRoot } from '../app/Lib/nsdap-htr'

/**
 * The transcription tool's own routes.
 *
 * Crops are served from disk rather than the bucket: they are derived images,
 * cheap to regenerate, and putting them behind a presigned URL would add a
 * round trip to every keystroke-paced page load for no benefit.
 */

/** Serve one crop. */
route.get('/transcribe/crop/{id}', async (request: any) => {
  const sample = await HtrSample.where('uuid', request.getParam('id')).first()

  if (!sample)
    return response.json({ error: 'No such sample.' }, 404)

  // The key is joined under the HTR root and never used raw: a stored value
  // containing `..` would otherwise read any file the process can reach.
  const key = String(sample.crop_key).replace(/\.\./g, '').replace(/^\/+/, '')
  const file = Bun.file(`${htrRoot()}/${key}`)

  if (!(await file.exists()))
    return response.json({ error: 'Crop image is missing.' }, 404)

  return new Response(await file.arrayBuffer(), {
    headers: {
      'Content-Type': 'image/png',
      // Immutable: a crop never changes once written, and the transcriber
      // moves back and forth between samples.
      'Cache-Control': 'private, max-age=3600',
    },
  })
})

/**
 * Save a reading and return to the next sample.
 *
 * A redirect rather than JSON, so the form works without any client script and
 * the browser's back button behaves. Stored exactly as typed: this is training
 * data, and normalising it would teach the model something the card does not
 * show.
 */
route.post('/transcribe/save', async (request: any) => {
  // Same-origin check, standing in for the CSRF token this form cannot carry.
  //
  // /transcribe is rendered by stx-serve, not by the router, so neither half of
  // the framework's CSRF seeding runs for it: the page gets no token and the
  // browser gets no cookie, and every submit came back 403. Rather than leave
  // the endpoint unprotected behind skipCsrf(), the Origin is checked against
  // the host serving the request, which is what a CSRF token is defending in
  // the first place. A cross-site form post carries an Origin that will not
  // match; a same-origin post from this page does.
  //
  // Hostnames are compared, not host:port. The page server proxies this route
  // to the API process, which rewrites Host to its own port, so an exact
  // origin-vs-host match rejects the very requests it is meant to allow — the
  // first version of this check 403'd every post from the page it protects.
  // Loopback spellings are folded together for the same reason.
  const loopback = (value: string) =>
    ['127.0.0.1', '::1', '[::1]'].includes(value) ? 'localhost' : value

  const origin = request.headers?.get?.('origin') ?? request.headers?.get?.('referer') ?? ''

  if (origin) {
    const host = request.headers?.get?.('host') ?? ''
    const originHost = loopback(new URL(origin).hostname)
    const targetHost = loopback(host.split(':')[0] ?? '')

    if (targetHost && originHost !== targetHost)
      return response.json({ error: 'Cross-origin form posts are not accepted here.' }, 403)
  }

  const sample = await HtrSample.where('uuid', request.get('id')).first()

  if (!sample)
    return response.redirect('/transcribe')

  const status = String(request.get('status') || 'done')
  const text = String(request.get('transcription') ?? '').trim()

  // An empty `done` is a mis-click, not a reading of a blank card. Sending it
  // back unsaved keeps an empty string out of the training set.
  if (status === 'done' && !text)
    return response.redirect('/transcribe')

  await sample.update({
    transcription: status === 'done' ? text : null,
    status,
    transcribed_at: new Date().toISOString(),
  })

  return response.redirect('/transcribe')
}).skipCsrf()
