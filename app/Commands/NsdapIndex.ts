import type { NormalizedNsdapMember } from '../Lib/nsdap-normalize'
import type { CLI } from '@stacksjs/types'
import { Database } from 'bun:sqlite'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { indexLocatedCard, stageCandidates } from '../Lib/nsdap-card-index'
import { parseCard, splitCards } from '../Lib/nsdap-card-parse'
import { loadCardReadings } from '../Lib/nsdap-card-readings'
import { normalizeNsdapRecord } from '../Lib/nsdap-normalize'
import { REVIEW_THRESHOLD } from '../Lib/nsdap-ocr'
import { resolveDatabasePath } from '../Lib/nsdap-search'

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
  card_candidates: string | null
  raw_text: string | null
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
    .command('nsdap:index', 'Queue OCR candidates and index located card readings')
    .option('--asset <id>', 'Only index pages from one asset')
    .option('--limit <n>', 'Stop after this many pages')
    .option('--min-confidence <n>', 'Minimum confidence for review candidates', { default: REVIEW_THRESHOLD })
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

      if (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 100
        || [assetIdFilter, pageLimit].some(n => n !== null && (!Number.isSafeInteger(n) || n <= 0)))
        throw new Error('Invalid confidence, asset or limit')
      const readDb = new Database(resolveDatabasePath(), { readonly: options.dryRun, create: false })
      readDb.run('PRAGMA busy_timeout = 5000')
      readDb.run('PRAGMA foreign_keys = ON')
      const prune = options.reindex && options.prune && !options.asset && !options.limit
      const whereParts = [
        'cross_reference IS NULL',
        'repeat_of IS NULL',
        'crossed_out_card IS NULL',
        `((status IN ('ok', 'needs_review') AND raw_text IS NOT NULL AND TRIM(raw_text) != '') OR id IN (SELECT nara_page_id FROM nara_card_readings))`,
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
      let held = 0
      let queued = 0
      let protectedRows = 0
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

      const readings = loadCardReadings(readDb)
      const pendingPages = new Set(readDb.query<{ nara_page_id: number }, []>(`
        SELECT DISTINCT nara_page_id FROM htr_samples
        WHERE status = 'done' AND nara_page_id IS NOT NULL
      `).all().map(row => row.nara_page_id))

      const batchQuery = readDb.query<PageRow, number[]>(`
        SELECT id, nara_asset_id, ocr_confidence, card_count, card_candidates, raw_text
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

          const located = readings.byPage.get(page.id)
          if (!located) {
            const candidates: NormalizedNsdapMember[] = []
            const profile = profileByAsset.get(Number(page.nara_asset_id))
            const rollInitial = rollInitialByAsset.get(Number(page.nara_asset_id))
            for (const card of splitCards(page.raw_text || '')) {
              const parsed = parseCard(card, page.ocr_confidence ?? 0, profile, rollInitial)
              if (!parsed) {
                unparsed++
                continue
              }
              if (parsed.parse_confidence < minConfidence) {
                belowThreshold++
                continue
              }
              try {
                candidates.push(normalizeNsdapRecord(parsed))
              }
              catch {
                unparsed++
              }
            }
            pruned += stageCandidates(readDb, page, candidates, { prune, dryRun: options.dryRun })
            queued += candidates.length
            if (candidates.length || pendingPages.has(page.id))
              held++
            continue
          }

          for (const normalized of located) {
            if (normalized.birth_date) withBirthDate++
            if (normalized.birth_place) withBirthPlace++
            if (normalized.admission_date) withAdmission++
            if (normalized.residence) withResidence++
            if (normalized.profession) withProfession++
            seenMembershipNumbers.add(normalized.membership_number)

            const action = indexLocatedCard(readDb, page.id, normalized, options.dryRun)
            if (action === 'created') created++
            if (action === 'updated') updated++
            if (action === 'protected') protectedRows++
          }
        }
      }
      readDb.close()

      log.info('')
      log.info(`  OCR proposals for review     ${queued}`)
      log.info(`  protected records            ${protectedRows}`)
      log.info(`  awaiting card identification  ${held} page(s)`)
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
