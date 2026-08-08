import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { parseCard, splitCards } from '../Lib/nsdap-card-parse'
import { normalizeNsdapRecord } from '../Lib/nsdap-normalize'
import { REVIEW_THRESHOLD } from '../Lib/nsdap-ocr'

interface IndexOptions {
  asset?: string
  limit?: number
  minConfidence: number
  reindex: boolean
  dryRun: boolean
}

/**
 * Stage 4: turn read pages into member records.
 *
 * Every row written here carries `nara_page_id`, so the chain back to the
 * filmed frame stays intact: member -> page -> asset (checksum, bucket key) ->
 * roll -> NARA naId. That is the point of the whole pipeline. A record whose
 * source cannot be produced on request is not something this registry should
 * be publishing about a named person.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:index', 'Parse read pages into searchable member records')
    .option('--asset <id>', 'Only index pages from one asset')
    .option('--limit <n>', 'Stop after this many pages')
    .option('--min-confidence <n>', 'Skip cards parsed below this confidence', { default: REVIEW_THRESHOLD })
    .option('--reindex', 'Re-parse pages that already produced records', { default: false })
    .option('--dry-run', 'Report what would be written without writing', { default: false })
    .example('buddy nsdap:index --dry-run')
    .example('buddy nsdap:index --asset 1')
    .action(async (options: IndexOptions) => {
      const minConfidence = Number(options.minConfidence)

      let query = NaraPage.whereIn('status', ['ok', 'needs_review'])
      if (options.asset)
        query = query.where('nara_asset_id', Number(options.asset))

      let pages = (await query.get()).filter((p: any) => Boolean(p.raw_text))

      if (!options.reindex)
        pages = pages.filter((p: any) => !p.card_count || p.card_count === 0)

      if (options.limit)
        pages = pages.slice(0, Number(options.limit))

      if (pages.length === 0) {
        log.info('No pages to index. Run `buddy nsdap:extract` first, or pass --reindex.')
        await log.flush()
        process.exit(ExitCode.Success)
      }

      log.info(`${pages.length} page(s) to index`)

      let created = 0
      let updated = 0
      let unparsed = 0
      let belowThreshold = 0

      for (const page of pages) {
        const cards = splitCards(page.raw_text)
        let parsedOnPage = 0

        for (const card of cards) {
          const parsed = parseCard(card, page.ocr_confidence ?? 0)

          if (!parsed) {
            unparsed++
            continue
          }

          if (parsed.parse_confidence < minConfidence) {
            belowThreshold++
            continue
          }

          let normalized
          try {
            normalized = normalizeNsdapRecord(parsed)
          }
          catch {
            // normalizeNsdapRecord refuses a record without a usable name or
            // membership number. That refusal is the point; count it rather
            // than writing a half-identified person.
            unparsed++
            continue
          }

          parsedOnPage++

          if (options.dryRun)
            continue

          const attrs = {
            ...normalized,
            nara_page_id: page.id,
            extraction_confidence: parsed.parse_confidence,
            review_status: 'unreviewed',
          }

          // Membership numbers are unique in the Zentralkartei, so the number
          // is the identity. A second reading of the same number is the same
          // man on a re-filmed card, not a new member.
          const existing = await NsdapMember.where('membership_number', normalized.membership_number).first()

          if (existing) {
            // Only let a better reading overwrite a worse one, otherwise the
            // last roll processed wins regardless of how legible it was.
            if ((existing.extraction_confidence ?? 0) < parsed.parse_confidence) {
              await existing.update(attrs)
              updated++
            }
          }
          else {
            await NsdapMember.create(attrs)
            created++
          }
        }

        if (!options.dryRun)
          await page.update({ card_count: parsedOnPage })
      }

      log.info('')
      log.info(`  created           ${created}`)
      log.info(`  updated           ${updated}`)
      log.info(`  below confidence  ${belowThreshold} (left for review, not discarded)`)
      log.info(`  no card found     ${unparsed} (leaders and blank frames are normal)`)

      if (options.dryRun) {
        log.success('Dry run: nothing written.')
        await log.flush()
        process.exit(ExitCode.Success)
      }

      log.success('Index updated.')
      await log.flush()
      process.exit(ExitCode.Success)
    })
}
