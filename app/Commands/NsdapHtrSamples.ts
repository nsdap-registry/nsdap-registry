import type { CLI } from '@stacksjs/types'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { downloadRoll } from '../Lib/nara-storage'
import { cropDir } from '../Lib/nsdap-htr'
import {
  availableLanguages,
  ocrLanguages,
  parseTesseractWords,
  pageCountViaPdfinfo,
  readFieldStrip,
  renderPage,
  tesseractPath,
  tesseractTsv,
} from '../Lib/nsdap-ocr'

interface SampleOptions {
  all?: boolean
  allowEmpty?: boolean
  asset?: string
  pages: number
  start: number
  stride: number
  dpi: number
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
  name: /^(?:zu)?name[.:;,]*$/i,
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

      const tesseract = tesseractPath()
      if (!tesseract) {
        log.error('tesseract not found. Run `pantry install`, or apt-get install tesseract-ocr.')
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

      const langs = ocrLanguages(await availableLanguages())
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

      let queued = 0
      let noLabel = 0
      let machineReadable = 0
      let renderFailed = 0
      let cropFailed = 0
      let duplicate = 0

      try {
        // Sampled from `start` and strided, because the first frames of every
        // roll are leaders and targets with no card on them at all: a run over
        // pages 1-12 found twelve leaders and queued nothing. Striding also
        // spreads the sample across different hands rather than taking a run of
        // consecutive cards written by one clerk.
        const start = Math.max(1, Number(options.start) || 1)
        const stride = Math.max(1, Number(options.stride) || 1)

        for (let i = 0; i < pagesToProcess; i++) {
          const page = start + i * stride
          if (pdfPages > 0 && page > pdfPages)
            break

          const cropKey = `crops/${asset.id}-p${page}-${options.field}.png`
          if (existingCropKeys.has(cropKey)) {
            duplicate++
            continue
          }

          const detectPng = join(scratch, `detect-${page}.png`)

          if (!await renderPage(localPdf, page, detectPng, Number(options.dpi))) {
            renderFailed++
            continue
          }

          const result = await tesseractTsv(detectPng, langs, '4')
          const pngBytes = Bun.file(detectPng).size
          await rm(detectPng, { force: true })

          // A failing tesseract writes nothing to stdout, which is byte for byte
          // what a blank frame produces. Counting that as "no label found" is
          // how six pages reported as empty leaders while the real cause — a
          // Pantry library the spawn could not load — was never printed.
          if (!result || result.error) {
            log.error(`tesseract failed on page ${page} (-l ${langs})`)
            log.error(result?.error.split('\n').slice(0, 4).join('\n') ?? 'tesseract binary not found')
            await log.flush()
            process.exit(ExitCode.FatalError)
          }

          const tsv = result.tsv

          const label = parseTesseractWords(tsv).find(word => labelPattern.test(word.text))

          if (!label) {
            noLabel++

            // Show what the page actually held the first time detection fails.
            // A bare count cannot distinguish "this frame is a blank leader"
            // from "the label is there and the pattern is wrong", and those
            // need opposite fixes.
            if (noLabel === 1) {
              const seen = parseTesseractWords(tsv).filter(w => w.text.length > 2).slice(0, 24)
              log.info(`  p${page}: no "${options.field}" label. Rendered ${(pngBytes / 1024).toFixed(0)}KB PNG, -l ${langs}.`)
              log.info(`  OCR saw ${seen.length} words:`)
              log.info(`    ${seen.map(w => w.text).join(' ') || '(nothing — blank or unreadable frame)'}`)
            }

            continue
          }

          const cropPath = `${cropDir()}/${cropKey.split('/').pop()}`

          const strip = await readFieldStrip(localPdf, page, label, {
            detectDpi: Number(options.dpi),
            readDpi: 600,
            widthFactor,
            outPath: cropPath,
          })

          if (!strip.ok) {
            cropFailed++

            if (cropFailed === 1)
              log.warn(`  p${page}: ${strip.reason} (x=${strip.geometry.x} y=${strip.geometry.y} w=${strip.geometry.w} h=${strip.geometry.h})`)

            continue
          }

          if (!(await Bun.file(cropPath).exists())) {
            // Counted, never silent. Three frames on the first broad scan found
            // their label and then disappeared here, which looked identical to
            // "no cards on this roll" in the summary.
            cropFailed++

            if (cropFailed === 1)
              log.warn(`  p${page}: label found at x=${label.left} y=${label.top}, but no crop reached ${cropPath}`)

            continue
          }

          // Only ask a person to read what a machine cannot. Many frames on
          // these rolls carry typewritten values that tesseract reads cleanly
          // (`Name: Zimmer Erhard` at 88% on p300); queuing those would spend
          // the one irreplaceable resource here — human reading time — on text
          // already in the database. Low confidence is the signal for cursive.
          const confidence = strip.confidence

          if (confidence >= Number(options.maxConfidence)) {
            machineReadable++
            await rm(cropPath, { force: true })
            continue
          }

          // Every sample gets a citation, creating the frame's row if extract
          // has not reached it yet.
          //
          // This used to link only when a row already existed, on the reasoning
          // that a sample without one is still trainable. Measured on the real
          // queue that left 1329 of 1334 samples uncited — the citation was the
          // exception, not the weaker case. For a registry whose whole claim is
          // that every reading is traceable to a filmed frame, that is the wrong
          // default.
          //
          // The stub carries no text: it records which frame this is, not what
          // it says. `extract` fills it in later and resumes on pages that have
          // text rather than on rows that exist, so a stub does not cost the
          // page its reading.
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
      finally {
        // The roll is intentionally left in scratch for the next run; see the
        // cache check above. It lives in tmpdir and is reclaimed by the OS.
      }

      log.info('')
      log.info(`  queued          ${queued}`)
      log.info(`  no label found  ${noLabel} (leaders and blank frames have none)`)
      log.info(`  machine-read    ${machineReadable} (typed values, already readable — not queued)`)
      log.info(`  render failed   ${renderFailed}`)
      log.info(`  crop failed     ${cropFailed}`)
      log.info(`  already queued  ${duplicate}`)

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
