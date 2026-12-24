import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

/**
 * Give every transcription sample a citation back to its filmed frame.
 *
 * The sampler used to link a page row only when one already existed, on the
 * reasoning that a sample without one is still trainable. Measured on the real
 * queue that left 1329 of 1334 samples uncited: the citation was the exception
 * rather than the weaker case, and a registry whose whole claim is that every
 * reading is traceable to a frame cannot be right 0.4% of the time.
 *
 * The sampler creates the row now. This repairs what it already wrote, and no
 * OCR is involved: the crop key already carries the identity of the frame —
 * `crops/12-p437-name.png` is asset 12, page 437 — so the repair is parsing and
 * a pair of queries per distinct frame, not hours of re-reading film.
 *
 * A stub row records which frame a sample came from, not what the frame says.
 * `nsdap:extract` fills in the text later and resumes on pages that HAVE text
 * rather than on rows that merely exist, so a stub costs the page nothing.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:htr:cite', 'Link transcription samples to their source frames')
    .option('--dry-run', 'Report what would be linked without writing', { default: false })
    .example('buddy nsdap:htr:cite')
    .action(async (options: { dryRun: boolean }) => {
      // `.get()` needs a builder in front of it; the bare model has no such
      // method and fails at call time rather than at type-check.
      const rows = await HtrSample.orderBy('id', 'asc').get()
      const samples = Array.isArray(rows) ? rows : [rows].filter(Boolean)

      let linked = 0
      let created = 0
      let already = 0
      let unparsable = 0
      let missingAsset = 0

      // One row per frame, not per sample: three fields cropped from the same
      // frame share a citation, and looking it up three times would triple the
      // work for nothing.
      const pageCache = new Map<string, any>()

      for (const sample of samples) {
        if (sample.nara_page_id) {
          already++
          continue
        }

        // `crops/12-p437-name.png` -> asset 12, page 437.
        const match = /(?:^|\/)(\d+)-p(\d+)-/.exec(String(sample.crop_key ?? ''))

        if (!match) {
          unparsable++
          continue
        }

        const assetId = Number(match[1])
        const pageNumber = Number(match[2])
        const key = `${assetId}:${pageNumber}`

        let pageRow = pageCache.get(key)

        if (!pageRow) {
          pageRow = await NaraPage.where('nara_asset_id', assetId).where('page_number', pageNumber).first()

          if (!pageRow) {
            // An asset that no longer exists cannot be cited, and inventing a
            // page under a missing roll would be a citation that points nowhere
            // — worse than the null it replaces.
            const asset = await NaraAsset.find(assetId)

            if (!asset) {
              missingAsset++
              continue
            }

            // A dry run counts the link it would make as well as the frame it
            // would create. Reporting only the frames understated the work by
            // the entire point of the command.
            //
            // It also has to record the frame it pretended to create, or every
            // field cropped from that frame counts as another creation: the run
            // that proved this predicted 1329 new frames and made 1245, because
            // 84 samples share a frame with a second field.
            if (options.dryRun) {
              created++
              linked++
              pageCache.set(key, { id: null })
              continue
            }

            pageRow = await NaraPage.create({
              nara_asset_id: assetId,
              page_number: pageNumber,
              card_count: 0,
              status: 'pending',
            })
            created++
          }

          pageCache.set(key, pageRow)
        }

        if (!options.dryRun && pageRow.id)
          await sample.update({ nara_page_id: pageRow.id })

        linked++

        if (linked % 100 === 0)
          log.info(`  linked ${linked}`)
      }

      log.info(`  linked            ${linked}`)
      log.info(`  frames created    ${created}`)
      log.info(`  already cited     ${already}`)

      if (unparsable > 0)
        log.warn(`  unreadable key    ${unparsable}`)
      if (missingAsset > 0)
        log.warn(`  missing roll      ${missingAsset}`)

      log.success(options.dryRun ? 'Dry run; nothing written.' : 'Citations repaired.')
      await log.flush()
      process.exit(ExitCode.Success)
    })
}
