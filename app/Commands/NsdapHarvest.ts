import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { ensureNaraBucket, hashingTee, naraStorage, rollStorageKey } from '../Lib/nara-storage'

interface HarvestOptions {
  collection?: string
  concurrency: number
  limit?: number
  retry: boolean
  dryRun: boolean
}

/** NARA is a public service, not a CDN we are entitled to saturate. */
const DEFAULT_CONCURRENCY = 4

/**
 * Stage 2: copy each roll's PDF from NARA into object storage.
 *
 * Streams source to destination without touching local disk. The corpus is
 * ~1.53 TB across 5,441 files averaging 300 MB, so staging even a fraction of
 * it locally would fill a normal machine, and the checksum has to describe the
 * bytes that were actually stored rather than a local copy of them.
 *
 * Every roll is independent, so an interrupted run loses at most the rolls
 * that were mid-flight. Re-running skips anything already stored whose
 * recorded length matches, which makes the command safe to simply run again.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:harvest', 'Copy NARA roll PDFs into object storage')
    .option('--collection <name>', 'Only harvest one collection: MFKL or MFOK')
    .option('--concurrency <n>', 'Rolls to fetch at once', { default: DEFAULT_CONCURRENCY })
    .option('--limit <n>', 'Stop after this many rolls (for a bounded first run)')
    .option('--retry', 'Also retry rolls that previously failed', { default: false })
    .option('--dry-run', 'Report what would be fetched without writing', { default: false })
    .example('buddy nsdap:harvest --limit 1')
    .example('buddy nsdap:harvest --collection MFKL')
    .example('buddy nsdap:harvest --concurrency 4')
    .action(async (options: HarvestOptions) => {
      const statuses = options.retry ? ['pending', 'failed'] : ['pending']

      let query = NaraRoll.whereIn('harvest_status', statuses)
      if (options.collection)
        query = query.where('collection', options.collection.toUpperCase())

      const rolls = (await query.get()).filter((roll: any) => Boolean(roll.pdf_url))
      const planned = options.limit ? rolls.slice(0, Number(options.limit)) : rolls

      if (planned.length === 0) {
        log.info('Nothing to harvest. Run `buddy nsdap:catalog` first, or pass --retry.')
        await log.flush()
        process.exit(ExitCode.Success)
      }

      const totalBytes = planned.reduce((sum: number, r: any) => sum + (r.pdf_bytes ?? 0), 0)
      log.info(`${planned.length} roll(s) to harvest, ~${(totalBytes / 1e9).toFixed(1)} GB`)

      if (options.dryRun) {
        for (const roll of planned.slice(0, 10))
          log.info(`  ${roll.collection}/${roll.roll_label} -> ${rollStorageKey(roll.collection, roll.roll_label)}`)

        if (planned.length > 10)
          log.info(`  ... and ${planned.length - 10} more`)

        log.success('Dry run: nothing written.')
        await log.flush()
        process.exit(ExitCode.Success)
      }

      let storage
      try {
        // Provision before the first write rather than failing on it.
        await ensureNaraBucket()
        storage = naraStorage()
      }
      catch (error) {
        log.error(error instanceof Error ? error.message : String(error))
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      let stored = 0
      let skipped = 0
      let failed = 0
      let bytesWritten = 0

      async function harvest(roll: any): Promise<void> {
        const key = rollStorageKey(roll.collection, roll.roll_label)
        const label = `${roll.collection}/${roll.roll_label}`

        // Already held, and the stored length agrees with what NARA reports:
        // re-fetching 300 MB to learn nothing is the expensive way to do it.
        const existing = await NaraAsset.where('storage_key', key).first()
        if (existing && existing.bytes === roll.pdf_bytes) {
          skipped++
          return
        }

        await roll.update({ harvest_status: 'downloading', harvest_error: null })

        try {
          const response = await fetch(roll.pdf_url)

          if (!response.ok)
            throw new Error(`NARA responded ${response.status} ${response.statusText}`)

          if (!response.body)
            throw new Error('NARA returned no body')

          const { stream, digest, bytes } = hashingTee(response.body)

          await storage!.putStream(key, stream, { contentType: 'application/pdf' })

          const sha256 = digest()
          const written = bytes()

          // A short read is not an error on the socket, so without a size check
          // a truncated PDF would be recorded as complete and every page
          // missing from it would look like a roll NARA never filmed.
          //
          // The check is a shortfall tolerance, not equality: the catalog's
          // objectFileSize runs a little under the bytes actually served —
          // 14 bytes on this roll, 12 on another — so requiring an exact match
          // rejected every genuine download. Truncation is a large shortfall,
          // and 1% of a 300 MB roll is ~3 MB, far below any partial transfer
          // worth keeping.
          const expected = roll.pdf_bytes ?? 0
          if (expected > 0 && written < expected * 0.99) {
            throw new Error(
              `stored ${written} bytes, catalog reports ${expected} — short by `
              + `${(((expected - written) / expected) * 100).toFixed(1)}%`,
            )
          }

          const attrs = {
            nara_roll_id: roll.id,
            storage_key: key,
            bucket: String(process.env.AWS_S3_BUCKET ?? ''),
            sha256,
            bytes: written,
            source_url: roll.pdf_url,
            content_type: 'application/pdf',
            downloaded_at: new Date().toISOString(),
            verified_at: new Date().toISOString(),
            extract_status: 'pending',
          }

          if (existing)
            await existing.update(attrs)
          else
            await NaraAsset.create(attrs)

          await roll.update({ harvest_status: 'stored', harvest_error: null })

          stored++
          bytesWritten += written
          log.info(`  stored ${label} (${(written / 1e6).toFixed(0)} MB)`)
        }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          await roll.update({ harvest_status: 'failed', harvest_error: message })
          failed++
          log.warn(`  failed ${label}: ${message}`)
        }
      }

      // A fixed pool of workers pulling from a shared cursor, rather than
      // chunked batches: batches run at the speed of their slowest roll, and
      // roll sizes here vary by a factor of three.
      const concurrency = Math.max(1, Number(options.concurrency) || DEFAULT_CONCURRENCY)
      let cursor = 0

      async function worker(): Promise<void> {
        while (cursor < planned.length) {
          const roll = planned[cursor++]
          await harvest(roll)
        }
      }

      await Promise.all(Array.from({ length: Math.min(concurrency, planned.length) }, () => worker()))

      log.info('')
      log.info(`  stored     ${stored} (${(bytesWritten / 1e9).toFixed(1)} GB)`)
      log.info(`  skipped    ${skipped}`)

      if (failed > 0) {
        log.warn(`  failed     ${failed}`)
        log.info('Re-run with --retry to attempt the failures again.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.success('Harvest complete. Next: `buddy nsdap:extract`.')
      await log.flush()
      process.exit(ExitCode.Success)
    })
}
