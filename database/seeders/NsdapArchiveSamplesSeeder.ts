import { normalizeNsdapRecord } from '../../app/Lib/nsdap-normalize'

/**
 * Pins the two reference Zentralkartei cards (from NARA sample scans) into the
 * registry after `./buddy seed` runs the model factories.
 */
export default class NsdapArchiveSamplesSeeder {
  static dependencies = [] as string[]

  async run(): Promise<void> {
    const samples = [
      {
        membership_number: 4905153,
        name: 'Breuer Bernhard',
        profession: 'Zollbetr.Ass.',
        birth_date: '16.2.12',
        birth_place: 'Borken i/Westf.',
        admission_date: '1. 5. 37',
        application_date: '22.10.37',
        nara_source: 'NARA Zentralkartei — reference card 1',
      },
      {
        membership_number: 9221217,
        name: 'Breuer, Bernhard',
        profession: 'Kfm.',
        birth_date: '15.2.23',
        birth_place: 'H.',
        admission_date: '1. Sept. 1942',
        application_date: '19.9.41',
        nara_source: 'NARA Zentralkartei — reference card 2',
      },
    ]

    for (const raw of samples) {
      const row = normalizeNsdapRecord(raw)
      const existing = await NsdapMember.query().where('membership_number', row.membership_number).first()
      if (existing) {
        await NsdapMember.query().where('membership_number', row.membership_number).update(row)
      }
      else {
        await NsdapMember.create(row)
      }
    }
  }
}
