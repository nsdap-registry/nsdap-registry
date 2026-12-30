import type { GroundTruthJsonlRow } from './nsdap-htr-eval'
import type { Database as SqliteDatabase } from 'bun:sqlite'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { isAbsolute } from 'node:path'
import process from 'node:process'
import { projectPath } from '@stacksjs/path'
import { Database } from 'bun:sqlite'
import { isPartialNameReference } from './nsdap-name-reference'
import { getReadDatabase } from './nsdap-search'

export const TRANSCRIPTION_LEASE_MINUTES = 45
export const TRANSCRIPTION_DEFER_MINUTES = 15
export const TRANSCRIPTION_SESSION_COOKIE = 'nsdap_transcriber'
export const TRANSCRIPTION_SESSION_DAYS = 7

const VALID_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FINAL_STATUSES = new Set(['done', 'illegible', 'bad_crop', 'skipped'])

export interface TranscriptionSample {
  id: number
  uuid: string
  field: string
  crop_key: string
  nara_page_id: number | null
  claim_expires_at: string
}

export interface TranscriptionProgress {
  total: number
  pending: number
  available: number
  inProgress: number
  confirmed: number
  illegible: number
  badCrops: number
  absent: number
}

export interface TranscriptionSession {
  workerToken: string
  workerName: string
}

interface DatabaseOptions {
  database?: SqliteDatabase
  inviteSecret?: string
  inviteToken?: string
  now?: Date
}

export interface SaveTranscriptionOptions extends DatabaseOptions {
  id: string
  workerToken: string
  status: string
  text?: string
  badCropNote?: string
}

export type SaveTranscriptionResult
  = | { ok: true, cropKey: string, status: string }
    | { ok: false, reason: 'invalid' | 'lease_lost' }

function databasePath(): string {
  const configured = process.env.DB_DATABASE_PATH || 'database/stacks.sqlite'
  return isAbsolute(configured) ? configured : projectPath(configured)
}

export function withTranscriptionDatabase<T>(provided: SqliteDatabase | undefined, operation: (database: SqliteDatabase) => T): T {
  const database = provided ?? new Database(databasePath(), { readwrite: true, create: false })

  if (!provided)
    database.run('PRAGMA busy_timeout = 5000')

  try {
    return operation(database)
  }
  finally {
    if (!provided)
      database.close()
  }
}

function isoAfter(now: Date, minutes: number): string {
  return new Date(now.getTime() + minutes * 60_000).toISOString()
}

export function isValidWorkerToken(token: string): boolean {
  return VALID_TOKEN.test(token)
}

/**
 * Safely read and URI-decode one cookie from a raw `Cookie` header.
 * Returns `''` on malformed percent-encoding instead of throwing URIError.
 */
export function readCookieFromHeader(cookieHeader: string | null | undefined, name: string): string {
  if (!cookieHeader)
    return ''

  const prefix = `${name}=`
  const found = cookieHeader
    .split(';')
    .map(entry => entry.trim())
    .find(entry => entry.startsWith(prefix))

  if (!found)
    return ''

  try {
    return decodeURIComponent(found.slice(prefix.length))
  }
  catch {
    return ''
  }
}

/**
 * Produce the revocable capability shared with trusted transcribers.
 *
 * Deployments may set TRANSCRIPTION_INVITE_TOKEN directly. Otherwise the
 * public token is derived from APP_KEY, so the family link works without a
 * second production secret and can still be revoked by rotating APP_KEY.
 */
export function transcriptionInviteToken(secret?: string): string {
  const configured = secret
    || process.env.TRANSCRIPTION_INVITE_TOKEN
    || process.env.APP_KEY
    || ''

  if (!configured)
    return ''

  if (process.env.TRANSCRIPTION_INVITE_TOKEN && !secret)
    return process.env.TRANSCRIPTION_INVITE_TOKEN

  return createHmac('sha256', configured)
    .update('nsdap-registry:family-transcription:v1')
    .digest('hex')
    .slice(0, 32)
}

