import { describe, expect, test } from 'bun:test'
import {
  isValidCalendarDay,
  normalizeGermanDate,
  normalizeMembershipNumber,
  normalizeNsdapRecord,
  splitGermanName,
} from '../app/Lib/nsdap-normalize'

describe('normalizeGermanDate', () => {
  test('rejects impossible calendar months and years', () => {
    expect(isValidCalendarDay(5, 13, 1944)).toBe(false)
    expect(isValidCalendarDay(5, 0, 1944)).toBe(false)
    expect(isValidCalendarDay(5, 1, 0)).toBe(false)
  })

  test('only reads day-first slash dates when the order is clear', () => {
    expect(normalizeGermanDate('24/7/82')).toBe('1882-07-24')
    expect(normalizeGermanDate('29 / 02 / 1940')).toBe('1940-02-29')
    for (const raw of ['4/6/77', '7/24/82', '31/4/31', '29/2/00', '21/05/944', '18/10/2041', '24/7.82', '18/\n7/83'])
      expect(normalizeGermanDate(raw)).toBe(raw)
  })

  test('expands two-digit NSDAP card years into 18xx and 19xx, never 20xx', () => {
    expect(normalizeGermanDate('16.2.12')).toBe('1912-02-16')
    expect(normalizeGermanDate('1. 5. 37')).toBe('1937-05-01')
    expect(normalizeGermanDate('29.7.38')).toBe('1938-07-29')
    expect(normalizeGermanDate('7.4.89')).toBe('1889-04-07')
    expect(normalizeGermanDate('25.9.96')).toBe('1896-09-25')
    expect(normalizeGermanDate('1.1.00')).toBe('1900-01-01')
    expect(normalizeGermanDate('8.5.45')).toBe('1945-05-08')
  })

  test('handles German month names, Fraktur OCR month spellings, and 4-digit years', () => {
    expect(normalizeGermanDate('1. Sept. 1942')).toBe('1942-09-01')
    expect(normalizeGermanDate('15. März 33')).toBe('1933-03-15')
    expect(normalizeGermanDate('3. Okt. 98')).toBe('1898-10-03')
    expect(normalizeGermanDate('1938-05-01')).toBe('1938-05-01')
    expect(normalizeGermanDate('1.San.1940')).toBe('1940-01-01')
    expect(normalizeGermanDate('1.APRL 1940')).toBe('1940-04-01')
    expect(normalizeGermanDate('1.Sufi 1940')).toBe('1940-07-01')
    expect(normalizeGermanDate('1.Ott.1940')).toBe('1940-10-01')
  })

  test('reads space-separated date stamps without changing the source', () => {
    const admission_date = '17 Okt 1937'
    const member = normalizeNsdapRecord({ membership_number: 123, surname: 'Test', given_name: 'Eva', admission_date })
    expect(member.admission_date).toBe('1937-10-17')
    expect(JSON.parse(member.source_raw).admission_date).toBe(admission_date)
    expect(normalizeGermanDate('29 FEB. 1940')).toBe('1940-02-29')
    expect(normalizeGermanDate('3\u00a0März  38')).toBe('1938-03-03')
    expect(normalizeGermanDate('18 September 1912')).toBe('1912-09-18')
    for (const text of ['29 Feb 1939', '1 5 38', '1 San 1940', '1 Okt 193', '1Okt1940', '2 Nov\n1940', '1 J.u.l 1940', '1 Mai 1940 X', '20 Okt 1042', '3. Juni 2938', '5.6.1037'])
      expect(normalizeGermanDate(text)).toBe(text)
  })

  test('keeps a single final stop on German card dates in the source', () => {
    const admission_date = '1.Mai 1936.'
    const application_date = '27.2.36.'
    const member = normalizeNsdapRecord({ membership_number: 123, surname: 'Test', given_name: 'Eva', admission_date, application_date })
    expect(member.admission_date).toBe('1936-05-01')
    expect(member.application_date).toBe('1936-02-27')
    expect(JSON.parse(member.source_raw)).toMatchObject({ admission_date, application_date })
    expect(normalizeGermanDate('29 Feb. 1940.')).toBe('1940-02-29')
    expect(normalizeGermanDate('7. März 01.')).toBe('1901-03-07')
    expect(normalizeGermanDate('3. 5. 1897.')).toBe('1897-05-03')
    for (const text of ['29.2.39.', '1.2.194.', '2.5.2038.', '1.2.38..', '3.2.39.4', '1.234.567.',
      '1.Mai 1937..', '2.J.u.l 1936.', '29 Feb 1941.', '7.8.\n39.', '7. März\n39.', '2/3/42.', '1936-05-01.'])
      expect(normalizeGermanDate(text)).toBe(text)
  })

  test('keeps unparseable or out-of-range calendar dates verbatim instead of fabricating ISO', () => {
    expect(normalizeGermanDate('99.99.38')).toBe('99.99.38')
    expect(normalizeGermanDate('31.02.35')).toBe('31.02.35')
    expect(normalizeGermanDate('29.02.00')).toBe('29.02.00')
    expect(normalizeGermanDate('29.02.33')).toBe('29.02.33')
    expect(normalizeGermanDate('29.02.04')).toBe('1904-02-29')
    expect(normalizeGermanDate('29.02.36')).toBe('1936-02-29')
    expect(normalizeGermanDate('1.5.193')).toBe('1.5.193')
    expect(normalizeGermanDate('')).toBeNull()
    expect(normalizeGermanDate(null)).toBeNull()
  })
})

