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
  splitHtrTrainingPairs,
  trainingDir,
} from '../Lib/nsdap-htr'

interface TrainOptions {
  field: string
  epochs: number
  validation: number
  minPairs: number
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
    .option('--min-pairs <n>', 'Minimum confirmed pairs required (500 recommended; lower allowed when fine-tuning --base)', { default: MIN_TRAINING_PAIRS })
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
      const exportedPaths: string[] = []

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
        const exportedPath = `${dir}/${stem}.png`
        await Bun.write(exportedPath, source)
        await Bun.write(`${dir}/${stem}.gt.txt`, `${text}\n`)
        exportedPaths.push(exportedPath)
        exported++
      }

      log.info('')
      log.info(`  confirmed readings  ${rows.length}`)
      log.info(`  exported pairs      ${exported}`)
      log.info(`  crop missing        ${missingCrop}`)
      log.info(`  no text             ${emptyText}`)

      const requestedFloor = Math.max(50, Number(options.minPairs) || MIN_TRAINING_PAIRS)
      const requiredPairs = options.base ? requestedFloor : Math.max(requestedFloor, MIN_TRAINING_PAIRS)

      if (exported < requiredPairs) {
        log.warn('')
        log.warn(`Not enough to train on: ${exported} of ${requiredPairs} pairs.`)
        if (!options.base && exported >= 150)
          log.info('Tip: pass `--base <model.mlmodel> --min-pairs 150` to fine-tune an early evaluation checkpoint.')
        log.info('Train and compare again at 500, 750, and 1,000 confirmed readings.')
        log.info(`Transcribe more at /transcribe — ${requiredPairs - exported} to go.`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const split = splitHtrTrainingPairs(exportedPaths, validationPercent)

      if (!split) {
        log.error('Could not create nonempty deterministic training and validation sets.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const trainingManifest = `${dir}/training.lst`
      const evaluationManifest = `${dir}/evaluation.lst`
      await Bun.write(trainingManifest, `${split.training.join('\n')}\n`)
      await Bun.write(evaluationManifest, `${split.evaluation.join('\n')}\n`)

      log.info(`  training manifest   ${split.training.length}`)
      log.info(`  evaluation manifest ${split.evaluation.length}`)

      if (options.dryRun) {
        log.success(`${exported} pairs and deterministic manifests are ready in ${dir}. Re-run without --dry-run to train.`)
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
        '-t',
        trainingManifest,
        '-e',
        evaluationManifest,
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

      log.info('')
      log.info(`Training on ${split.training.length} pairs for ${options.epochs} epochs; evaluating on ${split.evaluation.length}.`)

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
