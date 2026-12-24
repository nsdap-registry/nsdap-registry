import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import {
  readCookieFromHeader,
  readTranscriptionSession,
  TRANSCRIPTION_SESSION_COOKIE,
} from '../../Lib/nsdap-transcription'

const ALLOWED_KINDS = new Set([
  'label_variant',
  'crop_geometry',
  'misreading',
  'confirmation',
  'other',
])

function notesPath(request: { get: (key: string) => unknown }): string {
  return String(request.get('locale') ?? '') === 'en' ? '/en/notes' : '/notes'
}

/** Create or resolve an HTR operator note behind a verified contributor session. */
export default new Action({
  name: 'ManageNoteAction',
  description: 'Create or resolve HTR operator observations',
  method: 'POST',

  async handle(request) {
    const target = notesPath(request)
    const session = readTranscriptionSession(
      readCookieFromHeader(request.headers?.get?.('cookie'), TRANSCRIPTION_SESSION_COOKIE),
    )

    if (!session)
      return response.redirect(`${target}?notice=unauthorized`)

    const resolveId = String(request.get('resolve') ?? '').trim()
    if (resolveId) {
      const existing = await HtrNote.where('uuid', resolveId).first()
      if (existing)
        await existing.update({ status: 'applied' })
      return response.redirect(target)
    }

    const kind = String(request.get('kind') ?? '').trim()
    const body = String(request.get('body') ?? '').trim().slice(0, 2000)
    const noteTarget = String(request.get('target') ?? '').trim().slice(0, 200)

    if (!ALLOWED_KINDS.has(kind) || !body)
      return response.redirect(`${target}?notice=invalid`)

    await HtrNote.create({
      kind,
      body,
      target: noteTarget,
      status: 'open',
    })

    return response.redirect(target)
  },
})