export function isValidTranscriptionInvite(candidate: string, secret?: string): boolean {
  const expected = transcriptionInviteToken(secret)
  const actualBytes = Buffer.from(candidate)
  const expectedBytes = Buffer.from(expected)

  return Boolean(expected)
    && actualBytes.length === expectedBytes.length
    && timingSafeEqual(actualBytes, expectedBytes)
}

function sessionSecret(secret?: string): string {
  return secret
    || process.env.APP_KEY
    || process.env.TRANSCRIPTION_INVITE_TOKEN
    || ''
}

/** Exchange a family invite for a signed, browser-local work session. */
export function createTranscriptionSession(
  inviteToken: string,
  workerName: string,
  options: { inviteSecret?: string, now?: Date, sessionSecret?: string } = {},
): string | null {
  const name = contributorName(workerName)
  const signingSecret = sessionSecret(options.sessionSecret)

  if (!name || !signingSecret || !isValidTranscriptionInvite(inviteToken, options.inviteSecret))
    return null

  const payload = Buffer.from(JSON.stringify({
    expiresAt: (options.now ?? new Date()).getTime() + TRANSCRIPTION_SESSION_DAYS * 86_400_000,
    workerName: name,
    workerToken: crypto.randomUUID(),
  })).toString('base64url')
  const signature = createHmac('sha256', signingSecret).update(payload).digest('base64url')

  return `${payload}.${signature}`
}

/** Validate and read the HttpOnly browser session created from an invite. */
export function readTranscriptionSession(
  value: string,
  options: { now?: Date, sessionSecret?: string } = {},
): TranscriptionSession | null {
  const signingSecret = sessionSecret(options.sessionSecret)
  const parts = value.split('.')

  if (!signingSecret || parts.length !== 2)
    return null

  const [payload = '', signature = ''] = parts
  if (!payload || !signature)
    return null

  const expected = createHmac('sha256', signingSecret).update(payload).digest('base64url')
  const expectedBytes = Buffer.from(expected)
  const actualBytes = Buffer.from(signature)

  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes))
    return null

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Record<string, unknown>
    const workerToken = String(parsed.workerToken ?? '')
    const workerName = contributorName(String(parsed.workerName ?? ''))
    const expiresAt = Number(parsed.expiresAt)

    if (
      !isValidWorkerToken(workerToken)
      || !workerName
      || !Number.isFinite(expiresAt)
      || expiresAt <= (options.now ?? new Date()).getTime()
    ) {
      return null
    }

    return { workerName, workerToken }
  }
  catch {
    return null
  }
}

// These labels identify machine predictions throughout review and training.
const MACHINE_READER = /^(?:visual-audit$|htr:(?:auto|ensemble):)/i

export function independentReader(column: 'claimed_by_name' | 'transcribed_by' | 'h.transcribed_by') {
  const name = `TRIM(COALESCE(${column}, ''))`
  return `LOWER(${name}) <> 'visual-audit'
    AND ${name} NOT LIKE 'htr:auto:%'
    AND ${name} NOT LIKE 'htr:ensemble:%'`
}

export function contributorName(value: string): string {
  const name = value.trim().replace(/\s+/g, ' ').slice(0, 80)
  return MACHINE_READER.test(name) ? '' : name
}

/**
 * Atomically lease one pending crop to a browser session.
 *
 * The candidate selection and update are one SQLite statement. Two requests
 * arriving together cannot both observe and then claim the same row. Repeating
 * the call with the same token returns that browser's existing live lease.
 */
