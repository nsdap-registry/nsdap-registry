import { describe, expect, it } from 'bun:test'
import { canAutoPromoteZigOcr, canConfirmName, editDistance1, givenNameRetryCandidate, hasNameSupport, parseCard, parseCardWithHtr, reconcileNameGuess, snapPerRollSurnameTypo, splitCards } from '../app/Lib/nsdap-card-parse'
import { parseTesseractTsv } from '../app/Lib/nsdap-ocr'

/**
 * The card text below is shaped like Tesseract output for a Zentralkartei
 * card: labels first, values after, line breaks where the form has them.
 * The names are not real people; they exist only to exercise the field
 * anchoring, and none of them reaches the database.
 */
describe('parseCard', () => {
  it('reads Zu- und Vorname as one surname-first heading and respects neighboring cards', () => {
    for (const label of ['Zu- und Vorname', 'Zu und Vorname', 'Zu-und Vorname']) {
      const text = 'Mitglieds Nr 3952893 ' + label + ': Becker Anna\nGeboren 7.9.01\nEingetreten 1.5.37'
      const expected = { surname: 'Becker', given_name: 'Anna', membership_number: '3952893' }
      expect(parseCard(text, 90)).toMatchObject(expected)
      expect(parseCardWithHtr(text, 90, { membership: '3952893' })).toMatchObject(expected)
      expect(parseCard(text.replace('3952893', '395289/7'), 90)).toBeNull()
      expect(parseCard(text.replace('3952893', '395289%'), 90)).toBeNull()
      const typed = 'Name: Becker Paul\nGeb.-Datum: 2.6.04\nNr. 3952894\nAufnahme beantragt am 7.5.37'
      expect(splitCards(text + '\n' + typed)).toHaveLength(2)
    }
    expect(parseCard('Mitglieds Nr 3952893 Vorname: Becker Anna\nGeboren 7.9.01', 90)).toBeNull()
    expect(parseCard('Mitglieds Nr 3952893 Zu- und Vorname:\nWohnung: Kiel', 90)).toBeNull()
    for (const noisy of ['Ann» Amt', 'Alea, . “Zart', 'Alan en 201144', 'Alors u PT', 'Becker Anna 9']) {
      const frame = 'Mitglieds Nr 3952893 Zu- und Vorname ' + noisy + '\nGeboren 7.9.01'
      expect(parseCard(frame, 90)).toBeNull()
      expect(parseCardWithHtr(frame, 90, { membership: '3952893' })).toBeNull()
    }
  })

  // Shaped like a real Zentralkartei frame: the labels are the ones actually
  // printed on the form, in the order OCR emits them. An earlier version of
  // this fixture used labels invented before anyone had looked at a card, and
  // the real frame disproved every one of them.
  const card = [
    'Name: Kalander Rudolf',
    'Beruf: Gend.Insp.',
    'Geb.-Datum: 7.4.89 Geb.-Ort: Gratwein',
    'Nr.: 6310369 Aufn.: 1.5.1938',
    'Aufnahme beantragt am: 29.7.38',
    'Wohnung: Gratwein 7',
    'Ortsgr.: Gratwein Gau Steiermark',
  ].join('\n')

  it('reads the fields off a legible card', () => {
    const parsed = parseCard(card, 92)

    expect(parsed).not.toBeNull()
    expect(parsed!.surname).toBe('Kalander')
    expect(parsed!.given_name).toBe('Rudolf')
    expect(parsed!.membership_number).toBe('6310369')
    expect(parsed!.application_date).toBe('29.7.38')
  })

  it('reads birth fields below the entry stamp on early local cards', () => {
    const header = 'Mitglieds Nr. 102567 Vor- und Zuname Kalander Rudolf\nEingetreten am 1. Nov. 1928\n'
    const text = header + 'Geburtszeit 10.3.03 Gau Hessen\nGeburtsort Gonsenheim Wohnort Mainz'
    for (const parsed of [parseCard(text, 92), parseCardWithHtr(text, 92, { name: 'Kalander Rudolf' }, 'MFKL')]) {
      expect(parsed?.birth_date).toBe('10.3.03')
      expect(parsed?.birth_place).toBe('Gonsenheim')
    }
    const blank = header + 'Geburtszeit Gau Hessen\nGeburtsort Wohnort Mainz'
    expect(parseCard(blank, 92)?.birth_place).toBeUndefined()
    expect(parseCard(blank, 92)?.birth_date).toBeUndefined()
    expect(parseCard(text + '\nGeboren 11.3.03', 92)?.birth_date).toBeUndefined()
  })

  it('reads stamped months and the longer entry label on older forms', () => {
    const header = 'Name: Kalander Rudolf\nNr.: 6310369\n'
    for (const [line, date] of [
      ['Eingetreten 1. Mai 1933', '1.Mai 1933'],
      ['Eingetreten am 1. Okt. 1930', '1.Okt.1930'],
      ['Eingetr.: 1. Juni 1933', '1.Juni 1933'],
      ['Aufn. . 1, Sept, 1938', '1.Sept.1938'],
      ['Aufn.: 1. April 1941', '1.April 1941'],
    ]) {
      expect(parseCard(header + line, 92, 'MFOK')!.admission_date).toBe(date)
      expect(parseCardWithHtr(header + line, 92, { name: 'Kalander Rudolf' }, 'MFKL')!.admission_date).toBe(date)
    }
    for (const line of ['Eingetreten 31. April 1933', 'Aufnahme beantragt am: 1.5.33', 'Wiedereingetr. 1. Mai 1933', 'Eingetreten 1.5.19338', 'Aufn.: 1. Sept. 19428'])
      expect(parseCard(header + line, 92)!.admission_date).toBeUndefined()
  })

  it('requires an explicit event and a whole date on the same line for spaced stamps', () => {
    const header = 'Name: Kalander Rudolf\nNr.: 6310369\n'
    const dated = header + 'Aufn.: 1 Sept. 1938\nAufnahme beantragt am 27 Mai 1938'
    for (const card of [parseCard(dated, 92), parseCardWithHtr(dated, 92, { name: 'Kalander Rudolf' })]) {
      expect(card!.admission_date).toBe('1 Sept. 1938')
      expect(card!.application_date).toBe('27 Mai 1938')
    }
    for (const line of [
      'Mitgliedskarte ausgestellt am 1 Sept 1938', 'Wiedereingetr. 1 Mai 1938', 'Aufn.: 1 Sept.\n1938',
      'Eingetreten 1 Sept 19386', 'Eingetreten 1 Sept 1938a', 'Aufn.: 1 San 1940', 'Aufn.: 1 Mai 1918',
      'Aufn.: 1 Sept 1938\nAufn.: 1.5.38',
    ])
      expect(parseCard(header + line, 92)!.admission_date).toBeUndefined()
  })

  it('retains competing date readings without scoring them as supporting fields', () => {
    const header = 'Name: Kalander Rudolf\nNr.: 6310369\n'
    const text = header + 'Aufn.: 2 Jan. 1940\nAufn.: 1.San.1940\nAufn.: 2 Jan. 1940\nAufn.: 7.1.40'
    for (const parse of [
      (value: string) => parseCard(value, 92)!,
      (value: string) => parseCardWithHtr(value, 92, { name: 'Kalander Rudolf' })!,
    ]) {
      const parsed = parse(text)
      expect(parsed.admission_date).toBeUndefined()
      expect(parsed.date_conflicts).toEqual({ admission: ['2 Jan. 1940', '1.San.1940', '7.1.40'] })
      expect(parsed.parse_confidence).toBe(parse(header).parse_confidence)
      expect(parse(header + 'Aufn.: 2 Jan. 1940\nAufn.: 2.1.40')).not.toHaveProperty('date_conflicts')
    }
  })

  it('keeps short OCR numbers out when a conflicting entry could be from 1933 or later', () => {
    const header = 'Name: Kalander Rudolf\nNr.: 4321\n'
    for (const parse of [
      (value: string) => parseCard(value, 92),
      (value: string) => parseCardWithHtr(value, 92, { name: 'Kalander Rudolf' }),
    ]) {
      for (const late of ['Eingetr. 1. 5.33', 'Aufn.: 2 Jan. 1940']) {
        for (const other of ['Eingetr. 1.9.33', 'Aufn.: 1.5.29']) {
          expect(parse(header + late + '\n' + other)).toBeNull()
          expect(parse(header + other + '\n' + late)).toBeNull()
        }
      }
      const early = parse(header + 'Eingetr. 1.5.29\nEingetr. 1.5.30')
      expect(early?.membership_number).toBe('4321')
      expect(early?.date_conflicts?.admission).toEqual(['1.5.29', '1.5.30'])
    }
    const text = header + 'Eingetr. 1.5.33\nEingetr. 1.9.33'
    const confirmed = parseCardWithHtr(text, 92, { membership: '4321' })
    expect(confirmed?.membership_number).toBe('4321')
    expect(confirmed?.date_conflicts?.admission).toEqual(['1.5.33', '1.9.33'])
  })

  it('keeps dotted remarks and readmission labels out of initial entry conflicts', () => {
    for (const number of ['4321', '4567890']) {
      const header = 'Name: Becker Anna\nNr.: ' + number + '\n'
      const clean = 'Eingetr. 1.5.29'
      for (const parse of [
        (text: string) => parseCard(header + text, 85, 'MFKL'),
        (text: string) => parseCardWithHtr(header + text, 85, { name: 'Becker Anna' }, 'MFOK'),
      ]) {
        for (const label of ['Wieder. Eingerr....', 'Wieder:\nEingerr....', 'Bemerkungen: Eingerr....', 'Bemerkung: Eingerr....', 'Bemerkungen: lt. Karte Eingerr....', 'Wieder. Eingetr.']) {
          const other = label + ' 1.5.37'
          for (const sep of ['\n', ' | ']) {
            for (const text of [clean + sep + other, other + sep + clean]) {
              const result = parse(text)
              expect(result?.admission_date).toBe('1.5.29')
              expect(result).not.toHaveProperty('date_conflicts')
            }
          }
        }
      }
    }
  })

  it('uses the long admission heading to challenge a different entry date without promoting it', () => {
    const header = 'Name: Becker Anna\nNr.: 4567890\n'
    const clean = 'Eingetr. 1.5.29'
    const full = 'Aufnahme: 1.11.38'
    for (const parse of [
      (text: string) => parseCard(text, 85, 'MFKL'),
      (text: string) => parseCardWithHtr(text, 85, { name: 'Becker Anna' }, 'MFOK'),
    ]) {
      const inline = header.trimEnd() + ' ' + full + '\n' + clean
      expect(parse(inline)?.date_conflicts?.admission).toEqual(['1.5.29', '1.11.38'])
      expect(parse(inline.replace('4567890', '4321'))).toBeNull()
      const separate = parse(header + full + '\nAufnahme beantragt am: 30.3.39')!
      expect(separate.admission_date).toBeUndefined()
      expect(separate.application_date).toBe('30.3.39')
      expect(separate.parse_confidence).toBe(parse(header + 'Aufnahme beantragt am: 30.3.39')!.parse_confidence)
      for (const sep of ['\n', ' | ']) {
        for (const text of [clean + sep + full, full + sep + clean]) {
          const card = parse(header + text)!
          expect(card.admission_date).toBeUndefined()
          expect(card.date_conflicts?.admission).toEqual(['1.5.29', '1.11.38'])
          expect(parse(header.replace('4567890', '4321') + text)).toBeNull()
        }
      }
      for (const other of [
        'Aufnahme beantragt am: 1.11.38', 'Aufnahme: 1.5.1929', 'Aufnahme 1.11.38',
        'Aufnahme:\n1.11.38', 'Wiederaufnahme: 1.11.38', 'Wieder. Aufnahme: 1.11.38',
        'Bemerkungen: Aufnahme: 1.11.38', 'Nr.: 5567890 Aufnahme: 1.11.38', 'Aufnahme: 31.11.38', 'Name: Hoffmann Karl\n' + full,
      ]) {
        const card = parse(header + clean + '\n' + other)!
        expect(card.admission_date).toBe('1.5.29')
        expect(card).not.toHaveProperty('date_conflicts')
      }
    }
  })

  it('uses damaged entry headings only to flag a disagreement on the same card', () => {
    const header = 'Name: Kalander Rudolf\nNr.: 6310369\n'
    const clean = 'Eingetr..... 1. 9.33.'
    for (const parse of [
      (value: string) => parseCard(header + value, 48)!,
      (value: string) => parseCardWithHtr(header + value, 48, { name: 'Kalander Rudolf' })!,
    ]) {
      const lostLabel = parse('Stand ... 1 A Eingerr... 1.8.33. Ausgett. ...\nEingetr. .4.5,33')
      expect(lostLabel.admission_date).toBeUndefined()
      expect(lostLabel.date_conflicts?.admission).toEqual(['4.5,33', '1.8.33'])
      const runOn = parse(clean + '\nForm 3 A Mitgt.-Nr.... ..xx80.. Eingerr.... 1. 5. 33')
      expect(runOn.admission_date).toBeUndefined()
      expect(runOn.date_conflicts?.admission).toEqual(['1. 9.33', '1. 5. 33'])
      for (const label of ['Eingerr.', 'Einge tr.', 'Ein?etr.', 'Eingelr.']) {
        const damaged = label + ' 1. 5. 33'
        expect(parse(damaged).admission_date).toBeUndefined()
        expect(parse(damaged)).not.toHaveProperty('date_conflicts')
        for (const sep of ['\n', ' | ']) {
          for (const value of [clean + sep + damaged, damaged + sep + clean]) {
            const card = parse(value)
            expect(card.admission_date).toBeUndefined()
            expect(card.date_conflicts).toEqual({ admission: ['1. 9.33', '1. 5. 33'] })
            expect(card.parse_confidence).toBe(parse('').parse_confidence)
          }
        }
      }
      for (const other of [
        'Eingerr. 1.9.1933', 'Eingerr. 31.2.33', 'Eingerr.\n1.5.33', 'Wiedereingerr. 1.5.33',
        'Wieder Eingerr. 1.5.33', 'Wieder-\nEingerr. 1.5.33', 'Ausgetr. 1.5.33', '1.5.33',
        'Bemerkungen: Eingerr. 1.5.33', 'Name: Hoffmann Karl\nEingerr. 1.5.33',
      ]) {
        const card = parse(clean + '\n' + other)
        expect(card.admission_date).toBe('1.9.33')
        expect(card).not.toHaveProperty('date_conflicts')
      }
    }
  })

  it('keeps fields with their numbered card when a second name has no legible number', () => {
    const numbered = 'Name: Kalander Rudolf\nNr.: 6310369 Aufn.: 1.2.43\nWiederaufn. beantragt am: 29.5.31'
    const other = 'Name: Hoffmann Karl\nBeruf: Maurer\nGeb.-Datum: 3.5.09\nAufnahme beantragt am 26.11.39'
    for (const text of [numbered + '\n' + other, other + ' | ' + numbered]) {
      for (const parsed of [parseCard(text, 92), parseCardWithHtr(text, 92, { membership: '6310369' })]) {
        expect(parsed!.surname).toBe('Kalander')
        expect(parsed!.admission_date).toBe('1.2.43')
        expect(parsed!.application_date).toBeUndefined()
        expect(parsed!.birth_date).toBeUndefined()
        expect(parsed!.profession).toBeUndefined()
      }
    }
    const repeated = numbered + '\nName: Kalander Rudolf\nNr.: 6310369\nGeb.-Datum: 7.4.89'
    expect(parseCard(repeated, 92)!.birth_date).toBe('7.4.89')
    const pair = numbered + '\n' + other + '\nNr.: 6310370'
    expect(parseCardWithHtr(pair, 92, { membership: '6310370' })!.surname).toBe('Hoffmann')
    expect(parseCard(numbered.replace('Nr.:', 'Mitglieds Nr.:'), 92)!.surname).toBe('Kalander')
    const quoted = 'Name „Hoffmann Karl Nr.: 7217962 Aufn.: 1. Okt. 1941'
    const next = parseCardWithHtr(numbered + '\n' + quoted, 92, { membership: '6310369' })
    expect(next!.admission_date).toBe('1.2.43')
    const alternate = 'Mitglieds Nr. 7217962 Vor- und Zuname Hoffmann Karl\nGeboren 8.5.02'
    expect(parseCardWithHtr(numbered + '\n' + alternate, 92, { membership: '6310369' })!.birth_date).toBeUndefined()
    const uncertain = 'Name: Alexander Han\nNr.: 9116992\nName: Alexander Hans\nName: Alexander Hannes'
    expect(parseCard(uncertain, 92)!.given_name).not.toBe('Hans')
  })

  it('stops at the end of a form when the next name heading is missing', () => {
    const first = 'Name: Hoffmann Karl | Ortsgr.: Leipzig | Geb.-Ort: Dresden'
    const second = 'Geb.-Datum: 2.3.04 | Geb.-Ort: Berlin | Nr.: 8213456'
    for (const end of ['Gestorben:', 'Geſtorben: | Vemerkungen', 'Bemerkungen:']) {
      const text = [first, end, 'Wohnung: Hauptstr. 5', second].join(' ')
      expect(parseCard(text, 92)).toBeNull()
      const named = parseCardWithHtr(text, 92, { name: 'Kalander Rudolf', membership: '8213456' })
      expect(named?.local_group).toBeUndefined()
      expect(named?.residence).toBeUndefined()
      expect(named?.birth_place).toBe('Berlin')
      const upper = parseCard([first, 'Nr.: 6310369', end, second].join(' '), 92)
      expect(upper?.birth_place).toBe('Dresden')
      expect(upper?.birth_date).toBeUndefined()
    }
    const columns = first + ' Nr.: 6310369 Bemerkungen: Wohnung: Hauptstr. 5'
    expect(parseCard(columns, 92)?.residence).toBe('Hauptstr. 5')
  })

  it('keeps unlabeled lines out of dates and locations on both layouts', () => {
    const header = 'Name: Becker Karl\nNr.: 4912599\n'
    const rows = [
      'Geb.-Ort:\nBerlin', 'Geburtsort:\r\nKöln', 'Ortsgruppe: \nBerlin', 'Ortsgr.:\nBremen',
      'Aufn.:\n10.3.38', 'Aufn.: 1.5.\n38', 'Geb.-Datum: 21.\n2.04', 'Geboren: \n21.2.04',
      'Antrag:\n10.3.38', 'Aufnahme beantragt am: \r\n10.3.38', 'Eingetreten am:\n1. April 1933',
    ]
    for (const row of rows) {
      const text = header + row
      for (const parsed of [parseCard(text, 97, 'MFKL'), parseCardWithHtr(text, 97, { name: 'Becker Karl' }, 'MFOK')]) {
        expect(parsed!.birth_place).toBeUndefined()
        expect(parsed!.local_group).toBeUndefined()
        expect(parsed!.birth_date).toBeUndefined()
        expect(parsed!.application_date).toBeUndefined()
        expect(parsed!.admission_date).toBeUndefined()
      }
    }
    const repeated = rows.join('\n') + '\nGeboren:\t21. 2. 04\nAufn.: 1. Mai 1938\nAntrag: 2.4.38\nGeburtsort: Dresden\nOrtsgr.: Hamburg'
    const card = parseCard(header + repeated, 97)!
    expect(card.birth_date).toBe('21.2.04')
    expect(card.admission_date).toBe('1.Mai 1938')
    expect(card.application_date).toBe('2.4.38')
    expect(card.birth_place).toBe('Dresden')
    expect(card.local_group).toBe('Hamburg')
  })

  it('withholds conflicting dates across OCR passes on both card layouts', () => {
    const second = '\nGeboren: 7.4.09\nEingetreten 1. Mai 1933\nAntrag: 2.9.38'
    for (const text of [card + second, second + '\n' + card]) {
      const htr = parseCardWithHtr(text, 92, { name: 'Kalander Rudolf' }, 'MFOK')
      for (const parsed of [parseCard(text, 92, 'MFKL'), htr]) {
        expect(parsed!.birth_date).toBeUndefined()
        expect(parsed!.admission_date).toBeUndefined()
        expect(parsed!.application_date).toBeUndefined()
      }
    }
    const repeat = '\nGeboren: 07.04.1889\nEingetreten 1. Mai 38\nAntrag: 29.7.1938'
    const parsed = parseCard(card + repeat, 92, 'MFKL')!
    expect(parsed.birth_date).toBe('7.4.89')
    expect(parsed.admission_date).toBe('1.5.1938')
    expect(parsed.application_date).toBe('29.7.38')
    const mixed = 'Name: Kalander Rudolf\nNr.: 6310369\nahme beantragt am 10.2.40\nAufnahme: 10.2.40'
    expect(parseCard(mixed, 92)!.admission_date).toBeUndefined()
    for (const label of ['Geb.-Datum:', 'Geboren'])
      expect(parseCard(mixed + '\n' + label + ' 7.4.18891', 92)!.birth_date).toBeUndefined()
  })

  it('keeps readmission rows separate from the initial admission and application', () => {
    const header = 'Name: Kalander Rudolf\nNr.: 6310369\n'
    for (const label of ['Wiedereingetr.', 'Wiedereingetreten', 'Wieder eingetr.', 'Wiederaufgenommen', 'Wiederaufn.:']) {
      const text = header + 'Eingetreten\nAusgetreten\n' + label + ' 1.5.33'
      expect(parseCard(text, 92, 'MFOK')!.admission_date).toBeUndefined()
      expect(parseCardWithHtr(text, 92, { name: 'Kalander Rudolf' }, 'MFKL')!.admission_date).toBeUndefined()
    }
    for (const label of ['Wiederaufn.', 'Wiederaufn,', 'Wiederaufnahme', 'Wieder Aufnahme']) {
      const text = header + 'Aufnahme beantragt am:\n' + label + ' beantragt am: 20.5.43'
      expect(parseCard(text, 92)!.application_date).toBeUndefined()
      expect(parseCard(text + '\nAufnahme beantragt am: 29.7.38', 92)!.application_date).toBe('29.7.38')
    }
    for (const label of ['Auſnahme', 'Aufuahme', 'fnahme', 'Aufnah'])
      expect(parseCard(header + label + ' beantragt am: 29.7.38', 92)!.application_date).toBe('29.7.38')
    expect(parseCard(header + 'Wiederantrag: 1.2.34', 92)!.application_date).toBeUndefined()
  })

  /**
   * A surname with no membership number identifies nobody, and a number with
   * no name is not contestable. Guessing either would put a claim about a
   * named person into a registry with nothing to check it against.
   */
  it('refuses a card missing the membership number', () => {
    expect(parseCard('Name: Kalander Rudolf\nBeruf: Gend.Insp.\nWohnung: Gratwein 7', 95)).toBeNull()
  })

  it('refuses a card missing a name', () => {
    expect(parseCard('Nr.: 6310369 Aufn.: 1.5.1938\nWohnung: Gratwein 7\nOrtsgr.: Gratwein', 95)).toBeNull()
  })

  it('refuses text too short to be a card', () => {
    expect(parseCard('  ', 99)).toBeNull()
    expect(parseCard('Kalander', 99)).toBeNull()
  })

  /**
   * Confidence has to fall when the form is only partly recovered. A crisp
   * scan yielding two fields is not a high-confidence record, and carrying the
   * page's OCR score straight through would claim it was.
   */
  it('scales confidence by how much of the card was recovered', () => {
    const full = parseCard(card, 90)!
    const sparse = parseCard('Name: Kalander Rudolf\nNr.: 6310369', 90)!

    expect(sparse.parse_confidence).toBeLessThan(full.parse_confidence)
    expect(full.parse_confidence).toBeLessThanOrEqual(90)
  })

  /**
   * Merging two OCR passes puts the label mid-line and often strips its
   * colon, which an anchored pattern missed entirely on the real frame.
   */
  it('finds the name when the label is mid-line and unpunctuated', () => {
    const merged = 'Gratwein..7 Name Kalander. Rudolf. SA 8 Wohnung\nNr.: 6310369'
    const parsed = parseCard(merged, 51)
    expect(parsed?.surname).toBe('Kalander')
    expect(parsed?.given_name).toBe('Rudolf')
  })

  /**
   * Handwritten cards produce strings like `PAR ari ebore Wohnung Beruf Gau`
   * where a surname should be. Those were refused before the patterns were
   * relaxed for merged OCR, and must stay refused after.
   */
  it('refuses OCR debris that reached the name position', () => {
    for (const junk of ['PAR ari ebore Wohnung Beruf Gau', 'Ly Ad Abt', 'AL', 'A ß']) {
      expect(parseCard(`Name: ${junk}\nNr.: 6310369`, 70)).toBeNull()
    }
  })

  /**
   * Birthplaces and Ortsgruppen are capitalised German nouns that look exactly
   * like surnames, so the name search is confined to the lines above the first
   * printed label.
   */
  it('does not mistake a place for the surname', () => {
    expect(parseCard(card, 90)!.surname).not.toBe('Gratwein')
  })

  it('merges confirmed HTR readings onto cards where Tesseract mangled cursive names', () => {
    const rawCursiveFrame = 'Mitglieds Nr.. 2746351\nVor- und Zuname Fc 7 /\nGeboren 12.4.01 Ort Münster'
    // Raw OCR alone fails because the handwritten name is garbage.
    expect(parseCard(rawCursiveFrame, 60, 'MFOK')).toBeNull()

    // With confirmed HTR name from `htr_samples`, the card parses cleanly.
    const merged = parseCardWithHtr(
      rawCursiveFrame,
      60,
      { name: 'Abbing Vorname: Hermann', geborene: 'Müller' },
      'MFOK',
    )
    expect(merged).not.toBeNull()
    expect(merged!.surname).toBe('Abbing')
    expect(merged!.given_name).toBe('Hermann')
    expect(merged!.membership_number).toBe('2746351')
    expect(merged!.remarks).toBe('geb. Müller')
    expect(merged!.parse_confidence).toBeGreaterThanOrEqual(70)
  })

  it('preserves literal transcriptions when a spelling is also an OCR repair candidate', () => {
    const cardText = 'Name: Alders Ernst\nNr.: 123456'
    expect(parseCard(cardText, 86, 'MFKL')?.surname).toBe('Albers')
    for (const [name, surname, given] of [
      ['Alders Ernst', 'Alders', 'Ernst'],
      ['Alsches, Ernst', 'Alsches', 'Ernst'],
      ['Adan Clar', 'Adan', 'Clar'],
      ['Egon Ach', 'Ach', 'Egon'],
      ['von Ahlborn Maria', 'von Ahlborn', 'Maria'],
    ] as const) {
      const parsed = parseCardWithHtr(cardText, 86, { name }, 'MFKL')
      expect(parsed?.surname).toBe(surname)
      expect(parsed?.given_name).toBe(given)
    }
  })

  it('promotes human-confirmed surname + printed membership number and retains valid OCR given name', () => {
    // Handwritten card where volunteer confirmed surname (`Ackermann`), OCR read printed membership
    // number cleanly (`ocrConfidence = 76`), and OCR also caught a clean given name (`Erich`).
    const sparseWithGiven = 'Name: A... Erich\nNr.: 8800856'
    const parsedWithGiven = parseCardWithHtr(sparseWithGiven, 76, { name: 'Ackermann' }, 'MFKL')
    expect(parsedWithGiven).not.toBeNull()
    expect(parsedWithGiven!.surname).toBe('Ackermann')
    expect(parsedWithGiven!.given_name).toBe('Erich')
    expect(parsedWithGiven!.membership_number).toBe('8800856')
    expect(parsedWithGiven!.parse_confidence).toBeGreaterThanOrEqual(70)

    // Surname-only volunteer confirmation + printed membership number on a legible scan (ocr >= 55)
    // reaches REVIEW_THRESHOLD (72 >= 70), while ultra-noisy scans (< 55) with 0 supporting fields stay held back.
    const sparseOnly = 'Mitglieds Nr. 7996035\nVor- und Zuname ---'
    const legible = parseCardWithHtr(sparseOnly, 72, { name: 'Arendt' }, 'MFOK')
    expect(legible).not.toBeNull()
    expect(legible!.parse_confidence).toBeGreaterThanOrEqual(70)

    const veryNoisy = parseCardWithHtr(sparseOnly, 42, { name: 'Arendt' }, 'MFOK')
    expect(veryNoisy).not.toBeNull()
    expect(veryNoisy!.parse_confidence).toBeLessThan(70)
  })

  it('truncates trailing form labels on merged single-line OCR fields', () => {
    const line = [
      'Name: Alschner',
      'Geb.-Datum: 12.12.1900 Geb.-Ort: Stettin Nr.: 9367829 Aufn.: 1.5.1937',
      'Ortsgr.: Stettin Monatsmeldg. Gau Pommern',
    ].join('\n')
    const parsed = parseCard(line, 81, 'MFKL')
    expect(parsed).not.toBeNull()
    expect(parsed!.birth_place).toBe('Stettin')
    expect(parsed!.local_group).toBe('Stettin')
  })

  it('rejects horizontal-rule OCR hallucinations and invalid membership numbers', () => {
    expect(parseCard('Name: Snnnanmmunsannannossnorenaeane\nNr.: 349412', 78)).toBeNull()
    expect(parseCard('Name: Arnmurnmn\nNr.: 1148652', 75)).toBeNull()
    expect(parseCard('Name: Kalander Rudolf\nNr.: 00020000000', 85)).toBeNull()
    expect(parseCard('Name: Kalander Rudolf\nNr.: 175891043', 85)).toBeNull()
  })

  it('falls back to MFKL labels on interleaved cards inside MFOK rolls', () => {
    const interleaved = 'Name: ab43 Elfriede\nWohnung: Veckenstedt\nOrtsgr.: Veckenstedt Gau: Magdeburg\nGeb.-Datum: 12.4.1902\nNr.: 9240127'
    const parsed = parseCardWithHtr(interleaved, 72, { name: 'Abel Elfriede' }, 'MFOK')
    expect(parsed).not.toBeNull()
    expect(parsed!.surname).toBe('Abel')
    expect(parsed!.given_name).toBe('Elfriede')
    expect(parsed!.membership_number).toBe('9240127')
    expect(parsed!.parse_confidence).toBeGreaterThanOrEqual(70)
  })

  it('scrubs adjacent-column form labels from profession, Fraktur places, impossible dates, and >10.5M numbers', () => {
    const noisy = [
      'Name: Abel Albert',
      'Beruf: Geborene: Ledig, verheiratet, verw.',
      'Geb.-Datum: 12.4.01 Geb.-Ort: Leiferde Monatemeldg',
      'Nr.: 1283192 Aufn.: 34.98',
      'Ortsgr.: Gat: Gelöſcht',
    ].join('\n')
    const parsed = parseCard(noisy, 82, 'MFKL')
    expect(parsed).not.toBeNull()
    expect(parsed!.profession).toBeUndefined()
    expect(parsed!.birth_place).toBe('Leiferde')
    expect(parsed!.admission_date).toBeUndefined()
    expect(parsed!.local_group).toBeUndefined()

    // Impossible >10.5M membership numbers (OCR digit merges) are rejected.
    expect(parseCard('Name: Adam Eugen\nNr.: 41439112\nGeb.-Ort: Obergrombach', 85, 'MFKL')).toBeNull()
    expect(parseCard('Name: Abe Rudolf\nNr.: 60434094\nGeb.-Ort: Erfurt', 85, 'MFKL')).toBeNull()

    // Mid-word caps and impossible OCR letter sequences are rejected as names.
    expect(parseCard('Name: AlScher Eugen\nNr.: 6671896', 85, 'MFKL')).toBeNull()
    expect(parseCard('Name: Aährendt Hermann\nNr.: 791846', 85, 'MFKL')).toBeNull()
    expect(parseCard('Name: Iibreeht Britz\nNr.: 4830419', 85, 'MFKL')).toBeNull()

    // Real hyphenated German surnames and valid professions stay accepted.
    const valid = parseCard('Name: Schulze-Boysen Harro\nBeruf: Gend.Insp.\nGeb.-Datum: 2.9.09 Geb.-Ort: Kiel\nNr.: 123456', 88, 'MFKL')
    expect(valid?.surname).toBe('Schulze-Boysen')
    expect(valid?.profession).toBe('Gend.Insp')
  })

  it('scrubs remaining OCR bleed variants (Gestrihen, Nonatsmeldg, Scborene, glued Gau, vowelless tokens)', () => {
    const noisy = [
      'Name: Albrecht Krb',
      'Beruf: Scborene si',
      'Geb.-Datum: 18.3.1923 Geb.-Ort: Beuler. Nonatsmeldg',
      'Nr.: 9746475',
      'Ortsgr.: Rimschweiler GauWestmarf',
    ].join('\n')
    const parsed = parseCard(noisy, 82, 'MFKL')
    expect(parsed).not.toBeNull()
    expect(parsed!.surname).toBe('Albrecht')
    // Vowelless OCR fragment `Krb` is dropped as given name.
    expect(parsed!.given_name).toBe('')
    expect(parsed!.profession).toBeUndefined()
    expect(parsed!.birth_place).toBe('Beuler')
    expect(parsed!.local_group).toBe('Rimschweiler')

    // Reject vowelless surnames, triple-consonant gibberish, and long stroke hallucinations.
    expect(parseCard('Name: Ldw Krie\nNr.: 7619225', 80, 'MFKL')).toBeNull()
    expect(parseCard('Name: Nlgeldinger Otto\nNr.: 646949', 80, 'MFKL')).toBeNull()
    const strokeGiven = parseCard('Name: Adler Enrannnonnaunsener\nNr.: 1413758\nOrtsgr.: Hagen', 80, 'MFKL')
    expect(strokeGiven?.surname).toBe('Adler')
    expect(strokeGiven?.given_name).toBe('')

    // Reject noisy places (`Jer v`, `Dresden IH`, `Yrchkesekugit`, `Brchkaär`) and dotted profession noise.
    const places = parseCard([
      'Name: Ahrens Johann',
      'Beruf: Buehbäinder.... nn',
      'Geb.-Ort: Jer v',
      'Ortsgr.: Yrchkesekugit',
      'Nr.: 9281',
    ].join('\n'), 85, 'MFKL')
    expect(places?.profession).toBeUndefined()
    expect(places?.birth_place).toBeUndefined()
    expect(places?.local_group).toBeUndefined()

    // Truncate `Gestrihen` and trim curly apostrophe.
    const gestrihen = parseCard('Name: Sun Assel\nGeb.-Ort: Drackensted ’\nNr.: 8067138', 85, 'MFKL')
    expect(gestrihen?.birth_place).toBe('Drackensted')
    const struck = parseCard('Name: Anders Georg\nGeb.-Ort: Salzgitter Gestrihen wegen\nNr.: 8638844', 85, 'MFKL')
    expect(struck?.birth_place).toBe('Salzgitter')
  })

  it('keeps an empty address line from consuming an unrelated OCR line', () => {
    const header = 'Name: Kalander Rudolf\nNr.: 6310369\n'
    for (const label of ['Wohnung:', 'Mohnung', 'Wohnort:', 'Anschrift:']) {
      const blank = header + label + '  \r\nOrtisgr. Gau'
      expect(parseCard(blank, 92)?.residence).toBeUndefined()
      expect(parseCardWithHtr(blank, 92, { name: 'Kalander Rudolf' }, 'MFOK')?.residence).toBeUndefined()
      expect(parseCard(blank + '\nWohnung:  Hagen, Buscheystr. 67', 92)?.residence).toBe('Hagen, Buscheystr. 67')
    }
  })

  it('does not fill a blank address from the next card after a damaged heading', () => {
    for (const [top, bottom] of [
      ['Mitglieds Nr 2681419 Zu- und Vorname.', 'HName:'],
      ['Minglicds Xr. 2681419 Vor-und und Zuname.', 'Name-'],
    ]) {
      const text = [top, 'Wohnung', 'Ortisgr. Gau', bottom + ' Kalander Walter', 'Wohnung: Badeteichstr. 27'].join('\n')
      const parsed = parseCardWithHtr(text, 92, { name: 'Kalander Jakob', membership: '2681419' }, 'MFOK')
      expect(parsed?.membership_number).toBe('2681419')
      expect(parsed?.residence).toBeUndefined()
      expect(parseCard(text, 92)?.residence).toBeUndefined()
    }
  })

  it('keeps complete streets, towns and house numbers in the residence field', () => {
    const header = 'Name: Kalander Rudolf\nNr.: 6310369\nWohnung: '
    for (const [address, expected] of [
      ['Buchbergsthal 8 Kaufm. Geborene:', 'Buchbergsthal 8'],
      ['Buchbergsthal 8 Kaufmann', 'Buchbergsthal 8'],
      ['Sommerweg 13¼', 'Sommerweg 13¼'],
      ['Herrnaustr. 8g', 'Herrnaustr. 8g'],
      ['Wilskistr.17/1', 'Wilskistr. 17/1'],
      ['Gartenstr. 32-38', 'Gartenstr. 32-38'],
      ['Versaillerstr. 11/C', 'Versaillerstr. 11/C'],
      ['Gartenweg 3 A Ortsgr. Berlin', 'Gartenweg 3 A'],
      ['Gartenweg 3 Kfm.', 'Gartenweg 3'],
      ['Gartenweg 3 J. Müller', 'Gartenweg 3'],
      ['Hauptstraße 12 a', 'Hauptstraße 12 a'],
      ['Hauptstrasse 14', 'Hauptstrasse 14'],
      ['„Hagen, Buscheystr.. 67. =', 'Hagen, Buscheystr. 67'],
      ['Hagen, Buscheystr. 67 Ortsgr. Hagen', 'Hagen, Buscheystr. 67'],
      ['G. Grünerweg 34', 'G. Grünerweg 34'],
      ['T.» Moritzengasse 412', 'T. Moritzengasse 412'],
      ['B., Gartenweg 3', 'B., Gartenweg 3'],
      ['Berlin.... SW 68 Fürstenstr. 17', 'Berlin SW 68 Fürstenstr. 17'],
      ['Berlin N.31 Ramlerstr. 15', 'Berlin N.31 Ramlerstr. 15'],
      ['X...» Hauptstr. 65', 'Hauptstr. 65'],
      ['ZZG SW 68 Gartenweg 3', 'Gartenweg 3'],
      ['Hauptst. 5', 'Hauptst. 5'],
      ['ZZG, Buscheystr. 67', 'Buscheystr. 67'],
    ] as const) {
      expect(parseCard(header + address, 92)?.residence).toBe(expected)
      expect(parseCardWithHtr(header + address, 92, { name: 'Kalander Rudolf' }, 'MFOK')?.residence).toBe(expected)
    }
    for (const number of ['1234567', '42aXYZ', '17/1/5', '12-34356'])
      expect(parseCard(header + 'Hauptstraße ' + number, 92)?.residence).toBeUndefined()
    expect(parseCard(header + '14/895 Linzerstrel4 Bedienst.“', 92)?.residence).toBeUndefined()
  })

  it('reads occupations only beyond the street and house number in the same column pair', () => {
    for (const [row, address, profession] of [
      ['Berlin | Geborene: Bauer', 'Berlin'],
      ['Berlin, Bauer-Straße 5', 'Berlin, Bauer-Straße 5'],
      ['Berlin, Schlosser Straße 4', 'Berlin, Schlosser Straße 4'],
      ['Berlin, Maurer-Allee 4a', 'Berlin, Maurer-Allee 4a'],
      ['Buchbergsthal 8 Kaufmann', 'Buchbergsthal 8', 'Kaufmann'],
      ['Kaufmann-Platz 5', 'Kaufmann-Platz 5'],
      ['Hauptstraße 12 Geborene: Kaufmann', 'Hauptstraße 12'],
      ['Gartenweg 3 | Ortsgr. Maurer', 'Gartenweg 3'],
      ['Gartenweg 3 bei Kaufmann', 'Gartenweg 3'],
      ['Gartenweg 3 J. Bauer', 'Gartenweg 3'],
      ['Gartenweg 3 Dr. Bauer', 'Gartenweg 3'],
      ['Gartenweg 3 Bauer-Straße 5', 'Gartenweg 3'],
      ['Kaufmann-Platz 5. Prokurist GS', 'Kaufmann-Platz 5', 'Prokurist'],
      ['Bra. Wilhelnstr.57. Prokurist GS', 'Wilhelmstr. 57', 'Prokurist'],
    ] as const) {
      const text = 'Name: Becker Anna\nWohnung: ' + row + '\nNr.: 7654321'
      for (const result of [parseCard(text, 98, 'MFKL'), parseCardWithHtr(text, 98, { name: 'Becker Anna' }, 'MFKL')]) {
        expect(result?.residence).toBe(address)
        expect(result?.profession).toBe(profession)
      }
    }
  })

  it('cleans live-production residence bleed, recovers professions, repairs Fraktur cities, and rejects impossible dates & shifted names', () => {
    // Fraktur OCR admission months + residence cleaning + adjacent-column profession recovery.
    const alschweig = parseCard([
      'Name: Alschweig, Kurt',
      'Geb.-Datum: 7.2.05',
      'Nr.: 814954 Aufn.: 1.Sufi 1940',
      'Aufnahme beantragt am: 21.6.40',
      'Wohnung: C+»... Waschaustr.11 En. Betriebsleit',
      'Ortsgr.: Cottbus',
    ].join('\n'), 86, 'MFKL')
    expect(alschweig?.surname).toBe('Alschweig')
    expect(alschweig?.given_name).toBe('Kurt')
    expect(alschweig?.admission_date).toBe('1.Sufi 1940')
    expect(alschweig?.residence).toBe('Waschaustr. 11')
    expect(alschweig?.profession).toBe('Betriebsleiter')

    // Reject impossible calendar days (April 31) and post-1945 / pre-1919 party dates.
    const badDates = parseCard([
      'Name: Aschendorf Friedrich',
      'Nr.: 4942 Aufn.: 1.Ott.1949',
      'Aufnahme beantragt am: 20.12.58',
      'Wohnung: Wien 87. _ SS.Kaserne',
    ].join('\n'), 84, 'MFKL')
    expect(badDates?.admission_date).toBeUndefined()
    expect(badDates?.application_date).toBeUndefined()
    expect(badDates?.residence).toBe('Wien 87')

    const apr31 = parseCard('Name: Adlatnig Wen\nNr.: 8100339 Aufn.: 31.APR 1941\nWohnung: &- 4 ZZG EA x', 80, 'MFKL')
    expect(apr31?.admission_date).toBeUndefined()
    expect(apr31?.residence).toBeUndefined()

    // Repair Fraktur city typos, reject occupations/fragments in places, reject city/particle given names, and flip unambiguous GivenName Surname.
    const cities = parseCard([
      'Name: Allrich Berlin',
      'Nr.: 829046',
      'Geb.-Ort: Inngbruck',
      'Ortsgr.: Krischwitg',
      'Wohnung: He... Rogätzer Str. 39 a Mitg Fi a \'*r',
    ].join('\n'), 86, 'MFKL')
    expect(cities?.given_name).toBe('')
    expect(cities?.birth_place).toBe('Innsbruck')
    expect(cities?.local_group).toBe('Krischwitz')
    expect(cities?.residence).toBe('Rogätzer Str. 39 a')

    const occInPlace = parseCard([
      'Name: Schlosser Van',
      'Nr.: 8697711',
      'Geb.-Ort: Bauingen',
      'Ortsgr.: Bauer',
      'Wohnung: 2. Niemeyerstr.1 bu. Rt-Insp',
    ].join('\n'), 84, 'MFKL')
    expect(occInPlace?.given_name).toBe('')
    expect(occInPlace?.birth_place).toBeUndefined()
    expect(occInPlace?.local_group).toBeUndefined()
    expect(occInPlace?.residence).toBe('Niemeyerstr. 1')
    expect(occInPlace?.profession).toBe('Rt-Insp')

    const swapped = parseCard('Name: Egon Ach\nBeruf: Bautechniker\nNr.: 3613089\nWohnung: rent. SAalfenburg Brentanos tr. 17', 90, 'MFKL')
    expect(swapped?.surname).toBe('Ach')
    expect(swapped?.given_name).toBe('Egon')
    expect(swapped?.residence).toBe('Brentanostr. 17')

    const fragPlaces = parseCard('Name: Anderitann Georg\nNr.: 8638844\nGeb.-Ort: Sal Ic\nOrtsgr.: Brei fenstein', 82, 'MFKL')
    expect(fragPlaces?.birth_place).toBeUndefined()
    expect(fragPlaces?.local_group).toBeUndefined()

    // Reject stroke-hallucinated places, dotless-i noise, truncated 1919 party dates, Abgang/Ausl/Geborgne bleed, and non-professions.
    const moreNoise = parseCard([
      'Name: Adam Otto',
      'Beruf: Herta',
      'Nr.: 478123 Aufn.: 20.April 19',
      'Geb.-Ort: Gr. Honnonnnneannunnnsnunssnnennnnmnunuen',
      'Ortsgr.: Abgang zur',
      'Wohnung: Ausl',
    ].join('\n'), 82, 'MFKL')
    expect(moreNoise?.profession).toBeUndefined()
    expect(moreNoise?.admission_date).toBeUndefined()
    expect(moreNoise?.birth_place).toBeUndefined()
    expect(moreNoise?.local_group).toBeUndefined()
    expect(moreNoise?.residence).toBeUndefined()

    const profGarbage = parseCard('Name: Achatz Karl\nBeruf: CPru/\'tlarmln\nNr.: 4139558\nOrtsgr.: Ardeın\nWohnung: Geborgne Jan', 82, 'MFKL')
    expect(profGarbage?.profession).toBeUndefined()
    expect(profGarbage?.local_group).toBeUndefined()
    expect(profGarbage?.residence).toBeUndefined()
  })

  it('never fills gaps in a supplied membership reading with OCR or strips the uncertainty', () => {
    const text = 'Name: Becker Karl\nNr.: 6310369 Aufn.: 1.5.37'
    for (const membership of ['727068?', '?12345', '83?82?3', '1234 I', '123456l', '1.5.1937', '6/310/369', '10500001']) {
      for (const page of ['', text])
        expect(parseCardWithHtr(page, 95, { name: 'Becker Karl', membership })).toBeNull()
    }
    for (const membership of ['6 310 369', '6.310.369', '6310369'])
      expect(parseCardWithHtr('', 40, { name: 'Becker Karl', membership })?.membership_number).toBe('6310369')
    expect(parseCardWithHtr(text, 95, { name: 'Becker Karl' })?.membership_number).toBe('6310369')
  })

  it('rejects a partial number ending at a damaged interior digit', () => {
    for (const value of ['7 9 9 I 9 1 4', '73326 l 2', '9384L17', '923100 I.2', '7 9 9 I', '73326 L', '73326 i']) {
      const text = 'Name: Albrecht Paul\nMitgl.-Nr.: ' + value + ' Aufn.: 1. Mai 1940'
      expect(parseCard(text, 90, 'MFKL')).toBeNull()
      expect(parseCardWithHtr(text, 90, { name: 'Albrecht Paul' }, 'MFOK')).toBeNull()
    }
    expect(parseCard('Name: Albrecht Paul\nNr.: 923100 I. Aufn.: 1. Mai 1940', 90)?.membership_number).toBe('9231001')
    expect(parseCard('Name: Albrecht Paul\nNr.: 5412', 90)?.membership_number).toBe('5412')
  })

  it('never skips past a stamp to take a compact admission date as the number', () => {
    for (const birth of ['', 'Geb.-Datum: 2.3.08\n']) {
      const form = (line: string) => 'Name: Becker Anna\n' + birth + line + '\nAufnahme beantragt am: 4.5.38'
      for (const line of ['n:7854123 Aufn. 120638', 'a: 7854123 Aufn.: 120638']) {
        expect(parseCard(form(line), 90, 'MFKL')?.membership_number).toBe('7854123')
        expect(parseCardWithHtr(form(line), 90, { name: 'Becker Anna' }, 'MFKL')?.membership_number).toBe('7854123')
      }
      for (const line of ['n:7854123 atıfn 120638', 'n:785?123 Aufn. 120638', 'n:78 54123 Aufn 120638', 'n: Aufn. 120638', 'Aufnahme: 120638', 'n: 7854123 6354123']) {
        expect(parseCard(form(line), 90, 'MFKL')).toBeNull()
        expect(parseCardWithHtr(form(line), 90, { name: 'Becker Anna' }, 'MFKL')).toBeNull()
      }
    }
  })

  it('keeps values following date labels out of all unlabeled stamp patterns', () => {
    const name = 'Name: Becker Anna\n'
    for (const heading of ['Mitgl.-Nr.', 'Vor- und Zuname', 'Aufnahme beantragt am: 4.5.38']) {
      for (const label of ['Aufn.', 'Aufnahme:.', 'Eingetr.', 'Wiedereingetr.', 'Ausgetreten:', 'Geb.-Datum:']) {
        for (const gap of [' ', '\r\n  ']) {
          const text = name + label + gap + '120638\n' + heading
          expect(parseCard(text, 90, 'MFKL')).toBeNull()
          expect(parseCardWithHtr(text, 90, { name: 'Becker Anna' }, 'MFKL')).toBeNull()
        }
      }
      for (const prefix of ['', 'Geb.-Datum: 2.3.08\n', 'Aufn.\nNr.: ']) {
        const text = name + prefix + '120638\n' + heading
        expect(parseCard(text, 90, 'MFKL')?.membership_number).toBe('120638')
        expect(parseCardWithHtr(text, 90, { name: 'Becker Anna' }, 'MFKL')?.membership_number).toBe('120638')
      }
    }
    expect(parseCard(name + 'Geb.-Datum: 12345 Ort Kiel Mitgl.-Nr.', 90, 'MFOK')).toBeNull()
    expect(parseCardWithHtr(name + 'Aufn. 120638\nMitgl.-Nr.', 90, { membership: '7854123' })?.membership_number).toBe('7854123')
  })

  it('preserves form boundaries when a date resembles a second stamp', () => {
    const first = 'Name: Becker Anna\nGeb.-Datum: 120638 Ort Kiel Mitgl.-Nr.\nAufnahme beantragt am: 4.5.38'
    const second = 'Name: Winter Paul\nNr.: 7854123\nAufn.: 1.8.39'
    const parts = splitCards(first + '\n' + second)
    expect(parts).toHaveLength(2)
    expect(parseCard(parts[0]!, 90)).toBeNull()
    expect(parseCard(parts[1]!, 90)).toMatchObject({ surname: 'Winter', membership_number: '7854123' })
    expect(parseCard(first + '\n' + second, 90)).toMatchObject({ surname: 'Winter', membership_number: '7854123' })
  })

  it('does not join a name or application date to another card with the same digits', () => {
    const dated = 'Name: Becker Anna\nGeb.-Datum: 120638 Ort Kiel Mitgl.-Nr.\nAufnahme beantragt am: 4.5.38'
    const numbered = 'Name: Winter Paul\nNr.: 120638\nAufn.: 1.8.39'
    for (const frame of [dated + '\n' + numbered, numbered + '\n' + dated]) {
      for (const card of [parseCard(frame, 90), parseCardWithHtr(frame, 90, { membership: '120638' })]) {
        expect(card).toMatchObject({ surname: 'Winter', given_name: 'Paul', membership_number: '120638', admission_date: '1.8.39' })
        expect(card?.application_date).toBeUndefined()
        expect(card?.birth_place).toBeUndefined()
      }
    }
  })

  it('keeps damaged stamps out of both labeled and fallback number readings', () => {
    for (const value of ['8 390 3 N 3', '15476S6', '80786G65', '81393 (3', '159235%7%4', '925090)', '97352U', '99110?2', '7712\n341']) {
      const text = 'Name: Becker Anna\nGeb.-Datum: 4.5.07\nMitgl.-Nr.: ' + value + ' Aufn.: 1.5.37\nAufnahme beantragt am: 3.4.37'
      expect(parseCard(text, 92, 'MFKL')).toBeNull()
      expect(parseCardWithHtr(text, 92, { name: 'Becker Anna' }, 'MFOK')).toBeNull()
    }
    for (const value of ['998743', '(998743)', '998 743', '998743.']) {
      const text = 'Name: Becker Anna\nNr.: ' + value + ' Aufn.: 1.2.32'
      expect(parseCard(text, 92)?.membership_number).toBe('998743')
    }
    const repeated = 'Name: Becker Anna\nNr.: 82544S3 Aufn.: 1.5.37\nNr.: 8254453 Aufn.: 1.5.37'
    expect(parseCard(repeated, 92)?.membership_number).toBe('8254453')
    for (const value of ['925090?', '?925090', '550973.2(0', '80786G65']) {
      const text = 'Name: Becker Anna\nGeb.-Datum: 4.5.07\nNr.: ' + value + ' Aufn.: 1.5.37\nAufnahme beantragt am: 3.4.37\n5773652 aufn.'
      expect(parseCard(text, 92, 'MFKL')).toBeNull()
    }
    expect(parseCard('Name: Becker Anna\nNr.: 19909 Aufn.:\nNr.: 71761) 4. Aufn.:', 92)).toBeNull()
  })

  it('treats stray arcs and quotes before a new field as uncertain digits', () => {
    const heading = 'Name: Becker Anna\nGeb.-Datum: 4.5.07\n'
    for (const value of ['6 909 30 >) . Aufn:', '814954 “ Aufn.:', '814954 \'“ Aufn.:', '5410232 ( Aufn.:', '179960% Vor- und Zuname']) {
      expect(parseCard(heading + 'Mitglieds Nr. ' + value, 92, 'MFKL')).toBeNull()
    }
    expect(parseCard(heading + '845542 { 1. Okt. 1940 Mitgl.-Nr. Aufn.', 92, 'MFKL')).toBeNull()
    for (const suffix of [' - Aufn.:', ' | Aufn.:', ' (gestrichen)', ' Aufn.: 1. Mai 1937'])
      expect(parseCard(heading + 'Nr.: 7214573' + suffix, 92)?.membership_number).toBe('7214573')
  })

  it('does not turn either side of a broken number into a membership stamp', () => {
    for (const value of ['395289/7', '41 241-4 7', '946672 \\ 3', '7 / 4036692']) {
      const heading = 'Mitglieds Nr. ' + value + ' Zu- und Vorname.\nGeboren 7.9.01'
      expect(parseCardWithHtr(heading, 90, { name: 'Becker Anna' }, 'MFOK')).toBeNull()
      const typed = 'Name: Becker Anna\nGeb.-Datum: 7.9.01\nNr.: ' + value + ' Aufn.: 1.5.37\nAufnahme beantragt am: 4.5.36'
      expect(parseCard(typed, 90, 'MFKL')).toBeNull()
    }
    for (const suffix of [' / Aufn.: 1.5.37', ' - Aufn.: 1.5.37', '\nWohnung: Dorfstr. 12/1', '\n/ 62'])
      expect(parseCard('Name: Becker Anna\nNr.: 395289' + suffix, 90)?.membership_number).toBe('395289')
    expect(parseCard('Mitglieds Nr. 395289 - Vor- und Zuname Becker Anna', 90)?.membership_number).toBe('395289')
  })

  it('does not fall back to the number above a completed form when a later stamp breaks', () => {
    const older = 'Mitgieds Nr 3007776 ar. und Zmame\nGeboren 1.1.01\nAusgetreten\nWiedereingetr.\nWohnung Hamburg\n'
    const lower = 'Name: Becker Anna\nGeb.-Datum: 9.1.09\nMitgl.-Nr 77 109-5 Aufn.: 1.1.41\nAufnahme beantragt am: 2.3.40'
    expect(parseCard(older + lower, 90)).toBeNull()
    expect(splitCards(older + lower).map(text => parseCard(text, 90)).filter(Boolean)).toEqual([])
    const intact = lower.replace('77 109-5', '7710955')
    const readings = splitCards(older + intact).map(text => parseCard(text, 90)).filter(Boolean)
    expect(readings).toHaveLength(1)
    expect(readings[0]).toMatchObject({ surname: 'Becker', membership_number: '7710955' })
    expect(parseCard('Mitgl.-Nr.: 3007776\nName: Becker Anna', 90)?.membership_number).toBe('3007776')
  })

  it('requires a separator between a single M and a damaged number label', () => {
    expect(parseCard('Name: Albus August\nGeborene Dande\nmuu 4.40812 - Beuenhaus\nGeb.-Datum: ', 89)).toBeNull()
    for (const label of ['M.Nr.', 'M-Nr.', 'M Nr.', 'M.Ur.', 'MNr.', 'Mitgl.-Ur.'])
      expect(parseCard('Name: Albus August\n' + label + ' 8058101', 89)?.membership_number).toBe('8058101')
  })

  it('extracts membership numbers across dotted form placeholders and OCR punctuation variants', () => {
    expect(parseCardWithHtr('Nr.:... 2699129 Aufn.: 4. Aug. 1933', 67, { name: 'Abel Alice' }, 'MFKL')?.membership_number).toBe('2699129')
    expect(parseCardWithHtr('Mitgl.-Nr,; 19495 Aufn.: 1. Okt. 1940', 82, { name: 'Allram' }, 'MFKL')?.membership_number).toBe('19495')
    expect(parseCardWithHtr('Mitglieds N... 4080742. Geb.-Datum 2.10.09', 66, { name: 'Achatz' }, 'MFOK')?.membership_number).toBe('4080742')
    expect(parseCardWithHtr('Mitgl.-Nr.: (95958 Aufn.: 1.2.40', 74, { name: 'Achatz' }, 'MFKL')?.membership_number).toBe('95958')
    expect(parseCardWithHtr('Mitglieds Nr.: 4,5 17. 4 4 7 Eingetreten am 1.5.33', 61, { name: 'Ach' }, 'MFOK')?.membership_number).toBe('4517447')
  })

  it('repairs split German street suffixes, Fraktur street/place typos, and scrubs AH TV / Orisgr / Gaivandenburg noise', () => {
    const polished = parseCardWithHtr([
      'Name: Allram',
      'Beruf: AH TV',
      'Geb.-Ort: Dermstadt',
      'Wohnung: Klosterneub urgerstr.',
      'Ortsgr.: Cottbus Gaivandenburg',
      'Mitgl.-Nr.: 19495',
    ].join('\n'), 85, { name: 'Allram' }, 'MFKL')
    expect(polished?.profession).toBeUndefined()
    expect(polished?.birth_place).toBe('Darmstadt')
    expect(polished?.residence).toBe('Klosterneuburgerstr.')
    expect(polished?.local_group).toBe('Cottbus')

    const orisgr = parseCardWithHtr('Wohnung: Orisgr.\nMitgl.-Nr.: 8736', 85, { name: 'Allnoch' }, 'MFKL')
    expect(orisgr?.residence).toBeUndefined()

    // Pure-OCR bare given name (`Julius`) without a surname is refused.
    expect(parseCard('Name: Julius\nGeb.-Ort: Bremen\nNr.: 9390794', 78, 'MFKL')).toBeNull()
  })

  it('validates across both OCR passes, upgrades truncated membership numbers, and blocks blank-box form labels', () => {
    // Interleaved MFKL card inside an MFOK roll: Pass 1 mangled Nr. + Geb.-Ort, Pass 2 has clean values.
    const twoPass = [
      'Name: Albreoht Ausust | Wohnung: Wiedereingetr | Beruf: SES | Geb.-Ort: Horfmecn | Nr.: 923100',
      'Name: Albrecht August | Wohnung: Kundl, Bahnhofstr. 135 | Beruf: Tischler | Geb.-Ort: Welssenborn | Nr.: 923100 l. Aufn.: 1. Jan. 1940',
    ].join('\n')
    const parsed = parseCard(twoPass, 74, 'MFOK')
    expect(parsed).not.toBeNull()
    expect(parsed?.membership_number).toBe('9231001')
    expect(parsed?.surname).toBe('Albrecht')
    expect(parsed?.given_name).toBe('August')
    expect(parsed?.birth_place).toBe('Weissenborn')
    expect(parsed?.residence).toBe('Kundl, Bahnhofstr. 135')
    expect(parsed?.profession).toBe('Tischler')

    // Spaced 7-digit number (`4 2 7 6 21 1`) and pre-label MFOK number (`3646526 ... Mitglieds Nr.`).
    expect(parseCardWithHtr('Nr: 4 2 7 6 21 1 Aufn.: 1.5.33', 65, { name: 'Ach' }, 'MFOK')?.membership_number).toBe('4276211')
    expect(parseCardWithHtr('3646526 Achatz | Mitglieds Nr.............', 62, { name: 'Achatz' }, 'MFOK')?.membership_number).toBe('3646526')

    // Blank secondary `Wohnung:` boxes carrying status stamps or horizontal-rule loops are rejected.
    const blankBoxes = parseCardWithHtr([
      'Name: Adam Franz',
      'Wohnung: Wiedereingetr',
      'Wohnung: Wicderaufn',
      'Wohnung: Geftrihen weg',
      'Wohnung: Pursuponnssusunonssuunuunnuuneen',
      'Beruf: Ochorene',
      'Mitgl.-Nr.: 7158636',
    ].join('\n'), 80, { name: 'Adam Franz' }, 'MFKL')
    expect(blankBoxes?.residence).toBeUndefined()
    expect(blankBoxes?.profession).toBeUndefined()
  })
})

