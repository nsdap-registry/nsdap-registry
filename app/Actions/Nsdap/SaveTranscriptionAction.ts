import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { schema } from '@stacksjs/validation'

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
  },

  async handle(request: any) {
    const sample = await HtrSample.where('uuid', request.get('id')).first()

    if (!sample)
      return response.json({ error: 'No such sample.' }, 404)

    const status = String(request.get('status') || 'done')
    const text = String(request.get('transcription') ?? '').trim()

    // A `done` with nothing in it is a mis-click, not a transcription. Saving
    // it would put an empty string into the training set as though someone had
    // read the card and found it blank.
    if (status === 'done' && !text)
      return response.json({ error: 'A transcription is required to mark this done.' }, 422)

    await sample.update({
      transcription: status === 'done' ? text : null,
      status,
      transcribed_at: new Date().toISOString(),
    })

    const remaining = await HtrSample.where('status', 'pending').count()

    return response.json({ ok: true, remaining })
  },
})
