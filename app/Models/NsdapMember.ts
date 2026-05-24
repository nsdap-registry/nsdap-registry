import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

const SAMPLE_NAMES = [
  { surname: 'Breuer', given_name: 'Bernhard' },
  { surname: 'Schmidt', given_name: 'Anna' },
  { surname: 'Weber', given_name: 'Friedrich' },
  { surname: 'Fischer', given_name: 'Helga' },
  { surname: 'Müller', given_name: 'Hans' },
  { surname: 'Schneider', given_name: 'Erika' },
]

const PROFESSIONS = ['Kfm.', 'Zollbetr.Ass.', 'Landwirt', 'Lehrer', 'Lehrerin', 'Handwerker', 'Hausfrau', 'Beamter']
const BIRTH_PLACES = ['Borken i/Westf.', 'München', 'Hamburg', 'Stuttgart', 'Berlin', 'Köln', 'Dresden', 'Hannover']
const LOCAL_GROUPS = ['Berlin-Charlottenburg', 'Hamburg-Altona', 'Stuttgart-Mitte', 'München-Sendling', null]

/** NARA Zentralkartei reference cards — merged over factories for the first seeded rows. */
const NARA_REFERENCE_FIXTURES = [
  {
    membership_number: 4905153,
    surname: 'Breuer',
    given_name: 'Bernhard',
    profession: 'Zollbetr.Ass.',
    birth_date: '1912-02-16',
    birth_place: 'Borken i/Westf.',
    admission_date: '1937-05-01',
    application_date: '1937-10-22',
    nara_source: 'NARA Zentralkartei — reference card 1',
    source_raw: JSON.stringify({
      membership_number: 4905153,
      name: 'Breuer Bernhard',
      profession: 'Zollbetr.Ass.',
      birth_date: '16.2.12',
      birth_place: 'Borken i/Westf.',
      admission_date: '1. 5. 37',
      application_date: '22.10.37',
    }),
  },
  {
    membership_number: 9221217,
    surname: 'Breuer',
    given_name: 'Bernhard',
    profession: 'Kfm.',
    birth_date: '1923-02-15',
    birth_place: 'H.',
    admission_date: '1942-09-01',
    application_date: '1941-09-19',
    nara_source: 'NARA Zentralkartei — reference card 2',
    source_raw: JSON.stringify({
      membership_number: 9221217,
      name: 'Breuer, Bernhard',
      profession: 'Kfm.',
      birth_date: '15.2.23',
      birth_place: 'H.',
      admission_date: '1. Sept. 1942',
      application_date: '19.9.41',
    }),
  },
]

/** Mirrors NARA Zentralkartei card fields; `./buddy seed` fills rows from attribute factories. */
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
    useSeeder: {
      count: 200,
      fixtures: NARA_REFERENCE_FIXTURES,
    },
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
      factory: faker => faker.number.int({ min: 1000000, max: 9999999 }),
    },

    surname: {
      order: 2,
      fillable: true,
      validation: { rule: schema.string().required().max(120) },
      factory: faker => faker.helpers.arrayElement(SAMPLE_NAMES).surname,
    },

    given_name: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().required().max(120) },
      factory: faker => faker.helpers.arrayElement(SAMPLE_NAMES).given_name,
    },

    profession: {
      order: 4,
      fillable: true,
      validation: { rule: schema.string().max(160) },
      factory: faker => faker.helpers.arrayElement(PROFESSIONS),
    },

    birth_date: {
      order: 5,
      fillable: true,
      validation: { rule: schema.string().max(32) },
      factory: faker => {
        const y = faker.number.int({ min: 1895, max: 1928 })
        const m = String(faker.number.int({ min: 1, max: 12 })).padStart(2, '0')
        const d = String(faker.number.int({ min: 1, max: 28 })).padStart(2, '0')
        return `${y}-${m}-${d}`
      },
    },

    birth_place: {
      order: 6,
      fillable: true,
      validation: { rule: schema.string().max(200) },
      factory: faker => faker.helpers.arrayElement(BIRTH_PLACES),
    },

    admission_date: {
      order: 7,
      fillable: true,
      validation: { rule: schema.string().max(32) },
      factory: faker => {
        const y = faker.number.int({ min: 1933, max: 1944 })
        const m = String(faker.number.int({ min: 1, max: 12 })).padStart(2, '0')
        const d = String(faker.number.int({ min: 1, max: 28 })).padStart(2, '0')
        return `${y}-${m}-${d}`
      },
    },

    application_date: {
      order: 8,
      fillable: true,
      validation: { rule: schema.string().max(32) },
      factory: faker => {
        const y = faker.number.int({ min: 1932, max: 1943 })
        const m = String(faker.number.int({ min: 1, max: 12 })).padStart(2, '0')
        const d = String(faker.number.int({ min: 1, max: 28 })).padStart(2, '0')
        return `${y}-${m}-${d}`
      },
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

    residence: {
      order: 21,
      fillable: true,
      factory: faker => faker.helpers.arrayElement([faker.location.city(), null]),
    },

    local_group: {
      order: 22,
      fillable: true,
      factory: faker => faker.helpers.arrayElement(LOCAL_GROUPS),
    },

    source_raw: {
      order: 23,
      fillable: true,
      factory: faker => JSON.stringify({ seeded: true, note: faker.lorem.sentence() }),
    },

    nara_source: {
      order: 24,
      fillable: true,
      factory: () => 'NARA Zentralkartei (auto-seed)',
    },
  },

  dashboard: { highlight: true },
} as const)
