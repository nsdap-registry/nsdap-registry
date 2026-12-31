import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { extractionPlan } from '../app/Lib/nara-extract'
import { beginOffload, checkpointGate, planOffload } from '../app/Lib/nara-offload'
import { auditReceipts } from '../app/Lib/nara-offload-receipts'

let db: Database
const pdf = { sha256: 'a'.repeat(64), bytes: 100, total: 4 }
const profile = { engine: 832, pipeline: 'e'.repeat(64), models: ['b'.repeat(64), 'c'.repeat(64)] }
const job = { ...pdf, ...profile, asset: 1, limit: 2, poppler: '24.02.0', worker: crypto.randomUUID() }
beforeEach(() => {
  db = new Database(':memory:')
  const directory = join(import.meta.dir, '..', 'database', 'migrations')
  for (const file of readdirSync(directory).filter(name => name.endsWith('.sql')).sort())
    db.exec(readFileSync(join(directory, file), 'utf8'))
  db.run(`INSERT INTO nara_rolls (id,na_id,collection,roll_label,pdf_url,object_count,harvest_status)
    VALUES (1,123,'MFOK','A0001','https://example.org/roll.pdf',5,'stored')`)
  db.run(`INSERT INTO nara_assets (id,storage_key,nara_roll_id,source_url,sha256,bytes,extract_status,verified_at)
    VALUES (1,'archive.pdf',1,'https://example.org/roll.pdf',?,100,'pending',CURRENT_TIMESTAMP)`, [pdf.sha256])
})
afterEach(() => db.close())

test('a private worker and the extract command share one lease and resume at missing pages', () => {
  const plan = planOffload(db, job, profile)
  expect(plan.pages).toEqual([1, 2])
  expect(extractionPlan(db, {})).toHaveLength(1)
  const session = beginOffload(db, job, profile, plan.token)
  expect(extractionPlan(db, {})).toHaveLength(0)
  expect(() => beginOffload(db, job, profile, plan.token)).toThrow()
  session.accept({ ...session.request(), readings: [
    { page: 1, text: '', confidence: 0 },
    { page: 2, text: 'Test', confidence: 82 },
  ] })
  expect(session.finish()).toBe('partial')
  expect(planOffload(db, job, profile).pages).toEqual([3, 4])
  expect(db.query('SELECT page_number,status FROM nara_pages ORDER BY page_number').all()).toEqual([
    { page_number: 1, status: 'needs_review' }, { page_number: 2, status: 'ok' },
  ])
})

test('a changed preview, version, model, page count or digest cannot start a job', () => {
  const { token } = planOffload(db, job, profile)
  for (const change of [{ engine: 833 }, { pipeline: 'different' }, { models: [...job.models].reverse() }, { total: 12 },
    { bytes: 10 }, { sha256: 'd'.repeat(64) }, { limit: 1 }, { poppler: '26.3.0' }])
    expect(() => beginOffload(db, { ...job, ...change }, profile, token)).toThrow()
  expect(extractionPlan(db, {})[0]?.extract_status).toBe('pending')
})

test('an invalid second reading rolls back both pages and replay cannot advance the lease', () => {
  const work = { ...job, limit: 4 }
  const session = beginOffload(db, work, profile, planOffload(db, work, profile).token)
  const first = { page: 1, text: 'test', confidence: 22 }
  const second = { ...first, page: 2 }
  const request = session.request()
  for (const readings of [[first], [first, first], [second, first], [first, { ...second, confidence: 101 }]])
    expect(() => session.accept({ ...request, readings })).toThrow()
  expect(db.query('SELECT COUNT(*) AS n FROM nara_pages').get()).toEqual({ n: 0 })
  session.accept({ ...request, readings: [first, second] })
  expect(() => session.accept({ ...request, readings: [{ ...first, page: 3 }, { ...second, page: 4 }] })).toThrow()
  expect(session.request().pages).toEqual([3, 4])
  expect(session.finish()).toBe('partial')
})

test('a changed catalog association or expired owner blocks in-flight work', () => {
  const session = beginOffload(db, job, profile, planOffload(db, job, profile).token)
  const reply = { ...session.request(), readings: [1, 2].map(page => ({ page, text: 'test', confidence: 70 })) }
  db.run('UPDATE nara_rolls SET na_id=456')
  expect(() => session.accept(reply)).toThrow()
  expect(() => session.renew()).toThrow()
  db.run('UPDATE nara_rolls SET na_id=123')
  db.run("UPDATE nara_assets SET extract_expires_at='2000-01-01T00:00:00Z'")
  const next = beginOffload(db, job, profile, planOffload(db, job, profile).token)
  expect(() => session.accept(reply)).toThrow()
  expect(() => session.finish()).toThrow()
  expect(() => next.accept(reply)).toThrow()
  expect(next.finish()).toBe('partial')
})