describe('splitCards', () => {
  it('keeps an immediately repeated empty name label with its typed line', () => {
    const heading = 'Namo: Allenberger Ursel\n'
    const number = '\nGeb.-Datum: 2.5.26\nNr 9736666'
    expect(parseCard(heading + 'Name:' + number, 90)).toMatchObject({ surname: 'Allenberger', given_name: 'Ursel', membership_number: '9736666' })
    expect(parseCard(heading + 'Name: Becker Anna' + number, 90)?.surname).toBe('Becker')
    expect(parseCard(heading + 'Geb.-Datum: 7.5.01\nName:' + number, 90)).toBeNull()
  })

  it('never borrows the typed name for an adjacent damaged cursive heading', () => {
    const older = [
      '! Mitglieds Nr3604154 Vor- und Zuname.\nGeboren 6.8.16\nEingetreten 1.4.35\nWohnung',
      'Vitglieds N 304442: Vor- und Zunrame\nGeboren 17.12.98\nEingetreten 1.3.37',
    ]
    for (const old of older) {
      for (const label of ['Name', 'Mame']) {
        const typed = label + ': Becker Anna\nGeb.-Datum: 1.2.04\nNr.: unleserlich\nAufnahme beantragt am: 4.5.39'
        for (const frame of [old + '\n' + typed, typed + '\n' + old]) {
          expect(parseCard(frame, 90, 'MFKL')).toBeNull()
          expect(splitCards(frame).map(part => parseCard(part, 90, 'MFKL')).filter(Boolean)).toEqual([])
        }
      }
    }
  })

  it('keeps a damaged old form separate from a typed application on the same frame', () => {
    const old = 'Mitglieds Nr 254796% Vor und Zuname.\nGeboren 27.10.11\nEingetreten 1. Mai 1933'
    const modern = 'Name: Alfons Adrian\nBeruf: Arbeiter\n6076242 az\nAufnahme beantragt am 16.4.38'
    for (const page of [old + '\n' + modern, modern + '\n' + old]) {
      const cards = splitCards(page)
      expect(cards).toHaveLength(2)
      const readings = cards.map(card => parseCard(card, 90, 'MFKL')).filter(Boolean)
      expect(readings).toHaveLength(1)
      expect(readings[0]).toMatchObject({ surname: 'Alfons', given_name: 'Adrian', membership_number: '6076242' })
      expect(readings[0]?.birth_date).toBeUndefined()
    }
  })

  it('separates consecutive stamps with distinct births even when both names match', () => {
    const first = 'Name: Hoffmann Karl | Geb.-Datum: 3.9.24 | Nr.: 9184762'
    const second = 'Name: Hoffmann Karl | Geb.-Datum: 23.10.24 | Nr.: 9184761'
    const dates = (text: string) => splitCards(text).map(section => parseCard(section, 90)?.birth_date)
    expect(dates(first + '\n' + second)).toEqual(['3.9.24', '23.10.24'])
    const old = 'Mitglieds Nr. 2173531 Vor- und Zuname Hoffmann Karl\nGeboren 5.6.99'
    const next = 'Mitglieds Nr. 2173532 Vor- und Zuname Hoffmann Karl\nGeboren 22.11.00'
    expect(dates(old + '\n' + next)).toEqual(['5.6.99', '22.11.00'])
    for (const date of ['03.09.1924', '3.9.23', '31.11.20', '']) {
      expect(splitCards(first + '\n' + second.replace('23.10.24', date))).toHaveLength(1)
    }
    expect(splitCards(first + '\n' + second.replace('9184761', '9184762'))).toHaveLength(1)
  })

  it('keeps a damaged old stamp heading separate from the later typed form', () => {
    const lower = 'Name: Albrecht Paul\nGeb.-Datum: 16.11.98\nWohnung: Lange Str. 35'
    for (const heading of ['titgliede Nr 280367I', 'Mitgl Nr 2803672']) {
      const upper = heading + ' Vor und Zuname\nGeboren 3.1.95\nWohnung: Gartenstr. 4'
      const frame = upper + '\n' + lower
      expect(parseCard(frame, 90, 'MFKL', 'A')).toBeNull()
      const located = parseCardWithHtr(frame, 90, { name: 'Albrecht Paul' }, 'MFOK')
      expect(located?.birth_date).toBe('3.1.95')
      expect(located?.residence).not.toBe('Lange Str. 35')
    }
  })

  it('keeps each name above its own number when the headings have dotted leaders', () => {
    const first = 'Name: .... Kalander Rudolf | Beruf: Lehrer | Geb.-Datum: 7.4.89 | Mitgl.-Nr.: 6310369 Aufn.: 1.5.38'
    const second = 'Name: .. Hoffmann Karl | Beruf: Maurer | Geb.-Datum: 8.5.02 | Mitgl.-Nr.: 4736581 Aufn.: 1.1.37'
    const cards = splitCards(first + '\n' + second)
    expect(cards.map(s => s.trim())).toEqual([first, second])
  })

  it('splits a frame carrying two cards', () => {
    const two = 'Mitglieds Nr. 1867173 Vor- und Zuname Gorsler Paul\nGeboren 25.9.96 Ort Roehrsheim\n'
      + 'Mitglieds Nr. 1914297 Vor- und Zuname Hoffmann Karl\nGeboren 23.9.03 Ort Chemnitz'

    const cards = splitCards(two)
    expect(cards.length).toBe(2)
    expect(parseCard(cards[0], 90)?.surname).toBe('Gorsler')
    expect(parseCard(cards[1], 90)?.surname).toBe('Hoffmann')
  })

  it('keeps a single MFKL card with both Name: and Mitgl.-Nr.: whole', () => {
    const single = 'Name: Abbrecher Anna\nWohnung: Kumrowitz\nGeb.-Datum: 6.5.88 Geb.-Ort: Kumrowitz\nMitgl.-Nr.: 6061532 Aufnahme beantragt am: 23.9.39'
    expect(splitCards(single)).toHaveLength(1)
  })

  it('keeps two merged OCR passes of the same card whole', () => {
    const mergedPasses = 'Name: Ahrendt\nNr.: 5232662 Geb.-Ort: Stettin\nName: Ahrendt\nMitgl.-Nr.: 5232662'
    expect(splitCards(mergedPasses)).toHaveLength(1)
  })

  it('keeps a single MFKL card whole when two merged OCR passes repeat Mitgl.-Nr. with digit-drop noise', () => {
    const mergedPasses = [
      'Name: Ackermann Antje | Wohnung: Westerende 8 | Ortsgr.: Leer Gau Weser-Ems Geb.-Datum: 4.9.01',
      'Mitgl.-Nr.: 90 0 1 6 18 Aufn.: 1. Okt. 1941 Aufnahme beantragt am: 9.9.41',
      'Mitgl.-Nr: 9JUO 1618 Aufn.: 1. Okt. 1941 Aufnahme beantragt am: 9.9.41',
    ].join('\n')
    expect(splitCards(mergedPasses)).toHaveLength(1)
    const parsed = parseCard(mergedPasses, 78, 'MFKL')
    expect(parsed?.surname).toBe('Ackermann')
    expect(parsed?.given_name).toBe('Antje')
    expect(parsed?.membership_number).toBe('9001618')
  })

  it('leaves a single card whole', () => {
    expect(splitCards('Name: Kalander Rudolf\nNr.: 6310369 Aufn.: 1.5.1938\nWohnung: Gratwein 7').length).toBe(1)
  })

  it('returns nothing for empty text', () => {
    expect(splitCards('')).toEqual([])
  })
})

