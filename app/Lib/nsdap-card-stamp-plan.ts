import type { Database } from 'bun:sqlite'
import { originalFrames } from './nsdap-card-queue'
import { loadCardReadings } from './nsdap-card-readings'
import { stampGroups } from './nsdap-card-stamps'

interface Target {
  evaluate?: string
  scan?: string
  missingReadings?: boolean
  ocr?: boolean
  start?: number
  limit?: number
}

// Take one snapshot before rendering. A scan can use the presence of
// labels to choose pages, but only training rolls supply answers.
export function stampPlan(db: Database, training: string, { evaluate, scan, missingReadings, start, limit }: Target) {
  if (Boolean(scan) === Boolean(evaluate) || (scan && !/^[1-9]\d*$/.test(scan)))
    throw new Error('Choose --evaluate <ids> or --scan <single asset>')
  if (!scan && missingReadings)
    throw new Error('--missing-readings requires --scan')
  if (!scan && (start !== undefined || limit !== undefined))
    throw new Error('Page ranges require --scan')
  return db.transaction(() => {
    const assets = db.query<{ id: number, roll: number | null, sha256: string }, []>(
      'SELECT id, nara_roll_id AS roll, sha256 FROM nara_assets',
    ).all()
    const sources = new Map(assets.map(a => [a.id, a]))
    const groups = stampGroups(training, scan || evaluate!, sources)
    const labels = scan ? groups.train : [...groups.train, ...groups.evaluate]
    const { physicalByPage: byPage } = loadCardReadings(db, { assets: labels })
    const frames = db.query<{ id: number, asset: number, page: number }, [string]>(`
      SELECT id, nara_asset_id AS asset, page_number AS page FROM nara_pages
      WHERE id IN (SELECT value FROM json_each(?)) ORDER BY nara_asset_id, page_number
    `).all(JSON.stringify([...byPage.keys()]))
    for (const id of labels) {
      if (!frames.some(f => f.asset === id))
        throw new Error('No located cards on asset ' + id)
    }
    const targets = scan ? originalFrames(db, Number(scan), start ?? 1, limit ?? 10, { missingReadings }) : undefined
    return { ...groups, targets, frames, byPage, sources }
  })()
}
