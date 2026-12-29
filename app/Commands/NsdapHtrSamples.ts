import type { FieldRegion } from '../Lib/nsdap-card-layout'
import type { CLI } from '@stacksjs/types'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { Database } from 'bun:sqlite'
import { projectInkRowsBytes } from 'zig-ocr'
import { downloadRoll } from '../Lib/nara-storage'
import { nameStripBounds } from '../Lib/nsdap-card-divider'
import { locateNameRegions, locateSurnameRegions, nameHeading } from '../Lib/nsdap-card-layout'
import { readPngDimensionsFromBytes } from '../Lib/nsdap-htr-preprocess'
import { cropDir } from '../Lib/nsdap-htr'
import { hasReferenceSlipHints } from '../Lib/nsdap-reference-slips'
import { sampleDirectory, samplePlan } from '../Lib/nsdap-sample-plan'
import { resolveDatabasePath } from '../Lib/nsdap-search'
import { transcriptionProgress } from '../Lib/nsdap-transcription'
import {
  availableLanguages,
  checkRollChecksum,
  ocrLanguages,
  ocrModelDir,
  pageCountViaPdfinfo,
  readFieldStrip,
  recognizeBatchPageWordsBytes,
  recognizePageWords,
  renderPage,
  renderPageBytes,
} from '../Lib/nsdap-ocr'

interface SampleOptions {
  all?: boolean
  allowEmpty?: boolean
  asset?: string
  pages: number
  start: number
  stride: number
  dpi: number
  batch: number
  threads: number
  fastLabels?: boolean
  onlyCandidates?: boolean
  repairRejected?: boolean
  cleanup?: boolean
  field: string
  maxConfidence: number
}

/**
 * The printed label each croppable field sits beside.
 *
 * Taken from OCR of real frames, not from the form descriptions. Roll
 * A3340-MFOK-Z0082 p300 reads `Name:`, `Geb.-Ort:` and `Ortsgr.` — the
 * `Vor- und Zuname` wording assumed for this collection appears nowhere on it,
 * and a pattern built on that assumption matched nothing across every frame
 * sampled. Trailing punctuation is optional because tesseract keeps the colon
 * on the label word about half the time.
 */
const FIELD_LABELS: Record<string, RegExp> = {
  name: nameHeading,
  birth_place: /geb.{0,3}[.\-]?\s*ort/i,
  profession: /^beruf[.:;,]*$/i,
}

