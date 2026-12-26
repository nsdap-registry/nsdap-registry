import type { ConfirmedHtrFields } from '../Lib/nsdap-card-parse'
import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { parseCardWithHtr, splitCards } from '../Lib/nsdap-card-parse'
import { normalizeNsdapRecord } from '../Lib/nsdap-normalize'
import { REVIEW_THRESHOLD } from '../Lib/nsdap-ocr'
import { getReadDatabase } from '../Lib/nsdap-search'

interface IndexOptions {
  asset?: string
  limit?: number
  minConfidence: number
  reindex: boolean
  prune: boolean
  dryRun: boolean
}

interface PageRow {
  id: number
  nara_asset_id: number
  ocr_confidence: number | null
  card_count: number | null
  raw_text: string
}

const PAGE_BATCH_SIZE = 500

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
      const assetIdFilter = options.asset ? Number(options.asset) : null
      const pageLimit = options.limit ? Number(options.limit) : null

      const readDb = getReadDatabase()
      const whereParts = [
        `((status IN ('ok', 'needs_review') AND raw_text IS NOT NULL AND TRIM(raw_text) != '') OR id IN (SELECT DISTINCT nara_page_id FROM htr_samples WHERE status = 'done' AND nara_page_id IS NOT NULL))`,
      ]
      const baseBindings: Array<number> = []
      if (assetIdFilter !== null && Number.isFinite(assetIdFilter)) {
        whereParts.push('nara_asset_id = ?')
        baseBindings.push(assetIdFilter)
      }
      if (!options.reindex)
        whereParts.push('(card_count IS NULL OR card_count = 0)')

      const countRow = readDb
        .query<{ total: number }, number[]>(`SELECT COUNT(*) AS total FROM nara_pages WHERE ${whereParts.join(' AND ')}`)
        .get(...baseBindings)
      const totalEligible = Number(countRow?.total ?? 0)
      const targetPages = pageLimit ? Math.min(totalEligible, pageLimit) : totalEligible

      if (targetPages === 0) {
        log.info('No pages to index. Run `buddy nsdap:extract` first, or pass --reindex.')
        await log.flush()
        process.exit(ExitCode.Success)
      }

      log.info(`${targetPages} page(s) to index`)

      let created = 0
      let updated = 0
      let pruned = 0
      let unparsed = 0
      let belowThreshold = 0
      let processedPages = 0
      let withBirthDate = 0
      let withBirthPlace = 0
      let withAdmission = 0
      let withResidence = 0
      let withProfession = 0
      const seenMembershipNumbers = new Set<number>()

      // Preload asset -> collection & alphabetical roll initial in one query so each page lookup is O(1).
      const profileByAsset = new Map<number, 'MFKL' | 'MFOK' | undefined>()
      const rollInitialByAsset = new Map<number, string | undefined>()
      const assetProfiles = readDb.query<{ id: number, collection: string | null, roll_label: string | null }, []>(`
        SELECT a.id AS id, r.collection AS collection, r.roll_label AS roll_label
        FROM nara_assets a
        JOIN nara_rolls r ON r.id = a.nara_roll_id
      `).all()
      for (const row of assetProfiles) {
        const assetId = Number(row.id)
        profileByAsset.set(
          assetId,
          row.collection === 'MFKL' || row.collection === 'MFOK' ? row.collection : undefined,
        )
        const label = String(row.roll_label ?? '').trim()
        rollInitialByAsset.set(assetId, /^[A-ZÄÖÜ]/i.test(label) ? label[0]!.toUpperCase() : undefined)
      }

      // Load confirmed HTR transcriptions indexed by nara_page_id so handwritten
      // cards read by family volunteers (or promoted after review) complete
      // pages where OCR could only read the printed membership number.
      const htrByPage = new Map<number, ConfirmedHtrFields>()
      const doneSamples = readDb.query<{ nara_page_id: number | null, field: string | null, transcription: string | null }, []>(`
        SELECT nara_page_id, field, transcription
        FROM htr_samples
        WHERE status = 'done' AND nara_page_id IS NOT NULL AND transcription IS NOT NULL
      `).all()
      for (const sample of doneSamples) {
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

      const batchQuery = readDb.query<PageRow, number[]>(`
        SELECT id, nara_asset_id, ocr_confidence, card_count, raw_text
        FROM nara_pages
        WHERE ${whereParts.join(' AND ')} AND id > ?
        ORDER BY id ASC
        LIMIT ?
      `)

      let lastId = 0
      while (processedPages < targetPages) {
        const remaining = targetPages - processedPages
        const batchSize = Math.min(PAGE_BATCH_SIZE, remaining)
        const batch = batchQuery.all(...baseBindings, lastId, batchSize)
        if (batch.length === 0)
          break

        for (const page of batch) {
          lastId = Number(page.id)
          processedPages++

          const rawText = page.raw_text || ''
          const profile = profileByAsset.get(Number(page.nara_asset_id))
          const rollInitial = rollInitialByAsset.get(Number(page.nara_asset_id))
          const htrFields = htrByPage.get(Number(page.id)) ?? {}
          const cards = splitCards(rawText)
          const effectiveCards = cards.length > 0
            ? cards
            : (Object.keys(htrFields).length > 0 ? [''] : [])
          let parsedOnPage = 0

          for (let cardIndex = 0; cardIndex < effectiveCards.length; cardIndex++) {
            const card = effectiveCards[cardIndex]!
            // Only apply page-level HTR samples to the first card on a page when
            // a single card is present so two-card frames never cross-contaminate.
            const parsed = parseCardWithHtr(
              card,
              page.ocr_confidence ?? 0,
              effectiveCards.length === 1 ? htrFields : {},
              profile,
              rollInitial,
            )

            if (!parsed) {
              unparsed++
              continue
            }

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
              unparsed++
              continue
            }

            parsedOnPage++
            if (normalized.birth_date) withBirthDate++
            if (normalized.birth_place) withBirthPlace++
            if (normalized.admission_date) withAdmission++
            if (normalized.residence) withResidence++
            if (normalized.profession) withProfession++
            seenMembershipNumbers.add(normalized.membership_number)

            const attrs = {
              ...normalized,
              nara_page_id: page.id,
              extraction_confidence: parsed.parse_confidence,
              review_status: 'unreviewed',
            }

            // Membership numbers are unique in the Zentralkartei, so the number
            // is the identity. A second reading of the same number is the same
            // person on a re-filmed card, not a new member.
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

          // Skip no-op UPDATEs when card_count is already accurate (saves thousands of writes on --reindex).
          if (!options.dryRun && Number(page.card_count ?? 0) !== parsedOnPage)
            await NaraPage.where('id', page.id).update({ card_count: parsedOnPage })
        }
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
      const totalIndexed = seenMembershipNumbers.size
      if (totalIndexed > 0) {
        log.info(`  field coverage    birth_date=${withBirthDate} birth_place=${withBirthPlace} admission=${withAdmission} residence=${withResidence} profession=${withProfession} (of ${totalIndexed})`)
      }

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
