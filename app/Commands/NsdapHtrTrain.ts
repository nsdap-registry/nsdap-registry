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
import {
  isNoisyGroundTruthLabel,
  isSliverDimensions,
  preprocessCropBatch,
  readPngDimensions,
} from '../Lib/nsdap-htr-preprocess'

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
 * Train or fine-tune a Kraken 7.3 handwriting model on confirmed readings.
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
    .option('--validation <n>', 'Percent of pairs held back for validation', { default: 15 })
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
      let noisyLabel = 0
      let sliverCrop = 0
      const pendingJobs: Array<{ src: string, dst: string, gtPath: string, text: string }> = []

      for (const row of rows) {
        const text = String(row.transcription ?? '').normalize('NFC').trim()

        if (isNoisyGroundTruthLabel(text)) {
          noisyLabel++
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
        pendingJobs.push({
          src: srcPath,
          dst: `${dir}/${stem}.png`,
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
            // Fallback to raw strip if Python preprocessor is not available on this host.
            await Bun.write(job.dst, Bun.file(job.src))
            await Bun.write(job.gtPath, `${job.text}\n`)
            exportedPaths.push(job.dst)
            exported++
          }
        }
      }

      log.info('')
      log.info(`  confirmed readings  ${rows.length}`)
      log.info(`  exported pairs      ${exported}`)
      log.info(`  sliver crops        ${sliverCrop}`)
      log.info(`  noisy/empty labels  ${noisyLabel}`)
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

      const epochs = Math.max(5, Number(options.epochs) || 20)
      const batchSize = Math.max(1, Number(options.batchSize) || 4)
      const lrate = Number(options.lrate) || (options.base ? 0.0002 : 0.001)
      const workers = Number.isFinite(Number(options.workers)) ? Math.max(0, Number(options.workers)) : 0
      const threads = Math.max(1, Number(options.threads) || 4)
      const output = `${modelDir()}/nsdap`

      const args = [
        ketos as string,
        '--workers',
        String(workers),
        '--threads',
        String(threads),
        '--device',
        'cpu',
        'train',
        '-f',
        'path',
        '--linetype',
        'bbox',
        '-u',
        'NFC',
        '--weights-format',
        'coreml',
        '-o',
        output,
        '-N',
        String(epochs),
        '--lag',
        '6',
        '-B',
        String(batchSize),
        '-r',
        String(lrate),
        '-w',
        '0.0001',
        '--warmup',
        '25',
        '--schedule',
        'cosine',
        '--cos-max',
        String(epochs),
        '-t',
        trainingManifest,
        '-e',
        evaluationManifest,
        '--augment',
      ]

      // Fine-tuning from a general handwriting model needs far fewer labels
      // than training from scratch; Kraken 7 uses `--resize union` to keep the
      // base alphabet while adding any German characters in the training set,
      // and briefly freezes the backbone while the CTC head adapts.
      if (options.base)
        args.push('-i', options.base, '--resize', 'union', '--freeze-backbone', '250')

      log.info('')
      log.info(`Training on ${split.training.length} pairs for ${epochs} epochs; evaluating on ${split.evaluation.length}.`)

      const proc = Bun.spawn(args, {
        stdout: 'inherit',
        stderr: 'inherit',
        env: { ...process.env, OMP_NUM_THREADS: process.env.OMP_NUM_THREADS || '4' },
      })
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