describe('splitGermanName & normalizeMembershipNumber', () => {
  test('splits surname-first and comma-separated names', () => {
    expect(splitGermanName('Kalander Rudolf')).toEqual({ surname: 'Kalander', given_name: 'Rudolf' })
    expect(splitGermanName('Kalander, Rudolf Karl')).toEqual({ surname: 'Kalander', given_name: 'Rudolf Karl' })
    expect(splitGermanName('Kalander')).toEqual({ surname: 'Kalander', given_name: '' })
  })

  test('normalizes valid membership numbers and rejects invalid ones', () => {
    expect(normalizeMembershipNumber('6 310 369')).toBe(6310369)
    expect(normalizeMembershipNumber(12345)).toBe(12345)
    expect(normalizeMembershipNumber('6.310.369')).toBe(6310369)
    expect(normalizeMembershipNumber('10 100 100')).toBe(10100100)
    expect(normalizeMembershipNumber('1\u00a0234')).toBe(1234)
    for (const input of [-123, 12.3, 12.345, '1x234', '123/456', '12-34', '1.5.1937', '12.3.41', '1234.56', '12 3 41', '12\n345', '6..310.369'])
      expect(() => normalizeMembershipNumber(input)).toThrow()
    expect(() => normalizeMembershipNumber('0')).toThrow()
    expect(() => normalizeMembershipNumber('abc')).toThrow()
    expect(() => normalizeMembershipNumber('60434094')).toThrow()
  })

  test('normalizes a full NSDAP record', () => {
    const normalized = normalizeNsdapRecord({
      membership_number: '6310369',
      name: 'Kalander, Rudolf',
      birth_date: '7.4.89',
      admission_date: '1.5.38',
      birth_place: '  Gratwein  ',
    })

    expect(normalized.membership_number).toBe(6310369)
    expect(normalized.surname).toBe('Kalander')
    expect(normalized.given_name).toBe('Rudolf')
    expect(normalized.birth_date).toBe('1889-04-07')
    expect(normalized.admission_date).toBe('1938-05-01')
    expect(normalized.birth_place).toBe('Gratwein')
    expect(normalized.nara_source).toBe('NARA Zentralkartei')
  })

  test('accepts surname-only records with empty given_name while rejecting missing surname', () => {
    const surnameOnly = normalizeNsdapRecord({
      membership_number: '8800856',
      surname: 'Ackermann',
      given_name: '',
    })
    expect(surnameOnly.membership_number).toBe(8800856)
    expect(surnameOnly.surname).toBe('Ackermann')
    expect(surnameOnly.given_name).toBe('')
    expect(() => normalizeNsdapRecord({ membership_number: '8800856', surname: '', given_name: 'Erich' })).toThrow()
  })
})
