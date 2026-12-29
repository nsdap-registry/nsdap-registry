import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * One microfilm roll in NARA series 12044361.
 *
 * The series is described at the roll level: each of its 5,443 file units is a
 * single roll of the Berlin Document Center's filmed card registries, and each
 * roll carries one PDF of the whole roll plus ~3,000 individual TIFF page
 * scans. This table is the harvest plan — populated once from the catalog by
 * `buddy nsdap:catalog`, then read by every later stage — so that re-running a
 * harvest never depends on the catalog being reachable, and so a later NARA
 * re-ingest can be diffed against what we already hold.
 */
export default defineModel({
  name: 'NaraRoll',
  table: 'nara_rolls',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    { name: 'nara_rolls_na_id_unique', columns: ['na_id'], unique: true },
    { name: 'nara_rolls_collection_index', columns: ['collection'] },
    { name: 'nara_rolls_status_index', columns: ['harvest_status'] },
  ],

  traits: {
    useUuid: true,
    useTimestamps: true,
  },

  hasMany: ['NaraAsset', 'NaraTiffScan'],

  attributes: {
    /** NARA's own identifier for the file unit. The join key back to the catalog. */
    na_id: {
      unique: true,
      order: 1,
      fillable: true,
      validation: { rule: schema.number().required().min(1) },
    },

    /**
     * `MFKL` (Zentralkartei — the central alphabetical registry this site is
     * built around) or `MFOK` (Ortsgruppenkartei — the local-group registry).
     * The two use different card layouts, so extraction branches on this.
     */
    collection: {
      order: 2,
      fillable: true,
      validation: { rule: schema.string().required().max(16) },
    },

    /** Roll label within the collection, e.g. `G0169`. */
    roll_label: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().required().max(32) },
    },

    /** Catalog title verbatim, e.g. `A3340-MFKL: Number G0169`. */
    title: {
      order: 4,
      fillable: true,
      validation: { rule: schema.string().max(500) },
    },

    /** Total digital objects NARA lists for the roll (TIFFs + the one PDF). */
    object_count: {
      order: 5,
      fillable: true,
      validation: { rule: schema.number() },
    },

    /** Direct URL of the roll-level PDF. */
    pdf_url: {
      order: 6,
      fillable: true,
      validation: { rule: schema.string().max(1000) },
    },

    /** Byte length NARA reports for the PDF, used to verify a completed download. */
    pdf_bytes: {
      order: 7,
      fillable: true,
      validation: { rule: schema.number() },
    },

    /** `pending` | `downloading` | `partial` | `stored` | `failed` */
    harvest_status: {
      order: 8,
      fillable: true,
      validation: { rule: schema.string().max(24) },
    },

    harvest_error: {
      order: 9,
      fillable: true,
      validation: { rule: schema.string().max(2000) },
    },

    /** Unique per attempt. A worker must still own the lease to register a PDF. */
    harvest_owner: {
      order: 11,
      validation: { rule: schema.string().max(36) },
    },

    harvest_expires_at: {
      order: 12,
      validation: { rule: schema.string().max(32) },
    },

    catalog_fetched_at: {
      order: 10,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },
  },

  dashboard: { highlight: false },
} as const)
