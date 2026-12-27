import type { Database } from 'bun:sqlite'

const printedNumRe = /(?:(?:mit[gq]?[l1it][a-zä]*|nr\.?:?|no\.?:?)\s*[.:,;!\szf-]{0,12}\(?\s*[1-9][0-9\s.,]{3,11}|(?:^|\n)[^\n]{0,16}\b[1-9]\d{5,7}\b(?=[%\s.,:;]{0,4}(?:au[ifjlm][nma]|gufn|auf|vum)|[^\n]{0,40}\n[^\n]{0,20}aufnahme\s+be[au]ntragt|[.\s,:;_-]{0,6}(?:[vy]or[\s.-]*u?n?d|w?i?z[uv]n?a?m)))/i

interface SampleFrame {
  page_number: number
  extracted_at: string | null
  card_count: number
  raw_text: string | null
  excluded: number
  position: number | null
}

/** Read one asset at a time. A card count of one gives no assurance that
 * the other half of a stacked frame was ever sampled. */
export function samplePlan(db: Database, assetId: number, field: string, onlyCandidates: boolean) {
  const pages = new Map<number, { eligible: boolean, located: Set<number> }>()
  const frames = db.query<SampleFrame, [number]>(`
    SELECT p.page_number, p.extracted_at, p.card_count, p.raw_text,
      (p.cross_reference IS NOT NULL OR p.repeat_of IS NOT NULL) AS excluded, c.position
    FROM nara_pages p LEFT JOIN nara_card_readings c ON c.nara_page_id = p.id
    WHERE p.nara_asset_id = ?
  `).all(assetId)
  for (const row of frames) {
    const text = row.raw_text?.trim() ?? ''
    const partial = row.position !== null && field === 'name'
    const eligible = !row.excluded && (partial || (
      !row.card_count && (!row.extracted_at || text.length >= 15)
      && (!onlyCandidates || (!!row.extracted_at && printedNumRe.test(text)))
    ))
    const entry = pages.get(row.page_number) ?? { eligible, located: new Set<number>() }
    if (row.position !== null)
      entry.located.add(row.position)
    pages.set(row.page_number, entry)
  }
  return {
    accepts(page: number, position?: number | null) {
      const entry = pages.get(page)
      if (!entry)
        return !onlyCandidates
      if (!entry.eligible || entry.located.size >= 2)
        return false
      if (position === null)
        return entry.located.size === 0
      return position === undefined || !entry.located.has(position)
    },
  }
}
