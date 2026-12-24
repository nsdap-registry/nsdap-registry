import process from 'node:process'
import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import {
  createTranscriptionSession,
  TRANSCRIPTION_SESSION_COOKIE,
  TRANSCRIPTION_SESSION_DAYS,
} from '../../Lib/nsdap-transcription'

const ALLOWED_DESTINATIONS = new Set(['/transcribe', '/labels', '/notes', '/review'])

function safeRedirectTarget(request: { get: (key: string) => unknown }): string {
  const localePrefix = String(request.get('locale') ?? '') === 'en' ? '/en' : ''
  const requested = String(request.get('next') ?? '/transcribe').trim()
  const base = ALLOWED_DESTINATIONS.has(requested) ? requested : '/transcribe'
  return `${localePrefix}${base}`
}

/** Exchange the private family invitation for a signed HttpOnly browser session. */
export default new Action({
  name: 'StartSessionAction',
  description: 'Start a signed transcription session from a family invite',
  method: 'POST',

  handle(request) {
    const target = safeRedirectTarget(request)
    const session = createTranscriptionSession(
      String(request.get('invite') ?? ''),
      String(request.get('name') ?? ''),
    )

    if (!session)
      return response.redirect(`${target}?notice=invalid`)

    const secure = process.env.APP_ENV === 'production' ? '; Secure' : ''
    return new Response(null, {
      headers: {
        'Location': target,
        'Set-Cookie': `${TRANSCRIPTION_SESSION_COOKIE}=${encodeURIComponent(session)}; Path=/; Max-Age=${TRANSCRIPTION_SESSION_DAYS * 86_400}; HttpOnly; SameSite=Lax${secure}`,
      },
      status: 302,
    })
  },
})
