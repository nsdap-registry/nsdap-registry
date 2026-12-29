import type { CLI } from '@stacksjs/types'
import { Database } from 'bun:sqlite'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { catalogObjects } from '../Lib/nara-catalog'
import { harvestStore } from '../Lib/nara-storage'
import { transferTiff } from '../Lib/nara-tiff'
import { claimTiffs, planTiffs, releaseTiffs, renewTiffs, saveTiff } from '../Lib/nara-tiff-harvest'
import { resolveDatabasePath } from '../Lib/nsdap-search'

interface Options {
  naId?: string
  limit: number
  start?: string
  manifest?: string
  dryRun: boolean
  apply: boolean
}

async function harvest(db: Database, options: Options) {
  const naId = Number(options.naId)
  const limit = Number(options.limit)
  if (!Number.isSafeInteger(naId) || naId < 1 || !Number.isInteger(limit) || limit < 1 || limit > 32)
    throw new Error('Specify a file unit and 1 to 32 scans')
  const plan = planTiffs(db, await catalogObjects(naId))
  const batch = plan.pending.slice(0, limit)
  const first = batch[0]?.page
  log.info(`TIFF roll ${naId} manifest ${plan.manifest} start ${first ?? 'end'} count ${batch.length} remaining ${plan.pending.length}`)
  if (!options.apply)
    return
  if (options.manifest !== plan.manifest || options.start !== String(first ?? 'end'))
    throw new Error('Run a fresh preview to check the manifest and start page')
  if (!first && plan.state.harvest_status === 'stored')
    return

  const store = harvestStore()
  if (plan.bucket && plan.bucket !== store.bucket)
    throw new Error('TIFF bucket changed')
  const lease = claimTiffs(db, plan)
  let page = first ?? plan.files.length
  try {
    for (const file of batch) {
      page = file.page
      const proof = await transferTiff({
        source: file.source,
        sign: method => store.sign(file.key, method),
        guard: () => renewTiffs(db, lease),
        signal: AbortSignal.timeout(120_000),
      })
      saveTiff(db, lease, file, { ...proof, bucket: store.bucket })
      log.info(`Verified TIFF ${naId} page ${page} object ${file.objectId} bytes ${proof.bytes} catalog ${file.catalogBytes} SHA-256 ${proof.sha256}`)
    }
    log.info(`TIFF roll ${naId} ${releaseTiffs(db, lease)}`)
  }
  catch (error) {
    const message = error instanceof Error && !/https?:|X-Amz-|authorization/i.test(error.message)
      ? error.message.slice(0, 160)
      : 'Transfer failed'
    const reason = `Page ${page}: ${message}`
    releaseTiffs(db, lease, reason)
    throw new Error(reason)
  }
}

export default function (cli: CLI) {
  cli.command('nsdap:harvest:tiffs', 'Preview or copy verified original scans for one TIFF-only file unit')
    .option('--na-id <id>', 'NARA file unit ID')
    .option('--limit <n>', 'Number of scans to copy (1 to 32)', { default: 1 })
    .option('--start <page>', 'Expected first missing page from the preview')
    .option('--manifest <sha256>', 'Expected catalog manifest from the preview')
    .option('--dry-run', 'Read the catalog and local checkpoints without writing', { default: false })
    .option('--apply', 'Copy and verify this batch', { default: false })
    .action(async (options: Options) => {
      if (options.dryRun && options.apply)
        throw new Error('Choose preview or apply')
      const db = new Database(resolveDatabasePath(), { readonly: !options.apply, create: false })
      let failed = false
      try {
        db.run('PRAGMA busy_timeout=5000')
        db.run('PRAGMA foreign_keys=ON')
        await harvest(db, options)
      }
      catch (error) {
        failed = true
        log.error(error instanceof Error ? error.message : 'TIFF harvest failed')
      }
      finally {
        db.close()
      }
      await log.flush()
      process.exit(failed ? ExitCode.FatalError : ExitCode.Success)
    })
}
