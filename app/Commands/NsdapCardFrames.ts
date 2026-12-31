import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { OcrModel, projectInkRowsBytes } from 'zig-ocr'
import { readOriginalFrame } from '../Lib/nsdap-card-frame'
import { frameNameReviewMode, originalFrameSelection } from '../Lib/nsdap-card-queue'
import { frameInkGrid, frameInkLayout, repeatInk, repeatPages, repeatRadius, reviewFrames } from '../Lib/nsdap-card-repeat'
import { FrameRenders } from '../Lib/nsdap-frame-renders'
import { cropDir, extractRollSurnamesFromPages } from '../Lib/nsdap-htr'
import { readPngDimensionsFromBytes } from '../Lib/nsdap-htr-preprocess'
import { frameReviewStrips } from '../Lib/nsdap-htr-review'
import { availableLanguages, checkRollChecksum, ocrLanguages } from '../Lib/nsdap-ocr'
import { getReadDatabase } from '../Lib/nsdap-search'
import { locateStrip, matchingInk, nameCoverage } from '../Lib/nsdap-strip-match'
import { readRollPages } from '../Lib/nsdap-transcription'

export default defineCommand({
  name: 'nsdap:cards:frames',
  description: 'Review original PDF frames in order without showing prior transcriptions',
  options: {
    '--asset <id>': { description: 'Registered roll asset', type: [Number] },
    '--pdf <file>': { description: 'Local copy of the original PDF' },
    '--start <page>': { description: 'First PDF page (one-based)', type: [Number], default: 1 },
    '--limit <n>': { description: 'Maximum number of pages', type: [Number], default: 10 },
    '--missing-ocr': { description: 'Review unclaimed registered pages without a recorded OCR driver or text', default: false },
    '--missing-readings': { description: 'Find positioned name labels without a reading on the same card', default: false },
    '--single': { description: 'Check the opposite position on unclaimed pages with one located card', default: false },
    '--pending-names': { description: 'Read only pages with unclaimed names awaiting review', default: false },
    '--recheck-names': { description: 'Revisit original pages with completed AI name readings', default: false },
    '--complete-names': { description: 'Review original pages with positioned surname-only readings', default: false },
    '--field <field>': 'Select the field for name review (name, geborene or verehelichte)',
    '--unlocated': { description: 'Only include strips without a recorded card position', default: false },
    '--match-strips': { description: 'Locate samples on the original page by comparing ink', default: false },
    '--check-layout': { description: 'Estimate whether the original frame shows centered or stacked forms', default: false },
    '--check-repeats': { description: 'Compare each frame with the two PDF pages on each side', default: false },
    '--repeat-radius <n>': { description: 'Check for repeats within this many pages on each side (1-32)', type: [Number] },
    '--prefetch': { description: 'Render one PNG ahead during review (up to 300 dpi)', default: false },
    '--dpi <n>': { description: 'Resolution for whole-page images and OCR', type: [Number], default: 200 },
    '--images <dir>': { description: 'Also render whole frames in a new private directory' },
    '--read-numbers': { description: 'Check each located number against two close-ups from the original PDF', default: false },
    '--read-names': { description: 'Include whole-page OCR and a second reading of each name from the PDF', default: false },
    '--handwriting <model>': { description: 'Include an independent handwriting reading with this local zig-ocr model' },
    '--roll-context': { description: 'Include --read-names and a separate suggestion using printed surnames from this roll', default: false },
    '--ocr': { description: 'Include whole-page OCR with located names, occupations and membership numbers', default: false },
  },
  async handle(options) {
    if (!options.pdf || !options.asset)
      throw new Error('Provide --asset and --pdf')
    const checkRepeats = options.checkRepeats || options.repeatRadius !== undefined
    const radius = repeatRadius(options.repeatRadius === undefined ? undefined : Number(options.repeatRadius))
    const selection = {
      single: options.single, missingOcr: options.missingOcr, missingReadings: options.missingReadings,
      pendingNames: options.pendingNames, recheckNames: options.recheckNames,
      completeNames: options.completeNames, field: options.field, unlocated: options.unlocated,
    }
    const mode = frameNameReviewMode(selection)
    if (options.matchStrips && (!mode || Number(options.dpi) < 100))
      throw new Error('--match-strips requires a name review mode and at least 100 dpi')
    const db = getReadDatabase()
    const asset = Number(options.asset)
    const { frames, pageCount } = originalFrameSelection(db, asset, Number(options.start), Number(options.limit), selection)
    if (!frames.length)
      return
    const pdf = resolve(String(options.pdf))
    const dpi = Number(options.dpi)
    function* orderedPages() {
      if (checkRepeats && pageCount !== undefined) {
        for (const { page } of repeatPages(frames, pageCount, radius))
          yield page
      }
      else {
        for (const frame of frames)
          yield frame.page_number
      }
    }
    await using queue = options.prefetch ? new FrameRenders(pdf, dpi, orderedPages()) : undefined
    await checkRollChecksum(pdf, frames[0]!.asset_sha256)
    const output = options.images ? resolve(String(options.images)) : null
    const pageSurnames = options.rollContext ? extractRollSurnamesFromPages(readRollPages(asset, db)) : undefined
    using handwriting = options.handwriting ? OcrModel.load(resolve(String(options.handwriting))) : undefined
    const readNames = Boolean(options.readNames || options.rollContext)
    const readNumbers = Boolean(options.readNumbers)
    const languages = options.ocr || readNames || readNumbers || handwriting ? ocrLanguages(await availableLanguages()) : null
    if (output)
      await mkdir(output, { mode: 0o700 })
    const reviews = reviewFrames(frames, checkRepeats ? pageCount : undefined, async (page, frame) => {
      const rendered = output || languages || checkRepeats || options.checkLayout || options.matchStrips
        ? await readOriginalFrame(pdf, page, frame ? languages : null, dpi, { queue, readNames, readNumbers, pageSurnames, handwriting })
        : undefined
      let ink
      let inkLayout
      if ((checkRepeats || options.checkLayout) && rendered) {
        const size = readPngDimensionsFromBytes(rendered.bytes)
        if (!size)
          throw new Error('Invalid frame dimensions on page ' + page)
        const grid = frameInkGrid(size, (area, bands) => projectInkRowsBytes(rendered.bytes, area, 160, bands))
        if (checkRepeats)
          ink = repeatInk(grid)
        if (options.checkLayout && frame)
          inkLayout = frameInkLayout(size, grid)
      }
      if (!frame)
        return { ink }
      let stripMatches
      if (options.matchStrips && frame.nara_page_id && rendered) {
        const pageInk = matchingInk(rendered.bytes, rendered.dpi)
        const samples = frameReviewStrips(db, cropDir(), asset, frame, options.field, options.unlocated, mode)
        stripMatches = samples.map(({ id, bytes, crop_sha256, review }) => {
          const strip = matchingInk(bytes, 600)
          const match = pageInk && strip ? locateStrip(pageInk, strip, rendered.dpi) : null
          const coverage = rendered.ocr && (!options.field || options.field === 'name')
            ? nameCoverage(match, review.card_position, rendered.ocr.names)
            : undefined
          return { id, crop_sha256, review, match, nameCoverage: coverage }
        })
      }
      const source = pathToFileURL(pdf)
      source.hash = 'page=' + page
      let image: string | undefined
      if (output && rendered) {
        queue?.verify()
        image = join(output, String(frame.page_number).padStart(5, '0') + '.png')
        await writeFile(image, rendered.bytes, { flag: 'wx', mode: 0o600 })
      }
      return {
        ink,
        output: {
          ...frame, source: source.href, image, dpi: rendered?.dpi, inkLayout,
          renderer: rendered?.renderer, pngSha256: rendered?.pngSha256, stripMatches, ocr: rendered?.ocr,
        },
      }
    }, radius)
    for await (const review of reviews) {
      queue?.verify()
      await printAsync(JSON.stringify(review))
    }
  },
})