export function claimTranscription(
  workerToken: string,
  workerName: string,
  options: DatabaseOptions = {},
): TranscriptionSample | null {
  if (
    !isValidTranscriptionInvite(options.inviteToken ?? '', options.inviteSecret)
    || !isValidWorkerToken(workerToken)
    || !contributorName(workerName)
  ) {
    return null
  }

  const now = options.now ?? new Date()
  const nowIso = now.toISOString()
  const expiresAt = isoAfter(now, TRANSCRIPTION_LEASE_MINUTES)

  return withTranscriptionDatabase(options.database, database => database.query<TranscriptionSample, [string, string, string, string]>(`
    UPDATE htr_samples
    SET claimed_by = ?1,
        claimed_by_name = ?2,
        claim_expires_at = ?3,
        deferred_until = NULL,
        updated_at = ?4
    WHERE id = (
      SELECT id
      FROM htr_samples
      WHERE status = 'pending'
        AND (claimed_by = ?1 OR claim_expires_at IS NULL OR claim_expires_at <= ?4)
        AND (claimed_by = ?1 OR deferred_until IS NULL OR deferred_until <= ?4)
      ORDER BY
        CASE WHEN claimed_by = ?1 AND claim_expires_at > ?4 THEN 0 ELSE 1 END,
        id ASC
      LIMIT 1
    )
      AND status = 'pending'
      AND (claimed_by = ?1 OR claim_expires_at IS NULL OR claim_expires_at <= ?4)
    RETURNING id, uuid, field, crop_key, nara_page_id, claim_expires_at
  `).get(workerToken, contributorName(workerName), expiresAt, nowIso) ?? null)
}

/** Save only while the submitting browser still owns the live lease. */
export function saveTranscription(options: SaveTranscriptionOptions): SaveTranscriptionResult {
  const status = options.status.trim()
  const text = String(options.text ?? '').trim()

  if (
    !isValidTranscriptionInvite(options.inviteToken ?? '', options.inviteSecret)
    || !isValidWorkerToken(options.workerToken)
    || !FINAL_STATUSES.has(status)
    || (status === 'done' && (!text || text.length > 500 || /[\r\n]/.test(text)))
  ) {
    return { ok: false, reason: 'invalid' }
  }

  const now = options.now ?? new Date()
  const nowIso = now.toISOString()
  const deferredUntil = isoAfter(now, TRANSCRIPTION_DEFER_MINUTES)

  const saved = withTranscriptionDatabase(options.database, (database) => {
    const commit = database.transaction(() => {
      const row = database.query<{ crop_key: string, status: string }, [string, string, string, string, string, string]>(`
        UPDATE htr_samples
        SET transcription = CASE WHEN ?4 = 'done' THEN ?5 ELSE NULL END,
            status = CASE WHEN ?4 = 'skipped' THEN 'pending' ELSE ?4 END,
            transcribed_at = CASE WHEN ?4 = 'skipped' THEN transcribed_at ELSE ?2 END,
            transcribed_by = CASE
              WHEN ?4 = 'skipped' THEN transcribed_by
              ELSE COALESCE(NULLIF(claimed_by_name, ''), 'Anonymous')
            END,
            deferred_until = CASE WHEN ?4 = 'skipped' THEN ?6 ELSE NULL END,
            claimed_by = NULL,
            claimed_by_name = NULL,
            claim_expires_at = NULL,
            updated_at = ?2
        WHERE uuid = ?1
          AND status = 'pending'
          AND claimed_by = ?3
          AND claim_expires_at > ?2
          AND ${independentReader('claimed_by_name')}
        RETURNING crop_key, status
      `).get(options.id, nowIso, options.workerToken, status, text, deferredUntil) ?? null

      if (row && status === 'bad_crop') {
        const note = String(options.badCropNote || 'Flagged from the transcription screen: the crop misses or clips the value.')
          .trim()
          .slice(0, 2000)

        database.query(`
          INSERT INTO htr_notes (kind, body, target, status, created_at, uuid)
          VALUES ('crop_geometry', ?1, ?2, 'open', ?3, ?4)
        `).run(note, row.crop_key, nowIso, crypto.randomUUID())
      }

      return row
    })

    return commit()
  })

  if (!saved)
    return { ok: false, reason: 'lease_lost' }

  return { ok: true, cropKey: saved.crop_key, status: saved.status }
}

