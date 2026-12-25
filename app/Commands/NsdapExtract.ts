import type { CLI } from '@stacksjs/types'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { downloadRoll } from '../Lib/nara-storage'
import {
  availableLanguages,
  decide,
  extractTextLayer,
  extractWithOcr,
  extractWithOcrBytes,
  findRenderer,
  ocrModelDir,
  pageCountViaPdfinfo,
  rendererPath,
  renderPage,
  renderPageBytes,
  REQUIRED_LANGUAGES,
} from '../Lib/nsdap-ocr'

interface ExtractOptions {
  asset?: string
  collection?: string
  limit?: number
  pages?: number
  start?: number
  dpi: number
  threads: number
  deskew: boolean
  retry: boolean
}

/**
 * Stage 3: read the pages of a stored roll.
 *
 * Works a roll at a time. The PDF has to be on local disk because the PDF
 * tools seek within it, but only one roll is resident at once and it is
 * removed afterwards, so the working set stays around 300 MB rather than the
 * 1.53 TB the corpus occupies in the bucket.
 *
 * The unit of progress is the page, not the roll: a roll holds ~3,000 frames,
 * so an interrupted run that could only resume at roll granularity would throw
 * away hours of OCR. Pages already read are skipped on re-entry.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:extract', 'Read text off the pages of harvested rolls')
    .option('--asset <id>', 'Extract a single asset by id')
    .option('--collection <name>', 'Only extract one collection: MFKL or MFOK')
    .option('--limit <n>', 'Stop after this many rolls')
    .option('--pages <n>', 'Only read N pages of each roll (for a bounded trial)')
    .option('--start <n>', 'First page to read. Roll leaders occupy the first frames.', { default: 1 })
    .option('--dpi <n>', 'Rasterization DPI for OCR', { default: 300 })
    .option('--threads <n>', 'Worker threads per page for multi-line OCR (0 = auto)', { default: 0 })
    .option('--deskew', 'Automatically deskew microfilm frames before segmentation', { default: false })
    .option('--retry', 'Also retry assets that previously failed', { default: false })
    .example('buddy nsdap:extract --limit 1 --start 400 --pages 25')
    .example('buddy nsdap:extract --collection MFKL')
    .action(async (options: ExtractOptions) => {
      // Stops here rather than reading pages with no renderer and recording
      // every frame as empty, which is indistinguishable from a blank roll.
      if (!await rendererPath()) {
        log.error('No PDF renderer found.')
        log.info('Run `pantry install` — poppler.freedesktop.org is declared in deps.yaml')
        log.info('and provides pdftoppm. mutool and gs are also accepted if present.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const languages = await availableLanguages()
      const missing = Object.keys(REQUIRED_LANGUAGES).filter(lang => !languages.includes(lang))

      if (missing.length > 0) {
        log.error(`Missing zig-ocr language model(s): ${missing.join(', ')}`)
        for (const lang of missing)
          log.info(`  ${lang}  ${REQUIRED_LANGUAGES[lang]}`)

        log.info('')
        log.info('Download them with: buddy nsdap:ocr:setup --int8')
        log.info(`(or manually: bunx ocr models get deu deu_latf -o ${ocrModelDir()})`)
        log.info(`Currently available: ${languages.join(', ') || 'none'}`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      // `partial` is selectable by default. A roll that was read over part of
      // its length is not finished, and leaving it out of the default selection
      // is what made 329 frames unreachable — see the status write below.
      const statuses = options.retry
        ? ['pending', 'partial', 'failed']
        : ['pending', 'partial']

      let assets
      if (options.asset) {
        const one = await NaraAsset.find(Number(options.asset))
        assets = one ? [one] : []
      }
      else {
        assets = await NaraAsset.whereIn('extract_status', statuses).get()
      }

      if (options.collection) {
        const collection = options.collection.toUpperCase()
        const rolls = await NaraRoll.where('collection', collection).get()
        const ids = new Set(rolls.map((r: any) => r.id))
        assets = assets.filter((a: any) => ids.has(a.nara_roll_id))
      }

      if (options.limit)
        assets = assets.slice(0, Number(options.limit))

      if (assets.length === 0) {
        log.info('Nothing to extract. Run `buddy nsdap:harvest` first, or pass --retry.')
        await log.flush()
        process.exit(ExitCode.Success)
      }

      const scratch = join(tmpdir(), 'nsdap-extract')

      let pagesRead = 0
      let needsReview = 0
      let blank = 0
      let failedAssets = 0

      for (const asset of assets) {
        const localPdf = join(scratch, `${asset.id}.pdf`)
        const pageImage = join(scratch, `${asset.id}-page.png`)

        log.info(`asset ${asset.id}: ${asset.storage_key}`)

        try {
          await asset.update({ extract_status: 'extracting' })

          // Streamed to disk rather than buffered: see downloadRoll.
          await downloadRoll(asset.storage_key, localPdf, asset.bytes)

          const total = await pageCount(localPdf)
          if (total === 0) {
            // Say what actually arrived. "No page count" on its own cannot
            // distinguish a renderer problem from a truncated or corrupted
            // download, and those need opposite fixes.
            const local = Bun.file(localPdf)
            const head = new Uint8Array(await local.slice(0, 8).arrayBuffer())
            const magic = String.fromCharCode(...head).replace(/[^\x20-\x7E]/g, '.')
            throw new Error(
              `could not determine a page count (local file ${local.size} bytes, `
              + `expected ${asset.bytes}, header "${magic}")`,
            )
          }

          await asset.update({ page_count: total })

          // Every roll opens with microfilm leaders and DIN/ISO test targets —
          // "START der Verfilmung", the lab's address, the exposure checklist.
          // A bounded trial anchored at page 1 therefore reads nothing but
          // leaders and records zero cards, which is exactly what happened:
          // `--pages 12` on an MFKL roll returned 12 pages of test targets and
          // not one card. Cards begin a few hundred frames in, so where to
          // start has to be the caller's choice.
          const first = Math.max(1, Number(options.start) || 1)
          const dpi = Math.max(72, Math.min(Number(options.dpi) || 300, 1200))
          const requestedPages = options.pages !== undefined ? Number(options.pages) : undefined
          const last = requestedPages && requestedPages > 0 ? Math.min(first + requestedPages - 1, total) : total

          // Skipping already-read pages is what makes the page the unit of
          // resume: re-entering a half-finished roll costs a query, not hours.
          //
          // "Read" means the page has text or was already extracted (including
          // genuinely blank leader frames), not merely that a sampler stub exists.
          const rows = await NaraPage.where('nara_asset_id', asset.id).get()
          const done = new Set(
            (Array.isArray(rows) ? rows : [rows].filter(Boolean))
              .filter((p: any) => Boolean(p.raw_text || p.extracted_at))
              .map((p: any) => p.page_number),
          )

          let extractedThisPass = 0

          const ocrOpts = {
            threads: Math.max(0, Number(options.threads) || 0),
            autoDeskew: Boolean(options.deskew),
          }

          // Collect pending page numbers in order so we can overlap PDF rasterization of page `k+1`
          // with neural OCR of page `k` (1-page bounded render-ahead pipeline, ~1.5-2x faster!).
          const pendingPages: number[] = []
          for (let page = first; page <= last; page++) {
            if (!done.has(page))
              pendingPages.push(page)
          }

          let prefetchedPage = -1
          let prefetchedPng: Promise<Uint8Array | null> | null = null

          for (let pi = 0; pi < pendingPages.length; pi++) {
            const page = pendingPages[pi]!
            const nextPage = pi + 1 < pendingPages.length ? pendingPages[pi + 1]! : -1

            const textLayer = await extractTextLayer(localPdf, page)

            let ocr = null
            if (!textLayer) {
              const pngBytes = (prefetchedPage === page && prefetchedPng)
                ? await prefetchedPng
                : await renderPageBytes(localPdf, page, dpi)
              prefetchedPage = -1
              prefetchedPng = null

              // Kick off next page's rasterization asynchronously while zig-ocr recognizes this page!
              if (nextPage > 0) {
                prefetchedPage = nextPage
                prefetchedPng = renderPageBytes(localPdf, nextPage, dpi)
              }

              if (pngBytes)
                ocr = await extractWithOcrBytes(pngBytes, undefined, ocrOpts)
              else if (await renderPage(localPdf, page, pageImage, dpi))
                ocr = await extractWithOcr(pageImage, undefined, ocrOpts)
            }

            const { result, status } = decide([textLayer, ocr])

            // Upsert rather than insert: a stub from the sampler is filled in
            // here instead of becoming a second row for the same frame.
            const stub = await NaraPage.where('nara_asset_id', asset.id).where('page_number', page).first()

            const pageAttrs = {
              nara_asset_id: asset.id,
              page_number: page,
              ocr_driver: result?.driver ?? null,
              ocr_confidence: result?.confidence ?? null,
              raw_text: result?.text ?? null,
              script: result?.script ?? null,
              card_count: 0,
              extracted_at: new Date().toISOString(),
              status,
            }

            if (stub)
              await stub.update(pageAttrs)
            else
              await NaraPage.create(pageAttrs)

            extractedThisPass++
            pagesRead++
            if (status === 'needs_review')
              needsReview++
            if (!result)
              blank++

            if (page % 100 === 0)
              log.info(`  page ${page}/${last}`)
          }

          // `extracted` means every frame of the roll has been read across
          // one or more resumed runs, not merely that one window finished.
          const covered = (first === 1 && last === total) || (done.size + extractedThisPass >= total)

          await asset.update({ extract_status: covered ? 'extracted' : 'partial' })
          log.success(`  asset ${asset.id} ${covered ? 'done' : `partial (pages ${first}-${last})`}`)
        }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          await asset.update({ extract_status: 'failed' })
          failedAssets++
          log.warn(`  asset ${asset.id} failed: ${message}`)
        }
        finally {
          await rm(localPdf, { force: true })
          await rm(pageImage, { force: true })
        }
      }

      log.info('')
      log.info(`  pages read     ${pagesRead}`)
      log.info(`  needs review   ${needsReview}`)
      log.info(`  no text        ${blank} (roll leaders and blank frames are normal)`)

      if (failedAssets > 0) {
        log.warn(`  failed assets  ${failedAssets}`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.success('Extraction complete. Next: `buddy nsdap:index`.')
      await log.flush()
      process.exit(ExitCode.Success)
    })
}

/** Page count via mutool, which reports it on the info pane. */
async function pageCount(pdfPath: string): Promise<number> {
  const renderer = await findRenderer()
  if (!renderer)
    return 0

  // Only mutool reports a page count itself. With poppler, pdfinfo does, and
  // it is the accurate answer; the header probe is the last resort.
  if (renderer.kind !== 'mutool')
    return (await pageCountViaPdfinfo(pdfPath)) || await pageCountFromPdf(pdfPath)

  const proc = Bun.spawn([renderer.path, 'info', pdfPath], { stdout: 'pipe', stderr: 'pipe' })
  const out = await new Response(proc.stdout).text()
  await proc.exited

  const match = out.match(/Pages:\s*(\d+)/i)
  return match ? Number(match[1]) : 0
}

/**
 * Page count read from the PDF itself.
 *
 * Used when the available renderer cannot report one. Counts `/Type /Page`
 * objects, which is exact for a linearized scan-derived PDF like these.
 */
async function pageCountFromPdf(pdfPath: string): Promise<number> {
  const text = await Bun.file(pdfPath).text().catch(() => '')
  const counts = [...text.matchAll(/\/Count\s+(\d+)/g)].map(m => Number(m[1]))

  if (counts.length > 0)
    return Math.max(...counts)

  return [...text.matchAll(/\/Type\s*\/Page[^s]/g)].length
}
