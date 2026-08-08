import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log, runCommand } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { projectPath } from '@stacksjs/path'

interface SeedOptions {
  rolls: number
  pages?: number
  collection?: string
  skipHarvest: boolean
}

/**
 * Populate the database with real records, end to end.
 *
 * This is the only way rows get into `nsdap_members`. There is no factory and
 * no fixture: every member in this registry is read off a filmed card that we
 * hold a checksummed copy of, and can point at. Inventing plausible Germans to
 * fill out a demo would produce rows that are indistinguishable from real ones
 * in every screenshot and every API response.
 *
 * Defaults to a single roll, because a roll is ~300 MB and ~3,000 frames: the
 * useful first run is one roll end to end, not the whole 1.53 TB series.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:seed', 'Populate the database with real NARA records, end to end')
    .option('--rolls <n>', 'How many rolls to take through the whole pipeline', { default: 1 })
    .option('--pages <n>', 'Only read the first N pages of each roll')
    .option('--collection <name>', 'MFKL (Zentralkartei) or MFOK (Ortsgruppenkartei)', { default: 'MFKL' })
    .option('--skip-harvest', 'Use rolls already in the bucket', { default: false })
    .example('buddy nsdap:seed')
    .example('buddy nsdap:seed --rolls 5 --pages 200')
    .action(async (options: SeedOptions) => {
      const collection = (options.collection || 'MFKL').toUpperCase()
      const rolls = Number(options.rolls) || 1

      const planned = await NaraRoll.count()
      if (planned === 0) {
        log.error('No harvest plan. Run `buddy nsdap:catalog` first.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const steps: Array<{ name: string, command: string }> = []

      if (!options.skipHarvest) {
        steps.push({
          name: 'harvest',
          command: `nsdap:harvest --collection ${collection} --limit ${rolls}`,
        })
      }

      steps.push({
        name: 'extract',
        command: `nsdap:extract --collection ${collection} --limit ${rolls}`
          + (options.pages ? ` --pages ${options.pages}` : ''),
      })

      steps.push({ name: 'index', command: 'nsdap:index' })

      for (const step of steps) {
        log.info(`── ${step.name} ──`)

        const result = await runCommand(`./buddy ${step.command}`, { cwd: projectPath(), stdin: 'inherit' })

        // Stop at the first failing stage rather than pressing on: indexing
        // after a failed extract would report "0 records" and read as a parser
        // problem, when the real failure was two stages back.
        if (result.isErr()) {
          log.error(`${step.name} failed; stopping here.`)
          await log.flush()
          process.exit(ExitCode.FatalError)
        }
      }

      const members = await NsdapMember.count()
      const pages = await NaraPage.count()
      const assets = await NaraAsset.count()

      log.info('')
      log.info(`  rolls stored   ${assets}`)
      log.info(`  pages read     ${pages}`)
      log.info(`  members        ${members}`)
      log.success('Database populated from real NARA records.')

      await log.flush()
      process.exit(ExitCode.Success)
    })
}
