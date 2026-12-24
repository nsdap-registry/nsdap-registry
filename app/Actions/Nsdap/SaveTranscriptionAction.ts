import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation'
import {
  readCookieFromHeader,
  readTranscriptionSession,
  saveTranscription,
  TRANSCRIPTION_SESSION_COOKIE,
  transcriptionInviteToken,
  transcriptionProgress,
} from '../../Lib/nsdap-transcription'

/**
 * Record a human reading of one cropped field.
 *
 * Stored verbatim (trimmed only at the outer edges) because this is training
 * ground truth for the handwriting model.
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

  async handle(request) {
    const sessionValue = readCookieFromHeader(request.headers?.get?.('cookie'), TRANSCRIPTION_SESSION_COOKIE)
    const session = readTranscriptionSession(sessionValue)

    if (!session)
      return response.json({ error: 'A valid transcription session is required.' }, 401)

    const status = String(request.get('status') || 'done')
    const text = String(request.get('transcription') ?? '').trim()

    const saved = saveTranscription({
      id: String(request.get('id') ?? ''),
      inviteToken: transcriptionInviteToken(),
      workerToken: session.workerToken,
      status,
      text,
      badCropNote: String(request.get('bad_crop_note') ?? ''),
    })

    if (!saved.ok) {
      const code = saved.reason === 'lease_lost' ? 409 : 422
      const error = saved.reason === 'lease_lost'
        ? 'This transcription lease expired or belongs to another device.'
        : 'A valid status and nonempty completed transcription are required.'

      return response.json({ error }, code)
    }

    const progress = transcriptionProgress()
    return response.json({ ok: true, ...progress })
  },
})
