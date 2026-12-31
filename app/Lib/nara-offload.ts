import type { Database } from 'bun:sqlite'
import { claimExtraction, completeExtraction, extractedPages, extractionPlan, renewExtraction, savePage, startExtraction } from './nara-extract'
import { decide, type OcrResult } from './nsdap-ocr'

interface Profile {
  engine: number
  pipeline: string
  models: string[]
}

export interface OffloadJob extends Profile {
  asset: number
  sha256: string
  bytes: number
  total: number
  limit: number
  poppler: string
  worker: string
  readers?: number
}

interface Reply {
  ticket: string
  readings: { page: number, text: string, confidence: number }[]
}

function source(db: Database, job: OffloadJob) {
  const row = db.query(`
    SELECT a.nara_roll_id,a.source_url,a.storage_key,a.bucket,a.verified_at,r.na_id
    FROM nara_assets a JOIN nara_rolls r ON r.id=a.nara_roll_id
    WHERE a.id=? AND a.sha256=? AND a.bytes=? AND a.verified_at IS NOT NULL
      AND a.source_url=r.pdf_url AND r.object_count=? AND (a.page_count IS NULL OR a.page_count=?)
      AND r.harvest_status='stored' AND r.harvest_owner IS NULL AND r.harvest_expires_at IS NULL
  `).get(job.asset, job.sha256, job.bytes, job.total + 1, job.total)
  if (!row)
    throw new Error('Missing or changed verified original')
  return JSON.stringify(row)
}

/** Bind the preview to the original, pending pages and exact worker configuration.
 * The process ID and fresh per-batch challenges change on every invocation. */
export function planOffload(db: Database, job: OffloadJob, expected: Profile) {
  const readers = job.readers === undefined ? 1 : job.readers
  if (!Number.isSafeInteger(readers) || readers < 1 || readers > Math.min(job.limit, 16)
    || ![job.asset, job.total, job.bytes, job.limit].every(n => Number.isSafeInteger(n) && n > 0)
    || job.limit > 128 || job.total > 100000 || !/^[a-f0-9]{64}$/.test(job.sha256)
    || !/^\d+\.\d+\.\d+$/.test(job.poppler) || !/^[a-f0-9-]{36}$/.test(job.worker)
    || job.engine !== expected.engine || job.pipeline !== expected.pipeline || expected.models.length !== 2
    || JSON.stringify(job.models) !== JSON.stringify(expected.models))
    throw new Error('Invalid worker or OCR configuration')
  const [asset] = extractionPlan(db, { asset: String(job.asset) })
  if (!asset || !['pending', 'partial', 'extracting'].includes(asset.extract_status))
    throw new Error('Unavailable PDF extraction')
  const original = source(db, job)
  const done = extractedPages(db, job.asset, job.total)
  const pages: number[] = []
  for (let i = 1; i <= job.total && pages.length < job.limit; i++) {
    if (!done.has(i))
      pages.push(i)
  }
  if (!pages.length)
    throw new Error('No pending pages')
  const token = Bun.SHA256.hash(JSON.stringify([asset, original, expected, job.total, job.poppler, readers, pages]), 'hex')
  return { asset, original, pages, token }
}

export function beginOffload(db: Database, job: OffloadJob, expected: Profile, token: string) {
  const { lease, plan } = db.transaction(() => {
    const plan = planOffload(db, job, expected)
    if (token !== plan.token)
      throw new Error('Stale extraction preview')
    const lease = claimExtraction(db, plan.asset)
    if (!lease)
      throw new Error('PDF already claimed')
    startExtraction(db, lease, job.total)
    return { lease, plan }
  }).immediate()

  let offset = 0
  let ticket = crypto.randomUUID()
  function check() {
    if (source(db, job) !== plan.original)
      throw new Error('Changed PDF association')
  }
  function request() {
    return {
      ticket, pages: plan.pages.slice(offset, offset + 2),
      schedule: offset === 0 && (job.readers ?? 1) > 1 ? plan.pages.slice() : undefined,
    }
  }
  return {
    request,
    renew() {
      db.transaction(() => {
        check()
        renewExtraction(db, lease)
      }).immediate()
    },
    accept(reply: Reply) {
      const { pages } = request()
      if (reply.ticket !== ticket || !pages.length || !Array.isArray(reply.readings) || reply.readings.length !== pages.length)
        throw new Error('Stale or incomplete OCR reply')
      db.transaction(() => {
        check()
        for (const [index, page] of pages.entries()) {
          const item = reply.readings[index]
          if (!item || item.page !== page || typeof item.text !== 'string' || item.text.includes('\0')
            || !Number.isInteger(item.confidence) || item.confidence < 0 || item.confidence > 100)
            throw new Error('Invalid OCR reading')
          const reading: OcrResult | null = item.text.trim()
            ? { driver: 'zig-ocr', script: 'deu+deu_latf', text: item.text, confidence: item.confidence }
            : null
          savePage(db, lease, page, reading, decide([reading]).status)
        }
      }).immediate()
      offset += pages.length
      ticket = crypto.randomUUID()
    },
    finish(error?: string) {
      return db.transaction(() => {
        check()
        return completeExtraction(db, lease, error)
      }).immediate()
    },
  }
}

/** Keep the current pair in memory during a short stall. No transaction is
 * open and no further ticket is issued. The delay budget spans all pairs. */
export function checkpointGate(sample: () => number, sleep: (ms: number) => Promise<void> = ms => Bun.sleep(ms)) {
  let remaining = 90_000
  return async () => {
    let delayed = 0
    let delay = 1000
    for (;;) {
      const pressure = sample()
      if (!Number.isFinite(pressure) || pressure < 0 || pressure > 100)
        throw new Error('Invalid coordinator pressure')
      if (pressure < (delayed ? 35 : 40))
        return delayed
      if (!remaining)
        throw new Error('Coordinator under resource pressure')
      const ms = Math.min(delay, remaining)
      remaining -= ms
      delayed += ms
      await sleep(ms)
      // A longer sleep can miss an entire recovery between stalls.
      // Only sample local pressure here. Do not dispatch or reopen SQLite.
      delay = Math.min(4000, delay * 2)
    }
  }
}
