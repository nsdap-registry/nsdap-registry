import type { CLI } from '@stacksjs/types'
import { mkdir, rm } from 'node:fs/promises'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import {
  cropDir,
  ketosPath,
  krakenTrainingPartition,
  MIN_TRAINING_PAIRS,
  modelDir,
  trainingDir,
} from '../Lib/nsdap-htr'

interface TrainOptions {
  field: string
  epochs: number
  validation: number
  base?: string
  dryRun: boolean
}

/**
 * Train a handwriting model on the readings a person has confirmed.
 *
 * This is the step that makes the corpus learnable rather than merely readable.
 * Tesseract ships German models trained on print and Fraktur; measured on a
 * real name field the best local configuration returned `Sn` against an actual
 * value of `Gorsler Paul`. That is a model capability gap, so the only way
 * forward is a model trained on this hand, and the only source of truth for
 * that is a person reading the cards at /transcribe and correcting them at
 * /review.
 *
 * Ground truth is written in kraken's own convention: `<name>.png` beside
 * `<name>.gt.txt`. Nothing here invents a label — a sample without a confirmed
 * transcription is skipped, because a guessed label teaches the model to
 * reproduce the guess.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:htr:train', 'Train a handwriting model on confirmed readings')
    .option('--field <name>', 'Only train on one field', { default: '' })
    .option('--epochs <n>', 'Training epochs', { default: 50 })
    .option('--validation <n>', 'Percent of pairs held back for validation', { default: 10 })
    .option('--base <path>', 'Fine-tune from an existing model instead of training from scratch')
    .option('--dry-run', 'Export the pairs and report, without training', { default: false })
    .example('buddy nsdap:htr:train --epochs 80')
    .action(async (options: TrainOptions) => {
      const ketos = ketosPath()
      const validationPercent = Number(options.validation)
      const trainingPartition = krakenTrainingPartition(validationPercent)

      if (trainingPartition === null) {
        log.error('--validation must be a percentage from 5 through 40.')
        await log.flush()
        process.exit(ExitCode.InvalidArgument)
      }

      if (!ketos && !options.dryRun) {
        log.error('ketos not found. Kraken is not installed.')
        log.info(`Expected at ${trainingDir().replace('/training', '')}/venv/bin/ketos`)
        log.info('Install it with: python3 -m venv storage/htr/venv && storage/htr/venv/bin/pip install kraken')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      // Only confirmed readings. `illegible` and `skipped` carry no text, and a
      // pending sample has never been looked at — training on either would put
      // an empty or invented label in front of the model.
      let query = HtrSample.where('status', 'done')

      if (options.field)
        query = query.where('field', options.field)

      const samples = await query.get()
      const rows = Array.isArray(samples) ? samples : [samples].filter(Boolean)

      const dir = trainingDir()
      await rm(dir, { recursive: true, force: true })
      await mkdir(dir, { recursive: true })

      let exported = 0
      let missingCrop = 0
      let emptyText = 0

      for (const row of rows) {
        const text = String(row.transcription ?? '').trim()

        if (!text) {
          emptyText++
          continue
        }

        const file = String(row.crop_key ?? '').split('/').pop()

        if (!file) {
          missingCrop++
          continue
        }

        const source = Bun.file(`${cropDir()}/${file}`)

        if (!(await source.exists())) {
          missingCrop++
          continue
        }

        const stem = file.replace(/\.png$/i, '')
        await Bun.write(`${dir}/${stem}.png`, source)
        await Bun.write(`${dir}/${stem}.gt.txt`, `${text}\n`)
        exported++
      }

      log.info('')
      log.info(`  confirmed readings  ${rows.length}`)
      log.info(`  exported pairs      ${exported}`)
      log.info(`  crop missing        ${missingCrop}`)
      log.info(`  no text             ${emptyText}`)

      if (exported < MIN_TRAINING_PAIRS) {
        // Not an error in the sense of something being broken — it is the
        // honest state of the corpus, reported as a number rather than as a
        // model nobody should trust.
        log.warn('')
        log.warn(`Not enough to train on: ${exported} of ${MIN_TRAINING_PAIRS} pairs.`)
        log.info('This is the first evaluation checkpoint, not a claim that the labels are done.')
        log.info('Train and compare again at 750 and 1,000 confirmed readings.')
        log.info(`Transcribe more at /transcribe — ${MIN_TRAINING_PAIRS - exported} to go.`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      if (options.dryRun) {
        log.success(`${exported} pairs ready in ${dir}. Re-run without --dry-run to train.`)
        await log.flush()
        process.exit(ExitCode.Success)
      }

      await mkdir(modelDir(), { recursive: true })

      const output = `${modelDir()}/nsdap`
      const args = [
        ketos as string,
        'train',
        '-f',
        'path',
        '-o',
        output,
        '-N',
        String(options.epochs),
        '-p',
        // ketos expects the training share (0.9), while our CLI presents the
        // more intuitive held-back validation percentage (10).
        String(trainingPartition),
        // Kraken's own default augmentation. The cards are photographed
        // microfilm: skew, contrast and blur vary far more between frames than
        // the handwriting does, so the model has to see that variation.
        '--augment',
      ]

      // Fine-tuning from a general handwriting model needs far fewer labels
      // than training from scratch, and `both` lets the codec grow for German
      // characters the base model never saw.
      if (options.base)
        args.push('-i', options.base, '--resize', 'both')

      args.push(`${dir}/*.png`)

      log.info('')
      log.info(`Training on ${exported} pairs for ${options.epochs} epochs (${validationPercent}% validation)…`)

      const proc = Bun.spawn(args, { stdout: 'inherit', stderr: 'inherit' })
      const code = await proc.exited

      if (code !== 0) {
        log.error(`ketos exited ${code}. The model was not written.`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.success(`Model written under ${modelDir()}.`)
      log.info('Run `buddy nsdap:htr:read` to apply it to the cards it has not seen.')

      await log.flush()
      process.exit(ExitCode.Success)
    })
}
