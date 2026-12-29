import type { CLI } from '@stacksjs/types'
import { Database } from 'bun:sqlite'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { checkDestination, claimRoll, failHarvest, finishHarvest, planHarvest, renewHarvest } from '../Lib/nara-harvest'
import { harvestStore, rollStorageKey } from '../Lib/nara-storage'
import { transferPdf } from '../Lib/nara-transfer'
import { resolveDatabasePath } from '../Lib/nsdap-search'

interface HarvestOptions {
  collection?: string
  concurrency: number
  limit?: number
  naId?: number
  retry: boolean
  dryRun: boolean
  existingOnly: boolean
}

async function run(database: Database, options: HarvestOptions) {
  const concurrency = Number(options.concurrency)
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4)
    throw new Error('Use 1 to 4 concurrent downloads')

  const planned = planHarvest(database, {
    collection: options.collection,
    naId: options.naId === undefined ? undefined : Number(options.naId),
    limit: options.limit === undefined ? undefined : Number(options.limit),
    retry: options.retry,
  })
  const total = planned.reduce((sum, roll) => sum + roll.pdf_bytes, 0)
  log.info(`${planned.length} roll(s) to harvest, ~${(total / 1e9).toFixed(1)} GB`)

  if (options.dryRun || !planned.length) {
    for (const roll of planned.slice(0, 10))
      log.info(`${roll.na_id} -> ${rollStorageKey(roll.collection, roll.pdf_url)}`)
    return 0
  }

  const store = harvestStore()
  let cursor = 0
  let stored = 0
  let failed = 0
  let skipped = 0
  async function worker() {
    while (cursor < planned.length) {
      const roll = planned[cursor++]!
      const lease = claimRoll(database, roll)
      if (!lease) {
        skipped++
        continue
      }

      const controller = new AbortController()
      function guard() {
        if (!lease || !renewHarvest(database, lease))
          throw new Error('Expired lease or changed catalog row')
        checkDestination(database, lease)
      }

      const heartbeat = setInterval(() => {
        try {
          guard()
        }
        catch {
          controller.abort()
        }
      }, 60_000)
      try {
        guard()
        const proof = await transferPdf({
          source: roll.pdf_url,
          existingOnly: options.existingOnly,
          expected: roll.pdf_bytes,
          sign: method => store.sign(lease.key, method),
          guard,
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60 * 60_000)]),
        })
        finishHarvest(database, lease, store.bucket, proof)
        stored++
        log.info(`Verified ${roll.na_id} (${proof.bytes} bytes)`)
      }
      catch (error) {
        // Never persist signed URLs or request headers in a failure row.
        const reason = error instanceof Error && !/https?:|X-Amz-|authorization/i.test(error.message)
          ? error.message.slice(0, 300)
          : 'Transfer failed'
        try {
          failHarvest(database, lease, reason)
        }
        catch {
          log.warn(`Could not release ${roll.na_id}. Check lease and source before retrying.`)
        }
        failed++
        log.warn(`Failed ${roll.na_id}: ${reason}`)
      }
      finally {
        clearInterval(heartbeat)
        controller.abort()
      }
    }
  }

  const results = await Promise.allSettled(Array.from({ length: Math.min(concurrency, planned.length) }, worker))
  for (const result of results) {
    if (result.status === 'rejected')
      throw result.reason
  }
  log.info(`Verified ${stored}, skipped ${skipped}, failed ${failed}`)
  return failed
}

export default function (cli: CLI) {
  cli
    .command('nsdap:harvest', 'Copy and verify NARA roll PDFs in object storage')
    .option('--collection <name>', 'Only harvest one collection: MFKL or MFOK')
    .option('--na-id <id>', 'Only harvest this NARA file unit')
    .option('--concurrency <n>', 'Simultaneous transfers (1 to 4)', { default: 1 })
    .option('--limit <n>', 'Maximum number of rolls to plan')
    .option('--retry', 'Include previously failed rolls', { default: false })
    .option('--existing-only', 'Recover an existing object without uploading', { default: false })
    .option('--dry-run', 'List planned keys without claiming or transferring', { default: false })
    .example('buddy nsdap:harvest --limit 1 --dry-run')
    .action(async (options: HarvestOptions) => {
      const database = new Database(resolveDatabasePath(), { readonly: options.dryRun, create: false })
      let failed = 0
      try {
        database.run('PRAGMA busy_timeout = 5000')
        database.run('PRAGMA foreign_keys = ON')
        failed = await run(database, options)
      }
      finally {
        database.close()
      }
      await log.flush()
      process.exit(failed ? ExitCode.FatalError : ExitCode.Success)
    })
}