/**
 * Queue handwritten field crops for a person to transcribe.
 *
 * Turns a harvested roll into `htr_samples` rows: locate the printed label on
 * each frame, crop the value beside it at high resolution, and store the strip
 * for `/transcribe`.
 *
 * Only the label is machine-read here, and that is the point. The labels are
 * printed and legible; the values beside them are the cursive nothing can
 * read, which is exactly why a human is being asked. Cropping from the label's
 * own box means the strip lands on the value even when the frame is skewed.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:htr:samples', 'Queue handwritten field crops for transcription')
    .option('--all', 'Resume across every harvested asset and enabled field', { default: false })
    .option('--asset <id>', 'Harvested asset to sample from')
    .option('--pages <n>', 'How many pages to sample', { default: 40 })
    .option('--start <n>', 'First page to sample from', { default: 1 })
    .option('--stride <n>', 'Sample every Nth page, to spread across the roll', { default: 1 })
    .option('--dpi <n>', 'Detection DPI. Crops are re-rendered at 600.', { default: 200 })
    .option('--batch <n>', 'Pages per parallel in-memory detection batch (default 4)', { default: 4 })
    .option('--threads <n>', 'Worker threads for parallel detection (0 = auto)', { default: 0 })
    .option('--fast-labels', 'Use deu-only model for faster printed label detection', { default: false })
    .option('--repair-rejected', 'Retry rejected name or surname crops on one asset', { default: false })
    .option('--only-candidates', 'Only sample already-extracted unparsed pages that carry a printed membership number', { default: false })
    .option('--cleanup', 'Remove cached local PDF from tmpdir after finishing this roll', { default: false })
    .option('--field <name>', 'name | geborene | verehelichte | birth_place | profession', { default: 'name' })
    .option('--max-confidence <n>', 'Only queue strips OCR reads below this confidence', { default: 65 })
    .option('--allow-empty', 'Do not fail when a corpus batch has no new crops', { default: false })
    .example('buddy nsdap:htr:samples --pages 40')
    .example('buddy nsdap:htr:samples --all')
    .action(async (options: SampleOptions) => {
      if (options.repairRejected && (options.all || !['name', 'geborene', 'verehelichte'].includes(options.field) || !options.asset))
        throw new Error('Use --repair-rejected with one --asset and --field name, geborene or verehelichte')
      if (options.all) {
        const assets = (await NaraAsset.all()).filter((candidate: any) =>
          Boolean(candidate.storage_key) && Number(candidate.bytes) > 0)
        const configuredFields = (await HtrField.where('enabled', true).get()) as any[]
        const fields = configuredFields.length > 0
          ? configuredFields
          : Object.keys(FIELD_LABELS).map(slug => ({ collection: '', slug }))

        if (assets.length === 0) {
          log.error('No harvested assets. Run `buddy nsdap:harvest` first.')
          await log.flush()
          process.exit(ExitCode.FatalError)
        }

        let attempted = 0
        let failed = 0

        log.info(`Resuming corpus queue across ${assets.length} asset(s) and ${fields.length} enabled field(s).`)

        for (const asset of assets) {
          const roll = asset.nara_roll_id ? await NaraRoll.find(asset.nara_roll_id) : null
          const collection = String(roll?.collection ?? '')
          const applicable = fields.filter(field => !field.collection || field.collection === collection)

          for (const field of applicable) {
            attempted++
            const child = Bun.spawn([
              './buddy',
              'nsdap:htr:samples',
              '--asset', String(asset.id),
              '--field', String(field.slug),
              '--pages', String(Number(asset.page_count) || 0),
              '--start', '1',
              '--stride', '1',
              '--dpi', String(options.dpi),
              '--max-confidence', String(options.maxConfidence),
              '--allow-empty',
            ], {
              cwd: process.cwd(),
              stderr: 'inherit',
              stdout: 'inherit',
            })

            if (await child.exited !== ExitCode.Success)
              failed++
          }
        }

        const { total, pending, confirmed, illegible, absent, badCrops } = transcriptionProgress()

        log.info('')
        log.info(`  corpus batches  ${attempted - failed}/${attempted}`)
        log.info(`  samples total   ${total}`)
        log.info(`  pending         ${pending}`)
        log.info(`  confirmed       ${confirmed}`)
        log.info(`  illegible       ${illegible}`)
        log.info(`  absent          ${absent}`)
        log.info(`  bad crops       ${badCrops}`)

        if (failed > 0) {
          log.error(`${failed} corpus batch(es) failed. Re-run --all to resume safely.`)
          await log.flush()
          process.exit(ExitCode.FatalError)
        }

        log.success('The harvested corpus queue is up to date. Re-run --all after harvesting more assets or repairing crops.')
        await log.flush()
        process.exit(ExitCode.Success)
      }

      // Fields defined at /labels win over the built-ins. Whoever reads these
      // cards knows which are worth cropping and what the printed label says on
      // a given form; hard-coding three of them made every addition a code
      // change by someone who does not.
      const defined = await HtrField.where('slug', options.field).where('enabled', true).first()

      let labelPattern: RegExp | undefined
      let widthFactor = 8

      if (defined) {
        try {
          labelPattern = new RegExp(String(defined.pattern), 'i')
          widthFactor = Number(defined.width_factor) || 8
        }
        catch {
          log.error(`Field "${options.field}" has a pattern that does not compile: ${defined.pattern}`)
          await log.flush()
          process.exit(ExitCode.FatalError)
        }
      }
      else {
        labelPattern = FIELD_LABELS[options.field]
      }

      if (!labelPattern) {
        const custom = await HtrField.all()
        const names = [
          ...Object.keys(FIELD_LABELS),
          ...(Array.isArray(custom) ? custom : []).map(f => String(f.slug)),
        ]
        log.error(`Unknown field "${options.field}". Known: ${[...new Set(names)].join(', ')}`)
        log.info('Define more at /labels.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const available = await availableLanguages()
      if (!available.includes('deu')) {
        log.error(`Missing zig-ocr "deu" model in ${ocrModelDir()}.`)
        log.info('Download it with: buddy nsdap:ocr:setup --int8')
        log.info(`(or manually: bunx ocr models get deu deu_latf -o ${ocrModelDir()})`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const asset = options.asset
        ? await NaraAsset.find(Number(options.asset))
        : await NaraAsset.where('extract_status', 'extracted').first()
          ?? await NaraAsset.first()

      if (!asset) {
        log.error('No harvested asset. Run `buddy nsdap:harvest` first.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const langs = options.fastLabels ? 'deu' : ocrLanguages(available)
      const ocrThreads = Math.max(0, Number(options.threads) || 0)
      const skipStripOcr = Number(options.maxConfidence) >= 100
      const scratch = join(tmpdir(), 'nsdap-htr')
      const localPdf = join(scratch, `${asset.id}.pdf`)
      const directory = await sampleDirectory(cropDir())

      log.info(`asset ${asset.id}: ${asset.storage_key}`)

      // Reuse an already-downloaded roll. These are 400MB+ files and tuning the
      // sampling means running this repeatedly; re-fetching the same bytes each
      // time cost five minutes per attempt and taught us nothing.
      const cached = await Bun.file(localPdf).exists() && Bun.file(localPdf).size === asset.bytes

      if (cached)
        log.info(`  using cached roll at ${localPdf}`)
      else
        await downloadRoll(asset.storage_key, localPdf, asset.bytes)

      if (options.repairRejected)
        await checkRollChecksum(localPdf, asset.sha256)

      const pdfPages = await pageCountViaPdfinfo(localPdf)
      const requestedPages = Number(options.pages)
      const pagesToProcess = requestedPages > 0
        ? (pdfPages > 0 ? Math.min(requestedPages, pdfPages) : requestedPages)
        : pdfPages

      if (pagesToProcess <= 0) {
        log.error(`Could not determine the page count for asset ${asset.id}.`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      if (!Number(asset.page_count) && pdfPages > 0)
        await asset.update({ page_count: pdfPages })

      const db = new Database(resolveDatabasePath(), { readwrite: true, create: false })
      let queued = 0
      let noLabel = 0
      let machineReadable = 0
      let renderFailed = 0
      let cropFailed = 0
      let duplicate = 0
      let skippedFrames = 0

      try {
        db.run('PRAGMA busy_timeout = 5000')
        db.run('PRAGMA foreign_keys = ON')
        const plan = samplePlan(db, Number(asset.id), options.field, Boolean(options.onlyCandidates), options.repairRejected)
        // Sampled from `start` and strided, because the first frames of every
        // roll are leaders and targets with no card on them at all: a run over
        // pages 1-12 found twelve leaders and queued nothing. Striding also
        // spreads the sample across different hands rather than taking a run of
        // consecutive cards written by one clerk.
        const start = Math.max(1, Number(options.start) || 1)
        const stride = Math.max(1, Number(options.stride) || 1)
        const detectDpi = Number(options.dpi)
        const batchSize = Math.max(1, Math.min(Number(options.batch) || 4, 16))

        // Build candidate page list upfront so we can batch-render & parallel-OCR
        // mini-batches with 1-batch render-ahead prefetching (3-4x faster roll scans!).
        const pendingPages: Array<{ page: number }> = []
        for (let i = 0; i < pagesToProcess; i++) {
          const page = start + i * stride
          if (pdfPages > 0 && page > pdfPages)
            break
          if (!plan.accepts(page)) {
            skippedFrames++
            continue
          }
          pendingPages.push({ page })
        }

        const renderChunk = (chunk: Array<{ page: number }>) =>
          Promise.all(chunk.map(async entry => ({
            ...entry,
            memPng: await renderPageBytes(localPdf, entry.page, detectDpi),
          })))

        let prefetched: ReturnType<typeof renderChunk> | null = null

        for (let offset = 0; offset < pendingPages.length; offset += batchSize) {
          const chunk = pendingPages.slice(offset, offset + batchSize)
          const nextChunk = pendingPages.slice(offset + batchSize, offset + 2 * batchSize)

          const rendered = prefetched ? await prefetched : await renderChunk(chunk)
          prefetched = nextChunk.length > 0 ? renderChunk(nextChunk) : null

          const memIndices: number[] = []
          const memPngs: Uint8Array[] = []
          for (let j = 0; j < rendered.length; j++) {
            const item = rendered[j]!
            if (item.memPng) {
              memIndices.push(j)
              memPngs.push(item.memPng)
            }
          }

          const batchResults = memPngs.length > 0
            ? await recognizeBatchPageWordsBytes(memPngs, langs, 'auto', { threads: ocrThreads })
            : []
          const resultByIdx = new Map<number, Awaited<ReturnType<typeof recognizePageWords>>>()
          for (let k = 0; k < memIndices.length; k++)
            resultByIdx.set(memIndices[k]!, batchResults[k]!)

          for (let j = 0; j < rendered.length; j++) {
            const { page, memPng } = rendered[j]!
            let result = resultByIdx.get(j)
            let image = memPng

            if (!result) {
              const detectPng = join(scratch, `detect-${crypto.randomUUID()}.png`)
              if (!await renderPage(localPdf, page, detectPng, detectDpi)) {
                renderFailed++
                continue
              }
              result = await recognizePageWords(detectPng, langs, 'auto', { threads: ocrThreads })
              image = await Bun.file(detectPng).bytes()
              await rm(detectPng, { force: true })
            }

            if (result.error) {
              log.error(`zig-ocr failed on page ${page} (-l ${langs})`)
              log.error(result.error.split('\n').slice(0, 4).join('\n'))
              await log.flush()
              process.exit(ExitCode.FatalError)
            }

            // The sampler can reach a frame before its page OCR is stored.
            if (hasReferenceSlipHints(result.words.map(w => w.text).join(' '))) {
              skippedFrames++
              continue
            }

            const size = image ? readPngDimensionsFromBytes(image) : null
            const regions: FieldRegion[] = []
            if (size && options.field === 'name')
              regions.push(...locateNameRegions(result.words, size, labelPattern))
            else if (options.field === 'geborene' || options.field === 'verehelichte') {
              if (size)
                regions.push(...locateSurnameRegions(options.field, result.words, size, labelPattern, widthFactor))
            }
            else {
              const label = result.words.find(word => labelPattern.test(word.text))
              if (label)
                regions.push({ label })
            }

            if (regions.length === 0) {
              noLabel++

              if (noLabel === 1) {
                const seen = result.words.filter(w => w.text.length > 2).slice(0, 24)
                log.info(`  p${page}: no "${options.field}" label. Rendered ${((image?.byteLength ?? 0) / 1024).toFixed(0)}KB PNG, -l ${langs}.`)
                log.info(`  OCR saw ${seen.length} words:`)
                log.info(`    ${seen.map(w => w.text).join(' ') || '(nothing — blank or unreadable frame)'}`)
              }

              continue
            }

            for (const { label, bounds, position, fieldOcr } of regions) {
              if (!plan.accepts(page, position ?? null)) {
                duplicate++
                continue
              }
              const staging = await mkdtemp(join(directory, '.sampling-'))
              try {
                const cropPath = join(staging, 'strip.png')
                const strip = await readFieldStrip(localPdf, page, label, {
                  bounds: options.field === 'name' && bounds && size && image
                    ? nameStripBounds(bounds, size, (area, bands, cutoff) => projectInkRowsBytes(image, area, cutoff, bands))
                    : bounds,
                  detectDpi,
                  readDpi: 600,
                  widthFactor,
                  outPath: cropPath,
                  skipOcr: skipStripOcr,
                })

                if (!strip.ok) {
                  cropFailed++

                  if (cropFailed === 1)
                    log.warn(`  p${page}: ${strip.reason} (x=${strip.geometry.x} y=${strip.geometry.y} w=${strip.geometry.w} h=${strip.geometry.h})`)

                  continue
                }

                if (!(await Bun.file(cropPath).exists())) {
                  cropFailed++

                  if (cropFailed === 1)
                    log.warn(`  p${page}: label found at x=${label.left} y=${label.top}, but no crop reached ${cropPath}`)

                  continue
                }

                const confidence = strip.confidence

                if (confidence >= Number(options.maxConfidence)) {
                  machineReadable++
                  continue
                }

                if (!plan.publish({
                  page,
                  position: position ?? null,
                  fieldOcr,
                  machineGuess: strip.text,
                  staged: cropPath,
                  directory,
                })) {
                  duplicate++
                  continue
                }
              }
              finally {
                await rm(staging, { recursive: true, force: true })
              }

              queued++

              if (queued % 10 === 0)
                log.info(`  queued ${queued}`)
            }
          }
        }
      }
      finally {
        db.close()
        if (options.cleanup)
          await rm(localPdf, { force: true })
      }

      log.info('')
      log.info(`  queued          ${queued}`)
      log.info(`  no label found  ${noLabel} (leaders and blank frames have none)`)
      log.info(`  machine-read    ${machineReadable} (typed values, already readable — not queued)`)
      log.info(`  render failed   ${renderFailed}`)
      log.info(`  crop failed     ${cropFailed}`)
      log.info(`  already queued  ${duplicate}`)
      if (skippedFrames > 0)
        log.info(`  skipped frames  ${skippedFrames} (blank, ineligible or already sampled)`)

      // Zero queued is not success. Saying "open /transcribe" after finding
      // nothing sends someone to an empty screen and hides the real result.
      if (queued === 0 && !options.allowEmpty) {
        log.warn('Nothing was queued. The frames sampled carried no readable field label.')
        log.info('Roll leaders sit at the start of every roll — try --start 200 --stride 5.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      if (queued === 0)
        log.info('No new crops in this batch; existing crop keys make corpus runs resumable.')

      log.success('Open /transcribe to start reading them.')

      await log.flush()
      process.exit(ExitCode.Success)
    })
}