describe('roll-letter consistency and German linguistic coherence', () => {
  it('flips reversed GivenName Surname cards when the second token matches the roll initial', () => {
    const raw = 'Name: Otto Albrecht\nNr.: 8364\nWohnung: Dorfstr. 12\nOrtsgr.: Cottbus'
    const parsed = parseCard(raw, 78, 'MFKL', 'A')
    expect(parsed).not.toBeNull()
    expect(parsed!.surname).toBe('Albrecht')
    expect(parsed!.given_name).toBe('Otto')
  })

  it('rejects non-roll pure-OCR garbage while keeping human-confirmed HTR names', () => {
    const raw = 'Name: Buburchl\nNr.: 8275516\nAufn.: 4.4.40\nBeruf: Landwirt'
    expect(parseCard(raw, 78, 'MFKL', 'A')).toBeNull()
    const withHtr = parseCardWithHtr(raw, 78, { name: 'Albrecht Karl' }, 'MFKL', 'A')
    expect(withHtr?.surname).toBe('Albrecht')
    expect(withHtr?.given_name).toBe('Karl')
  })

  it('repairs Fraktur typos and rejects non-German OCR gibberish in profession, residence, and places', () => {
    const raw = [
      'Name: Ackerzann Kichsel',
      'Beruf: Buchbinder Würzburg',
      'Geb.-Datum: 19.2.25 Geb.-Ort: Reitzengesohwende',
      'Nr.: 9090983 Aufn.: 1.4.42',
      'Wohnung: Könlgsstr. 2 Schuldiener',
      'Ortsgr.: Scharlibbe Derehlidte',
    ].join('\n')
    const parsed = parseCard(raw, 80, 'MFKL', 'A')
    expect(parsed).not.toBeNull()
    expect(parsed!.surname).toBe('Ackermann')
    expect(parsed!.given_name).toBe('Michael')
    expect(parsed!.profession).toBe('Buchbinder')
    expect(parsed!.birth_place).toBe('Reitzengeschwende')
    expect(parsed!.residence).toBe('Königsstr. 2')
    expect(parsed!.local_group).toBe('Scharlibbe')

    const noisy = [
      'Name: Adam Franz',
      'Beruf: Rtl',
      'Geb.-Datum: 1.5.05 Geb.-Ort: Ebay',
      'Nr.: 1234567 Aufn.: 1.5.37',
      'Wohnung: Remerküngen',
      'Ortsgr.: Geburtszeit',
    ].join('\n')
    const parsedNoisy = parseCard(noisy, 80, 'MFKL', 'A')
    expect(parsedNoisy).not.toBeNull()
    expect(parsedNoisy!.profession).toBeUndefined()
    expect(parsedNoisy!.birth_place).toBeUndefined()
    expect(parsedNoisy!.residence).toBeUndefined()
    expect(parsedNoisy!.local_group).toBeUndefined()
  })

  it('recovers MFKL stamped membership numbers positioned between Geb.-Datum and Aufnahme beantragt', () => {
    const raw = [
      'Name: Alscher Herma',
      'Geb.-Datum: 13.7.96 Geb.-Ort: D.L.',
      'g 6703343 Bir',
      'Aufnahme beantragt am: 12.1.39',
      'Ortsgr.: Lodenitz',
    ].join('\n')
    const parsed = parseCard(raw, 76, 'MFKL', 'A')
    expect(parsed).not.toBeNull()
    expect(parsed!.surname).toBe('Alscher')
    expect(parsed!.given_name).toBe('Herma')
    expect(parsed!.membership_number).toBe('6703343')
  })

  it('does not read an occupation from a status label or a blank line', () => {
    const header = 'Name: Bauer Inge\nNr.: 7654321\n'
    for (const row of [
      'Familienstand: Geschieden', 'Personenstand: Freiherr', 'Mitgliedsstand: Aktiv',
      'Vorstand: Bauer', 'Standort: Dresden', 'Berufsstand: Handel', 'Berufsschule Berlin',
      'Beruf:\nBauer', 'Stand:\r\nBerlin', 'Stand: Geschieden',
    ]) {
      const text = header + row
      expect(parseCard(text, 95, 'MFKL')!.profession).toBeUndefined()
      expect(parseCardWithHtr(text, 95, { name: 'Bauer Inge' }, 'MFOK')!.profession).toBeUndefined()
    }
    for (const row of ['Stand: Lehrer', 'Beruf Lehrer', 'Beruf:\tLehrer', 'Familienstand: Geschieden | Stand: Lehrer'])
      expect(parseCard(header + row, 95)!.profession).toBe('Lehrer')
  })

  it('distinguishes Betrieb and Betreuung occupations from damaged Gestrichen labels', () => {
    const card = (job: string) => 'Name: Becker Anna\nBeruf: ' + job + '\nNr.: 7654321'
    for (const job of ['Betriebsleiter', 'Betriebsschlosser', 'Betriebswirt', 'Betreuerin']) {
      expect(parseCard(card(job + ' Gestrichen'), 98, 'MFKL')?.profession).toBe(job)
      expect(parseCardWithHtr(card(''), 98, { profession: job }, 'MFKL')?.profession).toBe(job)
    }
    for (const noise of ['Bestrichen', 'Geftrihen', 'Gestrichen'])
      expect(parseCard(card(noise), 98, 'MFKL')?.profession).toBeUndefined()
  })

  it('keeps surnames and birth details out of the occupation field', () => {
    const line = (row: string) => 'Name: Becker Anna\n' + row + '\nNr.: 7654321'
    for (const row of [
      'Geborene: Bauer', 'Beruf: Geborene: Maurer', 'Geborens: Kaufmann',
      'Geborene: Schlosser-Bauer', 'Geboren: Arbeiter', 'Geborene: Klein | Ortsgr.: Arbeiter',
      'Geborene:\nArbeiter', 'Geborene: Klein, Arbeiter',
    ]) {
      const result = parseCard(line(row), 98, 'MFKL')
      expect(result?.membership_number).toBe('7654321')
      expect(result?.profession).toBeUndefined()
      expect(parseCardWithHtr(line(row), 98, { name: 'Becker Anna' }, 'MFKL')?.profession).toBeUndefined()
    }
    const maiden = line('Geborene: Arbeiter')
    expect(parseCardWithHtr(maiden, 98, { geborene: 'Arbeiter' }, 'MFKL')?.profession).toBeUndefined()
    expect(parseCardWithHtr(maiden, 98, { profession: 'Bauer', geborene: 'Arbeiter' }, 'MFKL')?.profession).toBe('Bauer')
    expect(parseCard(line('Beruf: Maurer Geborene: Bauer'), 98, 'MFKL')?.profession).toBe('Maurer')
  })

  it('parses full-page zig-ocr 0.8.10 MFKL cards with MitgtNr.z, Wohnune, and pre-label names', () => {
    const p981 = [
      'Name: Albrecht Rudolf',
      'Geborenes Pol.-Beamter',
      'Oeb-Datumi 30+3412',
      'MitgtNr.z 6430945',
      'Aufnahme beantagt am: 20.5.39',
      'wWohnune: Z+ Peter Rosegger Park 29',
    ].join('\n')
    const r1 = parseCard(p981, 74, 'MFKL', 'A')
    expect(r1).not.toBeNull()
    expect(r1!.surname).toBe('Albrecht')
    expect(r1!.given_name).toBe('Rudolf')
    expect(r1!.membership_number).toBe('6430945')
    expect(r1!.profession).toBe('Pol.-Beamter')
    expect(r1!.residence).toBe('Peter Rosegger Park 29')

    const p918 = [
      'Name: ......AScher Reinhold',
      'Geborens: Arbeiter',
      'Geb.-Ort: Rautenberg',
      'Mitgt-ne.685689',
      'Aufnahme beantragt am: 4.2.39',
    ].join('\n')
    const r3 = parseCard(p918, 80, 'MFKL', 'A')
    expect(r3).not.toBeNull()
    expect(r3!.surname).toBe('Ascher')
    expect(r3!.given_name).toBe('Reinhold')
    expect(r3!.membership_number).toBe('685689')
    expect(r3!.profession).toBe('Arbeiter')
    expect(r3!.birth_place).toBe('Rautenberg')
    expect(r3!.parse_confidence).toBeGreaterThanOrEqual(70)

    const p1000 = [
      'Y Albrecht',
      'Namer DTDTCTTTTDTT',
      '8 GebeDat: -- Geb-Ort: £',
      '9148158',
      'N Y7777 Aufna',
      'Aufnahme beaniragt am:727',
      'Wiederaufn, beantragt am: . genehm.',
    ].join('\n')
    const r2 = parseCard(p1000, 77, 'MFKL', 'A')
    expect(r2).not.toBeNull()
    expect(r2!.surname).toBe('Albrecht')
    expect(r2!.membership_number).toBe('9148158')
  })

  it('checks the same card and the raw surname before accepting a confident name', () => {
    const text = 'Albrecht Fritz'
    const base = {
      text, original: text, rawText: text, confidence: 99, promoteFloor: 95, rollInitial: 'A',
      pageNumber: 5, position: 1, fieldOcr: 'Name: Albrecht Fritz',
      anchors: [{ page: 4, surname: 'Albrecht' }, { page: 6, surname: 'Albrecht' }],
    }
    expect(canConfirmName(base)).toBe(true)
    expect(canConfirmName({ ...base, position: 2 })).toBe(true)
    expect(canConfirmName({ ...base, position: null })).toBe(false)
    expect(canConfirmName({ ...base, fieldOcr: null })).toBe(false)
    expect(canConfirmName({ ...base, fieldOcr: 'Albrecht, Fritz' })).toBe(false)
    expect(canConfirmName({ ...base, fieldOcr: 'Albrecht Franz' })).toBe(false)
    expect(canConfirmName({ ...base, anchors: [] })).toBe(false)
    expect(canConfirmName({ ...base, rawText: 'Albrecht Franz' })).toBe(false)
    expect(canConfirmName({ ...base, rawText: 'Altrecht Fritz' })).toBe(true)
    expect(canConfirmName({ ...base, fieldOcr: 'Altrecht Fritz' })).toBe(true)
    expect(canConfirmName({ ...base, rawText: 'Altrecht Fritz', fieldOcr: 'Altrecht Fritz' })).toBe(false)
    expect(canConfirmName({ ...base, rawText: 'Altrecht Fritz', fieldOcr: 'Albreclt Fritz' })).toBe(false)
  })

  it('requires the literal reading to pass without dropping tokens or repairing names', () => {
    const config = { confidence: 99, field: 'name', promoteFloor: 94 }
    for (const text of ['Albrecht t Fritz', 'Adler JeHann', 'Asselmeler Heinrich', 'Albrecht Hanns', 'Albrecht Rudi'])
      expect(canAutoPromoteZigOcr({ ...config, text })).toBe(false)
    expect(canAutoPromoteZigOcr({ ...config, text: 'Albrecht, Fritz' })).toBe(true)
    expect(canAutoPromoteZigOcr({ ...config, text: 'Albrecht Fritz', confidence: Number.NaN })).toBe(false)
    for (const rawText of ['Eintritt: Adler Otto', 'Wohnung Adler Otto', 'Ausgetreten Adler Otto', 'Geb.-Datum: Adler Otto'])
      expect(canAutoPromoteZigOcr({ ...config, text: 'Adler Otto', rawText })).toBe(false)
  })

  it('holds decoder changes to known surnames and given names for review', () => {
    const knownSurnames = new Set(['Aldag', 'Albrecht', 'Ahlbrecht'])
    const accepts = (text: string, rawText: string) => canAutoPromoteZigOcr({
      text, rawText, confidence: 99, field: 'name', promoteFloor: 90, knownSurnames,
    })
    expect(accepts('Aläag Hertha', 'Aldag Hertha')).toBe(false)
    expect(accepts('Albrecht, Fritz', 'Vor- und Zuname: AHLBRECHT, Fritz')).toBe(false)
    expect(accepts('Albrecht', 'AHLBRECHT')).toBe(false)
    expect(accepts('Albrecht Peter Josef', 'Albrecht Peter Joseph')).toBe(false)
    expect(accepts('Albrecht, Fritz', 'Zuname: ALBRECHT, Franz')).toBe(false)
    expect(accepts('Albrecht, Fritz', 'Zuname: ALBRECHT,  FRITZ')).toBe(true)
    expect(accepts('Albrecht, Fritz', 'Zu- und Vorname: ALBRECHT, Fritz')).toBe(true)
    expect(accepts('Albrecht, Fritz', 'Zu- und Vorname: ALBRECHT, Franz')).toBe(false)
    expect(accepts('Albrecht, Fritz', 'Vorname: ALBRECHT, Fritz')).toBe(false)
    expect(accepts('Albrecht Peter Josef', 'Albrecht Peter Josef')).toBe(true)
    expect(accepts('Albrecht Fritz', 'Albreclt Fritz')).toBe(true)
    expect(accepts('Albrecht Fritz', 'Alxxecht Fritz')).toBe(false)
    expect(accepts('Albrecht Fritz', 'Olbrecht Fritz')).toBe(false)
    expect(accepts('Frans Otto', 'Franz Otto')).toBe(false)
  })

  it('leaves altered punctuation and missing marks for visual review', () => {
    const anchors = [{ page: 4, surname: 'Albrecht' }, { page: 6, surname: 'Albrecht' }]
    const config = { confidence: 99, field: 'name', promoteFloor: 94 }
    const accepted = (text: string, rawText: string) => canAutoPromoteZigOcr({ ...config, text, rawText })
    const supported = (text: string, field: string) => hasNameSupport(text, text, field, 5, anchors)
    for (const evidence of ['Albrecht Helmut+', 'Albrecht + Helmut', 'Albrecht Helmut.,.', 'Albrecht Helmut,',
      'Albrecht, Helmut', 'Albrecht Helmut.', 'Albrecht Helmut J.', 'Albrecht Helmut†']) {
      expect(accepted('Albrecht Helmut', evidence)).toBe(false)
      expect(supported('Albrecht Helmut', evidence)).toBe(false)
    }
    for (const check of [accepted, supported]) {
      expect(check('Albrecht, Helmut', 'Albrecht,Helmut')).toBe(false)
      expect(check('Albrecht, Helmut', 'Albrecht Helmut')).toBe(false)
      expect(check('Albrecht, Helmut', 'Zuname: ALBRECHT,  Helmut')).toBe(true)
      expect(check('Albrecht Helmut', 'Name, Albrecht   Helmut')).toBe(true)
      expect(check('Albrecht Helmut', 'Vor- und Zuname: ALBRECHT Helmut')).toBe(true)
      expect(check('Albrecht Helmut', 'Name: Zuname: ALBRECHT Helmut')).toBe(false)
    }
  })

  it('enforces all 5 German linguistic & roll-initial gates in canAutoPromoteZigOcr', () => {
    const known = new Set(['Adomeit', 'Ackermann', 'Albrecht'])
    expect(canAutoPromoteZigOcr({ text: 'Adomeit Helmut', confidence: 94, field: 'name', promoteFloor: 92, rollInitial: 'A', knownSurnames: known })).toBe(true)
    expect(canAutoPromoteZigOcr({ text: 'Adorff Peter Josef', confidence: 93, field: 'name', promoteFloor: 92, rollInitial: 'A', knownSurnames: known })).toBe(true)
    expect(canAutoPromoteZigOcr({ text: 'Adomeit Adrt', confidence: 98, field: 'name', promoteFloor: 92, rollInitial: 'A', knownSurnames: known })).toBe(false)
    expect(canAutoPromoteZigOcr({ text: 'Ahlvers Han', confidence: 98, field: 'name', promoteFloor: 92, rollInitial: 'A', knownSurnames: known })).toBe(false)
    expect(canAutoPromoteZigOcr({ text: 'Müller Hans', confidence: 99, field: 'name', promoteFloor: 92, rollInitial: 'A', knownSurnames: known })).toBe(false)
    expect(canAutoPromoteZigOcr({ text: 'Adomeit', confidence: 100, field: 'name', promoteFloor: 92, rollInitial: 'A', knownSurnames: known })).toBe(false)
    expect(canAutoPromoteZigOcr({ text: 'Adomeit', confidence: 93, field: 'name', promoteFloor: 92, rollInitial: 'A', knownSurnames: known })).toBe(false)
    expect(canAutoPromoteZigOcr({ text: 'Aome', confidence: 98, field: 'name', promoteFloor: 92, rollInitial: 'A', knownSurnames: known })).toBe(false)
    // Bad crop rawText containing non-Name form labels (`Geb.-Ort:`) -> BLOCK
    expect(canAutoPromoteZigOcr({ text: 'Adler Otto', rawText: 'Geb.-Ort: Monatsmeldg. Gau:', confidence: 98, field: 'name', promoteFloor: 92, rollInitial: 'A', knownSurnames: known })).toBe(false)
    // Married surname fields are never auto-promoted (avoid bleed from adjacent Name/Beruf rows)
    expect(canAutoPromoteZigOcr({ text: 'Müller', confidence: 96, field: 'geborene', promoteFloor: 92, rollInitial: 'A', knownSurnames: known })).toBe(false)
  })
})

