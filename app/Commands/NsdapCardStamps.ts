import type { StampExample } from '../Lib/nsdap-card-stamps'
import { join } from 'node:path'
import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { segmentStampBytes } from 'zig-ocr'
import { loadCardReadings } from '../Lib/nsdap-card-readings'
import { buildStampReader, splitStampRuns, stampGroups } from '../Lib/nsdap-card-stamps'
import { readPngDimensionsFromBytes } from '../Lib/nsdap-htr-preprocess'
import { renderPageBytes } from '../Lib/nsdap-ocr'
import { getReadDatabase } from '../Lib/nsdap-search'

interface Frame {
  id: number
  asset: number
  roll: number | null
  page: number
  sha256: string
}

// Snapshot the evidence before any rendering. Do not keep a SQLite read
// transaction open for the duration of a multi-roll OCR job.
function snapshot() {
  const db = getReadDatabase()
  return db.transaction(() => {
    const { byPage } = loadCardReadings(db)
    const frames = db.query<Frame, []>(`
      SELECT p.id, p.nara_asset_id AS asset, p.page_number AS page, a.sha256, a.nara_roll_id AS roll
      FROM nara_pages p JOIN nara_assets a ON a.id = p.nara_asset_id
      WHERE p.id IN (SELECT nara_page_id FROM nara_card_readings)
      ORDER BY p.nara_asset_id, p.page_number
    `).all()
    const sources = new Map(frames.map(f => [f.asset, f]))
    return { frames, byPage, sources }
  })()
}

async function checkFile(pdf: string, sha256: string) {
  const hash = new Bun.CryptoHasher('sha256')
  for await (const chunk of Bun.file(pdf).stream())
    hash.update(chunk)
  if (hash.digest('hex') !== sha256)
    throw new Error('PDF checksum mismatch for ' + pdf)
}

export default defineCommand({
  name: 'nsdap:cards:stamps',
  description: 'Audit stamped numbers against located readings on separate rolls, without writes',
  options: {
    '--pdf-dir <path>': { description: 'Directory containing <asset ID>.pdf files' },
    '--train <ids>': { description: 'Comma-separated training asset IDs' },
    '--evaluate <ids>': { description: 'Comma-separated evaluation asset IDs' },
    '--details': { description: 'Emit a JSON line for each evaluated card', default: false },
  },
  async handle(options) {
    if (!options.pdfDir || !options.train || !options.evaluate)
      throw new Error('Provide --pdf-dir, --train and --evaluate')
    const directory = String(options.pdfDir)
    const { sources, frames, byPage } = snapshot()
    const { train, evaluate } = stampGroups(String(options.train), String(options.evaluate), sources)

    async function* examples(assets: number[]) {
      for (const asset of assets) {
        const file = join(directory, String(asset) + '.pdf')
        await checkFile(file, sources.get(asset)!.sha256)
        for (const { id, page } of frames.filter(f => f.asset === asset)) {
          const bytes = await renderPageBytes(file, page, { longEdge: 1550 })
          const size = bytes && readPngDimensionsFromBytes(bytes)
          if (!bytes || !size)
            throw new Error('Cannot render asset ' + asset + ' page ' + page)
          const { width, height } = size
          const slots = splitStampRuns(segmentStampBytes(bytes, {
            x: Math.round(width * 0.112), y: Math.round(height * 0.073),
            width: Math.round(width * 0.34), height: Math.round(height * 0.635), pitch: 16,
          }), height)
          for (const card of byPage.get(id)!) {
            const position = Number(JSON.parse(card.source_raw).position)
            yield { asset, page, position, number: card.membership_number, runs: slots[position - 1] ?? [] }
          }
        }
      }
    }

    const training: StampExample[] = []
    for await (const card of examples(train))
      training.push(card)
    const reader = buildStampReader(training)
    const report = {
      train, evaluate, training: training.length, used: reader.used,
      cards: 0, exact: 0, different: 0, missing: 0, adjacent: 0, adjusted: 0, recovered: 0, lost: 0,
    }
    for await (const { runs, ...card } of examples(evaluate)) {
      const prediction = reader.read(runs)
      const result = !prediction ? 'missing' : prediction.digits === String(card.number) ? 'exact' : 'different'
      report.cards++
      report[result]++
      if (prediction?.adjacent)
        report.adjacent++
      if (prediction && prediction.fitted !== prediction.digits) {
        report.adjusted++
        if (result === 'exact')
          report.recovered++
        else if (prediction.fitted === String(card.number))
          report.lost++
      }
      if (options.details)
        await printAsync(JSON.stringify({ ...card, prediction, result }))
    }
    await printAsync(JSON.stringify(report))
  },
})
