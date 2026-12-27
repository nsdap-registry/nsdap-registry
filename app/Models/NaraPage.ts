import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * One page of one stored PDF, and whatever text we managed to read off it.
 *
 * This is the row a member record cites. Keeping the raw OCR text and the
 * engine that produced it — rather than only the parsed fields — is what makes
 * a correction request answerable: when someone says a name is wrong, the
 * question is whether the reading was wrong or the card itself says something
 * unexpected, and only the untouched page text can settle that.
 *
 * A page can exist with no member attached (roll leaders, target frames, blank
 * frames) and a page can back several members, since a single frame often
 * carries more than one card.
 */
export default defineModel({
  name: 'NaraPage',
  table: 'nara_pages',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    { name: 'nara_pages_asset_page_unique', columns: ['nara_asset_id', 'page_number'], unique: true },
    { name: 'nara_pages_confidence_index', columns: ['ocr_confidence'] },
    { name: 'nara_pages_status_card_count_index', columns: ['status', 'card_count'] },
  ],

  traits: {
    useUuid: true,
    useTimestamps: true,
  },

  belongsTo: ['NaraAsset'],
  hasMany: ['NsdapMember'],

  attributes: {
    /** 1-based page number within the source PDF. */
    page_number: {
      order: 1,
      fillable: true,
      validation: { rule: schema.number().required().min(1) },
    },

    /** Which driver produced {@link raw_text}: `pdftext` | `zig-ocr` | `tesseract` | `vision`. */
    ocr_driver: {
      order: 2,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },

    /**
     * Confidence as an integer percent, 0–100 — the column is INTEGER, so a
     * 0–1 float would round to nothing. Drives the review queue: low scores
     * are surfaced for a human, never silently trusted.
     */
    ocr_confidence: {
      order: 3,
      fillable: true,
      validation: { rule: schema.number().min(0).max(100) },
    },

    /** Untouched engine output, before any normalization. */
    raw_text: {
      order: 4,
      fillable: true,
      validation: { rule: schema.string() },
    },

    /** Detected script/language, e.g. `deu`, `deu_frak`, `handwritten`. */
    script: {
      order: 5,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },

    /** Cards parsed out of this page. Zero is normal and not an error. */
    card_count: {
      order: 6,
      fillable: true,
      validation: { rule: schema.number() },
    },

    extracted_at: {
      order: 7,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },

    /** `pending` | `ok` | `needs_review` | `failed` */
    status: {
      order: 8,
      fillable: true,
      validation: { rule: schema.string().max(24) },
    },

    /** Unlocated page-parser proposals for card review. No public member owns them yet. */
    card_candidates: {
      order: 9,
      fillable: true,
      hidden: true,
      validation: { rule: schema.string() },
    },

    /** A whole-frame "Siehe unter" / "See under" slip with no membership number. */
    cross_reference: {
      order: 10,
      fillable: false,
      hidden: true,
      validation: { rule: schema.string() },
    },

    /** Evidence for a second exposure of the same cards in the same order. */
    repeat_of: {
      order: 11,
      fillable: false,
      hidden: true,
      validation: { rule: schema.string() },
    },

    /** Single-card exposure with both number and admission struck through, no replacement. */
    crossed_out_card: {
      order: 12,
      fillable: false,
      hidden: true,
      validation: { rule: schema.string() },
    },

    /** Located cards with incomplete number stamps, including any displaced parser evidence. */
    partial_cards: {
      order: 13,
      fillable: false,
      hidden: true,
      validation: { rule: schema.string() },
    },
  },

  dashboard: { highlight: false },
} as const)
