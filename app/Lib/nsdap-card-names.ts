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

interface Comparison extends Sample {
  positions: number[]
  partialPositions?: number[]
  readings?: { position: number, full: string, partial: boolean }[]
  otherPositions?: number[]
  result: keyof ReturnType<typeof counts>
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
  const spaced = [...family].join(' ')
  const literal = transcription.normalize('NFC').toLowerCase().replace(/\s+/g, ' ')
  return literal.includes(spaced) ? [family, spaced] : [family]
}

// Compare against every eligible card before assigning a category. A shared
// surname on a frame cannot identify a position, even with an exact spelling.
export function compareCardNames(db: Database, details = false) {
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
    const samples = db.query<Sample, []>(`
      SELECT s.id, s.nara_page_id, s.card_position, s.crop_key, s.transcription,
        CASE WHEN p.cross_reference IS NOT NULL THEN 'cross_reference'
          WHEN p.repeat_of IS NOT NULL THEN 'repeat'
          WHEN p.crossed_out_card IS NOT NULL THEN 'crossed_out' END AS exception
      FROM htr_samples s LEFT JOIN nara_pages p ON p.id = s.nara_page_id
      WHERE s.field = 'name' AND s.status = 'done' ORDER BY s.id
    `).iterate()
    for (const sample of samples) {
      const { nara_page_id: page, card_position: position, transcription } = sample
      const label = fold(transcription ?? '')
      const cards = page === null ? [] : physicalByPage.get(page) ?? []
      const incomplete = page === null ? [] : partials.get(page) ?? []
      const frame = [
        ...cards.map(card => ({ ...card, position: Number(JSON.parse(card.source_raw).position), partial: false })),
        ...incomplete.map(item => ({ ...item.reading, partial: true })),
      ].map((card) => {
        const forms = surnameForms(card.surname, transcription ?? '')
        const given = fold(card.given_name ?? '')
        return {
          position: card.position,
          partial: card.partial,
          full: `${card.surname} ${card.given_name}`,
          surnameMatch: forms.includes(label),
          fullMatch: forms.some(family => label === family + ' ' + given || label === given + ' ' + family),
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
      if (details) {
        const positions = matches.filter(card => !card.partial).map(card => card.position)
        const partialPositions = matches.filter(card => card.partial).map(card => card.position)
        const row: Comparison = { ...sample, result, positions }
        if (partialPositions.length)
          row.partialPositions = partialPositions
        if (result === 'different')
          row.readings = eligible.map(({ position, full, partial }) => ({ position, full, partial }))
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