describe('parseTesseractTsv', () => {
  const header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext'

  it('averages word confidence and skips layout rows', () => {
    const tsv = [
      header,
      '5\t1\t1\t1\t1\t1\t0\t0\t10\t10\t90\tWagner',
      '5\t1\t1\t1\t1\t2\t0\t0\t10\t10\t80\tMargarete',
      // conf -1 marks a layout row with no word; averaging it in would drag
      // every page score toward nothing.
      '4\t1\t1\t1\t1\t0\t0\t0\t10\t10\t-1\t',
    ].join('\n')

    expect(parseTesseractTsv(tsv)).toEqual({ text: 'Wagner Margarete', confidence: 85 })
  })

  it('reports nothing for a page with no words', () => {
    expect(parseTesseractTsv(header)).toEqual({ text: '', confidence: 0 })
  })
})

describe('hardened German coherence & membership guards', () => {
  it('blocks status stamps, occupation bleed, impossible diphthongs, and surname-as-residence', () => {
    const noisy = [
      'Name: Adrian Elise',
      'Wohnung: Gestreiehen weg',
      'Ortsgr.: Gejterben',
      'Beruf: Buden',
      'Nr.: 915643',
    ].join('\n')
    const p1 = parseCard(noisy, 88, 'MFKL', 'A')
    expect(p1).not.toBeNull()
    expect(p1!.residence).toBeUndefined()
    expect(p1!.local_group).toBeUndefined()
    expect(p1!.profession).toBeUndefined()

    const sameSurnameRes = parseCard('Name: Adrian Elise\nWohnung: Adrian\nOrtsgr.: Fa Zinberg\nNr.: 915643', 88, 'MFKL', 'A')
    expect(sameSurnameRes!.residence).toBeUndefined()
    expect(sameSurnameRes!.local_group).toBeUndefined()

    const badStreet = parseCard('Name: Albrecht Georg\nWohnung: Aütkardterstr. 7\nNr.: 1263999', 88, 'MFKL', 'A')
    expect(badStreet!.residence).toBeUndefined()

    const ausgetreten = parseCard('Name: Aigner Alfons\nWohnung: Ausgeireten am\nNr.: 50172', 88, 'MFKL', 'A')
    expect(ausgetreten!.residence).toBeUndefined()

    const reisender = parseCard('Name: Albers Adolf\nWohnung: Reisender\nNr.: 5923514', 88, 'MFKL', 'A')
    expect(reisender!.residence).toBeUndefined()

    const konstr = parseCard('Name: Amon Karl\nWohnung: Konstr.\nNr.: 5496534', 88, 'MFKL', 'A')
    expect(konstr!.residence).toBeUndefined()

    const badGiven = parseCard('Name: Adlberger Tledu\nNr.: 83657', 88, 'MFKL', 'A')
    expect(badGiven!.given_name).toBe('')
  })

  it('rejects dot-dates, bare years, and 4-digit truncated membership numbers on 1933+ admissions', () => {
    expect(parseCard('Name: Alex Reinhold\nMitgl.-Nr. Lt. RL. v 254.40\nWohnung: Bornerstr. 41', 88, 'MFKL', 'A')).toBeNull()
    expect(parseCard('Name: Albrecht Friedrich\nMitgl.-Nr.: 1941\nGeb.-Datum: 5.3.04', 88, 'MFKL', 'A')).toBeNull()
    expect(parseCard('Name: Albert Willi\nMitgl.-Nr.: 1764\nAufn.: 1.5.1933', 88, 'MFKL', 'A')).toBeNull()
    // Pre-1933 low membership numbers (1925-1932) remain valid!
    const oldParty = parseCard('Name: Albert Willi\nMitgl.-Nr.: 5412\nAufn.: 1.5.1926', 88, 'MFKL', 'A')
    expect(oldParty).not.toBeNull()
    expect(oldParty!.membership_number).toBe('5412')
  })

  it('prefers the OCR pass that recovered a complete verified German given name', () => {
    const twoPass = [
      'Name: Alexander Günt',
      'Nr.: 9116992',
      'Name: Alexander Günther',
      'Aufn.: 1.9.1942',
    ].join('\n')
    const parsed = parseCard(twoPass, 85, 'MFKL', 'A')
    expect(parsed).not.toBeNull()
    expect(parsed!.given_name).toBe('Günther')
  })
})

