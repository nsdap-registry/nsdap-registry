import type { Database } from 'bun:sqlite'

function ensure(valid: unknown): asserts valid {
  if (!valid)
    throw new Error('Incomplete, inconsistent or stale OCR receipts')
}

function summary(samples: number[]) {
  samples.sort((a, b) => a - b)
  const at = (p: number) => samples[Math.ceil(samples.length * p / 100) - 1]!
  return { total: samples.reduce((sum, n) => sum + n, 0), p50: at(50), p90: at(90), p95: at(95), p99: at(99) }
}

interface Page {
  page: number
  text: string | null
  confidence: number | null
  status: string
  driver: string | null
  script: string | null
}

function parse(line: string) {
  try {
    const row = JSON.parse(line)
    if (row && typeof row === 'object' && !Array.isArray(row))
      return row
  }
  catch {
    // Do not echo a malformed private log line into the terminal.
  }
  throw new Error('Expected one complete JSON object per line')
}

// Early receipts omit the version and cap backoff at eight seconds.
// Version 2 caps it at four. Either can clamp the last sleep to budget.
function scheduledDelay(value: unknown, remaining: number, version: 1 | 2): value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > remaining)
    return false
  const interval = version === 2 ? 4000 : 8000
  return value === remaining || value === 0 || value === 1000 || value === 3000
    || (value >= 7000 && (value - 7000) % interval === 0)
}

/** Reconcile one trusted worker log against a single SQLite snapshot.
 * An interrupted job may have committed work. Never infer coverage from
 * timing events or use this report to advance the extraction cursor. */
