import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * An inspection of one physical card on a film frame. Keep the name and
 * membership number together, independently of page OCR and field crops.
 * A page may have a card above another card with a very similar name.
 */
export default defineModel({
  name: 'NaraCardReading',
  table: 'nara_card_readings',
  primaryKey: 'id',
  autoIncrement: true,
  belongsTo: ['NaraPage'],
  indexes: [
    { name: 'nara_card_readings_page_position_unique', columns: ['nara_page_id', 'position'], unique: true },
    { name: 'nara_card_readings_membership_index', columns: ['membership_number'] },
  ],
  traits: { useUuid: true, useTimestamps: true },
  attributes: {
    /** Position within the frame, in reading order starting at one. */
    position: {
      order: 1,
      fillable: true,
      validation: { rule: schema.number().required().min(1) },
    },
    membership_number: {
      order: 2,
      fillable: true,
      validation: { rule: schema.number().required().min(1) },
    },
    surname: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().required().max(120) },
    },
    given_name: {
      order: 4,
      fillable: true,
      validation: { rule: schema.string().max(120) },
    },
    /** Additional fields read on this card only, before normalization. */
    fields: {
      order: 5,
      fillable: true,
      validation: { rule: schema.string() },
    },
    /** Digest of the source PDF, paired with the frame number on NaraPage. */
    asset_sha256: {
      order: 6,
      fillable: true,
      validation: { rule: schema.string().required().max(64) },
    },
    transcribed_by: {
      order: 7,
      fillable: true,
      validation: { rule: schema.string().required().max(80) },
    },
  },
} as const)
