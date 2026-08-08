import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation'

/**
 * Record a claim that a member record misreads its source card.
 *
 * Deliberately open to anyone, with no account and no required contact
 * address. These records name people who are mostly dead and whose
 * descendants are not, and the person best placed to notice that a card was
 * misread is often the one least willing to create an account to say so.
 *
 * Filing never alters the extracted values. It marks the member `disputed`,
 * which the record page surfaces, and leaves the correction to someone who has
 * looked at the scan.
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

  async handle(request: any) {
    const uuid = request.get('member')

    const member = await NsdapMember.where('uuid', uuid).first()

    if (!member)
      return response.json({ error: 'No such record.' }, 404)

    const dispute = await NsdapDispute.create({
      nsdap_member_id: member.id,
      field: request.get('field') || 'record',
      claimed_value: request.get('claimed_value') || null,
      message: request.get('message'),
      contact_email: request.get('contact_email') || null,
      status: 'open',
    })

    // A record already corrected by a person should not be dragged back to
    // "disputed" by a later filing about the same card; the dispute is still
    // recorded either way.
    if (member.review_status !== 'corrected' && member.review_status !== 'confirmed')
      await member.update({ review_status: 'disputed' })

    return response.json({
      id: dispute.uuid,
      status: 'open',
      message: 'Recorded. The record now shows as disputed while it is checked against the scan.',
    }, 201)
  },
})
