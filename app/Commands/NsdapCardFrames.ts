import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { frameOcrEvidence } from '../Lib/nsdap-card-layout'
import { originalFrames } from '../Lib/nsdap-card-queue'
import { readPngDimensionsFromBytes } from '../Lib/nsdap-htr-preprocess'
import { availableLanguages, checkRollChecksum, ocrLanguages, recognizePageWordsBytes, renderPageBytes } from '../Lib/nsdap-ocr'
import { getReadDatabase } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:cards:frames',
  description: 'Review original PDF frames in order without showing prior transcriptions',
  options: {
    '--asset <id>': { description: 'Registered roll asset', type: [Number] },
    '--pdf <file>': { description: 'Local copy of the original PDF' },
    '--start <page>': { description: 'First PDF page (one-based)', type: [Number], default: 1 },
    '--limit <n>': { description: 'Maximum number of pages', type: [Number], default: 10 },
    '--images <dir>': { description: 'Also render whole frames in a new private directory' },
    '--ocr': { description: 'Include fresh whole-page OCR and located name lines for comparison', default: false },
  },
  async handle(options) {
    if (!options.pdf || !options.asset)
      throw new Error('Provide --asset and --pdf')
    const frames = originalFrames(getReadDatabase(), Number(options.asset), Number(options.start), Number(options.limit))
    if (!frames.length)
      return
    const pdf = resolve(String(options.pdf))
    await checkRollChecksum(pdf, frames[0]!.asset_sha256)
    const output = options.images ? resolve(String(options.images)) : null
    const languages = options.ocr ? ocrLanguages(await availableLanguages()) : null
    if (output)
      await mkdir(output, { mode: 0o700 })
    for (const frame of frames) {
      const source = pathToFileURL(pdf)
      source.hash = 'page=' + frame.page_number
      let image: string | undefined
      let ocr
      if (output || languages) {
        const bytes = await renderPageBytes(pdf, frame.page_number, 200)
        if (!bytes)
          throw new Error('Failed to render original page ' + frame.page_number)
        if (languages) {
          const size = readPngDimensionsFromBytes(bytes)
          if (!size)
            throw new Error('Invalid frame dimensions on page ' + frame.page_number)
          const result = await recognizePageWordsBytes(bytes, languages, 'auto', { threads: 1 })
          if (result.error)
            throw new Error('OCR failed on page ' + frame.page_number + ' - ' + result.error)
          ocr = { languages, text: result.text, ...frameOcrEvidence(result.words, size) }
        }
        if (output) {
          image = join(output, String(frame.page_number).padStart(5, '0') + '.png')
          await writeFile(image, bytes, { flag: 'wx', mode: 0o600 })
        }
      }
      await printAsync(JSON.stringify({ ...frame, source: source.href, image, ocr }))
    }
  },
})
