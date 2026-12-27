import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * One cropped field image and what it actually says.
 *
 * These are the image-text pairs `ocr train` (zig-ocr) needs. Printed OCR
 * models cannot read the Ortsgruppenkartei's cursive and generic handwriting
 * models struggle on this film stock, so the only way to a model that can is
 * labelled examples of this exact hand, on this exact film stock.
 *
 * A sample is deliberately one *field*, not one card: the crop is a single
 * line, which is what a recognition model trains on, and a human labelling a
 * single short line can do hundreds an hour rather than dozens.
 *
 * `machine_guess` is stored but never shown before the human commits their
 * reading. Anchoring is real — a wrong suggestion makes a transcriber more
 * likely to accept it — and this is the data every later name is judged
 * against, so it has to be what the card says rather than what the machine
 * proposed.
 */
export default defineModel({
  name: 'HtrSample',
  table: 'htr_samples',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    { name: 'htr_samples_status_index', columns: ['status'] },
    { name: 'htr_samples_claim_index', columns: ['status', 'claim_expires_at', 'deferred_until'] },
    { name: 'htr_samples_page_status_index', columns: ['nara_page_id', 'status'] },
    { name: 'htr_samples_crop_key_unique', columns: ['crop_key'], unique: true },
  ],

  traits: {
    useUuid: true,
    useTimestamps: true,
  },

  belongsTo: ['NaraPage'],

  attributes: {
    /** Which field this crop is: `name`, `birth_place`, `profession`. */
    field: {
      order: 1,
      fillable: true,
      validation: { rule: schema.string().required().max(32) },
    },

    /** Path of the cropped strip, relative to the HTR root. */
    crop_key: {
      unique: true,
      order: 2,
      fillable: true,
      validation: { rule: schema.string().required().max(500) },
    },

    /** What OCR made of it. Kept for measuring improvement, never shown first. */
    machine_guess: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().max(500) },
    },

    /** What the card actually says, as read by a person. */
    transcription: {
      order: 4,
      fillable: true,
      validation: { rule: schema.string().max(500) },
    },

    /**
     * `pending` | `done` | `illegible` | `bad_crop` | `absent`
     *
     * `absent` records a verified missing optional surname on a located card.
     *
     * `illegible` is a real answer and a separate one from `skipped`: a card
     * a person genuinely cannot read is information about the corpus, and
     * training on a guessed label would be worse than having no label.
     */
    status: {
      order: 5,
      fillable: true,
      validation: { rule: schema.string().max(24) },
    },

    /**
     * Set when the label came from a Zentralkartei card with the same
     * membership number rather than from a person. Those pairs are the cheap
     * way to bulk-label, but they inherit the OCR's mistakes, so they are
     * marked and can be excluded from a training set or verified separately.
     */
    derived_from_membership: {
      order: 6,
      fillable: true,
      validation: { rule: schema.number() },
    },

    transcribed_at: {
      order: 7,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },

    /** Opaque per-browser capability holding the current transcription lease. */
    claimed_by: {
      order: 8,
      fillable: true,
      hidden: true,
      validation: { rule: schema.string().max(64) },
    },

    /** Human-readable contributor name shown in progress and audit records. */
    claimed_by_name: {
      order: 9,
      fillable: true,
      validation: { rule: schema.string().max(80) },
    },

    /** ISO timestamp after which another device may safely reclaim the crop. */
    claim_expires_at: {
      order: 10,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },

    /** Contributor preserved after the short-lived lease fields are cleared. */
    transcribed_by: {
      order: 11,
      fillable: true,
      validation: { rule: schema.string().max(80) },
    },

    /** A temporary back-of-queue time used by “skip for now”. */
    deferred_until: {
      order: 12,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },

    /** One for the upper or single card, two for the lower card. Unknown on legacy crops. */
    card_position: {
      order: 13,
      fillable: true,
      validation: { rule: schema.number().min(1).max(2) },
    },

    /** Detection-pass words in this field's region, separate from the strip prediction. */
    field_ocr: {
      order: 14,
      fillable: true,
      hidden: true,
      validation: { rule: schema.string().max(500) },
    },
  },

  dashboard: { highlight: true },
} as const)
