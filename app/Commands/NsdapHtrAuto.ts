import type { CLI } from '@stacksjs/types'
import type { GroundTruthPair } from '../Lib/nsdap-htr-eval'
import type { VisionProvider } from '../Lib/nsdap-htr-vision'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { canAutoPromoteZigOcr, snapPerRollSurnameTypo } from '../Lib/nsdap-card-parse'
import { buildFamilyLexicon, cropDir, extractRollSurnamesFromPages, htrModel, readBatchWithZigOcr, readWithZigOcr } from '../Lib/nsdap-htr'
import { getReadDatabase } from '../Lib/nsdap-search'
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
  onlyUnguessed?: boolean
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
    .option('--only-unguessed', 'Only process pending crops that do not yet have a machine_guess', { default: false })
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
      if (options.onlyUnguessed)
        query = query.whereNull('machine_guess')

      const pendingRows = await query.orderBy('id', 'asc').limit(Math.max(1, Number(options.limit) || 100)).get()
      const pending = Array.isArray(pendingRows) ? pendingRows : [pendingRows].filter(Boolean)

      const promoteFloor = options.promoteMinConfidence !== undefined
        ? Math.min(Math.max(Number(options.promoteMinConfidence), 50), 100)
        : null

      let guessed = 0
      let promoted = 0
      let skipped = 0

      const readDb = getReadDatabase()
      // Map nara_page_id -> { assetId, pageNumber, rollInitial } for strict roll-letter
      // AND alphabetical roll-window verification on auto-promoted local `zig-ocr` readings!
      const pageMetaById = new Map<number, { assetId: number, pageNumber: number, rollInitial?: string }>()
      const pageRollRows = readDb.query<{ id: number, asset_id: number, page_number: number, roll_label: string | null }, []>(`
        SELECT p.id AS id, p.nara_asset_id AS asset_id, p.page_number AS page_number, r.roll_label AS roll_label
        FROM nara_pages p
        JOIN nara_assets a ON a.id = p.nara_asset_id
        JOIN nara_rolls r ON r.id = a.nara_roll_id
        WHERE p.id IN (SELECT DISTINCT nara_page_id FROM htr_samples WHERE status = 'pending' AND nara_page_id IS NOT NULL)
      `).all()
      for (const r of pageRollRows) {
        const lbl = String(r.roll_label ?? '').trim()
        pageMetaById.set(Number(r.id), {
          assetId: Number(r.asset_id),
          pageNumber: Number(r.page_number),
          rollInitial: /^[A-ZÄÖÜ]/i.test(lbl) ? lbl[0]!.toUpperCase() : undefined,
        })
      }

      // Build verified per-roll surname map from `nara_pages` (never cross-contaminating rolls!).
      const knownSurnames = new Set<string>()
      const rollAnchors = new Map<number, Array<{ page: number, key: string, surname: string }>>()
      const rollSurnameCounts = new Map<number, Map<string, number>>()
      const samePageSurnames = new Map<string, Set<string>>()
      for (const p of groundTruth) {
        const first = p.transcription.trim().split(/[\s,]+/)[0]
        if (first && first.length >= 3)
          knownSurnames.add(first)
      }
      const foldKey = (s: string) => s.toLowerCase().replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ß/g, 'ss')
      const assetIds = [...new Set([...pageMetaById.values()].map(m => m.assetId))]
      for (const aid of assetIds) {
        const rows = readDb.query<{ page_number: number, raw_text: string }, [number]>(`
          SELECT page_number, raw_text FROM nara_pages WHERE nara_asset_id = ? AND raw_text IS NOT NULL AND length(raw_text) > 40 ORDER BY page_number ASC
        `).all(aid)
        const entries = extractRollSurnamesFromPages(rows.map(r => ({ pageNumber: Number(r.page_number), rawText: r.raw_text })))
        const counts = new Map<string, number>()
        for (const e of entries) {
          knownSurnames.add(e.surname)
          counts.set(e.surname, (counts.get(e.surname) ?? 0) + 1)
          const pk = `${aid}:${e.page}`
          let s = samePageSurnames.get(pk)
          if (!s) {
            s = new Set<string>()
            samePageSurnames.set(pk, s)
          }
          s.add(e.surname)
        }
        // Also collect clean capitalized German words appearing right before a capitalized word on each page
        // so rare 1-card surnames with umlauts (`Arnstädter Karl` on page 734) snap HTR typos (`Arnstddter`).
        for (const r of rows) {
          const pk = `${aid}:${Number(r.page_number)}`
          for (const m of r.raw_text.matchAll(/(?:^|[\s.,:;])([A-ZÄÖÜ][a-zäöüß]{4,24})(?=\s+[A-ZÄÖÜ][a-zäöüß]{2,})/g)) {
            const w = m[1]!
            let s = samePageSurnames.get(pk)
            if (!s) {
              s = new Set<string>()
              samePageSurnames.set(pk, s)
            }
            s.add(w)
          }
        }
        rollSurnameCounts.set(aid, counts)
        rollAnchors.set(aid, entries.map(e => ({ page: e.page, key: foldKey(e.surname), surname: e.surname })))
      }

      const fitsAlphabeticalWindow = (assetId: number, pageNumber: number, surname: string): boolean => {
        const anchors = rollAnchors.get(assetId)
        if (!anchors || anchors.length < 4)
          return true
        const key = foldKey(surname)
        // Find nearest confirmed surname anchors strictly before and after this page on the same roll.
        let prevKey: string | null = null
        let nextKey: string | null = null
        for (const a of anchors) {
          if (a.page < pageNumber && pageNumber - a.page <= 180)
            prevKey = a.key
          if (a.page > pageNumber && a.page - pageNumber <= 180 && nextKey === null)
            nextKey = a.key
        }
        // If both neighbors share a 3-letter prefix (e.g. `adl...` on an `Adler` roll), reject wild outliers (`ach`, `abbrecher`).
        if (prevKey && nextKey && prevKey.slice(0, 3) === nextKey.slice(0, 3) && key.slice(0, 2) !== prevKey.slice(0, 2))
          return false
        if (prevKey && key < prevKey.slice(0, 2))
          return false
        if (nextKey && key.slice(0, 2) > nextKey.slice(0, 2) && nextKey.slice(0, 2) >= (prevKey?.slice(0, 2) ?? ''))
          return false
        return true
      }

      // CRITICAL: Never apply cross-roll shallow-fusion lexicon when auto-promoting (`promoteFloor !== null`)!
      // Pure greedy + TTA (`beamWidth = 1`, no cross-roll lexicon) preserves exact surnames (`Ascher` vs `Alscher`,
      // `Adomat Gustav` vs `Miriam`, `Adorff Peter Josef` vs `Petra`) and never hallucinates names onto bad crops!
      const useLexicon = useLocalHtr && !options.noLexicon && promoteFloor === null
      const liveLexicon = useLexicon
        ? buildFamilyLexicon(groundTruth.map(p => p.transcription), { includeGermanGivenNames: true })
        : undefined
      const beamWidth = useLexicon ? Math.max(1, Number(options.beamWidth) || 5) : 1

      try {
        // Fast parallel native batch path when running `--provider zig-ocr` (8x faster than 1-by-1).
        if (isLocalHtr) {
          const CHUNK = 64
          for (let start = 0; start < pending.length; start += CHUNK) {
            const slice = pending.slice(start, start + CHUNK)
            const validRows: Array<{ row: any, path: string, field: string }> = []
            for (const row of slice) {
              const file = String(row.crop_key ?? '').split('/').pop() ?? ''
              const cropPath = file ? `${cropDir()}/${file}` : ''
              if (!cropPath || !(await Bun.file(cropPath).exists())) {
                skipped++
                continue
              }
              validRows.push({ row, path: cropPath, field: String(row.field ?? 'name') })
            }
            if (validRows.length === 0)
              continue

            const batchRes = await readBatchWithZigOcr(
              validRows.map((v, i) => ({ id: i, path: v.path, field: v.field })),
              {
                beamWidth,
                lexicon: liveLexicon,
                quantizeInt8: Boolean(options.int8),
                tta: true,
              },
            )

            for (let i = 0; i < validRows.length; i++) {
              const { row, field } = validRows[i]!
              const res = batchRes[i]
              const rawTrimmed = res?.ok ? res.text.trim() : ''
              if (!rawTrimmed) {
                skipped++
                continue
              }

              const pageId = Number(row.nara_page_id ?? 0)
              const meta = pageId ? pageMetaById.get(pageId) : undefined
              const text = (field === 'name' && meta && res!.confidence >= 90)
                ? snapPerRollSurnameTypo({
                    reading: rawTrimmed,
                    pageNumber: meta.pageNumber,
                    rollCounts: rollSurnameCounts.get(meta.assetId) ?? new Map(),
                    rollAnchors: rollAnchors.get(meta.assetId) ?? [],
                    samePageSurnames: samePageSurnames.get(`${meta.assetId}:${meta.pageNumber}`),
                    allKnownSurnames: knownSurnames,
                  })
                : rawTrimmed
              const firstTok = text.split(/[\s,]+/)[0] ?? ''
              const alphaOk = meta ? fitsAlphabeticalWindow(meta.assetId, meta.pageNumber, firstTok) : true
              const shouldPromote = promoteFloor !== null && alphaOk && canAutoPromoteZigOcr({
                text,
                rawText: res?.rawText,
                confidence: res!.confidence,
                field,
                promoteFloor,
                rollInitial: meta?.rollInitial,
                knownSurnames,
              })

              if (!options.dryRun) {
                if (shouldPromote) {
                  await row.update({
                    machine_guess: text,
                    transcription: text,
                    status: 'done',
                    transcribed_at: new Date().toISOString(),
                    transcribed_by: 'htr:auto:zig-ocr',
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
        }
        else {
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
