import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import {
  readCookieFromHeader,
  readTranscriptionSession,
  TRANSCRIPTION_SESSION_COOKIE,
} from '../../Lib/nsdap-transcription'

const ALLOWED_COLLECTIONS = new Set(['', 'MFKL', 'MFOK'])
// Reject nested quantifiers such as `(a+)+` or `(.*)*` that can cause ReDoS.
const NESTED_QUANTIFIER = /\([^)]*[+*][^)]*\)[+*?{]/

function labelsPath(request: { get: (key: string) => unknown }): string {
  return String(request.get('locale') ?? '') === 'en' ? '/en/labels' : '/labels'
}

export function isSafeFieldPattern(pattern: string): boolean {
  if (!pattern || pattern.length > 120 || NESTED_QUANTIFIER.test(pattern))
    return false
  try {
    void new RegExp(pattern, 'i')
    return true
  }
  catch {
    return false
  }
}

/** Add or toggle an HTR crop field behind a verified contributor session. */
export default new Action({
  name: 'ManageLabelAction',
  description: 'Create or toggle HTR crop label definitions',
  method: 'POST',

  async handle(request) {
    const target = labelsPath(request)
    const session = readTranscriptionSession(
      readCookieFromHeader(request.headers?.get?.('cookie'), TRANSCRIPTION_SESSION_COOKIE),
    )

    if (!session)
      return response.redirect(`${target}?notice=unauthorized`)

    const toggleId = String(request.get('toggle') ?? '').trim()
    if (toggleId) {
      const existing = await HtrField.where('uuid', toggleId).first()
      if (existing)
        await existing.update({ enabled: !existing.enabled })
      return response.redirect(target)
    }

    const slug = String(request.get('slug') ?? '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 32)
    const label = String(request.get('name') ?? '').trim().slice(0, 64)
    const pattern = String(request.get('pattern') ?? '').trim()
    const rawWidth = Number(request.get('width') ?? 8)
    const widthFactor = Number.isFinite(rawWidth) ? Math.min(Math.max(Math.round(rawWidth), 1), 24) : 8
    const collection = String(request.get('collection') ?? '').trim().toUpperCase()

    if (!slug || !label || !isSafeFieldPattern(pattern) || !ALLOWED_COLLECTIONS.has(collection))
      return response.redirect(`${target}?notice=invalid`)

    const clash = await HtrField.where('slug', slug).first()
    if (clash)
      return response.redirect(`${target}?notice=duplicate`)

    await HtrField.create({
      slug,
      label,
      pattern,
      width_factor: widthFactor,
      collection,
      enabled: true,
    })

    return response.redirect(target)
  },
})
