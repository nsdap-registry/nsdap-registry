import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import {
  readCookieFromHeader,
  readTranscriptionSession,
  saveTranscription,
  TRANSCRIPTION_SESSION_COOKIE,
  transcriptionInviteToken,
} from '../../Lib/nsdap-transcription'

function transcribePath(request: { get: (key: string) => unknown }): string {
  return String(request.get('locale') ?? '') === 'en' ? '/en/transcribe' : '/transcribe'
}

/**
 * Save a transcription form submission and redirect to the next sample.
 */
export default new Action({
  name: 'SaveSessionTranscriptionAction',
  description: 'Save a transcription submitted from the /transcribe form',
  method: 'POST',

  handle(request) {
    const status = String(request.get('status') || 'done')
    const text = String(request.get('transcription') ?? '').trim()
    const session = readTranscriptionSession(
      readCookieFromHeader(request.headers?.get?.('cookie'), TRANSCRIPTION_SESSION_COOKIE),
    )

    if (!session)
      return response.redirect(`${transcribePath(request)}?notice=unauthorized`)

    const saved = saveTranscription({
      id: String(request.get('id') ?? ''),
      inviteToken: transcriptionInviteToken(),
      workerToken: session.workerToken,
      status,
      text,
      badCropNote: String(request.get('bad_crop_note') ?? ''),
    })

    if (!saved.ok)
      return response.redirect(`${transcribePath(request)}?notice=${saved.reason}`)

    return response.redirect(transcribePath(request))
  },
})
