import type { CLI } from '@stacksjs/types'
import { mkdir, rm } from 'node:fs/promises'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import {
  cropDir,
  krakenTrainingPartition,
  MIN_TRAINING_PAIRS,
  modelDir,
  ocrCliPath,
  trainingDir,
} from '../Lib/nsdap-htr'
import { isPartialNameReference } from '../Lib/nsdap-htr-eval'
import {
  isNoisyGroundTruthLabel,
  isSliverDimensions,
  preprocessCropBatch,
  readPngDimensions,
} from '../Lib/nsdap-htr-preprocess'
import { partitionConfirmedSamples } from '../Lib/nsdap-transcription'

interface TrainOptions {
  field: string
  epochs: number
  validation: number
  minPairs: number
  batchSize: number
  lrate: number
  workers: number
  threads: number
  base?: string
  raw: boolean
  dryRun: boolean
}

/**
 * Train or fine-tune a `zig-ocr` handwriting model on confirmed readings.
 *
 * Filters out degenerate narrow sliver crops and printed-label stubs (`e:`),
 * preprocesses strips into clean single-line images matching inference time,
 * and partitions pairs deterministically via SHA-256 hash bucketing so CER/WER
 * stays comparable across checkpoints.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:htr:train', 'Train or fine-tune a handwriting model on confirmed readings')
    .option('--field <name>', 'Only train on one field', { default: '' })
    .option('--epochs <n>', 'Training epochs', { default: 20 })
    .option('--validation <n>', 'Target percentage of rolls held back for validation', { default: 15 })
    .option('--min-pairs <n>', 'Minimum confirmed pairs required (500 recommended; lower allowed when fine-tuning --base)', { default: MIN_TRAINING_PAIRS })
    .option('--batch-size <n>', 'Mini-batch size', { default: 4 })
    .option('--lrate <n>', 'Learning rate (0.0002 recommended when fine-tuning --base)', { default: 0.0002 })
    .option('--workers <n>', 'Data loader workers (0 keeps RAM low on shared hosts)', { default: 0 })
    .option('--threads <n>', 'OpenMP/BLAS thread pool size', { default: 4 })
    .option('--base <path>', 'Fine-tune from an existing .mlmodel or .safetensors model')
    .option('--raw', 'Skip crop preprocessing and export raw strips directly', { default: false })
    .option('--dry-run', 'Export the pairs and report, without training', { default: false })
    .example('buddy nsdap:htr:train --base storage/htr/base_models/McCATMuS_nfd_nofix_V1.mlmodel --min-pairs 150')
    .action(async (options: TrainOptions) => {
      const ocrBin = ocrCliPath()
      const validationPercent = Number(options.validation)
      const trainingPartition = krakenTrainingPartition(validationPercent)

      if (trainingPartition === null) {
        log.error('--validation must be a percentage from 5 through 40.')
        await log.flush()
        process.exit(ExitCode.InvalidArgument)
      }

      if (!ocrBin && !options.dryRun) {
        log.error('zig-ocr `ocr` binary not found. Run `pantry install` / `bun install` to install zig-ocr.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const { samples: rows, excluded } = partitionConfirmedSamples(options.field, validationPercent)

      const dir = trainingDir()
      await rm(dir, { recursive: true, force: true })
      await mkdir(dir, { recursive: true })

      let exported = 0
      let missingCrop = 0
      let noisyLabel = 0
      let partialNames = 0
      let sliverCrop = 0
      const partitions = new Map<string, 'training' | 'evaluation'>()
      const pendingJobs: Array<{ src: string, dst: string, gtPath: string, text: string }> = []

      for (const row of rows) {
        const text = String(row.transcription ?? '').normalize('NFC').trim()

        if (isNoisyGroundTruthLabel(text)) {
          noisyLabel++
          continue
        }

        if (isPartialNameReference(row.field, text)) {
          partialNames++
          continue
        }

        const file = String(row.crop_key ?? '').split('/').pop()

        if (!file) {
          missingCrop++
          continue
        }

        const srcPath = `${cropDir()}/${file}`
        const source = Bun.file(srcPath)

        if (!(await source.exists())) {
          missingCrop++
          continue
        }

        const dims = await readPngDimensions(srcPath)
        if (dims && isSliverDimensions(dims.width, dims.height)) {
          sliverCrop++
          continue
        }

        const stem = file.replace(/\.png$/i, '')
        const dst = `${dir}/${stem}.png`
        if (partitions.has(dst))
          throw new Error('Duplicate training crop filename')
        partitions.set(dst, row.partition)
        pendingJobs.push({
          src: srcPath,
          dst,
          gtPath: `${dir}/${stem}.gt.txt`,
          text,
        })
      }

      const exportedPaths: string[] = []

      if (options.raw) {
        for (const job of pendingJobs) {
          await Bun.write(job.dst, Bun.file(job.src))
          await Bun.write(job.gtPath, `${job.text}\n`)
          exportedPaths.push(job.dst)
          exported++
        }
      }
      else {
        const results = await preprocessCropBatch(pendingJobs.map(j => ({ src: j.src, dst: j.dst })))
        const bySrc = new Map(results.map(r => [r.src, r]))

        for (const job of pendingJobs) {
          const res = bySrc.get(job.src)
          if (res?.ok) {
            await Bun.write(job.gtPath, `${job.text}\n`)
            exportedPaths.push(job.dst)
            exported++
          }
          else if (res?.reason === 'sliver') {
            sliverCrop++
          }
          else {
            // Fallback to raw strip if card-strip preprocessing fails on this sample.
            await Bun.write(job.dst, Bun.file(job.src))
            await Bun.write(job.gtPath, `${job.text}\n`)
            exportedPaths.push(job.dst)
            exported++
          }
        }
      }

      log.info('')
      log.info(`  roll split          htr-roll-v1 (${excluded} excluded for missing provenance or conflicting sources)`)
      log.info(`  confirmed readings  ${rows.length}`)
      log.info(`  exported pairs      ${exported}`)
      log.info(`  sliver crops        ${sliverCrop}`)
      log.info(`  noisy/empty labels  ${noisyLabel}`)
      log.info(`  partial names       ${partialNames}`)
      log.info(`  crop missing        ${missingCrop}`)

      const requestedFloor = Math.max(50, Number(options.minPairs) || MIN_TRAINING_PAIRS)
      const requiredPairs = options.base ? requestedFloor : Math.max(requestedFloor, MIN_TRAINING_PAIRS)

      if (exported < requiredPairs) {
        log.warn('')
        log.warn(`Not enough to train on: ${exported} of ${requiredPairs} pairs.`)
        if (!options.base && exported >= 150)
          log.info('Tip: pass `--base <model.mlmodel> --min-pairs 150` to fine-tune an early evaluation checkpoint.')
        log.info('Train and compare again at 500, 750, and 1,000 confirmed readings.')
        log.info(`Transcribe more at /transcribe -- ${requiredPairs - exported} to go.`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const split = {
        training: exportedPaths.filter(file => partitions.get(file) === 'training').sort(),
        evaluation: exportedPaths.filter(file => partitions.get(file) === 'evaluation').sort(),
      }

      if (!split.training.length || !split.evaluation.length) {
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

      const epochs = Math.max(5, Number(options.epochs) || 20)
      const batchSize = Math.max(1, Number(options.batchSize) || 4)
      const lrate = Number(options.lrate) || (options.base ? 0.0002 : 0.001)
      const threads = Math.max(1, Number(options.threads) || 4)
      const output = `${modelDir()}/nsdap`

      const args = [
        ocrBin as string,
        'train',
        '-t',
        trainingManifest,
        '-e',
        evaluationManifest,
        '-o',
        output,
        '--epochs',
        String(epochs),
        '--batch-size',
        String(batchSize),
        '--lrate',
        String(lrate),
        '--weight-decay',
        '0.0001',
        '--warmup',
        '25',
        '--schedule',
        'cosine',
        '--ema',
        '0.999',
        '--lag',
        '6',
        '--threads',
        String(threads),
        '--augment',
      ]

      if (options.base)
        args.push('--base', options.base, '--resize', 'union', '--freeze-backbone', '250')

      log.info('')
      log.info(`Training with zig-ocr on ${split.training.length} pairs for ${epochs} epochs; evaluating on ${split.evaluation.length}.`)

      const proc = Bun.spawn(args, {
        stdout: 'inherit',
        stderr: 'inherit',
      })
      const code = await proc.exited

      if (code !== 0) {
        log.error(`ocr train exited ${code}. The model was not written.`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.success(`Model written under ${modelDir()}.`)
      log.info('Run `buddy nsdap:htr:read` to apply it to the cards it has not seen.')

      await log.flush()
      process.exit(ExitCode.Success)
    })
}
