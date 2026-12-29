import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/** One verified original for a file unit that NARA supplies only as individual TIFFs. */
export default defineModel({
  name: 'NaraTiffScan',
  table: 'nara_tiff_scans',
  primaryKey: 'id',
  autoIncrement: true,
  belongsTo: ['NaraRoll'],
  indexes: [
    { name: 'nara_tiff_scans_roll_page_unique', columns: ['nara_roll_id', 'page_number'], unique: true },
    { name: 'nara_tiff_scans_object_unique', columns: ['object_id'], unique: true },
    { name: 'nara_tiff_scans_key_unique', columns: ['storage_key'], unique: true },
    { name: 'nara_tiff_scans_digest_index', columns: ['sha256'] },
  ],
  traits: { useUuid: true, useTimestamps: true },
  attributes: {
    page_number: {
      order: 1,
      validation: { rule: schema.number().required().min(1) },
    },
    object_id: {
      order: 2,
      validation: { rule: schema.string().required().max(32) },
    },
    source_url: {
      order: 3,
      validation: { rule: schema.string().required().max(1000) },
    },
    /** Fingerprint of all ordered catalog entries at acquisition time. */
    manifest_sha256: {
      order: 4,
      validation: { rule: schema.string().required().max(64) },
    },
    catalog_bytes: {
      order: 5,
      validation: { rule: schema.number().required().min(1) },
    },
    bucket: {
      order: 6,
      validation: { rule: schema.string().required().max(200) },
    },
    storage_key: {
      order: 7,
      validation: { rule: schema.string().required().max(1000) },
    },
    bytes: {
      order: 8,
      validation: { rule: schema.number().required().min(1) },
    },
    sha256: {
      order: 9,
      validation: { rule: schema.string().required().max(64) },
    },
    verified_at: {
      order: 10,
      validation: { rule: schema.string().required().max(32) },
    },
  },
})
