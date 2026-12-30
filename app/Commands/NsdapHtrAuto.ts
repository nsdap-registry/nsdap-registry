import type { CLI } from '@stacksjs/types'
import type { GroundTruthPair } from '../Lib/nsdap-htr-eval'
import type { VisionProvider } from '../Lib/nsdap-htr-vision'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { canConfirmName, givenNameRetryCandidate, reconcileNameGuess, snapPerRollSurnameTypo } from '../Lib/nsdap-card-parse'
import { checkStripSpacing } from '../Lib/nsdap-card-spacing'
import { buildFamilyLexicon, cropDir, extractRollSurnamesFromPages, htrModel, readBatchWithZigOcr, readWithZigOcr } from '../Lib/nsdap-htr'
import { getReadDatabase } from '../Lib/nsdap-search'
import { confirmedSamples, importGroundTruth, type MachineSample, partitionConfirmedSamples, pendingMachineSamples, readRollPages, saveMachineReading } from '../Lib/nsdap-transcription'
import {
  evaluateNameReadings,
  evaluateTranscriptions,
  formatHtrRate,
  isPartialNameReference,
  parseGroundTruthJsonl,
  partitionAndSelectExemplars,
  serializeGroundTruthJsonl,
} from '../Lib/nsdap-htr-eval'
import { detectVisionProvider, readCropWithVision, resolveVisionReading } from '../Lib/nsdap-htr-vision'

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

