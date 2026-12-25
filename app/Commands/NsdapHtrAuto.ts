import type { CLI } from '@stacksjs/types'
import type { GroundTruthPair } from '../Lib/nsdap-htr-eval'
import type { VisionProvider } from '../Lib/nsdap-htr-vision'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { buildFamilyLexicon, cropDir, htrModel, readBatchWithZigOcr, readWithZigOcr } from '../Lib/nsdap-htr'
import {
  evaluateTranscriptions,
  parseGroundTruthJsonl,
  partitionAndSelectExemplars,
  serializeGroundTruthJsonl,
} from '../Lib/nsdap-htr-eval'
import { detectVisionProvider, readCropWithVision } from '../Lib/nsdap-htr-vision'

interface AutoOptions {
  eval: boolean
  export?: string
  import?: string
  provider: string
  model?: string
  fewShot: number
  validation: number
  limit: number
  field: string
  beamWidth: number
  int8: boolean
  noLexicon: boolean
  promoteMinConfidence?: number
  dryRun: boolean
}

async function loadConfirmedGroundTruth(field: string): Promise<GroundTruthPair[]> {
  let query = HtrSample.where('status', 'done')
  if (field)
    query = query.where('field', field)

  const rows = await query.orderBy('id', 'asc').get()
  const list = Array.isArray(rows) ? rows : [rows].filter(Boolean)
  const out: GroundTruthPair[] = []

  for (const row of list) {
    const text = String(row.transcription ?? '').trim()
    const file = String(row.crop_key ?? '').split('/').pop() ?? ''
    if (!text || !file)
      continue
    const fullPath = `${cropDir()}/${file}`
    if (!(await Bun.file(fullPath).exists()))
      continue
    out.push({
      cropKey: String(row.crop_key),
      cropPath: fullPath,
      field: String(row.field ?? 'name'),
      transcription: text,
      transcribedBy: row.transcribed_by ? String(row.transcribed_by) : null,
      transcribedAt: row.transcribed_at ? String(row.transcribed_at) : null,
    })
  }

  return out
}

