import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { OcrModel } from 'zig-ocr'
import { readOriginalFrame } from '../Lib/nsdap-card-frame'
import { originalFrames } from '../Lib/nsdap-card-queue'
import { extractRollSurnamesFromPages } from '../Lib/nsdap-htr'
import { availableLanguages, checkRollChecksum, ocrLanguages } from '../Lib/nsdap-ocr'
import { getReadDatabase } from '../Lib/nsdap-search'
import { readRollPages } from '../Lib/nsdap-transcription'

export default defineCommand({
  name: 'nsdap:cards:frames',
  description: 'Review original PDF frames in order without showing prior transcriptions',
  options: {
    '--asset <id>': { description: 'Registered roll asset', type: [Number] },
    '--pdf <file>': { description: 'Local copy of the original PDF' },
    '--start <page>': { description: 'First PDF page (one-based)', type: [Number], default: 1 },
    '--limit <n>': { description: 'Maximum number of pages', type: [Number], default: 10 },
    '--pending-names': { description: 'Read only pages with unclaimed names awaiting review', default: false },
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
    const db = getReadDatabase()
    const asset = Number(options.asset)
    const frames = originalFrames(db, asset, Number(options.start), Number(options.limit), { pendingNames: options.pendingNames })
    if (!frames.length)
      return
    const pdf = resolve(String(options.pdf))
    await checkRollChecksum(pdf, frames[0]!.asset_sha256)
    const output = options.images ? resolve(String(options.images)) : null
    const pageSurnames = options.rollContext ? extractRollSurnamesFromPages(readRollPages(asset, db)) : undefined
    using handwriting = options.handwriting ? OcrModel.load(resolve(String(options.handwriting))) : undefined
    const readNames = Boolean(options.readNames || options.rollContext)
    const readNumbers = Boolean(options.readNumbers)
    const languages = options.ocr || readNames || readNumbers || handwriting ? ocrLanguages(await availableLanguages()) : null
    if (output)
      await mkdir(output, { mode: 0o700 })
    for (const frame of frames) {
      const source = pathToFileURL(pdf)
      source.hash = 'page=' + frame.page_number
      let image: string | undefined
      const rendered = output || languages ? await readOriginalFrame(pdf, frame.page_number, languages, Number(options.dpi), { readNames, readNumbers, pageSurnames, handwriting }) : undefined
      if (output && rendered) {
        image = join(output, String(frame.page_number).padStart(5, '0') + '.png')
        await writeFile(image, rendered.bytes, { flag: 'wx', mode: 0o600 })
      }
      await printAsync(JSON.stringify({
        ...frame, source: source.href, image, dpi: rendered?.dpi,
        renderer: rendered?.renderer, pngSha256: rendered?.pngSha256, ocr: rendered?.ocr,
      }))
    }
  },
})
