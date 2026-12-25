import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { OcrLexicon } from 'zig-ocr'
import {
  buildFamilyLexicon,
  cropDir,
  htrModel,
  readBatchWithRollContext,
  readBatchWithZigOcr,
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
      const model = options.model || htrModel() || resolveLanguageModelPath('deu')

      if (!model) {
        log.error('No HTR or printed German zig-ocr model found.')
        log.info('Run `buddy nsdap:ocr:setup --int8` for the printed German model, train a handwriting')
        log.info('model with `buddy nsdap:htr:train`, or pass --model / NSDAP_HTR_MODEL.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.info(`model: ${model.split('/').pop()}`)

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
      if (options.lexicon) {
        lexicon = OcrLexicon.load(options.lexicon)
        log.info(`lexicon: ${options.lexicon} (weight=${lexiconWeight})`)
      }
      else if (options.useConfirmedLexicon) {
        let confirmedQuery = HtrSample.where('status', 'done')
        if (options.field)
          confirmedQuery = confirmedQuery.where('field', options.field)
        const confirmed = await confirmedQuery.get()
        const confirmedList = Array.isArray(confirmed) ? confirmed : [confirmed].filter(Boolean)
        const transcriptions = confirmedList
          .map((row: any) => String(row.transcription ?? '').trim())
          .filter(Boolean)
        if (transcriptions.length > 0) {
          lexicon = buildFamilyLexicon(transcriptions, { includeGermanGivenNames: true })
          log.info(`lexicon: built from ${transcriptions.length} confirmed transcription(s) + historical German given names (weight=${lexiconWeight})`)
        }
      }

      try {
        for (let i = 0; i < queue.length; i += chunkSize) {
          const chunk = queue.slice(i, i + chunkSize)
          const batchItems = chunk.map((item, idx) => ({ id: idx, path: item.path, field: item.field }))
          const batchResults = (options.rollContext && !lexicon)
            ? await readBatchWithRollContext(batchItems, {
                model,
                preprocess: !options.noPreprocess,
                beamWidth,
              })
            : await readBatchWithZigOcr(batchItems, {
                model,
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
              slivers++
              continue
            }

            const text = res?.text?.trim() ?? ''
            if (!text) {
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