describe('givenNameRetryCandidate', () => {
  const sample = { field: 'name', card_position: 2, field_ocr: null }
  const roll = new Map([['Albrecht', 3]])

  it('proposes only a unique close spelling with the original initial for a second reading', () => {
    expect(givenNameRetryCandidate('Albrecht Erch', sample, roll)).toBe('Albrecht Erich')
    expect(givenNameRetryCandidate('Albrecht Hernrich', sample, roll)).toBe('Albrecht Heinrich')
    for (const given of ['Erich', 'Helmar', 'Frich', 'Hans Georg', 'Ernst,', 'Hans-', 'Hns', 'Herrmann'])
      expect(givenNameRetryCandidate(`Albrecht ${given}`, sample, roll)).toBeNull()
  })

  it('protects the printed reading and requires a positioned name on the same roll', () => {
    for (const row of [
      { ...sample, field_ocr: 'Albrecht, ERCH' },
      { ...sample, field_ocr: 'Name: Albrecht Erwin' },
      { ...sample, field: 'geborene' },
      { ...sample, card_position: null },
    ])
      expect(givenNameRetryCandidate('Albrecht Erch', row, roll)).toBeNull()
    expect(givenNameRetryCandidate('Albrecht Erch', sample, new Map())).toBeNull()
    expect(givenNameRetryCandidate('Allrich Erch', sample, roll)).toBeNull()
  })

  it('only vetoes a retry when the surrounding given initials agree against it', () => {
    const propose = (...pages: [number, string][]) => givenNameRetryCandidate('Albrecht Erch', sample, roll,
      { pageNumber: 42, rollPages: new Map(pages) })
    expect(propose([41, 'Name: Albrecht, Kurt'], [44, 'Albrecht Kurt'])).toBeNull()
    expect(propose([41, 'Albrecht Karl'], [44, 'Albrecht Kurt'])).toBeNull()
    expect(propose([41, 'Albrecht Ernst'], [44, 'Albrecht Ernst'])).toBe('Albrecht Erich')
    expect(propose([41, 'Albrecht Kurt'], [42, 'Albrecht Kurt'])).toBe('Albrecht Erich')
    expect(propose([40, 'Albrecht Kurt'], [41, 'Albrecht Ernst'], [44, 'Albrecht Kurt'])).toBe('Albrecht Erich')
    expect(propose([20, 'Albrecht Kurt'], [44, 'Albrecht Kurt'])).toBe('Albrecht Erich')
    expect(propose([41, 'Ahlbrecht Kurt'], [44, 'Albrecht Kurt'])).toBe('Albrecht Erich')
    expect(propose([41, 'Albrecht Erich'], [44, 'Albrecht Erich'])).toBe('Albrecht Erich')
  })
})

