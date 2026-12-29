import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * A source file we hold a copy of, as stored in object storage.
 *
 * Separate from {@link NaraRoll} because the roll is what NARA describes and
 * the asset is what we actually fetched: the checksum, the bucket key and the
 * byte count are claims about our copy, and they have to stay independently
 * verifiable. If a stored object ever stops matching its recorded digest, the
 * text derived from it is suspect, and the provenance chain has to be able to
 * say so rather than quietly serving the extraction.
 */
export default defineModel({
  name: 'NaraAsset',
  table: 'nara_assets',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    { name: 'nara_assets_storage_key_unique', columns: ['storage_key'], unique: true },
    { name: 'nara_assets_sha256_index', columns: ['sha256'] },
  ],

  traits: {
    useUuid: true,
    useTimestamps: true,
  },

  belongsTo: ['NaraRoll'],
  hasMany: ['NaraPage'],

  attributes: {
    /** Object key within the bucket, mirroring NARA's own path layout. */
    storage_key: {
      unique: true,
      order: 1,
      fillable: true,
      validation: { rule: schema.string().required().max(1000) },
    },

    bucket: {
      order: 2,
      fillable: true,
      validation: { rule: schema.string().max(200) },
    },

    /** SHA-256 of the stored bytes, computed on the download stream. */
    sha256: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().max(64) },
    },

    bytes: {
      order: 4,
      fillable: true,
      validation: { rule: schema.number() },
    },

    /** The NARA URL these bytes came from — the citation, kept per asset. */
    source_url: {
      order: 5,
      fillable: true,
      validation: { rule: schema.string().max(1000) },
    },

    content_type: {
      order: 6,
      fillable: true,
      validation: { rule: schema.string().max(120) },
    },

    /** Page count, once the PDF has been opened. */
    page_count: {
      order: 7,
      fillable: true,
      validation: { rule: schema.number() },
    },

    downloaded_at: {
      order: 8,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },

    /** Last time the stored object was re-checked against {@link sha256}. */
    verified_at: {
      order: 9,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },

    /** `pending` | `extracting` | `partial` | `extracted` | `failed` */
    extract_status: {
      order: 10,
      fillable: true,
      validation: { rule: schema.string().max(24) },
    },

    extract_owner: {
      order: 11,
      validation: { rule: schema.string().max(36) },
    },

    extract_expires_at: {
      order: 12,
      validation: { rule: schema.string().max(32) },
    },

    extract_error: {
      order: 13,
      validation: { rule: schema.string().max(500) },
    },
  },

  dashboard: { highlight: false },
} as const)