export type MachineSample = Pick<TranscriptionSample, 'id' | 'field' | 'crop_key' | 'nara_page_id'> & {
  machine_guess: string | null
  card_position: number | null
  field_ocr: string | null
}

/** Use the same SQLite source as the queue, including when the app's default connection differs. */
export function readRollPages(assetId: number, database = getReadDatabase(), longerThan = 0) {
  return database.query<{ pageNumber: number, rawText: string }, [number, number]>(`
    SELECT page_number AS pageNumber, raw_text AS rawText FROM nara_pages
    WHERE nara_asset_id = ? AND repeat_of IS NULL AND length(raw_text) > ?
    ORDER BY page_number
  `).all(assetId, longerThan)
}

/** Apply eligibility before LIMIT so an already-read prefix cannot starve the queue. */
export function pendingMachineSamples(options: DatabaseOptions & {
  field: string
  limit: number
  onlyUnguessed: boolean
}): MachineSample[] {
  const database = options.database ?? getReadDatabase()
  const now = (options.now ?? new Date()).toISOString()
  return database.query<MachineSample, [string, string, number, number]>(`
    SELECT id, field, crop_key, nara_page_id, machine_guess, card_position, field_ocr
    FROM htr_samples
    WHERE status = 'pending' AND transcription IS NULL
      AND (claim_expires_at IS NULL OR claim_expires_at <= ?1)
      AND (deferred_until IS NULL OR deferred_until <= ?1)
      AND (?2 = '' OR field = ?2)
      AND (?3 = 0 OR TRIM(COALESCE(machine_guess, '')) = '')
    ORDER BY id LIMIT ?4
  `).all(now, options.field, Number(options.onlyUnguessed), options.limit)
}

/** Inference can take minutes. Recheck ownership and the original guess at write time. */
export function saveMachineReading(
  sample: MachineSample,
  text: string | null,
  promotion: string | null,
  options: DatabaseOptions = {},
): boolean {
  if (promotion !== null && (!text?.trim() || isPartialNameReference(sample.field, text) || !/^htr:(?:auto|ensemble):.+$/.test(promotion)))
    return false
  const now = (options.now ?? new Date()).toISOString()
  return withTranscriptionDatabase(options.database, database => database.query(`
    UPDATE htr_samples
    SET machine_guess = ?1,
        transcription = CASE WHEN ?2 IS NULL THEN transcription ELSE ?1 END,
        status = CASE WHEN ?2 IS NULL THEN status ELSE 'done' END,
        transcribed_by = COALESCE(?2, transcribed_by),
        transcribed_at = CASE WHEN ?2 IS NULL THEN transcribed_at ELSE ?3 END,
        updated_at = ?3
    WHERE id = ?4 AND status = 'pending' AND transcription IS NULL
      AND machine_guess IS ?5
      AND crop_key = ?6 AND field = ?7 AND card_position IS ?8
      AND nara_page_id IS ?9 AND field_ocr IS ?10
      AND (claim_expires_at IS NULL OR claim_expires_at <= ?3)
      AND (deferred_until IS NULL OR deferred_until <= ?3)
  `).run(
    text, promotion, now, sample.id, sample.machine_guess, sample.crop_key,
    sample.field, sample.card_position, sample.nara_page_id, sample.field_ocr,
  ).changes === 1)
}

/** Finish inference before taking the write lock. A stale row skips only its own guess. */
export function saveMachineGuesses(
  guesses: readonly { sample: MachineSample, text: string | null }[],
  options: DatabaseOptions = {},
): number {
  if (!guesses.length)
    return 0
  return withTranscriptionDatabase(options.database, database => database.transaction(() => {
    let saved = 0
    for (const { sample, text } of guesses) {
      if (saveMachineReading(sample, text, null, { database, now: options.now }) && text)
        saved++
    }
    return saved
  }).immediate())
}

