import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import {
  NSDAP_SEARCH_COLLECTION,
  parseBoundedInt,
  resolveSearchHqConnection,
  syncMembersToSearchHQ,
} from '../Lib/nsdap-search'

interface SearchSyncOptions {
  batchSize: number
  recreate: boolean
  dryRun: boolean
}

/**
 * Push all normalized `nsdap_members` records into SearchHQ (`zig-search`).
 *
 * Connect this app to SearchHQ first with `buddy hq:connect searchhq`, or set
 * `SEARCHHQ_URL` and `SEARCHHQ_KEY` in `.env` / `.env.production`.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:search:sync', 'Sync NSDAP membership records into SearchHQ (zig-search)')
    .option('--batch-size <n>', 'Documents per NDJSON upload batch', { default: 500 })
    .option('--recreate', 'Drop and recreate the SearchHQ collection before syncing', { default: false })
    .option('--dry-run', 'Count records without uploading to SearchHQ', { default: false })
    .example('buddy nsdap:search:sync')
    .example('buddy nsdap:search:sync --recreate')
    .action(async (options: SearchSyncOptions) => {
      const conn = resolveSearchHqConnection()
      if (!conn || !conn.ingestKey) {
        log.error('SearchHQ is not configured. Run `buddy hq:connect searchhq` or set SEARCHHQ_URL and SEARCHHQ_KEY.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const rows = await NsdapMember.orderBy('id', 'asc').get()
      const members = (Array.isArray(rows) ? rows : [rows].filter(Boolean))
        .map(row => (typeof (row as any).toJSON === 'function' ? (row as any).toJSON() : row)) as Array<Record<string, unknown>>

      log.info(`SearchHQ target: ${conn.baseUrl} (collection: ${NSDAP_SEARCH_COLLECTION})`)
      log.info(`Records to sync: ${members.length}`)

      if (options.dryRun) {
        log.success('Dry run: nothing uploaded.')
        await log.flush()
        process.exit(ExitCode.Success)
      }

      try {
        const result = await syncMembersToSearchHQ(members, conn, {
          batchSize: parseBoundedInt(options.batchSize, 500, 1, 5000),
          recreate: Boolean(options.recreate),
        })

        log.info('')
        log.info(`  indexed   ${result.put}`)
        log.info(`  failed    ${result.failed}`)
        log.info(`  refused   ${result.refused}`)

        if (result.failed > 0 || result.refused > 0) {
          log.warn('Some documents were not indexed; inspect SearchHQ logs for details.')
          await log.flush()
          process.exit(ExitCode.FatalError)
        }

        log.success(`Synced ${result.put} member(s) to SearchHQ.`)
        await log.flush()
        process.exit(ExitCode.Success)
      }
      catch (err) {
        log.error(`SearchHQ sync failed: ${err instanceof Error ? err.message : String(err)}`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }
    })
}
