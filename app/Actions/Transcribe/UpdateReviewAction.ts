import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { cropDir } from '../../Lib/nsdap-htr'
import { saveReview } from '../../Lib/nsdap-review'
import {
  readCookieFromHeader,
  readTranscriptionSession,
  TRANSCRIPTION_SESSION_COOKIE,
} from '../../Lib/nsdap-transcription'

const ALLOWED_FILTER_STATUSES = new Set(['pending', 'done', 'illegible', 'bad_crop'])

function reviewPath(request: { get: (key: string) => unknown }, index: number): string {
  const base = String(request.get('locale') ?? '') === 'en' ? '/en/review' : '/review'
  const filter = String(request.get('filter_status') ?? '').trim()
  const qs = new URLSearchParams({ i: String(Math.max(0, index)) })
  if (ALLOWED_FILTER_STATUSES.has(filter))
    qs.set('status', filter)
  return `${base}?${qs.toString()}`
}

/** Confirm or correct a reviewed HTR sample behind a verified contributor session. */
export default new Action({
  name: 'UpdateReviewAction',
  description: 'Confirm or correct an HTR reading during review',
  method: 'POST',

  handle(request) {
    const rawIndex = Number(request.get('i') ?? 0)
    const index = Number.isFinite(rawIndex) ? Math.max(0, Math.trunc(rawIndex)) : 0
    const redirect = reviewPath(request, index)

    const session = readTranscriptionSession(
      readCookieFromHeader(request.headers?.get?.('cookie'), TRANSCRIPTION_SESSION_COOKIE),
    )

    if (!session)
      return response.redirect(`${redirect}&notice=unauthorized`)

    const result = saveReview({
      id: String(request.get('save') ?? '').trim(),
      revision: String(request.get('revision') ?? ''),
      status: String(request.get('status') ?? '').trim(),
      text: String(request.get('text') ?? ''),
      workerName: session.workerName,
    }, cropDir())

    return response.redirect(`${redirect}&notice=${result}`)
  },
})