async function loadConfirmedGroundTruth(field: string, validation: number): Promise<GroundTruthPair[]> {
  const out: GroundTruthPair[] = []

  const { samples, excluded } = partitionConfirmedSamples(field, validation)
  log.info(`Roll split htr-roll-v1: ${excluded} labels excluded for missing provenance or conflicting sources.`)
  for (const row of samples) {
    const text = String(row.transcription ?? '').trim()
    const file = String(row.crop_key ?? '').split('/').pop() ?? ''
    if (!text || !file)
      continue
    const fullPath = `${cropDir()}/${file}`
    if (!(await Bun.file(fullPath).exists()))
      continue
    out.push({
      partition: row.partition,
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
    .option('--validation <n>', 'Target percent of rolls held back for --eval', { default: 15 })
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
        const list = confirmedSamples(options.field).map(row => ({
          ...row,
          transcription: row.transcription.trim(),
          status: 'done',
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
        const { created, updated, skipped } = importGroundTruth(imported, { dryRun: options.dryRun })
        log.success(`${options.dryRun ? 'Dry run' : 'Imported'}: ${created} created, ${updated} updated, ${skipped} protected or unchanged.`)
        await log.flush()
        process.exit(ExitCode.Success)
      }

      const groundTruth = await loadConfirmedGroundTruth(options.field, Number(options.validation))
      const { training, exemplars, evaluation } = partitionAndSelectExemplars(groundTruth, {
        fewShotCount: Number(options.fewShot),
      })

      const isLocalHtr = options.provider === 'zig-ocr' || options.provider === 'kraken'
      const useLocalHtr = isLocalHtr || options.provider === 'ensemble'
      const visionPreference = (options.provider === 'gemini' || options.provider === 'anthropic' || options.provider === 'openai')
        ? options.provider as VisionProvider
        : undefined
      const detectedVision = isLocalHtr ? null : detectVisionProvider(visionPreference)

      if (!isLocalHtr && !detectedVision) {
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

      const promoteFloor = options.promoteMinConfidence !== undefined
        ? Math.min(Math.max(Number(options.promoteMinConfidence), 50), 100)
        : null
      // Use the same decoder during evaluation and live recognition. Promotion
      // uses greedy decoding so cross-roll name priors cannot override the crop.
      const useLexicon = useLocalHtr && !options.noLexicon && promoteFloor === null
      const requestedWidth = Math.max(1, Number(options.beamWidth) || 5)
      const beamWidth = useLexicon ? requestedWidth : 1

      if (options.eval) {
        if (evaluation.length === 0) {
          log.error('Need a held-out roll with confirmed local crop images to run --eval.')
          await log.flush()
          process.exit(ExitCode.FatalError)
        }

        const sample = evaluation.slice(0, Math.max(1, Number(options.limit) || 100))
        const scored: Array<{ cropKey: string, expected: string, predicted: string }> = []

        const evalLexicon = useLexicon
          ? buildFamilyLexicon(training.map(p => p.transcription), { includeGermanGivenNames: true })
          : undefined
        try {
          const batch = useLocalHtr
            ? await readBatchWithZigOcr(
                sample.map((pair, idx) => ({ id: idx, path: pair.cropPath, field: pair.field })),
                { beamWidth, lexicon: evalLexicon, quantizeInt8: Boolean(options.int8), tta: true },
              )
            : []
          for (const [i, pair] of sample.entries()) {
            const local = batch[i]?.ok ? batch[i]! : null
            const vision = detectedVision
              ? await readCropWithVision(pair.cropPath, {
                  provider: detectedVision.provider,
                  model: options.model,
                  field: pair.field,
                  exemplars,
                })
              : null
            const predicted = isLocalHtr ? local?.text ?? '' : resolveVisionReading(vision, local, useLocalHtr, null).text
            scored.push({ cropKey: pair.cropKey, expected: pair.transcription, predicted })
          }
        }
        finally {
          evalLexicon?.close()
        }

        const lines = scored.filter((row, index) => !isPartialNameReference(sample[index]!.field, row.expected))
        const summary = evaluateTranscriptions(lines)
        log.info('')
        log.info(`  evaluated          ${scored.length}`)
        log.info(`  empty readings     ${scored.filter(row => !row.predicted.trim()).length}`)
        log.info(`  line references    ${summary.total} (excluding single-token name labels)`)
        if (summary.total) {
          log.info(`  exact match        ${formatHtrRate(summary.exactMatchRate, 1)} (${summary.exactMatches}/${summary.total})`)
          log.info(`  case-insensitive   ${formatHtrRate(summary.caseInsensitiveMatchRate, 1)}`)
          log.info(`  CER                ${formatHtrRate(summary.cer, 2)}`)
          log.info(`  WER                ${formatHtrRate(summary.wer, 2)}`)
        }

        const names = evaluateNameReadings(scored.filter((_, index) => sample[index]?.field === 'name'))
        if (names.total) {
          log.info(`  single-token name references   ${names.singleTokenReferences}/${names.total}`)
          log.info(`  first name-token matches       ${names.firstTokenMatches}/${names.total}`)
        }

        if (summary.worstMismatches.length > 0) {
          log.info('')
          log.info('  Sample mismatches:')
          for (const m of summary.worstMismatches.slice(0, 8))
            log.info(`    ${m.cropKey}: expected "${m.expected}" vs predicted "${m.predicted}"`)
        }

        await log.flush()
        process.exit(ExitCode.Success)
      }

      const pending = pendingMachineSamples({
        field: options.field,
        limit: Math.max(1, Number(options.limit) || 100),
        onlyUnguessed: Boolean(options.onlyUnguessed),
      })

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
      const confirmedSurnames = new Set<string>()
      const rollAnchors = new Map<number, Array<{ page: number, key: string, surname: string }>>()
      const rollSurnameCounts = new Map<number, Map<string, number>>()
      const samePageSurnames = new Map<string, Set<string>>()
      const rollPages = new Map<number, Map<number, string>>()
      for (const p of groundTruth) {
        const first = p.transcription.trim().split(/[\s,]+/)[0]
        if (first && first.length >= 3)
          confirmedSurnames.add(first)
      }
      const knownSurnames = new Set(confirmedSurnames)
      const foldKey = (s: string) => s.toLowerCase().replace(/ä/g, 'a').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/ß/g, 'ss')
      const assetIds = [...new Set([...pageMetaById.values()].map(m => m.assetId))]
      const activeRolls = new Set(pending.map(row => pageMetaById.get(Number(row.nara_page_id))?.assetId))
      for (const aid of assetIds) {
        const rows = readRollPages(aid, readDb, 40)
        if (activeRolls.has(aid))
          rollPages.set(aid, new Map(rows.map(r => [r.pageNumber, r.rawText])))
        const entries = extractRollSurnamesFromPages(rows)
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
          const pk = `${aid}:${r.pageNumber}`
          for (const m of r.rawText.matchAll(/(?:^|[\s.,:;])([A-ZÄÖÜ][a-zäöüß]{4,24})(?=\s+[A-ZÄÖÜ][a-zäöüß]{2,})/g)) {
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

      const retryNames = isLocalHtr && promoteFloor !== null && !options.noLexicon && requestedWidth > 1
        && pending.some(row => row.field === 'name' && row.card_position)
      const liveLexicon = useLexicon || retryNames
        ? buildFamilyLexicon(groundTruth.map(p => p.transcription), { includeGermanGivenNames: true })
        : undefined
      try {
        const saveReading = (row: MachineSample, guess: string, promotion: string | null) => {
          if (!options.dryRun && !saveMachineReading(row, guess, promotion))
            skipped++
          else if (promotion)
            promoted++
          else
            guessed++
        }
        const supportedName = (row: MachineSample, text: string, original: string, confidence: number, rawText?: string) => {
          const meta = pageMetaById.get(Number(row.nara_page_id))
          if (promoteFloor === null || !meta || row.field !== 'name' || isPartialNameReference(row.field, text))
            return false
          const first = text.split(/[\s,]+/)[0] ?? ''
          return fitsAlphabeticalWindow(meta.assetId, meta.pageNumber, first) && canConfirmName({
            text, original, confidence, rawText, promoteFloor, knownSurnames,
            rollInitial: meta.rollInitial, position: row.card_position, fieldOcr: row.field_ocr,
            pageNumber: meta.pageNumber, anchors: rollAnchors.get(meta.assetId) ?? [],
          })
        }
        const confirmReading = async (row: MachineSample, text: string, cropPath: string, source: string) => {
          const initial = pageMetaById.get(Number(row.nara_page_id))?.rollInitial
          const spacing = row.field === 'name' ? checkStripSpacing(text, await Bun.file(cropPath).bytes(), initial) : undefined
          saveReading(row, spacing?.text ?? text, spacing ? null : source)
        }

        // Fast parallel native batch path when running `--provider zig-ocr` (8x faster than 1-by-1).
        if (isLocalHtr) {
          const CHUNK = 64
          for (let start = 0; start < pending.length; start += CHUNK) {
            const slice = pending.slice(start, start + CHUNK)
            const validRows: Array<{ row: MachineSample, path: string, field: string }> = []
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
                lexicon: useLexicon ? liveLexicon : undefined,
                quantizeInt8: Boolean(options.int8),
                tta: true,
              },
            )

            const retries: Array<{ row: MachineSample, path: string, guess: string, candidate: string }> = []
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
              // Page-wide text can corroborate the other person's given name.
              // Keep guesses for older crops until they have local evidence.
              const evidence = row.card_position ? row.field_ocr ?? '' : ''
              const text = (field === 'name' && meta && res!.confidence >= 90)
                ? snapPerRollSurnameTypo({
                    reading: rawTrimmed,
                    pageText: evidence,
                    confirmedSurnames,
                    pageNumber: meta.pageNumber,
                    rollCounts: rollSurnameCounts.get(meta.assetId) ?? new Map(),
                    rollAnchors: rollAnchors.get(meta.assetId) ?? [],
                    samePageSurnames: samePageSurnames.get(`${meta.assetId}:${meta.pageNumber}`),
                    rollPages: rollPages.get(meta.assetId),
                    allKnownSurnames: knownSurnames,
                  })
                : rawTrimmed
              if (supportedName(row, text, rawTrimmed, res!.confidence, res?.rawText)) {
                await confirmReading(row, text, validRows[i]!.path, 'htr:auto:zig-ocr')
                continue
              }
              const guess = reconcileNameGuess(text, row, {
                rawText: res?.rawText,
                rollCounts: meta && rollSurnameCounts.get(meta.assetId),
                confirmedSurnames,
              })
              const counts = meta && rollSurnameCounts.get(meta.assetId)
              const candidate = retryNames && meta && counts
                ? givenNameRetryCandidate(guess, row, counts, { pageNumber: meta.pageNumber, rollPages: rollPages.get(meta.assetId) })
                : null
              if (candidate)
                retries.push({ row, path: validRows[i]!.path, guess, candidate })
              else
                saveReading(row, guess, null)
            }

            // The second decoder must read the entire proposed name from the
            // same crop. Its result can only change a pending suggestion.
            if (retries.length) {
              const second = await readBatchWithZigOcr(
                retries.map(({ row, path }) => ({ id: row.id, path, field: row.field })),
                { beamWidth: requestedWidth, lexicon: liveLexicon, quantizeInt8: Boolean(options.int8), tta: true },
              )
              for (const [index, { row, guess, candidate }] of retries.entries()) {
                const result = second[index]
                const agrees = result?.ok && result.id === row.id && result.text === candidate
                saveReading(row, agrees ? candidate : guess, null)
              }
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

            const { text, promote: shouldPromote } = resolveVisionReading(visionRes, localHtrRes, useLocalHtr, promoteFloor)
            if (!text) {
              skipped++
              continue
            }

            const source = useLocalHtr
              ? `htr:ensemble:${visionRes?.model ?? 'vision'}`
              : `htr:auto:${visionRes?.model ?? 'zig-ocr'}`
            const raw = useLocalHtr ? localHtrRes?.rawText : visionRes?.text
            if (shouldPromote && visionRes && (row.field !== 'name' || supportedName(row, text, text, visionRes.confidence, raw)))
              await confirmReading(row, text, cropPath, source)
            else
              saveReading(row, text, null)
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
