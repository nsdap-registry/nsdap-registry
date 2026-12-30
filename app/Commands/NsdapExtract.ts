import type { CLI } from '@stacksjs/types'
import { Database } from 'bun:sqlite'
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { claimExtraction, completeExtraction, extractionPlan, renewExtraction, savePage, startExtraction } from '../Lib/nara-extract'
import { downloadRoll } from '../Lib/nara-storage'
import {
  availableLanguages,
  checkRollChecksum,
  decide,
  extractBatchWithOcrBytes,
  extractTextLayer,
  type OcrResult,
  findRenderer,
  ocrModelDir,
  pageCountViaPdfinfo,
  rendererPath,
  renderConsecutivePages,
  renderOcrFrame,
  renderPage,
  renderPageBytes,
  REQUIRED_LANGUAGES,
} from '../Lib/nsdap-ocr'
import { resolveDatabasePath } from '../Lib/nsdap-search'

interface ExtractOptions {
  asset?: string
  pdf?: string
  dryRun: boolean
  collection?: string
  lang?: string
  limit?: number
  pages?: number
  start?: number
  dpi: number
  batch: number
  threads: number
  ppm: boolean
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
    .option('--pdf <file>', 'Use a local PDF for one --asset after verifying its SHA-256')
    .option('--dry-run', 'Show eligible assets without downloading, claiming or writing', { default: false })
    .option('--collection <name>', 'Only extract one collection: MFKL or MFOK')
    .option('--lang <spec>', 'Override zig-ocr language spec (e.g. deu or deu+deu_latf)')
    .option('--limit <n>', 'Stop after this many rolls')
    .option('--pages <n>', 'Only read N pages of each roll (for a bounded trial)')
    .option('--start <n>', 'First page to read. Roll leaders occupy the first frames.', { default: 1 })
    .option('--dpi <n>', 'Rasterization DPI for OCR', { default: 300 })
    .option('--batch <n>', 'Pages per parallel in-memory OCR batch (default 4)', { default: 4 })
    .option('--threads <n>', 'Worker threads for parallel OCR (0 = auto)', { default: 0 })
    .option('--ppm', 'Stream one uncompressed Poppler RGB page at a time (requires --batch 1)', { default: false })
    .option('--deskew', 'Automatically deskew microfilm frames before segmentation', { default: false })
    .option('--retry', 'Also retry assets that previously failed', { default: false })
    .example('buddy nsdap:extract --limit 1 --start 400 --pages 25')
    .example('buddy nsdap:extract --collection MFKL')
    .action(async (options: ExtractOptions) => {
      if (options.ppm && Number(options.batch) !== 1)
        throw new Error('Use --ppm with --batch 1')
      if (options.pdf && !options.asset)
        throw new Error('Use --pdf with a single --asset')
      for (const value of [options.pages, options.start, options.batch, options.dpi]) {
        if (value !== undefined && (!Number.isSafeInteger(Number(value)) || Number(value) < 1))
          throw new Error('Page, batch and resolution options must be positive integers')
      }
      const database = new Database(resolveDatabasePath(), { readonly: options.dryRun, create: false })
      database.run('PRAGMA busy_timeout=5000')
      database.run('PRAGMA foreign_keys=ON')
      const assets = extractionPlan(database, options)
      if (options.dryRun || !assets.length) {
        log.info(`${assets.length} eligible asset(s)`)
        for (const asset of assets.slice(0, 10))
          log.info(`asset ${asset.id}: ${asset.storage_key}`)
        database.close()
        await log.flush()
        process.exit(ExitCode.Success)
      }
      // Stops here rather than reading pages with no renderer and recording
      // every frame as empty, which is indistinguishable from a blank roll.
      if (!await rendererPath()) {
        log.error('No PDF renderer found.')
        log.info('Run `pantry install` — poppler.freedesktop.org is declared in deps.yaml')
        log.info('and provides pdftoppm. mutool and gs are also accepted if present.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      if (options.ppm && (await findRenderer())?.kind !== 'pdftoppm')
        throw new Error('Use --ppm with Poppler')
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

      let pagesRead = 0
      let needsReview = 0
      let blank = 0
      let failedAssets = 0

      for (const asset of assets) {
        const lease = claimExtraction(database, asset)
        if (!lease)
          continue
        let lost = false
        const heartbeat = setInterval(() => {
          try {
            renewExtraction(database, lease)
          }
          catch {
            lost = true
          }
        }, 60_000)
        let scratch: string | null = null
        let attempt = 'download'
        const owned = new Map<string, number>()
        try {
          log.info(`asset ${asset.id}: ${asset.storage_key}`)
          const root = realpathSync(tmpdir())
          checkCapacity(root, options.pdf ? 0 : asset.bytes)
          scratch = mkdtempSync(join(root, 'nsdap-extract-'))
          const manifest = join(scratch, 'owner.json')
          writeFileSync(manifest, JSON.stringify({
            owner: lease.owner, created: new Date(), source: asset.sha256, asset: asset.id,
            purpose: 'render verified PDF', files: options.pdf ? ['page.png'] : ['original.pdf', 'page.png'],
            dependencies: [lease.owner], status: 'extracting',
          }), { flag: 'wx', mode: 0o600 })
          owned.set(manifest, lstatSync(manifest).ino)
          const localPdf = options.pdf || join(scratch, 'original.pdf')
          const pageImage = join(scratch, 'page.png')
          if (!options.pdf) {
            await downloadRoll(asset.storage_key, localPdf, asset.bytes)
            owned.set(localPdf, lstatSync(localPdf).ino)
          }
          attempt = 'verify source'
          await checkRollChecksum(localPdf, asset.sha256)
          const initial = lstatSync(localPdf)
          if (!initial.isFile() || initial.size !== asset.bytes)
            throw new Error('Expected the registered PDF file and byte count')
          function guard() {
            const file = lstatSync(localPdf)
            if (lost || file.dev !== initial.dev || file.ino !== initial.ino || file.ctimeMs !== initial.ctimeMs)
              throw new Error('PDF changed or lease lost')
          }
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

          guard()
          const done = startExtraction(database, lease, total)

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

          const ocrOpts = {
            threads: Math.max(0, Number(options.threads) || 0),
            autoDeskew: Boolean(options.deskew),
          }
          const batchSize = Math.max(1, Math.min(Number(options.batch) || 4, 16))

          // Collect pending page numbers in order so we can rasterize and OCR
          // one bounded batch at a time. No renderer may outlive its PDF.
          const pendingPages: number[] = []
          for (let page = first; page <= last; page++) {
            if (!done.has(page))
              pendingPages.push(page)
          }

          const renderBatch = async (chunk: number[]) => {
            if (options.ppm) {
              const page = chunk[0]!
              return [{ page, textLayer: null, imageBytes: await renderOcrFrame(localPdf, page, dpi) }]
            }
            const range = await renderConsecutivePages(localPdf, chunk, dpi)
            if (range)
              return range.map((imageBytes, index) => ({ page: chunk[index]!, textLayer: null, imageBytes }))

            const renders = await Promise.allSettled(chunk.map(async (p) => {
              const textLayer = await extractTextLayer(localPdf, p)
              if (textLayer)
                return { page: p, textLayer, imageBytes: null as Uint8Array | null }
              return { page: p, textLayer: null, imageBytes: await renderPageBytes(localPdf, p, dpi) }
            }))
            return renders.map((render) => {
              if (render.status === 'rejected')
                throw render.reason
              return render.value
            })
          }

          for (let offset = 0; offset < pendingPages.length; offset += batchSize) {
            const chunk = pendingPages.slice(offset, offset + batchSize)
            attempt = `pages ${chunk[0]}-${chunk.at(-1)}`
            guard()
            checkCapacity(root, 0)
            renewExtraction(database, lease)
            const rendered = await renderBatch(chunk)

            // Submit only pages without a usable text layer to the native batch reader.
            const ocrIndices: number[] = []
            const ocrImages: Uint8Array[] = []
            for (let i = 0; i < rendered.length; i++) {
              const item = rendered[i]!
              if (!item.textLayer && item.imageBytes) {
                ocrIndices.push(i)
                ocrImages.push(item.imageBytes)
              }
            }

            const batchOcr = ocrImages.length > 0
              ? await extractBatchWithOcrBytes(ocrImages, options.lang || undefined, ocrOpts)
              : []
            const ocrByIndex = new Map<number, OcrResult | null>()
            for (let k = 0; k < ocrIndices.length; k++)
              ocrByIndex.set(ocrIndices[k]!, batchOcr[k] ?? null)

            for (let i = 0; i < rendered.length; i++) {
              const item = rendered[i]!
              const page = item.page
              let ocr = ocrByIndex.get(i) ?? null

              attempt = `page ${page}`
              if (!item.textLayer && !item.imageBytes) {
                if (!await renderPage(localPdf, page, pageImage, dpi))
                  throw new Error('Could not render original page')
                owned.set(pageImage, lstatSync(pageImage).ino)
                const image = new Uint8Array(await Bun.file(pageImage).arrayBuffer())
                const fallback = await extractBatchWithOcrBytes([image], options.lang || undefined, ocrOpts)
                ocr = fallback[0] ?? null
              }

              const { result, status } = decide([item.textLayer, ocr])
              guard()
              savePage(database, lease, page, result, status)
              pagesRead++
              if (!result || status === 'needs_review')
                needsReview++
              if (!result)
                blank++

              if (page % 100 === 0)
                log.info(`  page ${page}/${last}`)
            }
          }

          guard()
          const final = completeExtraction(database, lease)
          log.success(`  asset ${asset.id}: ${final}`)
        }
        catch (error) {
          const detail = error instanceof Error && !/https?:|X-Amz-/i.test(error.message) ? error.message : 'Extraction failed'
          const message = `${attempt}: ${detail}`
          try {
            completeExtraction(database, lease, message)
          }
          catch {
            log.warn(`Asset ${asset.id} lease or source changed. No status update.`)
          }
          failedAssets++
          log.warn(`  asset ${asset.id} failed: ${message}`)
        }
        finally {
          clearInterval(heartbeat)
          if (scratch && realpathSync(scratch) === scratch) {
            const folder = scratch
            const contents = readdirSync(folder)
            if (contents.length !== owned.size || contents.some(name => !owned.has(join(folder, name))))
              throw new Error('Scratch contents changed. Preserving the extraction manifest.')
            for (const [file, inode] of [...owned].reverse()) {
              const info = lstatSync(file)
              if (!info.isFile() || info.nlink !== 1 || info.ino !== inode)
                throw new Error('Scratch file identity changed')
              unlinkSync(file)
            }
            rmdirSync(scratch)
          }
        }
      }

      database.close()
      log.info('')
      log.info(`  pages read     ${pagesRead}`)
      log.info(`  needs review   ${needsReview}`)
      log.info(`  no text        ${blank} (roll leaders and blank frames are normal)`)

      if (failedAssets > 0) {
        log.warn(`  failed assets  ${failedAssets}`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.success('Extraction pass complete. Review source frames before indexing.')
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

function checkCapacity(root: string, bytes: number) {
  const disk = statfsSync(root)
  const reserve = Number(process.env.NSDAP_EXTRACT_RESERVE_GIB ?? 4) * 2 ** 30
  if (!Number.isFinite(reserve) || reserve <= 0 || disk.bavail * disk.bsize < bytes + reserve || disk.ffree < 10000)
    throw new Error('Insufficient scratch space or inodes for extraction')
}