/** An exported label file may predate an active lease or a newer decision. */
export function importGroundTruth(rows: GroundTruthJsonlRow[], options: DatabaseOptions & { dryRun?: boolean } = {}) {
  const now = (options.now ?? new Date()).toISOString()
  const counts = { created: 0, updated: 0, skipped: 0 }
  const rollback = new Error('Dry run')
  return withTranscriptionDatabase(options.database, (db) => {
    const apply = db.transaction(() => {
      const seen = new Map<string, GroundTruthJsonlRow>()
      const insert = db.query(`
        INSERT INTO htr_samples (crop_key, field, transcription, status, transcribed_by, transcribed_at, uuid)
        VALUES (?, ?, ?, 'done', ?, ?, ?) ON CONFLICT(crop_key) DO NOTHING
      `)
      const update = db.query(`
        UPDATE htr_samples SET transcription = ?, status = 'done', transcribed_by = ?, transcribed_at = ?,
          claimed_by = NULL, claimed_by_name = NULL, claim_expires_at = NULL, deferred_until = NULL, updated_at = ?
        WHERE crop_key = ? AND field = ? AND status = 'pending' AND transcription IS NULL
          AND derived_from_membership IS NULL AND (claim_expires_at IS NULL OR claim_expires_at <= ?)
          AND (deferred_until IS NULL OR deferred_until <= ?)
      `)
      for (const row of rows) {
        const prior = seen.get(row.crop_key)
        if (prior && (prior.field !== row.field || prior.transcription !== row.transcription))
          throw new Error(`Conflicting labels for ${row.crop_key}`)
        seen.set(row.crop_key, row)
        const actor = row.transcribed_by?.trim() || 'import'
        if (MACHINE_READER.test(actor))
          throw new Error(`Machine readings cannot be imported as ground truth for ${row.crop_key}`)
        const at = row.transcribed_at || now
        if (insert.run(row.crop_key, row.field, row.transcription, actor, at, crypto.randomUUID()).changes)
          counts.created++
        else if (update.run(row.transcription, actor, at, now, row.crop_key, row.field, now, now).changes)
          counts.updated++
        else
          counts.skipped++
      }
      if (options.dryRun)
        throw rollback
    })
    try {
      apply.immediate()
    }
    catch (error) {
      if (error !== rollback)
        throw error
    }
    return counts
  })
}

// A completed machine prediction is still a prediction. Only independently
// labelled crops can be examples, evaluation targets or training pairs.
const CONFIRMED_LABEL = `status = 'done'
  AND TRIM(COALESCE(transcription, '')) <> ''
  AND derived_from_membership IS NULL
  AND ${independentReader('transcribed_by')}`

interface ConfirmedSample {
  crop_key: string
  field: string
  transcription: string
  transcribed_by: string | null
  transcribed_at: string | null
}

export function confirmedSamples(field = '', database = getReadDatabase()): ConfirmedSample[] {
  return database.query<ConfirmedSample, [string]>(`
    SELECT crop_key, field, transcription, transcribed_by, transcribed_at
    FROM htr_samples
    WHERE ${CONFIRMED_LABEL} AND (?1 = '' OR field = ?1)
    ORDER BY id
  `).all(field)
}

/** Assign whole rolls before filtering labels or checking local image availability.
 * A number shared between rolls is only a reason to withhold examples. It never
 * establishes an identity. Unlocated strips guard both positions on the frame. */
