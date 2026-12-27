import type { Database } from 'bun:sqlite'
import { loadCardReadings } from './nsdap-card-readings'

function counts() {
  return { exact: 0, formatted: 0, surname: 0, ambiguous: 0, different: 0, missing: 0, cross_reference: 0, repeat: 0, crossed_out: 0 }
}

interface Sample {
  id: number
  nara_page_id: number | null
  card_position: number | null
  transcription: string | null
  crop_key: string
  exception: 'cross_reference' | 'repeat' | 'crossed_out' | null
}

function fold(value: string) {
  return value.normalize('NFC').toLowerCase().replace(/[,\s]+/g, ' ').trim()
}

// Compare against every eligible card before assigning a category. A shared
// surname on a frame cannot identify a position, even with an exact spelling.
export function compareCardNames(db: Database, details = false) {
  return db.transaction(() => {
    const { byPage } = loadCardReadings(db)
    const positioned = counts()
    const unpositioned = counts()
    const rows: (Sample & { positions: number[], result: keyof ReturnType<typeof counts> })[] = []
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
      const cards = page === null ? [] : byPage.get(page) ?? []
      const eligible = cards.map(card => ({
        position: Number(JSON.parse(card.source_raw).position),
        surname: card.surname,
        full: `${card.surname} ${card.given_name}`,
        reversed: `${card.given_name} ${card.surname}`,
      })).filter(card => position === null || position === card.position)
      const matches = eligible.filter(card => label && [card.full, card.reversed, card.surname].some(name => fold(name) === label))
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
      else if (fold(match.surname) === label)
        result = 'surname'
      else
        result = match.full === transcription ? 'exact' : 'formatted'
      const group = position === null ? unpositioned : positioned
      group[result]++
      total++
      if (details)
        rows.push({ ...sample, result, positions: matches.map(card => card.position) })
    }
    return { total, positioned, unpositioned, details: details ? rows : undefined }
  })()
}
