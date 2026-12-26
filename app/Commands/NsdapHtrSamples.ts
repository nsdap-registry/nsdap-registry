import type { CLI } from '@stacksjs/types'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { downloadRoll } from '../Lib/nara-storage'
import { cropDir } from '../Lib/nsdap-htr'
import { getReadDatabase } from '../Lib/nsdap-search'
import {
  availableLanguages,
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
  name: /^[^\wÄÖÜäöüß]{0,2}(?:(?:zu)?m?[nm][ao]{1,2}m[ec][rsz]?(?:[.:;,/_-]|$)|m?[nm][ao]m[ec][rsz][A-ZÄÖÜ]|z[uvwa]n?a?m)/i,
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
    .option('--only-candidates', 'Only sample already-extracted unparsed pages that carry a printed membership number', { default: false })
    .option('--cleanup', 'Remove cached local PDF from tmpdir after finishing this roll', { default: false })
    .option('--field <name>', 'name | birth_place | profession', { default: 'name' })
    .option('--max-confidence <n>', 'Only queue strips OCR reads below this confidence', { default: 65 })
    .option('--allow-empty', 'Do not fail when a corpus batch has no new crops', { default: false })
    .example('buddy nsdap:htr:samples --pages 40')
    .example('buddy nsdap:htr:samples --all')
    .action(async (options: SampleOptions) => {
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

        const total = await HtrSample.count()
        const pending = await HtrSample.where('status', 'pending').count()
        const confirmed = await HtrSample.where('status', 'done').count()
        const illegible = await HtrSample.where('status', 'illegible').count()
        const badCrops = await HtrSample.where('status', 'bad_crop').count()

        log.info('')
        log.info(`  corpus batches  ${attempted - failed}/${attempted}`)
        log.info(`  samples total   ${total}`)
        log.info(`  pending         ${pending}`)
        log.info(`  confirmed       ${confirmed}`)
        log.info(`  illegible       ${illegible}`)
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
      await mkdir(cropDir(), { recursive: true })

      log.info(`asset ${asset.id}: ${asset.storage_key}`)

      // Reuse an already-downloaded roll. These are 400MB+ files and tuning the
      // sampling means running this repeatedly; re-fetching the same bytes each
      // time cost five minutes per attempt and taught us nothing.
      const cached = await Bun.file(localPdf).exists() && Bun.file(localPdf).size === asset.bytes

      if (cached)
        log.info(`  using cached roll at ${localPdf}`)
      else
        await downloadRoll(asset.storage_key, localPdf, asset.bytes)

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

      const existingSamples = await HtrSample.where('field', options.field).get()
      const existingCropKeys = new Set(
        (Array.isArray(existingSamples) ? existingSamples : [existingSamples].filter(Boolean))
          .map((sample: any) => String(sample.crop_key ?? '')),
      )

      // Pre-load already-extracted page metadata for this asset so we instantly skip
      // confirmed blank frames/leaders AND pages already parsed into `nsdap_members`!
      const skipPages = new Set<number>()
      const candidatePages = options.onlyCandidates ? new Set<number>() : null
      const printedNumRe = /(?:(?:mit[gq]?[l1it][a-zä]*|nr\.?:?|no\.?:?)\s*[.:,;!\szf-]{0,12}\(?\s*[1-9][0-9\s.,]{3,11}|(?:^|\n)[^\n]{0,16}\b[1-9]\d{5,7}\b(?=[%\s.,:;]{0,4}(?:au[ifjlm][nma]|gufn|auf|vum)|[^\n]{0,40}\n[^\n]{0,20}aufnahme\s+be[au]ntragt|[.\s,:;_-]{0,6}(?:[vy]or[\s.-]*u?n?d|w?i?z[uv]n?a?m)))/i
      try {
        const readDb = getReadDatabase()
        const metaRows = readDb.query<{ page_number: number, card_count: number, raw_text: string | null }, [number]>(`
          SELECT page_number, COALESCE(card_count, 0) AS card_count, raw_text
          FROM nara_pages
          WHERE nara_asset_id = ? AND extracted_at IS NOT NULL
        `).all(Number(asset.id))
        for (const row of metaRows) {
          const text = String(row.raw_text ?? '').trim()
          const pg = Number(row.page_number)
          if (Number(row.card_count) > 0 || text.length < 15) {
            skipPages.add(pg)
          }
          else if (candidatePages && printedNumRe.test(text)) {
            candidatePages.add(pg)
          }
        }
      }
      catch {
        // Fallback safely if direct sqlite handle is unavailable.
      }

      let queued = 0
      let noLabel = 0
      let machineReadable = 0
      let renderFailed = 0
      let cropFailed = 0
      let duplicate = 0
      let skippedBlankOrParsed = 0

      try {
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
        const pendingPages: Array<{ page: number, cropKey: string }> = []
        for (let i = 0; i < pagesToProcess; i++) {
          const page = start + i * stride
          if (pdfPages > 0 && page > pdfPages)
            break
          const cropKey = `crops/${asset.id}-p${page}-${options.field}.png`
          if (existingCropKeys.has(cropKey)) {
            duplicate++
            continue
          }
          if (skipPages.has(page) || (candidatePages && !candidatePages.has(page))) {
            skippedBlankOrParsed++
            continue
          }
          pendingPages.push({ page, cropKey })
        }

        const renderChunk = (chunk: Array<{ page: number, cropKey: string }>) =>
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
            const { page, cropKey, memPng } = rendered[j]!
            let result = resultByIdx.get(j)
            let pngBytes = memPng?.byteLength ?? 0

            if (!result) {
              const detectPng = join(scratch, `detect-${page}.png`)
              if (!await renderPage(localPdf, page, detectPng, detectDpi)) {
                renderFailed++
                continue
              }
              result = await recognizePageWords(detectPng, langs, 'auto', { threads: ocrThreads })
              pngBytes = Bun.file(detectPng).size
              await rm(detectPng, { force: true })
            }

            if (result.error) {
              log.error(`zig-ocr failed on page ${page} (-l ${langs})`)
              log.error(result.error.split('\n').slice(0, 4).join('\n'))
              await log.flush()
              process.exit(ExitCode.FatalError)
            }

            let label = result.words.find(word => labelPattern.test(word.text))

            // Top-of-card geometrical fallback for `name` when the `Name:`/`Zuname:` label itself
            // was smudged, anchoring off `Geb.-Datum:` (2.5 lines below) or top-right `Wohnung:` (same row).
            if (!label && options.field === 'name') {
              const gd = result.words.find(w => /[gb]eb[.\-,]{0,3}dat/i.test(w.text) && w.top > 120 && w.top < 1100)
              if (gd) {
                const lh = Math.min(Math.max(gd.height, 24), 60)
                label = {
                  text: 'Name:',
                  conf: gd.conf,
                  left: gd.left,
                  top: Math.max(20, gd.top - Math.round(lh * 2.5)),
                  width: Math.max(40, Math.round(gd.width * 0.45)),
                  height: lh,
                }
              }
              else {
                const wohn = result.words.find(w => /^[^\wÄÖÜäöüß]{0,2}[wm]ohnun/i.test(w.text) && w.top > 120 && w.top < 850 && w.left > 850)
                if (wohn) {
                  const lh = Math.min(Math.max(wohn.height, 24), 60)
                  label = {
                    text: 'Name:',
                    conf: wohn.conf,
                    left: Math.max(40, Math.round(wohn.left * 0.24)),
                    top: wohn.top,
                    width: Math.max(40, Math.round(wohn.width * 0.45)),
                    height: lh,
                  }
                }
              }
            }

            if (!label) {
              noLabel++

              if (noLabel === 1) {
                const seen = result.words.filter(w => w.text.length > 2).slice(0, 24)
                log.info(`  p${page}: no "${options.field}" label. Rendered ${(pngBytes / 1024).toFixed(0)}KB PNG, -l ${langs}.`)
                log.info(`  OCR saw ${seen.length} words:`)
                log.info(`    ${seen.map(w => w.text).join(' ') || '(nothing — blank or unreadable frame)'}`)
              }

              continue
            }

            const cropPath = `${cropDir()}/${cropKey.split('/').pop()}`

            const strip = await readFieldStrip(localPdf, page, label, {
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
              await rm(cropPath, { force: true })
              continue
            }

            let pageRow = await NaraPage.where('nara_asset_id', asset.id).where('page_number', page).first()

            if (!pageRow) {
              pageRow = await NaraPage.create({
                nara_asset_id: asset.id,
                page_number: page,
                card_count: 0,
                status: 'pending',
              })
            }

            const existing = await HtrSample.where('crop_key', cropKey).first()

            if (existing) {
              duplicate++
              continue
            }

            await HtrSample.create({
              nara_page_id: pageRow?.id ?? null,
              field: options.field,
              crop_key: cropKey,
              machine_guess: strip.text || null,
              status: 'pending',
            })

            existingCropKeys.add(cropKey)
            queued++

            if (queued % 10 === 0)
              log.info(`  queued ${queued}`)
          }
        }
      }
      finally {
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
      if (skippedBlankOrParsed > 0)
        log.info(`  skipped parsed  ${skippedBlankOrParsed} (already blank or parsed in nara_pages)`)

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
