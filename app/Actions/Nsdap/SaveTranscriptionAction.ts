import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation'
import {
  readTranscriptionSession,
  saveTranscription,
  transcriptionInviteToken,
  transcriptionProgress,
  TRANSCRIPTION_SESSION_COOKIE,
} from '../../Lib/nsdap-transcription'

/**
 * Record a human reading of one cropped field.
 *
 * This is the ground truth a handwriting model gets trained on, so it is
 * stored exactly as typed. No normalisation, no title-casing, no trimming of
 * anything but surrounding whitespace: if the card says `Görsler` with an
 * umlaut or `v. Gorsler` with a particle, the model has to learn that, and a
 * tidied label teaches it something the film does not show.
 */
export default new Action({
  name: 'SaveTranscription',
  description: 'Record a human transcription of a cropped field',

  validations: {
    id: { rule: schema.string().required() },
    transcription: { rule: schema.string().max(500) },
    status: { rule: schema.string().max(24) },
    bad_crop_note: { rule: schema.string().max(2000) },
  },

  async handle(request: any) {
    const status = String(request.get('status') || 'done')
    const text = String(request.get('transcription') ?? '').trim()
    const cookie = String(request.headers?.get?.('cookie') ?? '')
      .split(';')
      .find((entry: string) => entry.trim().startsWith(`${TRANSCRIPTION_SESSION_COOKIE}=`))
    const sessionValue = cookie
      ? decodeURIComponent(cookie.trim().slice(TRANSCRIPTION_SESSION_COOKIE.length + 1))
      : ''
    const session = readTranscriptionSession(sessionValue)

    const saved = saveTranscription({
      id: String(request.get('id') ?? ''),
      inviteToken: transcriptionInviteToken(),
      workerToken: session?.workerToken ?? '',
      status,
      text,
      badCropNote: String(request.get('bad_crop_note') ?? ''),
    })

    if (!saved.ok) {
      const code = saved.reason === 'lease_lost' ? 409 : 422
      const error = saved.reason === 'lease_lost'
        ? 'This transcription lease expired or belongs to another device.'
        : 'A valid lease, status, and nonempty completed transcription are required.'

      return response.json({ error }, code)
    }

    const progress = transcriptionProgress()
    return response.json({ ok: true, ...progress })
  },
})