export function partitionConfirmedSamples(field: string, validationPercent: number, database = getReadDatabase()) {
  if (!Number.isFinite(validationPercent) || validationPercent < 5 || validationPercent > 40)
    throw new Error('Validation percentage must be from 5 through 40')

  interface Source extends ConfirmedSample {
    collection: string | null
    roll_label: string | null
    sha256: string | null
    numbers: string | null
  }

  const rows = database.query<Source, []>(`
    WITH labels AS (SELECT * FROM htr_samples WHERE ${CONFIRMED_LABEL})
    SELECT h.crop_key, h.field, h.transcription, h.transcribed_by, h.transcribed_at,
      r.collection, r.roll_label, a.sha256, group_concat(c.membership_number) AS numbers
    FROM labels h
    LEFT JOIN nara_pages p ON p.id=h.nara_page_id
    LEFT JOIN nara_assets a ON a.id=p.nara_asset_id
    LEFT JOIN nara_rolls r ON r.id=a.nara_roll_id
    LEFT JOIN nara_card_readings c ON c.nara_page_id=p.id
      AND (h.card_position IS NULL OR h.card_position=c.position)
    GROUP BY h.id ORDER BY h.id
  `).all()

  type Partition = 'training' | 'evaluation'
  const sides = new Map<string, Partition | 'conflict'>()
  const assigned = rows.map((row) => {
    if (!row.collection?.trim() || !row.roll_label?.trim() || !row.sha256 || !/^[a-f0-9]{64}$/.test(row.sha256)
      || !row.transcribed_by?.trim())
      return null
    const roll = `${row.collection.trim()}/${row.roll_label.trim()}`.toUpperCase()
    const digest = createHash('sha256').update(`htr-roll-v1/${roll}`).digest('hex')
    const score = Number.parseInt(digest.slice(0, 12), 16) / 2 ** 48
    const partition: Partition = score < validationPercent / 100 ? 'evaluation' : 'training'
    const sources = [row.sha256, ...(row.numbers?.split(',') ?? [])]
    for (const source of sources) {
      const prior = sides.get(source)
      sides.set(source, prior && prior !== partition ? 'conflict' : partition)
    }
    return { partition, sources, roll }
  })

  let excluded = 0
  const samples: Array<ConfirmedSample & { partition: Partition, roll: string }> = []
  for (const [i, row] of rows.entries()) {
    if (field && row.field !== field)
      continue
    const entry = assigned[i]
    if (!entry || entry.sources.some(source => sides.get(source) === 'conflict')) {
      excluded++
      continue
    }
    const { crop_key, field: labelField, transcription, transcribed_by, transcribed_at } = row
    samples.push({ crop_key, field: labelField, transcription, transcribed_by, transcribed_at, partition: entry.partition, roll: entry.roll })
  }
  return { samples, excluded }
}

export function transcriptionProgress(options: DatabaseOptions = {}): TranscriptionProgress {
  const nowIso = (options.now ?? new Date()).toISOString()
  const database = options.database ?? getReadDatabase()

  const row = database.query<Record<string, number>, [string]>(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status = 'pending'
        AND (claim_expires_at IS NULL OR claim_expires_at <= ?1)
        AND (deferred_until IS NULL OR deferred_until <= ?1)
        THEN 1 ELSE 0 END) AS available,
      SUM(CASE WHEN status = 'pending' AND claim_expires_at > ?1 THEN 1 ELSE 0 END) AS in_progress,
      SUM(CASE WHEN ${CONFIRMED_LABEL} THEN 1 ELSE 0 END) AS confirmed,
      SUM(CASE WHEN status = 'illegible' THEN 1 ELSE 0 END) AS illegible,
      SUM(CASE WHEN status = 'absent' THEN 1 ELSE 0 END) AS absent,
      SUM(CASE WHEN status = 'bad_crop' THEN 1 ELSE 0 END) AS bad_crops
    FROM htr_samples
  `).get(nowIso) ?? {}

  return {
    total: Number(row.total ?? 0),
    pending: Number(row.pending ?? 0),
    available: Number(row.available ?? 0),
    inProgress: Number(row.in_progress ?? 0),
    confirmed: Number(row.confirmed ?? 0),
    illegible: Number(row.illegible ?? 0),
    absent: Number(row.absent ?? 0),
    badCrops: Number(row.bad_crops ?? 0),
  }
}