/**
 * Evaluate and run automated handwriting transcription using the family's
 * confirmed ground truth as few-shot exemplars and validation benchmarks.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:htr:auto', 'Evaluate and run few-shot vision / zig-ocr HTR auto-transcription')
    .option('--eval', 'Measure CER, WER, and exact accuracy on the held-out family validation split', { default: false })
    .option('--export <path>', 'Export confirmed family transcriptions to JSONL')
    .option('--import <path>', 'Import confirmed family transcriptions from JSONL into htr_samples')
    .option('--provider <name>', 'auto | gemini | anthropic | openai | zig-ocr | ensemble', { default: 'auto' })
    .option('--model <id>', 'Override the vision model id')
    .option('--few-shot <n>', 'Family-confirmed exemplars included per vision request', { default: 8 })
    .option('--validation <n>', 'Held-out validation percent for --eval', { default: 15 })
    .option('--limit <n>', 'Maximum pending crops to auto-transcribe', { default: 100 })
    .option('--field <name>', 'Filter to one field', { default: '' })
    .option('--beam-width <n>', 'CTC prefix beam width for zig-ocr', { default: 5 })
    .option('--int8', 'Quantize zig-ocr weights to INT8 in-place for faster CPU inference', { default: false })
    .option('--no-lexicon', 'Disable automatic training-split OcrLexicon shallow fusion', { default: false })
    .option('--promote-min-confidence <n>', 'Auto-confirm readings at or above this confidence (0-100)')
    .option('--dry-run', 'Show what would be written without modifying the database', { default: false })
    .example('buddy nsdap:htr:auto --eval --provider gemini')
    .example('buddy nsdap:htr:auto --limit 200 --few-shot 10')
    .example('buddy nsdap:htr:auto --export family-labels.jsonl')
    .action(async (options: AutoOptions) => {
      if (options.export) {
        const rows = await HtrSample.where('status', 'done').orderBy('id', 'asc').get()
        const list = (Array.isArray(rows) ? rows : [rows].filter(Boolean))
          .filter((r: any) => String(r.transcription ?? '').trim().length > 0)
          .map((r: any) => ({
            crop_key: String(r.crop_key),
            field: String(r.field ?? 'name'),
            transcription: String(r.transcription).trim(),
            status: 'done',
            transcribed_by: r.transcribed_by ? String(r.transcribed_by) : null,
            transcribed_at: r.transcribed_at ? String(r.transcribed_at) : null,
          }))

        await Bun.write(options.export, serializeGroundTruthJsonl(list))
        log.success(`Exported ${list.length} confirmed transcription(s) to ${options.export}.`)
        await log.flush()
        process.exit(ExitCode.Success)
      }

      if (options.import) {
        const file = Bun.file(options.import)
        if (!(await file.exists())) {
          log.error(`File not found: ${options.import}`)
          await log.flush()
          process.exit(ExitCode.FatalError)
        }

        const imported = parseGroundTruthJsonl(await file.text())
        let created = 0
        let updated = 0

        for (const row of imported) {
          const existing = await HtrSample.where('crop_key', row.crop_key).first()
          if (options.dryRun) {
            if (existing) updated++
            else created++
            continue
          }

          if (existing) {
            await existing.update({
              transcription: row.transcription,
              status: row.status,
              transcribed_by: row.transcribed_by ?? existing.transcribed_by,
              transcribed_at: row.transcribed_at ?? new Date().toISOString(),
            })
            updated++
          }
          else {
            await HtrSample.create({
              field: row.field,
              crop_key: row.crop_key,
              transcription: row.transcription,
              status: row.status,
              transcribed_by: row.transcribed_by ?? 'import',
              transcribed_at: row.transcribed_at ?? new Date().toISOString(),
            })
            created++
          }
        }

        log.success(`${options.dryRun ? 'Dry run' : 'Imported'}: ${created} created, ${updated} updated.`)
        await log.flush()
        process.exit(ExitCode.Success)
      }

      const groundTruth = await loadConfirmedGroundTruth(options.field)
      const { training, exemplars, evaluation } = partitionAndSelectExemplars(groundTruth, {
        validationPercent: Number(options.validation) || 15,
        fewShotCount: Number(options.fewShot) || 8,
      })

      const isLocalHtr = options.provider === 'zig-ocr' || options.provider === 'kraken'
      const useLocalHtr = isLocalHtr || options.provider === 'ensemble'
      const visionPreference = (options.provider === 'gemini' || options.provider === 'anthropic' || options.provider === 'openai')
        ? options.provider as VisionProvider
        : undefined
      const detectedVision = isLocalHtr ? null : detectVisionProvider(visionPreference)

      if (!useLocalHtr && !detectedVision) {
        log.error('No vision API key configured. Set GEMINI_API_KEY, ANTHROPIC_API_KEY, or OPENAI_API_KEY, or pass --provider zig-ocr.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      if (useLocalHtr && !htrModel()) {
        log.error('No zig-ocr model (.safetensors / .mlmodel / .traineddata) found under storage/htr/models.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.info(`Family ground truth: ${groundTruth.length} confirmed pair(s); ${exemplars.length} few-shot exemplar(s).`)

      if (options.eval) {
        if (evaluation.length === 0) {
          log.error('Need confirmed family transcriptions with local crop images to run --eval.')
          await log.flush()
          process.exit(ExitCode.FatalError)
        }

        const sample = evaluation.slice(0, Math.max(1, Number(options.limit) || 100))
        const scored: Array<{ cropKey: string, expected: string, predicted: string }> = []

        if (isLocalHtr) {
          const evalLexicon = !options.noLexicon && training.length > 0
            ? buildFamilyLexicon(training.map(p => p.transcription), { includeGermanGivenNames: true })
            : undefined
          try {
            const batch = await readBatchWithZigOcr(
              sample.map((pair, idx) => ({ id: idx, path: pair.cropPath, field: pair.field })),
              {
                beamWidth: Math.max(1, Number(options.beamWidth) || 5),
                lexicon: evalLexicon,
                quantizeInt8: Boolean(options.int8),
                tta: true,
              },
            )
            for (let i = 0; i < sample.length; i++) {
              const pair = sample[i]!
              const predicted = batch[i]?.ok ? batch[i]!.text : ''
              scored.push({ cropKey: pair.cropKey, expected: pair.transcription, predicted })
            }
          }
          finally {
            evalLexicon?.close()
          }
        }
        else {
          for (const pair of sample) {
            const predicted = detectedVision
              ? (await readCropWithVision(pair.cropPath, {
                  provider: detectedVision.provider,
                  model: options.model,
                  field: pair.field,
                  exemplars,
                }))?.text ?? ''
              : ''
            scored.push({ cropKey: pair.cropKey, expected: pair.transcription, predicted })
          }
        }

        const summary = evaluateTranscriptions(scored)
        log.info('')
        log.info(`  evaluated          ${summary.total}`)
        log.info(`  exact match        ${(summary.exactMatchRate * 100).toFixed(1)}% (${summary.exactMatches}/${summary.total})`)
        log.info(`  case-insensitive   ${(summary.caseInsensitiveMatchRate * 100).toFixed(1)}%`)
        log.info(`  CER                ${(summary.cer * 100).toFixed(2)}%`)
        log.info(`  WER                ${(summary.wer * 100).toFixed(2)}%`)

        if (summary.worstMismatches.length > 0) {
          log.info('')
          log.info('  Sample mismatches:')
          for (const m of summary.worstMismatches.slice(0, 8))
            log.info(`    ${m.cropKey}: expected "${m.expected}" vs predicted "${m.predicted}"`)
        }

        await log.flush()
        process.exit(ExitCode.Success)
      }

      let query = HtrSample.where('status', 'pending')
      if (options.field)
        query = query.where('field', options.field)

      const pendingRows = await query.orderBy('id', 'asc').limit(Math.max(1, Number(options.limit) || 100)).get()
      const pending = Array.isArray(pendingRows) ? pendingRows : [pendingRows].filter(Boolean)

      const promoteFloor = options.promoteMinConfidence !== undefined
        ? Math.min(Math.max(Number(options.promoteMinConfidence), 50), 100)
        : null

      let guessed = 0
      let promoted = 0
      let skipped = 0

      const liveLexicon = useLocalHtr && !options.noLexicon
        ? buildFamilyLexicon(groundTruth.map(p => p.transcription), { includeGermanGivenNames: true })
        : undefined
      const beamWidth = Math.max(1, Number(options.beamWidth) || 5)

      try {
        for (const row of pending) {
          const file = String(row.crop_key ?? '').split('/').pop() ?? ''
          const cropPath = file ? `${cropDir()}/${file}` : ''
          if (!cropPath || !(await Bun.file(cropPath).exists())) {
            skipped++
            continue
          }

          const localHtrRes = useLocalHtr
            ? await readWithZigOcr(cropPath, {
                field: String(row.field ?? 'name'),
                beamWidth,
                lexicon: liveLexicon,
                quantizeInt8: Boolean(options.int8),
                tta: true,
              })
            : null
          const visionRes = detectedVision
            ? await readCropWithVision(cropPath, {
                provider: detectedVision.provider,
                model: options.model,
                field: String(row.field ?? 'name'),
                exemplars,
              })
            : null

          const text = visionRes?.text || localHtrRes?.text || ''
          if (!text) {
            skipped++
            continue
          }

          const ensembleAgree = Boolean(
            localHtrRes?.text
            && visionRes?.text
            && localHtrRes.text.trim() === visionRes.text.trim(),
          )
          const shouldPromote = promoteFloor !== null && (
            ensembleAgree
            || (visionRes !== null && !visionRes.illegible && !visionRes.badCrop && visionRes.confidence >= promoteFloor)
          )

          if (!options.dryRun) {
            if (shouldPromote) {
              await row.update({
                machine_guess: text,
                transcription: text,
                status: 'done',
                transcribed_at: new Date().toISOString(),
                transcribed_by: ensembleAgree
                  ? `htr:ensemble:${visionRes?.model ?? 'vision'}`
                  : `htr:auto:${visionRes?.model ?? 'zig-ocr'}`,
              })
            }
            else {
              await row.update({ machine_guess: text })
            }
          }

          if (shouldPromote) promoted++
          else guessed++
        }
      }
      finally {
        liveLexicon?.close()
      }

      log.info('')
      log.info(`  machine_guess set   ${guessed}`)
      log.info(`  auto-promoted       ${promoted}`)
      log.info(`  skipped / empty     ${skipped}`)
      log.success(options.dryRun ? 'Dry run complete.' : 'Auto-transcription batch complete. Review at /review.')
      await log.flush()
      process.exit(ExitCode.Success)
    })
}