export function auditReceipts(db: Database, input: string, mode: 'complete' | 'interrupted' = 'complete') {
  const interrupted = mode === 'interrupted'
  ensure(Buffer.byteLength(input) <= 256 * 1024)
  const lines = input.trim().split('\n')
  ensure(lines.length >= 5 && lines.length <= 259)
  const events = lines.map(parse)
  const [job, start] = events
  const end = events.at(-1)
  const digest = /^[0-9a-f]{64}$/
  ensure(JSON.stringify(job) === JSON.stringify(start.job) && typeof start.token === 'string' && digest.test(start.token)
    && typeof job.pipeline === 'string' && digest.test(job.pipeline)
    && Number.isSafeInteger(job.engine) && job.engine > 0
    && typeof job.poppler === 'string' && /^\d+\.\d+\.\d+$/.test(job.poppler)
    && Array.isArray(job.models) && job.models.length === 2 && job.models.every((value: unknown) => typeof value === 'string' && digest.test(value))
    && typeof job.worker === 'string' && /^[0-9a-f-]{36}$/.test(job.worker)
    && Number.isSafeInteger(job.asset) && job.asset > 0 && typeof job.sha256 === 'string' && digest.test(job.sha256)
    && Number.isSafeInteger(job.limit) && job.limit >= 1 && job.limit <= 128
    && Number.isSafeInteger(job.total) && job.total > 0 && job.total <= 100000
    && Number.isSafeInteger(job.bytes) && job.bytes > 0
    && end.worker === job.worker && ['partial', 'extracted'].includes(end.status))
  ensure(!('pressureVersion' in start) || start.pressureVersion === 2)
  const pressureVersion = start.pressureVersion === 2 ? 2 : 1
  const began = Date.parse(start.at)
  let last = began
  const render: number[] = []
  const ocr: number[] = []
  let sampledPeakBytes = 0
  let previous = 0
  let empty = 0
  let needsReview = 0
  let pressureDelayMs: number | undefined = pressureVersion === 2 ? 0 : undefined
  const pending: number[] = []
  let pairPeak = 0
  return db.transaction(() => {
    const asset = db.query<{ status: string }, [number, string, number, number]>(`SELECT a.extract_status AS status
      FROM nara_assets a JOIN nara_rolls r ON a.nara_roll_id=r.id
      WHERE a.id=? AND a.sha256=? AND a.bytes=? AND a.verified_at IS NOT NULL
        AND a.source_url=r.pdf_url AND a.page_count=? AND r.object_count=a.page_count+1`
    ).get(job.asset, job.sha256, job.bytes, job.total)
    ensure(asset)
    // A previous partial batch remains valid after other workers make progress.
    // A terminal receipt must also agree with the current full-roll coverage.
    if (end.status === 'extracted') {
      ensure(asset.status === 'extracted')
      const covered = db.query<{ n: number }, [number, number]>(`SELECT COUNT(DISTINCT page_number) AS n
        FROM nara_pages WHERE nara_asset_id=? AND page_number BETWEEN 1 AND ?
          AND typeof(page_number)='integer' AND extracted_at IS NOT NULL AND status IN ('ok','needs_review')`
      ).get(job.asset, job.total)
      ensure(covered?.n === job.total)
    }
    const query = db.query<Page, [number, number]>(`SELECT page_number AS page, raw_text AS text,
      ocr_confidence AS confidence, status, ocr_driver AS driver, script
      FROM nara_pages WHERE nara_asset_id=? AND page_number=? AND extracted_at IS NOT NULL`)
    for (let index = 2; index < events.length - 1; index++) {
      const row = events[index]
      if ('page' in row) {
        ensure(Number.isSafeInteger(row.page) && row.page > previous && row.page <= job.total
          && Number.isFinite(row.renderMs) && row.renderMs >= 0 && Number.isFinite(row.ocrMs) && row.ocrMs >= 0
          && Number.isSafeInteger(row.rss) && row.rss > 0 && pending.length < 2 && render.length < job.limit)
        previous = row.page
        pending.push(previous)
        render.push(row.renderMs)
        ocr.push(row.ocrMs)
        pairPeak = Math.max(pairPeak, row.rss)
        continue
      }
      if (render.length === pending.length && 'pressureDelayMs' in row)
        pressureDelayMs = 0
      ensure(('pressureDelayMs' in row) === (pressureDelayMs !== undefined))
      if (pressureDelayMs !== undefined) {
        ensure(scheduledDelay(row.pressureDelayMs, 90_000 - pressureDelayMs, pressureVersion))
        pressureDelayMs += row.pressureDelayMs
      }
      const at = Date.parse(row.at)
      ensure(row.worker === job.worker && row.asset === job.asset && row.token === start.token
        && at >= last && pending.length && (pending.length === 2 || (!interrupted && index === events.length - 2))
        && JSON.stringify(pending) === JSON.stringify(row.pages))
      const readings = pending.map((page) => {
        const saved = query.get(job.asset, page)
        ensure(saved && ['ok', 'needs_review'].includes(saved.status))
        if (saved.status === 'needs_review')
          needsReview++
        if (!saved.text) {
          ensure(saved.status === 'needs_review' && saved.driver === null && saved.confidence === null && saved.script === null)
          empty++
        }
        else {
          ensure(saved.driver === 'zig-ocr' && saved.script === 'deu+deu_latf' && saved.confidence !== null)
        }
        return { page, text: saved.text ?? '', confidence: saved.confidence ?? 0 }
      })
      ensure(Bun.SHA256.hash(JSON.stringify(readings), 'hex') === row.digest)
      sampledPeakBytes = Math.max(sampledPeakBytes, pairPeak)
      pairPeak = 0
      pending.length = 0
      last = at
    }
    if (interrupted) {
      ensure(end.status === 'partial' && render.length - pending.length < job.limit)
      for (const page of pending)
        ensure(!query.get(job.asset, page))
      render.length -= pending.length
      ocr.length -= pending.length
    }
    else {
      ensure(!pending.length && (render.length === job.limit || end.status === 'extracted'))
    }
    ensure(render.length && last > began)
    return {
      ...(interrupted ? { interrupted: true, uncommittedTimings: pending.length } : {}),
      asset: job.asset as number, pages: render.length, empty, needsReview, checkpointWindowMs: last - began,
      pressureDelayMs, sampledPeakBytes, renderMs: summary(render), ocrMs: summary(ocr),
    }
  })()
}
