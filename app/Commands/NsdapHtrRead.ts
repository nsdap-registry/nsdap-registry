import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import {
  cropDir,
  krakenModel,
  krakenPath,
  readBatchWithKraken,
  readWithKraken,
} from '../Lib/nsdap-htr'

interface ReadOptions {
  limit: number
  field: string
  all: boolean
  batchSize: number
  noPreprocess: boolean
}

/**
 * Read unconfirmed crops with the trained handwriting model.
 *
 * Uses batch single-line Kraken inference (`scripts/htr-read.py`) so the
 * neural network loads once per batch instead of per crop, storing the
 * prediction in `machine_guess` so a human confirms or corrects it at /review.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:htr:read', 'Read unconfirmed crops with the trained handwriting model')
    .option('--limit <n>', 'Stop after this many crops', { default: 200 })
    .option('--field <name>', 'Only read one field', { default: '' })
    .option('--all', 'Also re-read crops that already carry a guess', { default: false })
    .option('--batch-size <n>', 'Crops per model load', { default: 100 })
    .option('--no-preprocess', 'Read raw crops without single-line preprocessing', { default: false })
    .example('buddy nsdap:htr:read --limit 500')
    .action(async (options: ReadOptions) => {
      const kraken = krakenPath()
      const model = krakenModel()

      if (!kraken) {
        log.error('kraken is not installed. Nothing can be read.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      if (!model) {
        log.error('No handwriting model found.')
        log.info('Train one with `buddy nsdap:htr:train` once enough cards have been read')
        log.info('at /transcribe, or point NSDAP_HTR_MODEL at an existing .safetensors or .mlmodel.')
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

      for (let i = 0; i < queue.length; i += chunkSize) {
        const chunk = queue.slice(i, i + chunkSize)
        const batchResults = await readBatchWithKraken(
          chunk.map((item, idx) => ({ id: idx, path: item.path, field: item.field })),
          { model, preprocess: !options.noPreprocess },
        )

        const usedBatch = batchResults.length === chunk.length && batchResults.some(r => r.reason !== 'kraken reader unavailable')

        for (let idx = 0; idx < chunk.length; idx++) {
          const item = chunk[idx]!
          const res = usedBatch
            ? batchResults[idx]
            : await readWithKraken(item.path, { model, preprocess: !options.noPreprocess, field: item.field })

          if (res && 'reason' in res && res.reason === 'sliver') {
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
