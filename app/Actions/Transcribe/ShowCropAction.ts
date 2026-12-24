import { resolve, sep } from 'node:path'
import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { cropDir, htrRoot } from '../../Lib/nsdap-htr'

/**
 * Serve one field crop image by sample UUID, enforcing root containment so a
 * malformed `crop_key` can never escape the HTR directory.
 */
export default new Action({
  name: 'ShowCropAction',
  description: 'Serve one HTR crop image by sample UUID',
  method: 'GET',

  async handle(request) {
    const sample = await HtrSample.where('uuid', String(request.getParam('id') ?? '')).first()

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
          },
        })
      }
    }

    return response.json({ error: 'Crop image is missing.' }, 404)
  },
})
