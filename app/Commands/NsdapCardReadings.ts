import type { CLI } from '@stacksjs/types'
import { Database } from 'bun:sqlite'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { importCardReadings } from '../Lib/nsdap-card-readings'
import { resolveDatabasePath } from '../Lib/nsdap-search'

export default function (cli: CLI) {
  cli
    .command('nsdap:cards:import', 'Apply card-level readings from a JSON file in one transaction')
    .option('--file <path>', 'JSON array of readings tied to a frame, position and PDF digest')
    .option('--dry-run', 'Validate the batch and roll back all changes', { default: false })
    .example('buddy nsdap:cards:import --file cards.json --dry-run')
    .action(async (options: { file?: string, dryRun: boolean }) => {
      if (!options.file)
        throw new Error('Provide --file with the card readings')
      const input = await Bun.file(options.file).json()
      const database = new Database(resolveDatabasePath(), { readwrite: true, create: false })
      try {
        database.run('PRAGMA busy_timeout = 5000')
        database.run('PRAGMA foreign_keys = ON')
        const count = importCardReadings(database, input, options.dryRun)
        log.success(`${count} card readings ${options.dryRun ? 'validated, no changes saved' : 'applied'}.`)
      }
      finally {
        database.close()
      }
      await log.flush()
      process.exit(ExitCode.Success)
    })
}
