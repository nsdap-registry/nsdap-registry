import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * Something a person noticed that the pipeline should learn from.
 *
 * Distinct from a transcription. A transcription says what one card reads; a
 * note says something about how the *machine* is reading, and those improve
 * different things. "The membership label on this roll prints `Mitgl.-Nr.`,
 * not a bare `Nr.`" is worth more than any single card, because it is a fact
 * about a form that governs thousands of frames — and until now the only way
 * to record it was to tell whoever was editing the parser.
 *
 * Kept as observations rather than as direct edits to patterns or geometry.
 * A note is evidence; changing a regex that governs 3,168 rolls on one frame's
 * evidence is exactly the mistake this is meant to prevent. `status` tracks
 * whether a note has been acted on, so nothing is silently lost or applied
 * twice.
 */
export default defineModel({
  name: 'HtrNote',
  table: 'htr_notes',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    { name: 'htr_notes_status_index', columns: ['status'] },
    { name: 'htr_notes_kind_index', columns: ['kind'] },
  ],

  traits: {
    useUuid: true,
    useTimestamps: true,
  },

  attributes: {
    /**
     * What the note is about.
     *
     * `label_variant`  — the printed word differs from what the parser expects
     * `crop_geometry`  — the crop misses the value, or clips it
     * `misreading`     — the engine read the wrong thing, and why
     * `confirmation`   — the reading is right; useful as a positive signal
     * `other`          — anything the categories above do not cover
     */
    kind: {
      order: 1,
      fillable: true,
      validation: { rule: schema.string().required().max(32) },
    },

    /** What was observed, in the operator's own words. */
    body: {
      order: 2,
      fillable: true,
      validation: { rule: schema.string().required().max(2000) },
    },

    /**
     * What it refers to: a sample uuid, a crop key, a roll label — whatever
     * identifies the thing being described. Free text because a note about a
     * whole collection has no single row to point at.
     */
    target: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().max(200) },
    },

    /** open | applied | rejected. Kept, not deleted, so the evidence survives. */
    status: {
      order: 4,
      fillable: true,
      validation: { rule: schema.string().max(16) },
    },
  },
})