test('a failed render is tracked and needs explicit extraction retry', () => {
  const session = beginOffload(db, job, profile, planOffload(db, job, profile).token)
  expect(session.finish('failed render')).toBe('failed')
  expect(() => planOffload(db, job, profile)).toThrow()
  expect(extractionPlan(db, {})).toHaveLength(0)
  expect(extractionPlan(db, { retry: true })).toHaveLength(1)
})

test('a second request respects an intervening page checkpoint and a volunteer reservation', () => {
  const session = beginOffload(db, { ...job, limit: 4 }, profile, planOffload(db, { ...job, limit: 4 }, profile).token)
  session.accept({ ...session.request(), readings: [1, 2].map(page => ({ page, text: 'x', confidence: 69 })) })
  db.run('INSERT INTO nara_pages (id,nara_asset_id,page_number) VALUES (12,1,4)')
  db.run("INSERT INTO htr_samples (field,crop_key,nara_page_id,claimed_by) VALUES ('name','crop',12,'volunteer')")
  expect(() => session.accept({ ...session.request(), readings: [3, 4].map(page => ({ page, text: 'x', confidence: 70 })) })).toThrow()
  expect(session.finish()).toBe('partial')
  expect(planOffload(db, job, profile).pages).toEqual([3, 4])
})

test('paired receipts verify committed text and confidence without returning evidence', () => {
  const { token } = planOffload(db, job, profile)
  const session = beginOffload(db, job, profile, token)
  const readings = [{ page: 1, text: 'private reading', confidence: 79 }, { page: 2, text: '', confidence: 0 }]
  const timing = { page: 1, renderMs: 120, ocrMs: 640, rss: 800 }
  const checkpoint = {
    at: '2026-12-01T00:00:02Z', worker: job.worker, asset: 1, pages: [1, 2], token,
    digest: Bun.SHA256.hash(JSON.stringify(readings), 'hex'),
  }
  const start = { at: '2026-12-01T00:00:00Z', job, token }
  const finish = { worker: job.worker, status: 'partial' }
  const entries = [job, start, timing, { ...timing, page: 2, ocrMs: 180 }, checkpoint, finish]
  const log = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'
  expect(() => auditReceipts(db, log(entries))).toThrow()
  session.accept({ ...session.request(), readings })
  expect(session.finish()).toBe('partial')
  const report = auditReceipts(db, log(entries))
  expect(report).toMatchObject({ pages: 2, empty: 1, needsReview: 1, checkpointWindowMs: 2000, sampledPeakBytes: 800,
    ocrMs: { total: 820, p50: 180, p99: 640 } })
  expect(JSON.stringify(report)).not.toContain('private reading')
  expect(report.pressureDelayMs).toBeUndefined()
  const delayed = (pressureDelayMs: unknown) => log([...entries.slice(0, -2), { ...checkpoint, pressureDelayMs }, finish])
  expect(auditReceipts(db, delayed(1000)).pressureDelayMs).toBe(1000)
  expect(auditReceipts(db, delayed(0)).pressureDelayMs).toBe(0)
  const current = (pressureDelayMs: number, pressureVersion = 2) => log([
    job, { ...start, pressureVersion }, ...entries.slice(2, -2), { ...checkpoint, pressureDelayMs }, finish,
  ])
  expect(auditReceipts(db, current(11_000)).pressureDelayMs).toBe(11_000)
  expect(() => auditReceipts(db, delayed(11_000))).toThrow()
  expect(() => auditReceipts(db, current(9000))).toThrow()
  expect(() => auditReceipts(db, current(0, 3))).toThrow()
  expect(() => auditReceipts(db, log([job, { ...start, pressureVersion: 2 }, ...entries.slice(2)]))).toThrow()
  for (const invalid of [-1, null, '1000', 0.25, 1, 999, 2000, 4000, 8000, 89_000, 90_001])
    expect(() => auditReceipts(db, delayed(invalid))).toThrow()
  for (const bad of [
    entries.slice(0, -1), [...entries, finish], [...entries, ...entries],
    [job, start, timing, timing, checkpoint, finish],
    [job, start, timing, entries[3], { ...checkpoint, token: 'e'.repeat(64) }, finish],
    [job, start, timing, entries[3], { ...checkpoint, asset: 2 }, finish],
    [job, start, timing, entries[3], { ...checkpoint, worker: crypto.randomUUID() }, finish],
    [job, start, timing, entries[3], { ...checkpoint, pages: [2, 1] }, finish],
    [job, start, timing, entries[3], checkpoint, { ...finish, status: 'failed' }],
    [job, start, timing, entries[3], checkpoint, { ...finish, status: 'extracted' }],
  ])
    expect(() => auditReceipts(db, log(bad))).toThrow()
  db.run("UPDATE nara_assets SET extract_status='extracted'")
  expect(() => auditReceipts(db, log([...entries.slice(0, -1), { ...finish, status: 'extracted' }]))).toThrow()
  db.run("UPDATE nara_assets SET extract_status='partial'")
  db.run('UPDATE nara_pages SET ocr_confidence=80 WHERE page_number=1')
  expect(() => auditReceipts(db, log(entries))).toThrow()
  db.run('UPDATE nara_pages SET ocr_confidence=79 WHERE page_number=1')
  db.run('UPDATE nara_assets SET verified_at=NULL')
  expect(() => auditReceipts(db, log(entries))).toThrow()
})