describe('reconcileNameGuess', () => {
  const sample = { field: 'name', card_position: 2, field_ocr: 'Name: Albrecht, walter' }

  it('restores a final abbreviated particle only with matching strip and field evidence', () => {
    const guess = (rawText: string, field: string, card = 1) => reconcileNameGuess('Alkier Arthur',
      { ...sample, card_position: card, field_ocr: field }, { rawText, confirmedSurnames: new Set() })
    expect(guess('Ame Alkier Arthur V', 'Alkter Arthur v.')).toBe('Alkier Arthur v.')
    for (const raw of ['Alkier Arthur', 'Alkier Arthur W', 'Alkier Anton v.', 'Alkien Arthur V', 'Alkier Arthur v. Hans'])
      expect(guess(raw, 'Alkier Arthur v.')).toBe('Alkier Arthur')
    for (const field of ['Alkier Arthur', 'Alkier Arthur V', 'Alkier Arthur V.', 'Alkier Arthur v. E.', 'Alkier Artur v.', 'Albers Arthur v.'])
      expect(guess('Alkier Arthur V', field)).toBe('Alkier Arthur')
    expect(guess('Alkier Arthur V', 'Alkier Arthur v.', 0)).toBe('Alkier Arthur')
  })

  it('accepts a printed title only in the same position with the same names', () => {
    const read = (field: string) => reconcileNameGuess('Allendörfer Artur Dre', { ...sample, field_ocr: field })
    expect(read('Allendörfer Artur Dr.')).toBe('Allendörfer Artur Dr.')
    expect(reconcileNameGuess('Arendt Dre Karl', { ...sample, field_ocr: 'Arendt Dr. Karl' })).toBe('Arendt Dr. Karl')
    expect(reconcileNameGuess('Dre Dre Karl', { ...sample, field_ocr: 'Dre Dr. Karl' })).toBe('Dre Dr. Karl')
    for (const field of ['Allendörfer Dr. Artur', 'Allendörfer Artur Dre', 'Allendörfer Artur Dr. med.', 'Allendörfer Arthur Dr.', 'Walter Artur Dr.'])
      expect(read(field)).toBe('Allendörfer Artur Dre')
  })

  it('uses a visible hyphen only when both given names agree in order', () => {
    const read = (field: string) => reconcileNameGuess('Aletter Karl Ernst', { ...sample, field_ocr: field },
      { rawText: 'Aletter HarlFrnst', confirmedSurnames: new Set() })
    expect(read('Name* 24.10.24 letter Sannnemm Karl-Ernst')).toBe('Aletter Karl-Ernst')
    for (const field of ['Aletter Karl Ernst', 'Aletter Ernst-Karl', 'Aletter Karl-Ernst Ludwig', 'Aletter Carl-Ernst', 'Arendt Karl-Ernst', 'Aletter Hans Karl-Ernst'])
      expect(read(field)).toBe('Aletter Karl Ernst')
  })

  it('restores a dropped given name only when both complete lines support it', () => {
    const guess = (rawText: string, fieldOcr: string | null) => reconcileNameGuess('Albrecht',
      { ...sample, field_ocr: fieldOcr }, { rawText, confirmedSurnames: new Set() })
    expect(guess('Albrecht Huns', 'AlbrecHt Hans')).toBe('Albrecht Hans')
    expect(guess('Albrecht Harry', '. Albrecht Harıy')).toBe('Albrecht Harry')
    expect(guess('Albrecht Hans', 'Albrecht Hans')).toBe('Albrecht Hans')
    for (const field of [null, 'Ahlbrecht Hans', 'Hans', 'Albrecht Hans Otto', 'Albrecht Karl', 'Albrecht Hann'])
      expect(guess('Albrecht Huns', field)).toBe('Albrecht')
    expect(guess('Albrecht Heinz', 'Albrecht Heini')).toBe('Albrecht')
    expect(guess('Albrecht Hans Otto', 'Albrecht Hans')).toBe('Albrecht')
    expect(guess('Ahlbrecht Hans', 'Albrecht Hans')).toBe('Albrecht')
  })

  it('keeps an attested extra letter lost by the decoder when the given name agrees', () => {
    const row = { ...sample, field_ocr: null }
    const context = {
      rawText: 'Ahlbrecht Gerhard',
      rollCounts: new Map([['Albrecht', 361], ['Ahlbrecht', 2]]),
      confirmedSurnames: new Set<string>(),
    }
    const reading = 'Albrecht Gerhard'
    expect(reconcileNameGuess(reading, row, context)).toBe('Ahlbrecht Gerhard')
    for (const rawText of ['Ahlbrecht Gertrud', 'AAlbrecht Gerhard', 'Dr. Ahlbrecht Gerhard', 'Ahlbrecht Gerhard Emil'])
      expect(reconcileNameGuess(reading, row, { ...context, rawText })).toBe(reading)
    const single = new Map(context.rollCounts).set('Ahlbrecht', 1)
    expect(reconcileNameGuess(reading, row, { ...context, rollCounts: single })).toBe(reading)
    expect(reconcileNameGuess(reading, { ...row, field_ocr: 'Albrecht Gerhard' }, context)).toBe(reading)
    expect(reconcileNameGuess(reading, { ...row, card_position: null }, context)).toBe(reading)
  })

  it('checks the raw strip before treating a lexicon expansion as a name', () => {
    const row = { ...sample, field_ocr: null }
    const context = { rawText: 'Ame Albrecht Erich', rollCounts: new Map([['Albrecht', 15]]), confirmedSurnames: new Set(['Albrecht']) }
    const reading = 'Anne Albrecht Erich'
    expect(reconcileNameGuess(reading, row, context)).toBe('Albrecht Erich')
    expect(reconcileNameGuess('Janna Albrecht Erich', row, { ...context, rawText: 'Jame: Albrecht Erich' })).toBe('Albrecht Erich')
    for (const rawText of [reading, 'Dr. Albrecht Erich', 'Ame Ahlbrecht Erich', 'Ame Albrecht Erich Otto', 'Ame Albrecht Ernst'])
      expect(reconcileNameGuess(reading, row, { ...context, rawText })).toBe(reading)
    for (const prefix of ['Anne', 'Ame']) {
      expect(reconcileNameGuess(reading, row, { ...context, confirmedSurnames: new Set([prefix]) })).toBe(reading)
      const local = new Map(context.rollCounts).set(prefix, 1)
      expect(reconcileNameGuess(reading, row, { ...context, rollCounts: local })).toBe(reading)
    }
    expect(reconcileNameGuess(reading, row, { ...context, rollCounts: new Map() })).toBe(reading)
    expect(reconcileNameGuess(reading, { ...row, card_position: null }, context)).toBe(reading)
    expect(reconcileNameGuess(reading, { ...row, field: 'geborene' }, context)).toBe(reading)
    expect(reconcileNameGuess(reading, { ...row, field_ocr: reading }, context)).toBe(reading)
  })

  it('uses a nearby given name actually read on the same line', () => {
    expect(reconcileNameGuess('Albrecht Halter', sample)).toBe('Albrecht Walter')
    expect(reconcileNameGuess('Albrecht Hilhelm', { ...sample, field_ocr: 'Albrecht 7 wilhelm. —' })).toBe('Albrecht Wilhelm')
    expect(reconcileNameGuess('Ime Albrecht Walter', sample)).toBe('Albrecht Walter')
    expect(reconcileNameGuess('Albrecht Rishard', { ...sample, field_ocr: 'Stame- Aldrocht Richard' })).toBe('Albrecht Richard')
  })

  it('preserves other names and requires unambiguous position-specific evidence', () => {
    for (const reading of ['Albrecht Walther', 'Albrecht Peter', 'Albrecht Hans Halter', 'von Albrecht Halter', 'Prinz Halter'])
      expect(reconcileNameGuess(reading, sample)).toBe(reading)
    for (const row of [{ ...sample, field: 'geborene' }, { ...sample, card_position: null },
      { ...sample, field_ocr: 'Albrecht Walter Otto' }, { ...sample, field_ocr: 'Walter' }, { ...sample, field_ocr: null }])
      expect(reconcileNameGuess('Albrecht Halter', row)).toBe('Albrecht Halter')
  })
})

