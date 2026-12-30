import type { Database } from 'bun:sqlite'
import { loadCardReadings, partialEvidence } from './nsdap-card-readings'

function counts() {
  return { exact: 0, formatted: 0, surname: 0, ambiguous: 0, different: 0, missing: 0, partial: 0, cross_reference: 0, repeat: 0, crossed_out: 0 }
}

interface Sample {
  id: number
  nara_page_id: number | null
  card_position: number | null
  transcription: string | null
  crop_key: string
  exception: 'cross_reference' | 'repeat' | 'crossed_out' | null
}

interface Citation {
  nara_asset_id: number
  page_number: number
  asset_sha256: string
}

interface Comparison extends Sample, Partial<Citation> {
  positions: number[]
  partialPositions?: number[]
  readings?: { position: number, full: string, partial: boolean, remarks?: string, difference?: ReturnType<typeof difference> }[]
  otherPositions?: number[]
  result: keyof ReturnType<typeof counts>
}

// Show the literal span between the common prefix and suffix. Never use
// this display comparison to accept a spelling or choose a card position.
const segmenter = new Intl.Segmenter('de', { granularity: 'grapheme' })
function difference(strip: string, card: string) {
  const parts = (s: string) => Array.from(segmenter.segment(s.normalize('NFC')), item => item.segment)
  const a = parts(strip)
  const b = parts(card)
  const limit = Math.min(a.length, b.length)
  let start = 0
  while (start < limit && a[start] === b[start])
    start++
  let end = 0
  while (end < limit - start && a[a.length - end - 1] === b[b.length - end - 1])
    end++
  return { strip: a.slice(start, a.length - end).join(''), card: b.slice(start, b.length - end).join('') }
}

function fold(value: string) {
  return value.normalize('NFC').toLowerCase()
    .replace(/(\p{L}\.)(?=\p{L})/gu, '$1 ')
    .replace(/[,\s]+/g, ' ').trim()
}

// Only expand a known, complete surname. Joining arbitrary tokens in the
// transcription could hide an extra initial or a different word boundary.
function surnameForms(surname: string, transcription: string) {
  const family = fold(surname)
  if (!/^\p{L}{3,}$/u.test(family))
    return [family]
  const letters = [...family]
  const spaced = letters.join(' ')
  const literal = transcription.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').replace(/^[ ,]+|[ ,]+$/g, '')
  const forms = [family]
  if (literal.includes(spaced))
    forms.push(spaced)
  // A typed comma can occupy one of the blank cells between letters.
  // Require the rest of the full line, even for a positioned strip.
  else if (letters.length >= 5 && literal.length > spaced.length && literal.includes(',')) {
    const ends = [literal.slice(0, spaced.length), literal.slice(-spaced.length)]
    if (ends.some(part => part.replace(',', ' ') === spaced))
      forms.push(spaced)
  }
  // Allow one joined group among at least three isolated letters.
  // A triplet needs the rest of the name and cannot be two separate pairs.
  for (const joined of [2, 3]) {
    const width = spaced.length - (joined - 1)
    if (letters.length < joined + 3 || literal.length < width || (joined === 3 && literal.length === width))
      continue
    for (const part of [literal.slice(0, width), literal.slice(-width)]) {
      if (part.trim() !== part || part.replaceAll(' ', '') !== family || forms.includes(part))
        continue
      if (part.split(' ').some(group => [...group].length === joined))
        forms.push(part)
    }
  }
  return forms
}

// Some cards file a name under the main surname and type its particle
// after the surname or at the end of the line. Keep the literal abbreviation.
function matchesFullName(label: string, family: string, given: string) {
  if (label === family + ' ' + given || label === given + ' ' + family)
    return true
  const parts = /^(v\.|von) (\p{L}+)$/u.exec(family)
  if (!parts || !given)
    return false
  const [, particle, surname] = parts
  return label === `${surname} ${particle} ${given}` || label === `${surname} ${given} ${particle}`
}

