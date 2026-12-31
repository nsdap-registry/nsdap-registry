import type { Database } from 'bun:sqlite'
import { extractRollSurnamesFromPages } from './nsdap-htr'
import { type MachineSample, readRollPages } from './nsdap-transcription'

export function surnameWindowKey(surname: string) {
  return surname.toLowerCase().replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ß/g, 'ss')
}

/** Protect spellings from all rolls with pending samples, but keep detailed
 * evidence only where a name in this batch can consult it. */
export function nameContext(db: Database, pending: readonly Pick<MachineSample, 'field' | 'nara_page_id'>[], confirmed: ReadonlySet<string>) {
  const pageMetaById = new Map<number, { assetId: number, pageNumber: number, rollInitial?: string }>()
  const rollAnchors = new Map<number, Array<{ page: number, key: string, surname: string }>>()
  const rollSurnameCounts = new Map<number, Map<string, number>>()
  const samePageSurnames = new Map<string, Set<string>>()
  const rollPages = new Map<number, Map<number, string>>()
  const knownSurnames = new Set(confirmed)
  const context = { pageMetaById, rollAnchors, rollSurnameCounts, samePageSurnames, rollPages, knownSurnames }
  const pages = new Set<number>()
  for (const row of pending) {
    if ((row.field ?? 'name') === 'name' && row.nara_page_id !== null)
      pages.add(Number(row.nara_page_id))
  }
  if (!pages.size)
    return context

  const assets = new Set<number>()
  const targets = new Map<number, Set<number>>()
  const rows = db.query<{ id: number, asset_id: number, page_number: number, roll_label: string | null }, []>(`
    SELECT p.id, p.nara_asset_id AS asset_id, p.page_number, r.roll_label
    FROM nara_pages p
    JOIN nara_assets a ON a.id = p.nara_asset_id
    JOIN nara_rolls r ON r.id = a.nara_roll_id
    WHERE p.id IN (SELECT DISTINCT nara_page_id FROM htr_samples WHERE status = 'pending' AND nara_page_id IS NOT NULL)
  `).iterate()
  for (const row of rows) {
    const assetId = Number(row.asset_id)
    assets.add(assetId)
    if (!pages.has(Number(row.id)))
      continue
    const pageNumber = Number(row.page_number)
    const label = String(row.roll_label ?? '').trim()
    pageMetaById.set(Number(row.id), { assetId, pageNumber, rollInitial: /^[A-ZÄÖÜ]/i.test(label) ? label[0]!.toUpperCase() : undefined })
    if (!targets.has(assetId))
      targets.set(assetId, new Set())
    targets.get(assetId)!.add(pageNumber)
  }
  if (!targets.size)
    return context

  for (const asset of assets) {
    const texts = readRollPages(asset, db, 40)
    const entries = extractRollSurnamesFromPages(texts)
    for (const entry of entries)
      knownSurnames.add(entry.surname)
    const selected = targets.get(asset)
    if (!selected)
      continue

    rollPages.set(asset, new Map(texts.map(row => [row.pageNumber, row.rawText])))
    const counts = new Map<string, number>()
    const remember = (page: number, surname: string) => {
      const key = `${asset}:${page}`
      if (!samePageSurnames.has(key))
        samePageSurnames.set(key, new Set())
      samePageSurnames.get(key)!.add(surname)
    }
    for (const { page, surname } of entries) {
      counts.set(surname, (counts.get(surname) ?? 0) + 1)
      if (selected.has(page))
        remember(page, surname)
    }
    for (const { pageNumber, rawText } of texts) {
      if (!selected.has(pageNumber))
        continue
      for (const match of rawText.matchAll(/(?:^|[\s.,:;])([A-ZÄÖÜ][a-zäöüß]{4,24})(?=\s+[A-ZÄÖÜ][a-zäöüß]{2,})/g))
        remember(pageNumber, match[1]!)
    }
    rollSurnameCounts.set(asset, counts)
    rollAnchors.set(asset, entries.map(({ page, surname }) => ({
      page, key: surnameWindowKey(surname), surname,
    })))
  }
  return context
}
