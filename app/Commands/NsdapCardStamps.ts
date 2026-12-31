import type { ReadStampNumber, StampExample } from '../Lib/nsdap-card-stamps'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { segmentBytes, segmentStampBytes } from 'zig-ocr'
import { readFrameNumbers, readOriginalFrame } from '../Lib/nsdap-card-frame'
import { stampPlan } from '../Lib/nsdap-card-stamp-plan'
import { buildStampReader, splitStampRuns, stampEvidenceReport, verifyStampEvidence } from '../Lib/nsdap-card-stamps'
import { readPngDimensionsFromBytes } from '../Lib/nsdap-htr-preprocess'
import { availableLanguages, checkRollChecksum, ocrLanguages, renderPageBytes } from '../Lib/nsdap-ocr'
import { getReadDatabase } from '../Lib/nsdap-search'

const pageDpi = 200

function checkNumber(file: string, page: number): ReadStampNumber {
  return async (field) => {
    const { numbers: [result] } = await readFrameNumbers(file, page, pageDpi, [field])
    return result!.check
  }
}

async function readSlots(file: string, asset: number, page: number) {
  const bytes = await renderPageBytes(file, page, { longEdge: 1550 })
  const size = bytes && readPngDimensionsFromBytes(bytes)
  if (!bytes || !size)
    throw new Error('Cannot render asset ' + asset + ' page ' + page)
  const { width, height } = size
  const region = {
    x: Math.round(width * 0.112), y: Math.round(height * 0.073),
    width: Math.round(width * 0.34), height: Math.round(height * 0.635),
  }
  let layout: ReturnType<typeof segmentBytes> | undefined
  const read = (pitch: number, minCells = 5) => splitStampRuns(segmentStampBytes(bytes, { ...region, pitch, minCells }), height,
    () => layout ??= segmentBytes(bytes))
  // Decode the other grids only for short, invalid or ambiguous readings. Both
  // positions on this page share the same segmentation work.
  const grids = new Map<number, ReturnType<typeof read>[]>()
  function resample(index: number, minCells = 5) {
    let alternatives = grids.get(minCells)
    if (!alternatives) {
      const pitches = minCells === 5 ? [13, 14, 15, 17, 18, 19] : [13, 14, 15, 16, 17, 18, 19]
      alternatives = pitches.map(pitch => read(pitch, minCells))
      grids.set(minCells, alternatives)
    }
    return alternatives.map(pair => pair[index] ?? [])
  }
  return { slots: read(16), size, resample }
}

export default defineCommand({
  name: 'nsdap:cards:stamps',
  description: 'Read stamps on original frames or compare them against located cards, without writes',
  options: {
    '--pdf-dir <path>': { description: 'Directory containing <asset ID>.pdf files' },
    '--train <ids>': { description: 'Comma-separated training asset IDs' },
    '--evaluate <ids>': { description: 'Comma-separated evaluation asset IDs' },
    '--scan <id>': { description: 'Read original frames from a separate asset without consulting its labels' },
    '--missing-readings': { description: 'Scan only pages with positioned names missing a physical card reading', default: false },
    '--ocr': { description: 'Compare stamps with page and focused number readings (requires pdftoppm)', default: false },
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
      missingReadings: options.missingReadings,
      evaluate: options.evaluate === undefined ? undefined : String(options.evaluate),
      start: options.start === undefined ? undefined : Number(options.start),
      limit: options.limit === undefined ? undefined : Number(options.limit),
    })

    const languages = options.ocr ? ocrLanguages(await availableLanguages()) : null
    async function* examples(assets: number[], readText = false) {
      for (const asset of assets) {
        const file = join(directory, String(asset) + '.pdf')
        await checkRollChecksum(file, sources.get(asset)!.sha256)
        for (const { id, page } of frames.filter(f => f.asset === asset)) {
          const { slots, size, resample } = await readSlots(file, asset, page)
          const ocr = readText && languages ? (await readOriginalFrame(file, page, languages, pageDpi, { readNumbers: true })).ocr : undefined
          for (const card of byPage.get(id)!) {
            const position = Number(JSON.parse(card.source_raw).position)
            yield { asset, file, page, position, size, ocr, resample, number: card.membership_number, runs: slots[position - 1] ?? [] }
          }
        }
      }
    }

    const training: StampExample[] = []
    for await (const card of examples(train))
      training.push({ runs: card.runs, number: card.number })
    const reader = buildStampReader(training)
    if (targets) {
      const asset = evaluate[0]!
      const file = join(directory, String(asset) + '.pdf')
      await checkRollChecksum(file, sources.get(asset)!.sha256)
      for (const frame of targets) {
        const source = pathToFileURL(file)
        source.hash = 'page=' + frame.page_number
        const { slots, size, resample } = await readSlots(file, asset, frame.page_number)
        const ocr = languages ? (await readOriginalFrame(file, frame.page_number, languages, pageDpi, { readNumbers: true })).ocr : undefined
        const stamps = []
        for (const [index, runs] of slots.entries()) {
          const prediction = reader.read(runs, options.details, min => resample(index, min))
          const evidence = ocr ? await verifyStampEvidence(index + 1, prediction, size, ocr, checkNumber(file, frame.page_number)) : undefined
          stamps.push({ position: index + 1, prediction, comparison: evidence?.comparison, evidence })
        }
        await printAsync(JSON.stringify({ ...frame, source: source.href, asset, train, stamps, stampSize: ocr ? size : undefined, ocr }))
      }
      return
    }
    const combined = languages ? stampEvidenceReport() : undefined
    const report = {
      combined: combined?.totals,
      train, evaluate, training: training.length, used: reader.used,
      cards: 0, exact: 0, different: 0, missing: 0, adjacent: 0, resampled: 0, adjusted: 0, recovered: 0, lost: 0,
    }
    for await (const { file, runs, size, ocr, resample, ...card } of examples(evaluate, true)) {
      const prediction = reader.read(runs, options.details, min => resample(card.position - 1, min))
      const result = !prediction ? 'missing' : prediction.digits === String(card.number) ? 'exact' : 'different'
      const evidence = ocr ? await verifyStampEvidence(card.position, prediction, size, ocr, checkNumber(file, card.page)) : undefined
      if (evidence)
        combined?.count(evidence, card.number)
      report.cards++
      report[result]++
      if (prediction?.adjacent)
        report.adjacent++
      const retry = prediction?.resampled
      if (retry)
        report.resampled++
      const original = retry?.original ?? prediction?.fitted
      if (prediction && original !== prediction.digits) {
        report.adjusted++
        if (result === 'exact')
          report.recovered++
        else if (original === String(card.number))
          report.lost++
      }
      if (options.details)
        await printAsync(JSON.stringify({ ...card, prediction, result, evidence, stampSize: ocr ? size : undefined, ocrSize: ocr?.size }))
    }
    await printAsync(JSON.stringify(report))
  },
})