// Compare against every eligible card before assigning a category. A shared
// surname on a frame cannot identify a position, even with an exact spelling.
export function compareCardNames(db: Database, details: boolean | 'differences' = false) {
  return db.transaction(() => {
    const { physicalByPage } = loadCardReadings(db)
    const positioned = counts()
    const unpositioned = counts()
    const rows: Comparison[] = []
    const partials = new Map<number, ReturnType<typeof partialEvidence>>()
    for (const frame of db.query<{ id: number, page_number: number, sha256: string, partial_cards: string }, []>(`
      SELECT p.id, p.page_number, a.sha256, p.partial_cards
      FROM nara_pages p LEFT JOIN nara_assets a ON a.id = p.nara_asset_id
      WHERE p.partial_cards IS NOT NULL
    `).iterate())
      partials.set(frame.id, partialEvidence(frame.partial_cards, frame.id, frame))
    let total = 0
    const differences = details === 'differences'
    const samples = db.query<Sample & Partial<Citation>, []>(`
      SELECT s.id, s.nara_page_id, s.card_position, s.crop_key, s.transcription,
        ${differences ? 'p.nara_asset_id, p.page_number, a.sha256 AS asset_sha256,' : ''}
        CASE WHEN p.cross_reference IS NOT NULL THEN 'cross_reference'
          WHEN p.repeat_of IS NOT NULL THEN 'repeat'
          WHEN p.crossed_out_card IS NOT NULL THEN 'crossed_out' END AS exception
      FROM htr_samples s LEFT JOIN nara_pages p ON p.id = s.nara_page_id
      ${differences ? 'LEFT JOIN nara_assets a ON a.id = p.nara_asset_id' : ''}
      WHERE s.field = 'name' AND s.status = 'done' ORDER BY s.id
    `).iterate()
    for (const sample of samples) {
      const { nara_page_id: page, card_position: position, transcription } = sample
      const label = fold(transcription ?? '')
      const cards = page === null ? [] : physicalByPage.get(page) ?? []
      const incomplete = page === null ? [] : partials.get(page) ?? []
      const frame = [
        ...cards.map(card => ({ ...card, position: Number(JSON.parse(card.source_raw).position), partial: false })),
        ...incomplete.map(item => ({ ...item.reading, remarks: item.reading.fields?.remarks, partial: true })),
      ].map((card) => {
        const forms = surnameForms(card.surname, transcription ?? '')
        const given = fold(card.given_name ?? '')
        return {
          position: card.position,
          partial: card.partial,
          remarks: card.remarks,
          full: `${card.surname} ${card.given_name}`,
          surnameMatch: forms.includes(label),
          fullMatch: forms.some(family => matchesFullName(label, family, given)),
        }
      })
      const eligible = frame.filter(card => position === null || position === card.position)
      const matches = eligible.filter(card => label && (card.fullMatch || card.surnameMatch))
      const match = matches[0]
      let result: keyof ReturnType<typeof counts>
      if (sample.exception)
        result = sample.exception
      else if (!eligible.length)
        result = 'missing'
      else if (!match)
        result = 'different'
      else if (matches.length > 1)
        result = 'ambiguous'
      else if (match.partial)
        result = 'partial'
      else if (match.surnameMatch)
        result = 'surname'
      else
        result = match.full === transcription ? 'exact' : 'formatted'
      const group = position === null ? unpositioned : positioned
      group[result]++
      total++
      if (details && (!differences || result === 'different')) {
        const positions = matches.filter(card => !card.partial).map(card => card.position)
        const partialPositions = matches.filter(card => card.partial).map(card => card.position)
        const row: Comparison = { ...sample, result, positions }
        if (partialPositions.length)
          row.partialPositions = partialPositions
        if (result === 'different') {
          row.readings = eligible.map(({ position, full, partial, remarks }) => ({
            position, full, partial,
            ...(differences && remarks ? { remarks } : {}),
            ...(differences ? { difference: difference(transcription ?? '', full) } : {}),
          }))
        }
        // A full name on a neighboring card can explain a mismatch, but
        // never establishes a match for this crop or changes the totals.
        if (position !== null && (result === 'different' || result === 'missing')) {
          const others = frame.filter(card => card.position !== position && card.fullMatch)
          if (others.length)
            row.otherPositions = others.map(card => card.position)
        }
        rows.push(row)
      }
    }
    return { total, positioned, unpositioned, details: details ? rows : undefined }
  })()
}
