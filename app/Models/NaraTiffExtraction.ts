import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** A renewable scan reservation, then a permanent link from the page to its TIFF. */
export default defineModel({
  name: 'NaraTiffExtraction',
  table: 'nara_tiff_extractions',
  primaryKey: 'id',
  autoIncrement: true,
  belongsTo: ['NaraTiffScan', 'NaraPage'],
  indexes: [
    { name: 'nara_tiff_extractions_scan_unique', columns: ['nara_tiff_scan_id'], unique: true },
    { name: 'nara_tiff_extractions_page_unique', columns: ['nara_page_id'], unique: true },
  ],
  traits: { useUuid: true, useTimestamps: true },
  attributes: {
    source_sha256: {
      order: 1,
      validation: { rule: schema.string().required().max(64) },
    },
    status: {
      order: 2,
      validation: { rule: schema.string().required().max(32) },
    },
    owner: {
      order: 3,
      validation: { rule: schema.string().max(64) },
    },
    expires_at: {
      order: 4,
      validation: { rule: schema.string().max(32) },
    },
    reason: {
      order: 5,
      validation: { rule: schema.string().max(500) },
    },
    engine_version: {
      order: 6,
      validation: { rule: schema.string().max(100) },
    },
  },
})