test('a short final batch requires every scan in the verified PDF to be covered', () => {
  const work = { ...job, limit: 8 }
  const { token } = planOffload(db, work, profile)
  const session = beginOffload(db, work, profile, token)
  const entries: unknown[] = [work, { job: work, token, at: '2026-12-01T00:00:00Z' }]
  for (const second of [1, 2]) {
    const request = session.request()
    const readings = request.pages.map(page => ({ page, text: 'test', confidence: 80 }))
    session.accept({ ...request, readings })
    for (const page of request.pages)
      entries.push({ page, renderMs: 1, ocrMs: 1, rss: 800 })
    entries.push({ at: `2026-12-01T00:00:0${second}Z`, worker: work.worker, asset: 1, pages: request.pages, token,
      digest: Bun.SHA256.hash(JSON.stringify(readings), 'hex') })
  }
  entries.push({ worker: work.worker, status: session.finish() })
  const log = entries.map(row => JSON.stringify(row)).join('\n')
  expect(auditReceipts(db, log).pages).toBe(4)
  db.run("UPDATE nara_assets SET extract_status='partial'")
  expect(() => auditReceipts(db, log)).toThrow()
})

test('parallelism is part of the preview and only a claimed worker gets its ordered pages', () => {
  const parallel = { ...job, limit: 4, readers: 3 }
  const { token } = planOffload(db, parallel, profile)
  for (const readers of [0, -1, 1.5, 17, 5, Number.NaN])
    expect(() => planOffload(db, { ...parallel, readers }, profile)).toThrow()
  expect(() => beginOffload(db, { ...parallel, readers: 2 }, profile, token)).toThrow()
  expect(() => beginOffload(db, { ...job, limit: 4 }, profile, token)).toThrow()
  const session = beginOffload(db, parallel, profile, token)
  expect(session.request().schedule).toEqual([1, 2, 3, 4])
  session.accept({ ...session.request(), readings: [1, 2].map(page => ({ page, text: 'a', confidence: 90 })) })
  expect(session.request().pages).toEqual([3, 4])
  expect(session.request().schedule).toBeUndefined()
  expect(session.finish()).toBe('partial')
  expect(planOffload(db, parallel, profile).pages).toEqual([3, 4])
})

test('a brief host stall holds the received pair outside SQLite until pressure recovers', async () => {
  const session = beginOffload(db, job, profile, planOffload(db, job, profile).token)
  const request = session.request()
  const samples = [40, 56, 39, 34]
  const waits: number[] = []
  const gate = checkpointGate(() => samples.shift()!, async (ms) => {
    expect(db.inTransaction).toBe(false)
    expect(session.request()).toEqual(request)
    expect(db.query('SELECT count(*) AS n FROM nara_pages').get()).toEqual({ n: 0 })
    waits.push(ms)
  })
  const waited = await gate()
  expect(waits).toEqual([1000, 2000, 4000])
  expect(waited).toBeGreaterThanOrEqual(7000)
  session.accept({ ...request, readings: [1, 2].map(page => ({ page, text: 'test', confidence: 60 })) })
  expect(session.finish()).toBe('partial')
  expect(planOffload(db, job, profile).pages).toEqual([3, 4])
})

test('an already computed pair catches a four-second recovery between long stalls', async () => {
  let elapsed = 0
  const gate = checkpointGate(() => elapsed >= 11_000 && elapsed < 15_000 ? 34 : 40, async (ms) => {
    expect(db.inTransaction).toBe(false)
    elapsed += ms
  })
  expect(await gate()).toBe(11_000)
  expect(elapsed).toBe(11_000)
})

