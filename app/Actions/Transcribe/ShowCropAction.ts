import { resolve, sep } from 'node:path'
import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { cropDir, htrRoot } from '../../Lib/nsdap-htr'
import {
  readCookieFromHeader,
  readTranscriptionSession,
  TRANSCRIPTION_SESSION_COOKIE,
} from '../../Lib/nsdap-transcription'

/**
 * Serve one field crop image by sample UUID behind a verified contributor
 * session, enforcing root containment so a malformed `crop_key` can never
 * escape the HTR directory.
 */
export default new Action({
  name: 'ShowCropAction',
  description: 'Serve one HTR crop image by sample UUID',
  method: 'GET',

  async handle(request) {
    const session = readTranscriptionSession(
      readCookieFromHeader(request.headers?.get?.('cookie'), TRANSCRIPTION_SESSION_COOKIE),
    )

    if (!session) {
      return response.json({ error: 'A valid transcription session is required.' }, {
        status: 401,
        headers: {
          'Cache-Control': 'private, no-store',
        },
      })
    }

    const id = String(request.getParam('id') ?? '').trim()
    if (!id || id.length > 64 || !/^[a-z0-9-]+$/i.test(id))
      return response.json({ error: 'No such sample.' }, 404)

    const sample = await HtrSample.where('uuid', id).first()

    if (!sample)
      return response.json({ error: 'No such sample.' }, 404)

    const rawKey = String(sample.crop_key ?? '').replace(/^\/+/, '')
    const filename = rawKey.split('/').pop() ?? ''

    // Check public/htr/crops first, then fall back to htrRoot()/crop_key.
    const candidates = [
      { root: resolve(cropDir()), target: resolve(cropDir(), filename) },
      { root: resolve(htrRoot()), target: resolve(htrRoot(), rawKey) },
    ]

    for (const { root, target } of candidates) {
      if (!target.startsWith(`${root}${sep}`))
        continue

      const file = Bun.file(target)
      if (await file.exists()) {
        return new Response(await file.arrayBuffer(), {
          headers: {
            'Content-Type': 'image/png',
            'Cache-Control': 'private, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
          },
        })
      }
    }

    return response.json({ error: 'Crop image is missing.' }, 404)
  },
})
