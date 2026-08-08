import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * Someone's claim that a record is wrong.
 *
 * Filed against a member, never applied to one. A dispute and a correction are
 * different things: the first is what a person says, the second is a decision
 * someone made after looking at the card. Collapsing them would let anyone
 * rewrite the reading of a historical document by asserting it, and would also
 * destroy the evidence that the reading was ever challenged.
 *
 * Resolving a dispute sets `status` and `resolution_note` here, and at most
 * flips the member's own `review_status`. The extracted value is only ever
 * changed by a person who has looked at the scan.
 */
export default defineModel({
  name: 'NsdapDispute',
  table: 'nsdap_disputes',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    { name: 'nsdap_disputes_status_index', columns: ['status'] },
  ],

  traits: {
    useUuid: true,
    useTimestamps: true,
  },

  belongsTo: ['NsdapMember'],

  attributes: {
    /** Which field is contested, or `record` for the entry as a whole. */
    field: {
      order: 1,
      fillable: true,
      validation: { rule: schema.string().required().max(64) },
    },

    /** What the filer says the card actually reads. Optional: "this is wrong" is a valid report. */
    claimed_value: {
      order: 2,
      fillable: true,
      validation: { rule: schema.string().max(500) },
    },

    message: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().required().max(4000) },
    },

    /**
     * Optional. A dispute is worth recording whether or not the filer wants to
     * be contacted, and requiring an address would suppress reports from
     * exactly the people most likely to be named in these records.
     */
    contact_email: {
      order: 4,
      fillable: true,
      validation: { rule: schema.string().max(320) },
    },

    /** `open` | `upheld` | `rejected` | `duplicate` */
    status: {
      order: 5,
      fillable: true,
      validation: { rule: schema.string().max(24) },
    },

    resolution_note: {
      order: 6,
      fillable: true,
      validation: { rule: schema.string().max(4000) },
    },

    resolved_at: {
      order: 7,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },
  },

  dashboard: { highlight: true },
} as const)