test('a pressure wait never renews a stale owner or bypasses a changed source', async () => {
  const session = beginOffload(db, job, profile, planOffload(db, job, profile).token)
  const request = session.request()
  let pressure = 43
  await checkpointGate(() => pressure, async () => {
    db.run('UPDATE nara_rolls SET na_id=987')
    pressure = 0
  })()
  expect(() => session.accept({ ...request, readings: [1, 2].map(page => ({ page, text: 'test', confidence: 60 })) })).toThrow('Changed PDF')
  expect(db.query('SELECT count(*) AS n FROM nara_pages').get()).toEqual({ n: 0 })
})

test('the retry budget belongs to the whole job and hard reserve failures do not retry', async () => {
  let total = 0
  let samples = [39, 40, 26]
  const gate = checkpointGate(() => samples.shift() ?? 40, async (ms) => { total += ms })
  expect(await gate()).toBe(0)
  await gate()
  expect(total).toBe(1000)
  await expect(gate()).rejects.toThrow('pressure')
  expect(total).toBe(90_000)
  await expect(gate()).rejects.toThrow('pressure')
  expect(total).toBe(90_000)
  const hard = checkpointGate(() => { throw new Error('low disk') }, async () => { throw new Error('unexpected sleep') })
  await expect(hard()).rejects.toThrow('low disk')
  for (const value of [Number.NaN, -1, 101])
    await expect(checkpointGate(() => value, async () => { throw new Error('unexpected sleep') })()).rejects.toThrow('pressure')
})

test('interrupted audit counts only complete pairs and checks the remaining delay budget', () => {
  const full = { ...job, limit: 4 }
  const { token } = planOffload(db, full, profile)
  const session = beginOffload(db, full, profile, token)
  const readings = [1, 2, 3, 4].map(page => ({ page, text: 'reading', confidence: 80 }))
  const times = readings.map(({ page }) => ({ page, renderMs: 2, ocrMs: 3, rss: page * 100 }))
  const start = { at: '2026-12-01T00:00:00Z', job: full, token }
  const finish = { worker: job.worker, status: 'partial' }
  const proof = (index: number, pressureDelayMs: number) => ({
    at: index ? '2026-12-01T00:01:40Z' : '2026-12-01T00:01:30Z',
    worker: job.worker, asset: job.asset, token, pressureDelayMs,
    pages: readings.slice(index, index + 2).map(item => item.page),
    digest: Bun.SHA256.hash(JSON.stringify(readings.slice(index, index + 2)), 'hex'),
  })
  const log = (...events: unknown[]) => events.map(event => JSON.stringify(event)).join('\n')
  const prefix = [full, start, times[0], times[1], proof(0, 87_000)]
  session.accept({ ...session.request(), readings: readings.slice(0, 2) })
  expect(session.finish()).toBe('partial')
  for (const pending of [[], [times[2]], times.slice(2)]) {
    const input = log(...prefix, ...pending, finish)
    expect(() => auditReceipts(db, input)).toThrow()
    const report = auditReceipts(db, input, 'interrupted')
    expect(report).toMatchObject({ interrupted: true, pages: 2, uncommittedTimings: pending.length,
      pressureDelayMs: 87_000, sampledPeakBytes: 200, renderMs: { total: 4 }, ocrMs: { total: 6 } })
  }
  for (const input of [
    log(...prefix, times[2]),
    log(...prefix, times[2], { ...finish, status: 'extracted' }),
    log(...prefix, times[0], finish),
    log(...prefix, times[2], times[3], { ...times[3], page: 5 }, finish),
    log(...prefix.slice(0, -1), { ...proof(0, 1000), digest: '0'.repeat(64) }, finish),
    log(full, start, times[0], times[1], finish),
    log(full, start, times[0], { ...proof(0, 0), pages: [1],
      digest: Bun.SHA256.hash(JSON.stringify(readings.slice(0, 1)), 'hex') }, finish),
  ])
    expect(() => auditReceipts(db, input, 'interrupted')).toThrow()
  const next = beginOffload(db, full, profile, planOffload(db, full, profile).token)
  next.accept({ ...next.request(), readings: readings.slice(2) })
  expect(next.finish()).toBe('extracted')
  expect(() => auditReceipts(db, log(...prefix, times[2], times[3], finish), 'interrupted')).toThrow()
  const complete = (ms: number) => log(...prefix, times[2], times[3], proof(2, ms), { ...finish, status: 'extracted' })
  expect(auditReceipts(db, complete(3000)).pressureDelayMs).toBe(90_000)
  expect(() => auditReceipts(db, complete(2000))).toThrow()
  expect(() => auditReceipts(db, complete(7000))).toThrow()
  expect(() => auditReceipts(db, complete(3000), 'interrupted')).toThrow()
  const clamped = log(...prefix.slice(0, -1), proof(0, 79_000), times[2], times[3], proof(2, 11_000), { ...finish, status: 'extracted' })
  expect(auditReceipts(db, clamped).pressureDelayMs).toBe(90_000)
})
