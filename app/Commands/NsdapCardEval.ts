import type { OcrFrame } from '../Lib/nsdap-card-eval'
import { defineCommand } from '@stacksjs/cli'
import { print } from '@stacksjs/cli/output'
import { compareRawFrames, evaluateCardParser } from '../Lib/nsdap-card-eval'
import { loadCardReadings } from '../Lib/nsdap-card-readings'
import { REVIEW_THRESHOLD } from '../Lib/nsdap-ocr'
import { getReadDatabase } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:cards:eval',
  description: 'Compare raw page OCR with located card readings, without importing or indexing',
  options: {
    '--min-confidence <n>': { description: 'Minimum parser confidence', default: REVIEW_THRESHOLD, type: [Number] },
  },
  handle(options) {
    const minimum = Number(options.minConfidence)
    if (!Number.isFinite(minimum) || minimum < 0 || minimum > 100)
      throw new Error('Expected confidence from 0 to 100')

    const db = getReadDatabase()
    const report = db.transaction(() => {
      const { byPage } = loadCardReadings(db)
      if (!byPage.size)
        throw new Error('No card readings to compare')
      const frames = db.query<OcrFrame, []>(`
        SELECT p.id, p.raw_text, p.ocr_confidence, r.collection, r.roll_label
        FROM nara_pages p LEFT JOIN nara_assets a ON a.id = p.nara_asset_id
        LEFT JOIN nara_rolls r ON r.id = a.nara_roll_id
        WHERE p.id IN (SELECT nara_page_id FROM nara_card_readings)
      `).iterate()
      return evaluateCardParser(compareRawFrames(frames, byPage, minimum))
    })()
    print(JSON.stringify({ minimum, ...report }, null, 2))
  },
})
