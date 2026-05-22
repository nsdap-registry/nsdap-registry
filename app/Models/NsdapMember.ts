import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'NsdapMember',
  table: 'nsdap_members',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    { name: 'nsdap_members_membership_number_unique', columns: ['membership_number'], unique: true },
    { name: 'nsdap_members_surname_given_index', columns: ['surname', 'given_name'] },
    { name: 'nsdap_members_birth_place_index', columns: ['birth_place'] },
  ],

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSeeder: { count: 0 },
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
      factory: () => null,
    },

    surname: {
      order: 2,
      fillable: true,
      validation: { rule: schema.string().required().max(120) },
      factory: faker => faker.person.lastName(),
    },

    given_name: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().required().max(120) },
      factory: faker => faker.person.firstName(),
    },

    profession: {
      order: 4,
      fillable: true,
      validation: { rule: schema.string().max(160) },
      factory: faker => faker.helpers.arrayElement(['Kfm.', 'Zollbetr.Ass.', 'Landwirt', 'Lehrer', 'Handwerker']),
    },

    birth_date: {
      order: 5,
      fillable: true,
      validation: { rule: schema.string().max(32) },
      factory: () => null,
    },

    birth_place: {
      order: 6,
      fillable: true,
      validation: { rule: schema.string().max(200) },
      factory: faker => faker.location.city(),
    },

    admission_date: {
      order: 7,
      fillable: true,
      validation: { rule: schema.string().max(32) },
      factory: () => null,
    },

    application_date: {
      order: 8,
      fillable: true,
      validation: { rule: schema.string().max(32) },
      factory: () => null,
    },

    readmission_requested_at: { order: 9, fillable: true, factory: () => null },
    readmission_approved_at: { order: 10, fillable: true, factory: () => null },
    resignation_date: { order: 11, fillable: true, factory: () => null },
    membership_deleted_at: { order: 12, fillable: true, factory: () => null },
    expulsion_date: { order: 13, fillable: true, factory: () => null },
    annulled_at: { order: 14, fillable: true, factory: () => null },
    struck_off_reason: { order: 15, fillable: true, factory: () => null },
    withdrawn_at: { order: 16, fillable: true, factory: () => null },
    wehrmacht_departure_at: { order: 17, fillable: true, factory: () => null },
    arrival_from: { order: 18, fillable: true, factory: () => null },
    died_at: { order: 19, fillable: true, factory: () => null },

    remarks: {
      order: 20,
      fillable: true,
      validation: { rule: schema.string().max(2000) },
      factory: () => null,
    },

    residence: { order: 21, fillable: true, factory: () => null },
    local_group: { order: 22, fillable: true, factory: () => null },

    source_raw: {
      order: 23,
      fillable: true,
      factory: () => null,
    },

    nara_source: {
      order: 24,
      fillable: true,
      factory: () => 'NARA Zentralkartei (sample)',
    },
  },

  dashboard: { highlight: true },
} as const)
