import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation'
import { clearSearchCache, upsertMembersInSearchHQ } from '../../Lib/nsdap-search'

const DISPUTABLE_FIELDS = new Set([
  'record',
  'surname',
  'given_name',
  'profession',
  'birth_date',
  'birth_place',
  'admission_date',
  'application_date',
  'residence',
  'local_group',
  'remarks',
])

const SIMPLE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Record a claim that a member record misreads its source card.
 *
 * Deliberately open to anyone, with no account and no required contact
 * address. Filing never alters the extracted values: it marks the member
 * `disputed`, which the record page surfaces, and leaves correction to
 * someone who has looked at the scan.
 */
export default new Action({
  name: 'FileDispute',
  description: 'File a dispute against a member record',

  validations: {
    member: {
      rule: schema.string().required().max(64),
      message: { required: 'Which record is being disputed?' },
    },
    field: {
      rule: schema.string().max(64),
    },
    claimed_value: {
      rule: schema.string().max(500),
    },
    message: {
      rule: schema.string().required().min(10).max(4000),
      message: {
        required: 'Please describe what looks wrong.',
        min: 'Please describe what looks wrong in a little more detail.',
      },
    },
    contact_email: {
      rule: schema.string().max(320),
    },
  },

  async handle(request) {
    const uuid = String(request.get('member') ?? '').trim()
    const rawField = String(request.get('field') ?? 'record').trim() || 'record'
    const contactEmail = String(request.get('contact_email') ?? '').trim()
    const accept = String(request.headers?.get?.('accept') ?? '')
    const isHtmlForm = accept.includes('text/html') && !accept.includes('application/json')
    const localePrefix = String(request.get('locale') ?? '') === 'en' ? '/en' : ''

    if (!DISPUTABLE_FIELDS.has(rawField)) {
      if (isHtmlForm && uuid)
        return response.redirect(`${localePrefix}/disputes/new?member=${encodeURIComponent(uuid)}&error=field`)
      return response.json({ error: 'Unknown record field.' }, 422)
    }

    if (contactEmail && !SIMPLE_EMAIL.test(contactEmail)) {
      if (isHtmlForm && uuid)
        return response.redirect(`${localePrefix}/disputes/new?member=${encodeURIComponent(uuid)}&error=email`)
      return response.json({ error: 'Please provide a valid email address or leave it blank.' }, 422)
    }

    const member = await NsdapMember.where('uuid', uuid).first()

    if (!member)
      return response.json({ error: 'No such record.' }, 404)

    const dispute = await NsdapDispute.create({
      nsdap_member_id: member.id,
      field: rawField,
      claimed_value: String(request.get('claimed_value') ?? '').trim() || null,
      message: String(request.get('message') ?? '').trim(),
      contact_email: contactEmail || null,
      status: 'open',
    })

    // A record already corrected or confirmed by a person should not be dragged
    // back to "disputed" by a later filing; the dispute is still recorded.
    if (member.review_status !== 'corrected' && member.review_status !== 'confirmed') {
      await member.update({ review_status: 'disputed' })
      const plain = typeof (member as any).toJSON === 'function' ? (member as any).toJSON() : { ...member }
      await upsertMembersInSearchHQ([{ ...plain, review_status: 'disputed' }])
    }
    else {
      clearSearchCache()
    }

    if (isHtmlForm)
      return response.redirect(`${localePrefix}/members/${member.id}?dispute=recorded`)

    return response.json({
      id: dispute.uuid,
      status: 'open',
      message: 'Recorded. The record now shows as disputed while it is checked against the scan.',
    }, 201)
  },
})
