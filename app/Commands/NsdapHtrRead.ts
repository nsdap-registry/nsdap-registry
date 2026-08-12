import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { cropDir, krakenModel, krakenPath, readWithKraken } from '../Lib/nsdap-htr'

interface ReadOptions {
  limit: number
  field: string
  all: boolean
}

/**
 * Read unconfirmed crops with the trained model.
 *
 * This is what closes the loop. `nsdap:htr:samples` cuts the fields, a person
 * reads some at /transcribe, `nsdap:htr:train` learns the hand from those, and
 * this applies what was learned to every card nobody has looked at yet.
 *
 * The reading is stored as `machine_guess`, never as `transcription`. It shows
 * up at /review as the engine's attempt with the image beside it, so a person
 * confirms or corrects rather than types from scratch — and each correction is
 * a new training pair that is worth more than a fresh label, because it marks
 * exactly where the model is still wrong.
 *
 * A machine reading of cursive is a lead, not a fact about a named person, and
 * nothing here ever promotes one into the registry on its own.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:htr:read', 'Read unconfirmed crops with the trained handwriting model')
    .option('--limit <n>', 'Stop after this many crops', { default: 200 })
    .option('--field <name>', 'Only read one field', { default: '' })
    .option('--all', 'Also re-read crops that already carry a guess', { default: false })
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
        // A missing model is the normal state before the first training run,
        // so it is explained rather than just refused.
        log.error('No handwriting model found.')
        log.info('Train one with `buddy nsdap:htr:train` once enough cards have been read')
        log.info('at /transcribe, or point NSDAP_HTR_MODEL at an existing .mlmodel.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.info(`model: ${model.split('/').pop()}`)

      // Only cards a person has not settled. A confirmed reading is ground
      // truth and must never be overwritten by a machine.
      let query = HtrSample.where('status', 'pending')

      if (options.field)
        query = query.where('field', options.field)

      const samples = await query.limit(Number(options.limit)).get()
      const rows = Array.isArray(samples) ? samples : [samples].filter(Boolean)

      let read = 0
      let empty = 0
      let skipped = 0
      let missing = 0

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

        const result = await readWithKraken(path)

        if (!result?.text) {
          // Counted, not silent: a model that returns nothing for most crops is
          // a model that needs more training data, and that only shows up as a
          // number here.
          empty++
          continue
        }

        await row.update({ machine_guess: result.text })
        read++

        if (read % 25 === 0)
          log.info(`  read ${read}`)
      }

      log.info('')
      log.info(`  read           ${read}`)
      log.info(`  returned empty ${empty}`)
      log.info(`  already guessed ${skipped}`)
      log.info(`  crop missing   ${missing}`)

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
