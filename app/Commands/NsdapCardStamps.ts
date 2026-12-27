import type { StampExample } from '../Lib/nsdap-card-stamps'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { segmentBytes, segmentStampBytes } from 'zig-ocr'
import { readOriginalFrame } from '../Lib/nsdap-card-frame'
import { stampPlan } from '../Lib/nsdap-card-stamp-plan'
import { buildStampReader, compareStampOcr, splitStampRuns } from '../Lib/nsdap-card-stamps'
import { readPngDimensionsFromBytes } from '../Lib/nsdap-htr-preprocess'
import { availableLanguages, checkRollChecksum, ocrLanguages, renderPageBytes } from '../Lib/nsdap-ocr'
import { getReadDatabase } from '../Lib/nsdap-search'

async function readSlots(file: string, asset: number, page: number) {
  const bytes = await renderPageBytes(file, page, { longEdge: 1550 })
  const size = bytes && readPngDimensionsFromBytes(bytes)
  if (!bytes || !size)
    throw new Error('Cannot render asset ' + asset + ' page ' + page)
  const { width, height } = size
  const slots = splitStampRuns(segmentStampBytes(bytes, {
    x: Math.round(width * 0.112), y: Math.round(height * 0.073),
    width: Math.round(width * 0.34), height: Math.round(height * 0.635), pitch: 16,
  }), height, () => segmentBytes(bytes))
  return { slots, size }
}

export default defineCommand({
  name: 'nsdap:cards:stamps',
  description: 'Read stamps on original frames or compare them against located cards, without writes',
  options: {
    '--pdf-dir <path>': { description: 'Directory containing <asset ID>.pdf files' },
    '--train <ids>': { description: 'Comma-separated training asset IDs' },
    '--evaluate <ids>': { description: 'Comma-separated evaluation asset IDs' },
    '--scan <id>': { description: 'Read original frames from a separate asset without consulting its labels' },
    '--ocr': { description: 'Include whole-page OCR and stamp comparisons with each --scan result', default: false },
    '--start <page>': { description: 'First PDF page for --scan (default 1)', type: [Number] },
    '--limit <n>': { description: 'Maximum frames for --scan (default 10)', type: [Number] },
    '--details': { description: 'Rank digits for review and emit individual cards during evaluation', default: false },
  },
  async handle(options) {
    if (!options.pdfDir || !options.train)
      throw new Error('Provide --pdf-dir and --train')
    const directory = resolve(String(options.pdfDir))
    const { sources, frames, byPage, train, evaluate, targets } = stampPlan(getReadDatabase(), String(options.train), {
      scan: options.scan === undefined ? undefined : String(options.scan),
      ocr: Boolean(options.ocr),
      evaluate: options.evaluate === undefined ? undefined : String(options.evaluate),
      start: options.start === undefined ? undefined : Number(options.start),
      limit: options.limit === undefined ? undefined : Number(options.limit),
    })

    async function* examples(assets: number[]) {
      for (const asset of assets) {
        const file = join(directory, String(asset) + '.pdf')
        await checkRollChecksum(file, sources.get(asset)!.sha256)
        for (const { id, page } of frames.filter(f => f.asset === asset)) {
          const { slots } = await readSlots(file, asset, page)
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
    if (targets) {
      const asset = evaluate[0]!
      const file = join(directory, String(asset) + '.pdf')
      await checkRollChecksum(file, sources.get(asset)!.sha256)
      const languages = options.ocr ? ocrLanguages(await availableLanguages()) : null
      for (const frame of targets) {
        const source = pathToFileURL(file)
        source.hash = 'page=' + frame.page_number
        const { slots, size } = await readSlots(file, asset, frame.page_number)
        const ocr = languages ? (await readOriginalFrame(file, frame.page_number, languages)).ocr : undefined
        const stamps = slots.map((runs, index) => {
          const prediction = reader.read(runs, options.details)
          const comparison = ocr ? compareStampOcr(prediction, size, ocr) : undefined
          return { position: index + 1, prediction, comparison }
        })
        await printAsync(JSON.stringify({ ...frame, source: source.href, asset, train, stamps, stampSize: ocr ? size : undefined, ocr }))
      }
      return
    }
    const report = {
      train, evaluate, training: training.length, used: reader.used,
      cards: 0, exact: 0, different: 0, missing: 0, adjacent: 0, adjusted: 0, recovered: 0, lost: 0,
    }
    for await (const { runs, ...card } of examples(evaluate)) {
      const prediction = reader.read(runs, options.details)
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
