import { describe, expect, it } from 'bun:test'
import { parseCard, splitCards } from '../app/Lib/nsdap-card-parse'
import { parseTesseractTsv } from '../app/Lib/nsdap-ocr'

/**
 * The card text below is shaped like Tesseract output for a Zentralkartei
 * card: labels first, values after, line breaks where the form has them.
 * The names are not real people; they exist only to exercise the field
 * anchoring, and none of them reaches the database.
 */
describe('parseCard', () => {
  const card = [
    'Wagner, Margarete',
    'Beruf: Lehrerin',
    'geb. 14.3.09 zu Regensburg',
    'Mitgl.Nr. 3 481 902',
    'Aufgen. 1. 5. 37',
    'Antrag 22.10.36',
    'Ortsgruppe: Regensburg-Ost',
  ].join('\n')

  it('reads the fields off a legible card', () => {
    const parsed = parseCard(card, 92)

    expect(parsed).not.toBeNull()
    expect(parsed!.surname).toBe('Wagner')
    expect(parsed!.given_name).toBe('Margarete')
    expect(parsed!.profession).toBe('Lehrerin')
    expect(parsed!.membership_number).toBe('3481902')
    expect(parsed!.admission_date).toBe('1. 5. 37')
    expect(parsed!.application_date).toBe('22.10.36')
    expect(parsed!.local_group).toBe('Regensburg-Ost')
  })

  /**
   * A surname with no membership number identifies nobody, and a number with
   * no name is not contestable. Guessing either would put a claim about a
   * named person into a registry with nothing to check it against.
   */
  it('refuses a card missing the membership number', () => {
    expect(parseCard('Wagner, Margarete\nBeruf: Lehrerin', 95)).toBeNull()
  })

  it('refuses a card missing a name', () => {
    expect(parseCard('Mitgl.Nr. 3 481 902\nAufgen. 1.5.37', 95)).toBeNull()
  })

  it('refuses text too short to be a card', () => {
    expect(parseCard('  ', 99)).toBeNull()
    expect(parseCard('Wagner', 99)).toBeNull()
  })

  /**
   * Confidence has to fall when the form is only partly recovered. A crisp
   * scan yielding two fields is not a high-confidence record, and carrying the
   * page's OCR score straight through would claim it was.
   */
  it('scales confidence by how much of the card was recovered', () => {
    const full = parseCard(card, 90)!
    const sparse = parseCard('Wagner, Margarete\nMitgl.Nr. 3 481 902', 90)!

    expect(sparse.parse_confidence).toBeLessThan(full.parse_confidence)
    expect(full.parse_confidence).toBeLessThanOrEqual(90)
  })

  it('tolerates the OCR reading Mitgl as Mitql', () => {
    const parsed = parseCard(card.replace('Mitgl.Nr.', 'Mitql.Nr.'), 88)
    expect(parsed?.membership_number).toBe('3481902')
  })

  /**
   * Birthplaces and Ortsgruppen are capitalised German nouns that look exactly
   * like surnames, so the name search is confined to the lines above the first
   * printed label.
   */
  it('does not mistake a birthplace for the surname', () => {
    const parsed = parseCard(card, 90)
    expect(parsed!.surname).not.toBe('Regensburg')
  })
})

describe('splitCards', () => {
  it('splits a frame carrying two cards', () => {
    const two = 'Wagner, Margarete\nMitgl.Nr. 3 481 902\nAufgen. 1.5.37\n'
      + 'Hoffmann, Karl\nMitgl.Nr. 7 220 118\nAufgen. 1.9.42'

    const cards = splitCards(two)
    expect(cards.length).toBe(2)
    expect(parseCard(cards[0], 90)?.surname).toBe('Wagner')
    expect(parseCard(cards[1], 90)?.surname).toBe('Hoffmann')
  })

  it('leaves a single card whole', () => {
    expect(splitCards('Wagner, Margarete\nMitgl.Nr. 3 481 902').length).toBe(1)
  })

  it('returns nothing for empty text', () => {
    expect(splitCards('')).toEqual([])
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
