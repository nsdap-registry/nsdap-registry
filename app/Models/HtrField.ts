import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * A field on the card, and the printed word that marks where it sits.
 *
 * These used to be three patterns hard-coded in the sample builder, which meant
 * every new field needed a code change by someone who does not read these cards
 * for a living. The forms carry far more than three: `Mitglieds Nr.`,
 * `Eingetreten`, `Ausgetreten`, `Wohnung`, `Ortsgr.`, `Geburtszeit`. Whoever is
 * reading the cards is the person who knows which of those are worth cropping
 * and what the printed label actually says on a given form.
 *
 * `pattern` is matched against single OCR words, not whole lines. The labels
 * are printed and legible even where the value beside them is cursive, which is
 * the whole reason cropping anchors on the label rather than on a position.
 */
export default defineModel({
  name: 'HtrField',
  table: 'htr_fields',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    { name: 'htr_fields_slug_unique', columns: ['slug'], unique: true },
  ],

  traits: {
    useUuid: true,
    useTimestamps: true,
  },

  attributes: {
    /** Machine name, used as the `field` on every sample cropped for it. */
    slug: {
      order: 1,
      fillable: true,
      validation: { rule: schema.string().required().max(32) },
    },

    /** What a person calls it. Shown at /transcribe and /review. */
    label: {
      order: 2,
      fillable: true,
      validation: { rule: schema.string().required().max(64) },
    },

    /**
     * The printed word to find, as a regular expression source.
     *
     * Stored as source rather than a compiled pattern so it round-trips through
     * a form. Anchors are the caller's business: `^ort$` finds the birthplace
     * label without also matching `Wohnort`, while `zuname` deliberately
     * matches both `Zuname` and `Vor- und Zuname`.
     */
    pattern: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().required().max(120) },
    },

    /**
     * How far right of the label the value runs, in multiples of the label's
     * own width. A long name needs more room than a birth year.
     */
    width_factor: {
      order: 4,
      fillable: true,
      validation: { rule: schema.number() },
    },

    /** MFKL, MFOK, or empty for both forms. */
    collection: {
      order: 5,
      fillable: true,
      validation: { rule: schema.string().max(8) },
    },

    /** Off rather than deleted, so a field that mis-crops keeps its history. */
    enabled: {
      order: 6,
      fillable: true,
      validation: { rule: schema.boolean() },
    },
  },
})
