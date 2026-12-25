import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { OcrLexicon } from 'zig-ocr'
import {
  buildFamilyLexicon,
  cropDir,
  extractRollSurnamesFromPages,
  htrModel,
  readBatchWithRollContext,
  readBatchWithZigOcr,
  type RollPageSurnameEntry,
} from '../Lib/nsdap-htr'
import { resolveLanguageModelPath } from '../Lib/nsdap-ocr'

interface ReadOptions {
  limit: number
  field: string
  model?: string
  all: boolean
  batchSize: number
  beamWidth: number
  lexicon?: string
  useConfirmedLexicon: boolean
  rollContext: boolean
  lexiconWeight: number
  tta: boolean
  noPreprocess: boolean
}

/**
 * Read unconfirmed crops with the trained handwriting model via resident
 * in-process `zig-ocr` FFI (zero Python or subprocess overhead).
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:htr:read', 'Read unconfirmed crops with the trained handwriting model')
    .option('--limit <n>', 'Stop after this many crops', { default: 200 })
    .option('--field <name>', 'Only read one field', { default: '' })
    .option('--model <path>', 'Explicit zig-ocr model path (defaults to trained HTR model or printed deu model)')
    .option('--all', 'Also re-read crops that already carry a guess', { default: false })
    .option('--batch-size <n>', 'Crops per progress chunk', { default: 100 })
    .option('--beam-width <n>', 'CTC prefix beam search width (1 = greedy)', { default: 5 })
    .option('--lexicon <path>', 'Optional word list or TSV (word\\tcount) for CTC lexicon shallow fusion')
    .option('--use-confirmed-lexicon', 'Build a resident frequency-weighted lexicon from confirmed family transcriptions + German given names', { default: false })
    .option('--roll-context', 'Enable two-pass alphabetical roll-context surname & German given-name disambiguation', { default: true })
    .option('--lexicon-weight <n>', 'Lexicon shallow-fusion weight', { default: 0.35 })
    .option('--tta', 'Enable multi-view morphological TTA consensus on uncertain crops', { default: true })
    .option('--no-preprocess', 'Read raw crops without single-line preprocessing', { default: false })
    .example('buddy nsdap:htr:read --limit 500')
    .example('buddy nsdap:htr:read --limit 500 --use-confirmed-lexicon')
    .action(async (options: ReadOptions) => {
      const printedModel = resolveLanguageModelPath('deu')
      const trainedModel = htrModel()
      const models = options.model
        ? [options.model]
        : [printedModel, trainedModel].filter((p): p is string => Boolean(p))

      if (models.length === 0) {
        log.error('No HTR or printed German zig-ocr model found.')
        log.info('Run `buddy nsdap:ocr:setup --int8` for the printed German model, train a handwriting')
        log.info('model with `buddy nsdap:htr:train`, or pass --model / NSDAP_HTR_MODEL.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.info(`models: ${models.map(m => m.split('/').pop()).join(' + ')}`)

      let query = HtrSample.where('status', 'pending')

      if (options.field)
        query = query.where('field', options.field)

      const samples = await query.limit(Number(options.limit)).get()
      const rows = Array.isArray(samples) ? samples : [samples].filter(Boolean)

      let read = 0
      let empty = 0
      let skipped = 0
      let missing = 0
      let slivers = 0

      const queue: Array<{ row: any, path: string, field: string }> = []

      for (const row of rows) {
        if (!options.all && String(row.machine_guess ?? '').trim()) {
          skipped++
          continue
        }

        const file = String(row.crop_key ?? '').split('/').pop()
        const path = file ? `${cropDir()}/${file}` : ''

        if (!path || !(await Bun.file(path).exists())) {
          missing++
          continue
        }

        queue.push({ row, path, field: String(row.field ?? 'name') })
      }

      const chunkSize = Math.max(1, Math.min(Number(options.batchSize) || 100, 500))
      const beamWidth = Math.max(1, Number(options.beamWidth) || 5)
      const lexiconWeight = Number.isFinite(Number(options.lexiconWeight)) ? Number(options.lexiconWeight) : 0.35

      let lexicon: OcrLexicon | undefined
      const confirmedByRoll = new Map<string, string[]>()
      if (options.lexicon) {
        lexicon = OcrLexicon.load(options.lexicon)
        log.info(`lexicon: ${options.lexicon} (weight=${lexiconWeight})`)
      }
      else if (options.useConfirmedLexicon || options.rollContext) {
        let confirmedQuery = HtrSample.where('status', 'done')
        if (options.field)
          confirmedQuery = confirmedQuery.where('field', options.field)
        const confirmed = await confirmedQuery.get()
        const confirmedList = Array.isArray(confirmed) ? confirmed : [confirmed].filter(Boolean)
        const transcriptions: string[] = []
        for (const row of confirmedList as any[]) {
          const text = String(row.transcription ?? '').trim()
          if (text.length <= 2)
            continue
          transcriptions.push(text)
          const file = String(row.crop_key ?? '').split('/').pop() ?? ''
          const rm = file.match(/^(\d+)-p\d+-/i)
          if (rm?.[1]) {
            const arr = confirmedByRoll.get(rm[1]) ?? []
            arr.push(text)
            confirmedByRoll.set(rm[1], arr)
          }
        }
        if (options.useConfirmedLexicon && transcriptions.length > 0) {
          lexicon = buildFamilyLexicon(transcriptions, { includeGermanGivenNames: true })
          log.info(`lexicon: built from ${transcriptions.length} confirmed transcription(s) + historical German given names (weight=${lexiconWeight})`)
        }
        else if (confirmedByRoll.size > 0) {
          log.info(`roll-context: seeded ${confirmedByRoll.size} roll(s) with ${transcriptions.length} confirmed transcription(s)`)
        }
      }

      const pageSurnamesByRoll = new Map<string, RollPageSurnameEntry[]>()
      if (options.rollContext && !lexicon && queue.length > 0) {
        const rollIds = new Set<number>()
        for (const item of queue) {
          const file = String(item.row.crop_key ?? '').split('/').pop() ?? ''
          const rm = file.match(/^(\d+)-p\d+-/i)
          if (rm?.[1])
            rollIds.add(Number(rm[1]))
        }
        for (const assetId of rollIds) {
          try {
            const pages = await NaraPage.where('nara_asset_id', assetId).get()
            const pageList = Array.isArray(pages) ? pages : [pages].filter(Boolean)
            const entries = extractRollSurnamesFromPages(
              pageList.map((p: any) => ({
                pageNumber: Number(p.page_number ?? 0),
                rawText: String(p.raw_text ?? ''),
              })),
            )
            if (entries.length > 0)
              pageSurnamesByRoll.set(String(assetId), entries)
          }
          catch {
            continue
          }
        }
        if (pageSurnamesByRoll.size > 0)
          log.info(`roll-context: mined printed surname anchors from nara_pages for ${pageSurnamesByRoll.size} roll(s)`)
      }

      try {
        // When roll-context is active, pass the full queue (up to 1000 crops) so each roll sees
        // all of its own frames together for alphabetical monotonicity and surname harvesting.
        const effectiveChunk = (options.rollContext && !lexicon) ? Math.max(chunkSize, queue.length) : chunkSize
        for (let i = 0; i < queue.length; i += effectiveChunk) {
          const chunk = queue.slice(i, i + effectiveChunk)
          const batchItems = chunk.map((item, idx) => ({ id: idx, path: item.path, field: item.field }))
          const batchResults = (options.rollContext && !lexicon)
            ? await readBatchWithRollContext(batchItems, {
                models,
                preprocess: !options.noPreprocess,
                confirmedByRoll: confirmedByRoll.size > 0 ? confirmedByRoll : undefined,
                pageSurnamesByRoll: pageSurnamesByRoll.size > 0 ? pageSurnamesByRoll : undefined,
                beamWidth,
              })
            : await readBatchWithZigOcr(batchItems, {
                models,
                preprocess: !options.noPreprocess,
                beamWidth,
                lexicon,
                lexiconWeight,
                tta: Boolean(options.tta),
              })

          for (let idx = 0; idx < chunk.length; idx++) {
            const item = chunk[idx]!
            const res = batchResults[idx]

            if (res?.reason === 'sliver') {
              if (options.all && String(item.row.machine_guess ?? '').trim())
                await item.row.update({ machine_guess: null })
              slivers++
              continue
            }

            if (res?.reason === 'blank_field_bleed') {
              if (options.all && String(item.row.machine_guess ?? '').trim())
                await item.row.update({ machine_guess: null })
              empty++
              continue
            }

            const text = res?.text?.trim() ?? ''
            const alphaLen = text.replace(/[^A-Za-zÄÖÜäöüß]/g, '').length
            if (!text || alphaLen < 3) {
              if (options.all && String(item.row.machine_guess ?? '').trim())
                await item.row.update({ machine_guess: null })
              empty++
              continue
            }

            await item.row.update({ machine_guess: text })
            read++
          }

          if (read > 0)
            log.info(`  progress: ${Math.min(i + chunk.length, queue.length)}/${queue.length} (${read} read)`)
        }
      }
      finally {
        lexicon?.close()
      }

      log.info('')
      log.info(`  read            ${read}`)
      log.info(`  returned empty  ${empty}`)
      log.info(`  slivers skipped ${slivers}`)
      log.info(`  already guessed ${skipped}`)
      log.info(`  crop missing    ${missing}`)

      if (read === 0) {
        log.warn('Nothing was read. The model produced no text for any crop it was given.')
        log.info('That usually means it needs more confirmed readings before it generalises.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.success('Open /review to confirm or correct these readings.')

      await log.flush()
      process.exit(ExitCode.Success)
    })
}