describe('snapPerRollSurnameTypo', () => {
  it('protects a spelling repeated on nearby pages even when the Name headings were damaged', () => {
    const input = {
      reading: 'Alkier Arthur',
      pageNumber: 2296,
      rollAnchors: [],
      rollCounts: new Map<string, number>(),
      samePageSurnames: new Set(['Alkter']),
      pageText: 'Alkter Arthur v.',
    }
    const read = (pages: [number, string][]) => snapPerRollSurnameTypo({ ...input, rollPages: new Map(pages) })
    expect(read([[2299, 'wam Alkier Karl'], [2302, 'Alkier. Tassilo']])).toBe('Alkier Arthur')
    expect(read([[2299, 'Alkier Alkier'], [2296, 'Alkier']])).toBe('Alkter Arthur')
    expect(read([[2299, 'Alkier'], [2302, 'Valkier Alkiermann Alkier-Schulz'], [2500, 'Alkier']])).toBe('Alkter Arthur')
  })

  it('keeps a known minority spelling inside a run of similar surnames', () => {
    const anchors = [{ page: 4, surname: 'Albrecht' }, { page: 6, surname: 'Albrecht' }]
    const known = new Set(['Albrecht', 'Ahlbrecht'])
    expect(snapPerRollSurnameTypo({
      reading: 'Ahlbrecht Willi', pageNumber: 5, rollAnchors: anchors,
      rollCounts: new Map([['Albrecht', 14]]), allKnownSurnames: known,
      samePageSurnames: new Set(['Albrecht']),
    })).toBe('Ahlbrecht Willi')
    expect(hasNameSupport('Albrecht Willi', 'Albrecht Willi', 'AHLBRECHT Willi', 5, anchors, known)).toBe(false)
    expect(hasNameSupport('Albrecht Willi', 'Albrecht Willi', 'ALBRECHT Willi', 5, anchors, known)).toBe(true)
  })

  it('does not promote one part of a compound given name', () => {
    const anchors = [{ page: 4, surname: 'Albrink' }, { page: 6, surname: 'Albrink' }]
    for (const given of ['Hans', 'Günter'])
      expect(hasNameSupport('Albrink ' + given, 'Albrink ' + given, 'Albrink Hans Günter', 5, anchors)).toBe(false)
    expect(hasNameSupport('Albrink Hans Günter', 'Albrink Hans Günter', 'ALBRINK Hans Günter', 5, anchors)).toBe(true)
  })

  it('requires the complete field including initials, titles and rare names', () => {
    const anchors = [{ page: 4, surname: 'Albrecht' }, { page: 6, surname: 'Albrecht' }]
    const supported = (field: string) => hasNameSupport('Albrecht Fritz', 'Albrecht Fritz', field, 5, anchors)
    for (const field of ['Albrecht Dr. Fritz', 'Albrecht Fritz Dr.', 'Albrecht Fritz H.', 'Albrecht Fritz Xaverius',
      'Albrecht Fritz Albrecht Otto', 'von Albrecht Fritz', 'Beruf Fritz', 'Fritz'])
      expect(supported(field)).toBe(false)
    expect(supported('Zuname: ALBRECHT, Fritz.')).toBe(false)
    expect(supported('Zuname: ALBRECHT Fritz')).toBe(true)
    for (const marked of ['Albrecht Carl Dr.', 'Albrecht Wilhelm+', 'Albrecht Hanna,'])
      expect(hasNameSupport(marked, marked, marked, 5, anchors)).toBe(false)
  })

  it('keeps a distinct literal surname even if roll anchors favor another spelling', () => {
    const input = {
      reading: 'Allers Georg',
      pageNumber: 1476,
      rollCounts: new Map([['Ahlers', 20]]),
      rollAnchors: [{ page: 1475, surname: 'Ahlers' }, { page: 1477, surname: 'Ahlers' }],
      samePageSurnames: new Set(['Ahlers']),
    }
    expect(snapPerRollSurnameTypo({ ...input, pageText: 'Name: ALLERS, Georg' })).toBe('Allers Georg')
    expect(snapPerRollSurnameTypo({ ...input, pageText: 'Name: Wallers Georg' })).toBe('Ahlers Georg')
    expect(snapPerRollSurnameTypo({ ...input, confirmedSurnames: new Set(['Allers']) })).toBe('Allers Georg')
  })

  it('requires supporting evidence for auto-promotion even at high confidence', () => {
    const anchors = [{ page: 92, surname: 'Adamek' }, { page: 106, surname: 'Adamek' }]
    expect(hasNameSupport('Adamet Johann', 'Adamet Johann', 'Nmes Adamek gohann', 93, anchors)).toBe(false)
    expect(hasNameSupport('Adamek Johann', 'Adamek Johann', '', 93, anchors)).toBe(false)
    expect(hasNameSupport('Adamek Johann', 'Adamek Johann', 'Name: Adamek Johannes', 93, anchors)).toBe(false)
    expect(hasNameSupport('Adamek Johann', 'Adamek Johann', 'Name: Adamex Johann', 93, anchors)).toBe(true)
    expect(hasNameSupport('Adamek', 'Adamek', 'Name: Adamek Johann', 93, anchors)).toBe(false)
    expect(hasNameSupport('Adamek Johann', 'Adamek Johann', 'Adamek, Johann', 92, anchors)).toBe(false)
    expect(hasNameSupport('Adamek, Johann', 'Adamek, Johann', 'Adamek, Johann', 92, anchors)).toBe(true)
    expect(hasNameSupport('Adamek Johann', 'Adamet Johann', 'Adamek Johann', 92, anchors)).toBe(false)
    expect(hasNameSupport('Adamek Johann', 'Adamet Johann', 'Adamek Johann', 93, anchors)).toBe(true)
    expect(hasNameSupport('Adamek Johann', 'Adamek Johann', 'Adamek Beruf Johann', 92, anchors)).toBe(false)
    expect(hasNameSupport('Adamek Hans Karl', 'Adamek Hans Karl', 'Adamek Karl Hans', 93, anchors)).toBe(false)
    expect(hasNameSupport('Adamek Johann', 'Adamek Johann', '', 250, anchors)).toBe(false)
    expect(hasNameSupport('Asselmeler Heinrich', 'Asselmeler Heinrich', 'Name; ASSelmeier', 864, [])).toBe(false)
    expect(hasNameSupport('Asselmeier Heinrich', 'Asselmeier Heinrich', 'Name; ASSelmeier Heinrich', 864, [])).toBe(false)
    expect(hasNameSupport('Asselmeier Heinrich', 'Asselmeier Heinrich', 'Name; ASSelmeier Heinrich', 864, [{ page: 865, surname: 'Asselmeier' }])).toBe(true)
    expect(hasNameSupport('Adomsit Fritz', 'Adomsit Fritz', 'Name: Adomsit Fritz', 572, [{ page: 571, surname: 'Adomeit' }, { page: 573, surname: 'Adomeit' }])).toBe(false)
    expect(hasNameSupport('Ahlber Herbert', 'Ahlber Herbert', 'Name: Ahlberg Herbert', 642, [])).toBe(false)
    expect(hasNameSupport('Adansky Sofie', 'Adamsky Sofie', 'Name: Adansky Ssofie', 1402, [])).toBe(false)
    expect(hasNameSupport('Aame Albert Walter', 'Aame Albert Walter', 'Name: Albert Falter', 317, [])).toBe(false)
  })

  it('leaves the crop reading intact for conflicting or tied surname candidates', () => {
    const input = { reading: 'Adamsky Sofie', pageNumber: 1402, rollAnchors: [], rollCounts: new Map([['Adansky', 3], ['Adamski', 3]]) }
    expect(snapPerRollSurnameTypo(input)).toBe('Adamsky Sofie')
    expect(snapPerRollSurnameTypo({ ...input, samePageSurnames: new Set(['Adansky', 'Adamsky']) })).toBe('Adamsky Sofie')
    expect(snapPerRollSurnameTypo({ ...input, samePageSurnames: new Set(['Adansky', 'Adamski']) })).toBe('Adamsky Sofie')
  })

  it('snaps single-edit HTR typos via same-page, alphabetical bracket, or dominant same-roll surname without cross-roll corruption', () => {
    expect(editDistance1('Adoreit', 'Adomeit')).toBe(true)
    expect(editDistance1('Adller', 'Adler')).toBe(true)
    expect(editDistance1('Allers', 'Albers')).toBe(true)
    expect(editDistance1('Alezander', 'Alexander')).toBe(true)
    expect(editDistance1('Arnstddter', 'Arnstädter')).toBe(true)
    expect(editDistance1('Adler', 'Albers')).toBe(false)

    // Same-page OCR anchor fixes `Arnstddter` -> `Arnstädter`.
    expect(snapPerRollSurnameTypo({
      reading: 'Arnstddter Karl',
      pageNumber: 734,
      rollCounts: new Map([['Arnstedt', 5]]),
      rollAnchors: [],
      samePageSurnames: new Set(['Arnstädter']),
    })).toBe('Arnstädter Karl')

    // Alphabetical bracket fixes `Allers Bernhard` between two `Albers` cards.
    expect(snapPerRollSurnameTypo({
      reading: 'Allers Bernhard',
      pageNumber: 374,
      rollCounts: new Map([['Albers', 12]]),
      rollAnchors: [{ page: 356, surname: 'Albers' }, { page: 392, surname: 'Albers' }],
    })).toBe('Albers Bernhard')

    // Dominant same-roll surname fixes `Adller Albert` -> `Adler Albert` and `Adlet Else` -> `Adler Else`.
    expect(snapPerRollSurnameTypo({
      reading: 'Adller Albert',
      pageNumber: 428,
      rollCounts: new Map([['Adler', 14]]),
      rollAnchors: [{ page: 420, surname: 'Adler' }, { page: 466, surname: 'Adler' }],
    })).toBe('Adler Albert')

    // Never overwrites a distinct known German surname (`Adorf`) when not bracketed by `Adorff`!
    expect(snapPerRollSurnameTypo({
      reading: 'Adorf Peter',
      pageNumber: 310,
      rollCounts: new Map([['Adorff', 6]]),
      rollAnchors: [{ page: 290, surname: 'Adomat' }, { page: 340, surname: 'Adorff' }],
      allKnownSurnames: new Set(['Adorf', 'Adorff']),
    })).toBe('Adorf Peter')

    // Strictly bracketed >= 7-char edit-distance-2 typo (`Achermanr` -> `Ackermann`, `Aelembach` -> `Achenbach`).
    expect(snapPerRollSurnameTypo({
      reading: 'Achermanr Fritz',
      pageNumber: 888,
      rollCounts: new Map([['Ackermann', 25]]),
      rollAnchors: [{ page: 862, surname: 'Ackermann' }, { page: 895, surname: 'Ackermann' }],
    })).toBe('Ackermann Fritz')
  })

  it('scrubs Wave 1 OCR bleed variants (Gesirichen, Aufg, Abgpn, Nitg, Scberene, Gall/Gam, Gagbuürtiemberg, Ychtwistr.)', () => {
    const p1 = parseCard('Name: Ackermann Ernst\nWohnung: Gesirichen weg\nOrtsgr.: Großdorf Gall Sudetenland\nBeruf: Scberene\nNr.: 9326191', 88, 'MFKL', 'A')
    expect(p1!.residence).toBeUndefined()
    expect(p1!.local_group).toBe('Großdorf')
    expect(p1!.profession).toBeUndefined()

    const p2 = parseCard('Name: Aberle Ernst\nWohnung: Gagbuürtiemberg\nOrtsgr.: Feldkirch Gam Zizol\nNr.: 2311532', 88, 'MFKL', 'A')
    expect(p2!.residence).toBeUndefined()
    expect(p2!.local_group).toBe('Feldkirch')

    const p3 = parseCard('Name: Achatz Karl\nWohnung: Ychtwistr.\nOrtsgr.: Dresden Samamoaeooar\nNr.: 7974090', 88, 'MFKL', 'A')
    expect(p3!.residence).toBeUndefined()
    expect(p3!.local_group).toBeUndefined()
  })

  it('scrubs Wave 2 OCR bleed variants and repairs Fraktur streets/places/surnames', () => {
    const p1 = parseCard('Name: Adamitsoh Karl\nGeb.-Ort: Monuatsmeldg\nWohnung: Beinerkungen\nOrtsgr.: Yien\nBeruf: Duirchahgehreven\nNr.: 8131668', 88, 'MFKL', 'A')
    expect(p1!.surname).toBe('Adamitsch')
    expect(p1!.birth_place).toBeUndefined()
    expect(p1!.residence).toBeUndefined()
    expect(p1!.local_group).toBe('Wien')
    expect(p1!.profession).toBeUndefined()

    const p2 = parseCard('Name: Asselmeler Heinrich\nWohnung: Xreisstr. 65\nOrtsgr.: Ausfhluß\nBeruf: Beraelichte\nNr.: 383227', 88, 'MFKL', 'A')
    expect(p2!.surname).toBe('Asselmeier')
    expect(p2!.residence).toBe('Kreisstr. 65')
    expect(p2!.local_group).toBeUndefined()
    expect(p2!.profession).toBeUndefined()

    const p3 = parseCard('Name: Adler Albert\nWohnung: Adler Albert\nOrtsgr.: Linget\nNr.: 1970824', 88, 'MFKL', 'A')
    expect(p3!.residence).toBeUndefined()
    expect(p3!.local_group).toBeUndefined()

    const p4 = parseCard('Name: Albrecht Georg\nWohnung: Berlin Berlin\nOrtsgr.: Künchen San\nBeruf: Fevorene\nNr.: 7571419', 88, 'MFKL', 'A')
    expect(p4!.residence).toBe('Berlin')
    expect(p4!.local_group).toBe('München')
    expect(p4!.profession).toBeUndefined()

    const p5 = parseCard('Name: Ahn Joseph\nWohnung: Autgehoben\nOrtsgr.: Geltrigen Wege\nBeruf: Yohnung\nNr.: 8996249', 88, 'MFKL', 'A')
    expect(p5!.residence).toBeUndefined()
    expect(p5!.local_group).toBeUndefined()
    expect(p5!.profession).toBeUndefined()

    expect(snapPerRollSurnameTypo({
      reading: 'Albrec Fritz',
      pageNumber: 679,
      rollCounts: new Map([['Albrecht', 20]]),
      rollAnchors: [{ page: 650, surname: 'Albrecht' }, { page: 700, surname: 'Albrecht' }],
    })).toBe('Albrecht Fritz')
  })

  it('recovers smudged-label Aufn/Zuname membership numbers while rejecting 0000 dotted-rule hallucinations', () => {
    const p1 = parseCard('Name: Abel Friedrich\nWohnung: Dorfstr. 13\nOrtsgr.: Veckenstedt\na: 1299941 aumcl\nAufnahme beantragt am: 1.5.37', 82, 'MFKL', 'A')
    expect(p1).not.toBeNull()
    expect(p1!.membership_number).toBe('1299941')

    const p2 = parseCard('AitliedeNe 199533. Vorund Zume\nName: Abel Karl\nWohnung: Hauptstr. 4', 82, 'MFOK', 'A')
    expect(p2).not.toBeNull()
    expect(p2!.membership_number).toBe('199533')

    expect(parseCard('Name: Abel Karl\nMitgl.-Nr.: 8980000\nWohnung: Hauptstr. 4', 82, 'MFKL', 'A')).toBeNull()
  })
})
