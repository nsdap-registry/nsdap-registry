import type { CLI } from '@stacksjs/types'
import { Database } from 'bun:sqlite'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { catalogFileUnit, catalogRevision, countRolls, NSDAP_SERIES_NA_ID, refreshRoll, streamRolls } from '../Lib/nara-catalog'
import { resolveDatabasePath } from '../Lib/nsdap-search'

interface CatalogOptions {
  naId?: number
  collection?: string
  dryRun: boolean
  series: number
  startPage: number
}

/**
 * Stage 1 of the pipeline: record what there is to harvest.
 *
 * Writes one `nara_rolls` row per file unit in the series. Nothing downstream
 * talks to the catalog, so once this has run the harvest can be re-planned,
 * audited and resumed with NARA unreachable — and a later re-ingest on their
 * side can be diffed against what we already hold instead of guessing.
 *
 * ## Why this takes a quarter of an hour
 *
 * Each response carries every digital object on every roll it returns — ~58,000
 * entries, about 15 MB, per page of 20 rolls — and the endpoint honours no
 * field-filtering parameter (`_source_excludes`, `fields` and friends are all
 * accepted and ignored). So the walk moves ~4 GB to write 5,443 small rows.
 *
 * The alternative is to derive each PDF URL from the roll title instead of
 * reading it, since the paths are formulaic. That is a guess about a naming
 * convention we do not control, and it fails silently — a wrong URL is
 * indistinguishable from a roll NARA has not filmed. Reading the URL NARA
 * publishes is worth the one-time quarter hour, so this pages through it and
 * resumes with `--start-page` if interrupted.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:catalog', 'Record every NARA roll in the NSDAP series as a harvest plan')
    .option('--na-id <id>', 'Refresh a single pending PDF before harvest')
    .option('--collection <name>', 'Only record one collection: MFKL (Zentralkartei) or MFOK (Ortsgruppenkartei)')
    .option('--series <naId>', 'Catalog series to walk', { default: NSDAP_SERIES_NA_ID })
    .option('--dry-run', 'Report what would be recorded without writing', { default: false })
    .option('--start-page <n>', 'Resume the walk from a page (20 rolls per page)', { default: 1 })
    .example('buddy nsdap:catalog')
    .example('buddy nsdap:catalog --collection MFKL')
    .example('buddy nsdap:catalog --start-page 140')
    .example('buddy nsdap:catalog --dry-run')
    .action(async (options: CatalogOptions) => {
      const wanted = options.collection?.toUpperCase()

      if (options.naId !== undefined) {
        const id = Number(options.naId)
        if (!Number.isSafeInteger(id) || id <= 0 || wanted || Number(options.series) !== NSDAP_SERIES_NA_ID || Number(options.startPage) !== 1)
          throw new Error('Use --na-id with a positive file unit ID and no other filters')
        const db = new Database(resolveDatabasePath(), { readonly: options.dryRun, create: false })
        try {
          db.run('PRAGMA busy_timeout = 5000')
          const previous = catalogRevision(db, id)
          const roll = await catalogFileUnit(id)
          const changed = refreshRoll(db, previous, roll, options.dryRun)
          const action = changed ? (options.dryRun ? 'Would refresh' : 'Refreshed') : 'Unchanged'
          log.info(`${action} ${id}: ${previous.pdf_url} -> ${roll.pdf_url}`)
        }
        finally {
          db.close()
        }
        await log.flush()
        process.exit(ExitCode.Success)
      }

      let seen = 0
      let kept = 0
      let written = 0
      let skipped = 0
      let withoutPdf = 0
      let bytes = 0

      try {
        for await (const rolls of streamRolls(Number(options.series), {
          startPage: Number(options.startPage),
          onPage: (page, pages) => {
            // Loud enough to show progress on a 15-minute walk, quiet enough
            // that the resume point is findable in the log afterwards.
            if (page === 1 || page % 10 === 0 || page === pages)
              log.info(`page ${page}/${pages} (resume with --start-page ${page})`)
          },
        })) {
          for (const roll of rolls) {
            seen++

            if (wanted && roll.collection !== wanted)
              continue

            kept++

            if (!roll.pdf_url) {
              // Worth surfacing rather than silently dropping: a roll with no
              // roll-level PDF still has its TIFFs, so it is a gap in coverage
              // to go back for, not a roll that does not exist.
              withoutPdf++
              log.warn(`${roll.title} has no roll-level PDF — recorded, but nothing to harvest`)
            }

            bytes += roll.pdf_bytes ?? 0

            if (options.dryRun)
              continue

            const existing = await NaraRoll.where('na_id', roll.na_id).first()

            if (existing) {
              // The catalog is the authority on what exists; harvest_status is
              // ours, so refresh the description without resetting progress.
              await existing.update({
                collection: roll.collection,
                roll_label: roll.roll_label,
                title: roll.title,
                object_count: roll.object_count,
                pdf_url: roll.pdf_url,
                pdf_bytes: roll.pdf_bytes,
                catalog_fetched_at: new Date().toISOString(),
              })
              skipped++
              continue
            }

            await NaraRoll.create({
              ...roll,
              harvest_status: roll.pdf_url ? 'pending' : 'failed',
              harvest_error: roll.pdf_url ? null : 'no roll-level PDF in the catalog record',
              catalog_fetched_at: new Date().toISOString(),
            })
            written++
          }
        }
      }
      catch (error) {
        log.error(`Cataloging failed: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(ExitCode.FatalError)
      }

      const terabytes = (bytes / 1e12).toFixed(2)

      log.info('')
      log.info(`  file units seen     ${seen}`)
      log.info(`  matching filter     ${kept}${wanted ? ` (${wanted})` : ''}`)
      log.info(`  PDFs to harvest     ${kept - withoutPdf} (~${terabytes} TB)`)

      if (withoutPdf > 0)
        log.warn(`  without a PDF       ${withoutPdf}`)

      if (options.dryRun) {
        log.info('')
        log.success('Dry run: nothing written.')
        await log.flush()
        process.exit(ExitCode.Success)
      }

      log.info(`  newly recorded      ${written}`)
      log.info(`  refreshed           ${skipped}`)
      log.info('')

      // A walk that is interrupted still reaches this point with a plausible
      // looking summary, and an under-recorded plan is invisible afterwards:
      // the harvest just quietly covers less of the series than it claims to.
      // Compare against the catalog's own total and refuse to call it done.
      // The catalog only reports a total for the whole series, so a filtered
      // run has nothing to check itself against; say that rather than implying
      // a completeness guarantee it cannot make.
      if (wanted) {
        const recorded = await NaraRoll.where('collection', wanted).count()
        log.success(`Recorded ${recorded} ${wanted} rolls.`)
        log.info('Coverage is only verified on a full run (no --collection).')
        await log.flush()
        process.exit(ExitCode.Success)
      }

      const expected = await countRolls(Number(options.series))
      const recorded = await NaraRoll.count()

      if (recorded < expected) {
        log.error(`Incomplete: ${recorded} rolls recorded, the catalog reports ${expected}.`)
        log.info('Re-run from the last page the log printed, e.g. `buddy nsdap:catalog --start-page <n>`.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.success(`Harvest plan complete: ${recorded} rolls. Next: \`buddy nsdap:harvest\`.`)

      await log.flush()
      process.exit(ExitCode.Success)
    })
}
