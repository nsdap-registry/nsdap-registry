import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

/**
 * Mirrors NARA Zentralkartei card fields.
 *
 * There is deliberately no `useSeeder` here and no factory that invents a
 * person. This table only ever holds rows read off a real filmed card, each
 * one carrying `nara_page_id` back to the page it came from — see
 * `buddy nsdap:seed --real`. Plausible-looking invented Germans in a Nazi
 * membership registry are not test data; screenshotted, they are indistinguishable
 * from a genuine record, and nothing in the schema would mark them as false.
 */
export default defineModel({
  name: 'NsdapMember',
  table: 'nsdap_members',
  primaryKey: 'id',
  autoIncrement: true,
  ownership: false,

  indexes: [
    { name: 'nsdap_members_membership_number_unique', columns: ['membership_number'], unique: true },
    { name: 'nsdap_members_surname_given_index', columns: ['surname', 'given_name'] },
    { name: 'nsdap_members_birth_place_index', columns: ['birth_place'] },
    { name: 'nsdap_members_nara_page_index', columns: ['nara_page_id'] },
    { name: 'nsdap_members_review_status_index', columns: ['review_status'] },
    { name: 'nsdap_members_birth_date_index', columns: ['birth_date'] },
  ],

  traits: {
    useUuid: true,
    useTimestamps: true,
    useApi: {
      uri: 'nsdap-members',
      routes: ['index', 'show'],
    },
    useSearch: {
      displayable: [
        'id',
        'uuid',
        'membership_number',
        'surname',
        'given_name',
        'profession',
        'birth_date',
        'birth_place',
        'admission_date',
        'application_date',
        'residence',
        'local_group',
      ],
      searchable: ['surname', 'given_name', 'profession', 'birth_place', 'residence', 'local_group', 'remarks'],
      sortable: ['surname', 'given_name', 'birth_date', 'admission_date', 'membership_number', 'created_at'],
      filterable: ['birth_place', 'profession', 'local_group', 'residence'],
    },
  },

  attributes: {
    membership_number: {
      unique: true,
      order: 1,
      fillable: true,
      validation: { rule: schema.number().required().min(1) },
    },

    surname: {
      order: 2,
      fillable: true,
      validation: { rule: schema.string().required().max(120) },
    },

    given_name: {
      order: 3,
      fillable: true,
      // A missing given name is stored as an empty string by normalizeNsdapRecord.
      // It is optional in validation and non-null in the search index.
      nullable: false,
      validation: { rule: schema.string().max(120) },
    },

    profession: {
      order: 4,
      fillable: true,
      validation: { rule: schema.string().max(160) },
    },

    birth_date: {
      order: 5,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },

    birth_place: {
      order: 6,
      fillable: true,
      validation: { rule: schema.string().max(200) },
    },

    admission_date: {
      order: 7,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },

    application_date: {
      order: 8,
      fillable: true,
      validation: { rule: schema.string().max(32) },
    },

    readmission_requested_at: { order: 9, fillable: true },
    readmission_approved_at: { order: 10, fillable: true },
    resignation_date: { order: 11, fillable: true },
    membership_deleted_at: { order: 12, fillable: true },
    expulsion_date: { order: 13, fillable: true },
    annulled_at: { order: 14, fillable: true },
    struck_off_reason: { order: 15, fillable: true },
    withdrawn_at: { order: 16, fillable: true },
    wehrmacht_departure_at: { order: 17, fillable: true },
    arrival_from: { order: 18, fillable: true },
    died_at: { order: 19, fillable: true },

    remarks: {
      order: 20,
      fillable: true,
      validation: { rule: schema.string().max(2000) },
    },

    residence: {
      order: 21,
      fillable: true,
    },

    local_group: {
      order: 22,
      fillable: true,
    },

    source_raw: {
      order: 23,
      hidden: true,
      fillable: true,
    },

    nara_source: {
      order: 24,
      fillable: true,
    },

    /**
     * Confidence of the OCR pass that produced this row as an integer percent,
     * 0–100, carried down from the page so a caller can weigh a record without
     * a second query.
     */
    extraction_confidence: {
      order: 25,
      fillable: true,
      validation: { rule: schema.number().min(0).max(100) },
    },

    /**
     * `unreviewed` | `confirmed` | `disputed` | `corrected`.
     *
     * A dispute never overwrites the extracted value: what the card was read as
     * and what a person says it should be are two different facts, and a
     * registry of this subject matter has to be able to show both.
     */
    review_status: {
      order: 26,
      fillable: true,
      validation: { rule: schema.string().max(24) },
    },
  },

  belongsTo: ['NaraPage'],

  dashboard: { highlight: true },
} as const)
