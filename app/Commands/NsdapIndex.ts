import type { ConfirmedHtrFields } from '../Lib/nsdap-card-parse'
import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { parseCardWithHtr, splitCards } from '../Lib/nsdap-card-parse'
import { normalizeNsdapRecord } from '../Lib/nsdap-normalize'
import { REVIEW_THRESHOLD } from '../Lib/nsdap-ocr'

interface IndexOptions {
  asset?: string
  limit?: number
  minConfidence: number
  reindex: boolean
  prune: boolean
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
    .option('--prune', 'Remove unreviewed records that no longer pass the parser on --reindex', { default: false })
    .option('--dry-run', 'Report what would be written without writing', { default: false })
    .example('buddy nsdap:index --dry-run')
    .example('buddy nsdap:index --asset 1')
    .example('buddy nsdap:index --reindex --prune')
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
      let pruned = 0
      let unparsed = 0
      let belowThreshold = 0
      const seenMembershipNumbers = new Set<number>()

      // Which form a card is on comes from the roll, not from its text.
      //
      // Sniffing the profile from OCR looked reasonable and does not survive
      // contact with the corpus: across 77 extracted pages `Geb.-Datum` shows
      // up more often on MFOK frames than MFKL ones (5 vs 2), `Eingetr` more on
      // MFKL than MFOK (7 vs 5), and `Mitgl` on both (18 vs 8). The two forms
      // share most of their printed vocabulary, so no marker set separates them
      // reliably — while the NARA catalog already records the collection for
      // every roll. Use the fact we have instead of guessing at it.
      const profileByAsset = new Map<number, 'MFKL' | 'MFOK' | undefined>()

      const profileFor = async (assetId: number): Promise<'MFKL' | 'MFOK' | undefined> => {
        if (profileByAsset.has(assetId))
          return profileByAsset.get(assetId)

        const asset = await NaraAsset.find(assetId)
        const roll = asset ? await NaraRoll.find(asset.nara_roll_id) : null
        const collection = roll?.collection === 'MFKL' || roll?.collection === 'MFOK'
          ? roll.collection
          : undefined

        profileByAsset.set(assetId, collection)
        return collection
      }

      // Load confirmed HTR transcriptions indexed by nara_page_id so handwritten
      // cards read by family volunteers (or promoted after review) complete
      // pages where Tesseract could only read the printed membership number.
      const htrByPage = new Map<number, ConfirmedHtrFields>()
      const doneSamples = await HtrSample.where('status', 'done').get()
      for (const sample of Array.isArray(doneSamples) ? doneSamples : [doneSamples].filter(Boolean)) {
        const pageId = Number(sample.nara_page_id)
        const text = String(sample.transcription ?? '').trim()
        const field = String(sample.field ?? '').trim()
        if (!pageId || !text || !field)
          continue
        const bucket = htrByPage.get(pageId) ?? {}
        if (field === 'name' || field === 'membership' || field === 'birth_place' || field === 'profession' || field === 'geborene' || field === 'verehelichte')
          bucket[field] = text
        htrByPage.set(pageId, bucket)
      }

      for (const page of pages) {
        const cards = splitCards(page.raw_text)
        const profile = await profileFor(Number(page.nara_asset_id))
        const htrFields = htrByPage.get(Number(page.id)) ?? {}
        let parsedOnPage = 0

        for (let cardIndex = 0; cardIndex < cards.length; cardIndex++) {
          const card = cards[cardIndex]!
          // Only apply page-level HTR samples to the first card on a page when
          // a single card is present so two-card frames never cross-contaminate.
          const parsed = parseCardWithHtr(
            card,
            page.ocr_confidence ?? 0,
            cards.length === 1 ? htrFields : {},
            profile,
          )

          if (!parsed) {
            unparsed++
            continue
          }

          // A card the engine is unsure of is NOT recorded.
          //
          // This was briefly changed to record them flagged as needs_review, on
          // the reasoning that the summary already claimed they were "left for
          // review" and that a flagged row beats an empty table. The first three
          // such cards on real film settled it: one produced
          // `surname=Nor given_name=Ada` at confidence 22, read out of the OCR
          // debris `Name: Nor Ada Mitgl.-Ur.`. That is not a weak record, it is
          // an invented person — and this registry is searched by people looking
          // for their own family. A row that says a named man held NSDAP
          // membership number 95884 has to be answerable to the card, and at
          // confidence 22 nothing here is.
          //
          // The page stays in `nara_pages` with its raw text and its scan, so
          // nothing is lost and a person can still read the frame. What is
          // refused is publishing a guess as a record.
          const needsReview = parsed.parse_confidence < minConfidence

          if (needsReview) {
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
          seenMembershipNumbers.add(normalized.membership_number)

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
            // Preserve human-reviewed/disputed statuses; refresh unreviewed rows
            // on --reindex or whenever a higher-confidence reading arrives.
            const isHumanReviewed = existing.review_status === 'confirmed' || existing.review_status === 'corrected' || existing.review_status === 'disputed'
            const shouldUpdate = !isHumanReviewed && (options.reindex || (existing.extraction_confidence ?? 0) < parsed.parse_confidence)
            if (shouldUpdate) {
              if (!options.dryRun)
                await existing.update(attrs)
              updated++
            }
          }
          else {
            if (!options.dryRun)
              await NsdapMember.create(attrs)
            created++
          }
        }

        if (!options.dryRun)
          await page.update({ card_count: parsedOnPage })
      }

      // On a full `--reindex --prune`, remove stale unreviewed records that no
      // longer pass the tightened parser (never touching confirmed, corrected,
      // or disputed rows).
      if (options.reindex && options.prune && !options.asset && !options.limit) {
        const allMembers = await NsdapMember.where('review_status', 'unreviewed').get()
        for (const row of Array.isArray(allMembers) ? allMembers : [allMembers].filter(Boolean)) {
          if (!seenMembershipNumbers.has(Number(row.membership_number))) {
            if (!options.dryRun)
              await NsdapMember.delete(row.id)
            pruned++
          }
        }
      }

      log.info('')
      log.info(`  created           ${created}`)
      log.info(`  updated           ${updated}`)
      if (options.prune)
        log.info(`  pruned            ${pruned} (stale unreviewed rows removed)`)
      log.info(`  below confidence  ${belowThreshold} (not recorded; the page keeps its raw text and scan)`)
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
