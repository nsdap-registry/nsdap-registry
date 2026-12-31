/** Private, lockstep OCR over an operator-provided authenticated pipe.
 * Only the coordinator opens SQLite. No service, inbound port or shared DB. */
import type { OffloadJob } from '../app/Lib/nara-offload'
import { Database } from 'bun:sqlite'
import { existsSync, lstatSync, readFileSync, statfsSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import process from 'node:process'
import { version } from 'zig-ocr'
import { beginOffload, checkpointGate, planOffload } from '../app/Lib/nara-offload'
import { OrderedReads } from '../app/Lib/nara-ordered-reads'
import { extractBatchWithOcrBytes, findRenderer, pageCountViaPdfinfo, renderOcrFrame, resolveLanguageModelPath } from '../app/Lib/nsdap-ocr'

const maxMessage = 1024 * 1024

function encode(value: unknown) {
  const line = JSON.stringify(value) + '\n'
  if (Buffer.byteLength(line) > maxMessage)
    throw new Error('Oversize worker message')
  return line
}

// A peer may send one message and must wait for a response. Never buffer a
// backlog of results or accept trailing bytes from a disconnected worker.
function receiver(input: ReadableStream<Uint8Array>) {
  const reader = input.getReader()
  return async function receive() {
    const chunks: Uint8Array[] = []
    let size = 0
    const timeout = setTimeout(() => reader.cancel(), 240_000)
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done || !value)
          throw new Error('Worker disconnected or timed out')
        size += value.byteLength
        if (size > maxMessage)
          throw new Error('Oversize worker message')
        chunks.push(value)
        if (value.includes(10)) {
          const data = Buffer.concat(chunks)
          if (data.indexOf(10) !== size - 1)
            throw new Error('Unexpected worker output')
          try {
            return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
          }
          catch {
            throw new Error('Invalid worker message')
          }
        }
      }
    }
    finally {
      clearTimeout(timeout)
    }
  }
}

function stamp(file: string) {
  const stat = lstatSync(file, { bigint: true })
  if (!stat.isFile())
    throw new Error('Expected a regular file')
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':')
}

function configuration() {
  if (process.env.ZIG_OCR_LIB || ['1', 'true'].includes(process.env.NSDAP_OCR_INT8 ?? ''))
    throw new Error('Use the packaged engine and unmodified models')
  const files = ['deu', 'deu_latf'].map((lang) => {
    const file = resolveLanguageModelPath(lang)
    if (!file)
      throw new Error('Missing required OCR model')
    return file
  })
  const initial = files.map(stamp)
  const profile = {
    engine: version(),
    pipeline: Bun.SHA256.hash(JSON.stringify([
      import.meta.path, ...['nsdap-ocr', 'nsdap-resident-models', 'nsdap-page-ppm', 'nsdap-page-pngs', 'nara-extract', 'nara-offload', 'nara-ordered-reads']
        .map(name => `${import.meta.dir}/../app/Lib/${name}.ts`),
    ].map(file => Bun.SHA256.hash(readFileSync(file), 'hex'))), 'hex'),
    models: files.map(file => Bun.SHA256.hash(readFileSync(file), 'hex')),
  }
  function guard() {
    if (files.some((file, i) => resolveLanguageModelPath(i ? 'deu_latf' : 'deu') !== file || stamp(file) !== initial[i]))
      throw new Error('Changed OCR model')
  }
  guard()
  return { profile, guard }
}

async function coordinate(database: string, action: string, token?: string) {
  if (!database || !(action === '--dry-run' && !token || action === '--apply' && token?.match(/^[a-f0-9]{64}$/)))
    throw new Error('Expected database and --dry-run or --apply TOKEN')
  const receive = receiver(Bun.stdin.stream())
  const job: OffloadJob = await receive()
  const { profile, guard } = configuration()
  const db = new Database(database, { readonly: !token, create: false })
  try {
    db.run('PRAGMA foreign_keys=ON')
    db.run('PRAGMA busy_timeout=2000')
    if (!token) {
      const plan = planOffload(db, job, profile)
      await Bun.write(Bun.stdout, encode({ preview: plan.token, pages: plan.pages }))
      return
    }
    function pressure() {
      let worst = 0
      const disk = statfsSync(database)
      if (disk.bavail * disk.bsize < 4 * 2 ** 30 || disk.ffree < 10000)
        throw new Error('Low coordinator disk reserve')
      // This process only handles two small readings at a time. Leave room
      // for the web services and stop issuing work during a host stall.
      if (process.platform === 'linux') {
        const available = /^MemAvailable:\s+(\d+)/m.exec(readFileSync('/proc/meminfo', 'utf8'))
        if (!available || Number(available[1]) < 1536 * 1024)
          throw new Error('Low coordinator memory reserve')
        for (const resource of ['memory', 'io']) {
          const file = '/proc/pressure/' + resource
          if (!existsSync(file))
            continue
          const stalls = /^full avg10=(\d+(?:\.\d+)?)\s/m.exec(readFileSync(file, 'utf8'))
          if (!stalls || Number(stalls[1]) > 100)
            throw new Error('Invalid coordinator pressure')
          worst = Math.max(worst, Number(stalls[1]))
        }
      }
      return worst
    }
    // Admission is immediate. Only an already computed reply can wait.
    if (pressure() >= 40)
      throw new Error('Coordinator under resource pressure')
    const session = beginOffload(db, job, profile, token)
    let lost = false
    const ready = checkpointGate(() => {
      if (lost)
        throw new Error('Lost lease')
      return pressure()
    })
    const timer = setInterval(() => {
      try {
        session.renew()
      }
      catch {
        lost = true
        clearInterval(timer)
      }
    }, 60_000)
    console.error(encode({ at: new Date(), job, token, pressureVersion: 2 }).trim())
    let failure: string | undefined
    try {
      while (session.request().pages.length) {
        const request = session.request()
        await Bun.write(Bun.stdout, encode(request))
        const reply = await receive()
        if (lost)
          throw new Error('Lost lease')
        guard()
        if (reply.failed === true && reply.ticket === request.ticket) {
          failure = 'Offloaded render or OCR failed on pages ' + request.pages.join(',')
          throw new Error(failure)
        }
        const pressureDelayMs = await ready()
        if (lost)
          throw new Error('Lost lease')
        guard()
        session.accept(reply)
        console.error(encode({ at: new Date(), worker: job.worker, asset: job.asset, token, pages: request.pages, pressureDelayMs,
          digest: Bun.SHA256.hash(JSON.stringify(reply.readings), 'hex') }).trim())
      }
    }
    finally {
      clearInterval(timer)
      const status = session.finish(failure)
      console.error(encode({ worker: job.worker, status }).trim())
    }
    await Bun.write(Bun.stdout, encode({ complete: token }))
  }
  finally {
    db.close()
  }
}

async function readPage(pdf: string, page: number) {
  const start = performance.now()
  const image = await renderOcrFrame(pdf, page, 300)
  const ready = performance.now()
  const [result] = await extractBatchWithOcrBytes([image], 'deu+deu_latf', { threads: 1, autoDeskew: false })
  return {
    reading: { page, text: result?.text ?? '', confidence: result?.confidence ?? 0 },
    timing: { page, renderMs: ready - start, ocrMs: performance.now() - ready, rss: process.memoryUsage().rss },
  }
}

type PageResult = Awaited<ReturnType<typeof readPage>>

function capacityForReaders(count: number) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 16 || count >= availableParallelism())
    throw new Error('Reserve a CPU for coordination')
  if (process.platform !== 'linux')
    throw new Error('Parallel extraction requires a Linux operator')
  const available = /^MemAvailable:\s+(\d+)/m.exec(readFileSync('/proc/meminfo', 'utf8'))
  if (!available || Number(available[1]) < (count + 1) * 1536 * 1024)
    throw new Error('Insufficient reader memory reserve')
}

// Each subprocess owns one model pair and one renderer. No coordinator
// command, database connection or lease token goes to these processes.
async function readLoop(pdf: string) {
  const receive = receiver(Bun.stdin.stream())
  const { profile, guard } = configuration()
  const renderer = await findRenderer()
  const initial = stamp(pdf)
  const request = await receive()
  if (request.original !== initial || JSON.stringify(request.profile) !== JSON.stringify(profile)
    || renderer?.kind !== 'pdftoppm' || request.poppler !== renderer.version)
    throw new Error('Reader configuration differs')
  function check() {
    guard()
    if (stamp(pdf) !== initial || process.memoryUsage().rss > 1024 ** 3)
      throw new Error('Reader source or memory limit changed')
  }
  let last = 0
  for (let i = 0; i < 128; i++) {
    const { page } = i ? await receive() : request
    if (page === null)
      return
    if (!Number.isSafeInteger(page) || page <= last || page > 100000)
      throw new Error('Invalid reader page')
    check()
    const result = await readPage(pdf, page)
    check()
    await Bun.write(Bun.stdout, encode(result))
    last = page
  }
}

function startReader(pdf: string, original: string, profile: ReturnType<typeof configuration>['profile'], poppler: string) {
  const proc = Bun.spawn([process.execPath, import.meta.path, 'read', pdf], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })
  const receive = receiver(proc.stdout)
  let first = true
  return {
    async read(page: number): Promise<PageResult> {
      proc.stdin.write(encode(first ? { page, original, profile, poppler } : { page }))
      first = false
      await proc.stdin.flush()
      const result = await receive()
      if (result.reading?.page !== page || result.timing?.page !== page)
        throw new Error('Mismatched parallel result')
      return result
    },
    async close() {
      if (proc.exitCode === null)
        proc.kill()
      await proc.exited
    },
  }
}

async function work(pdf: string, asset: number, limit: number, command: string[]) {
  const parallel = command[0]?.startsWith('--readers=')
  const readers = parallel ? Number(command.shift()!.slice('--readers='.length)) : 1
  if (parallel)
    capacityForReaders(readers)
  if (readers > limit || !pdf || !command.length || !Number.isSafeInteger(asset) || asset <= 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 128)
    throw new Error('Expected PDF, asset, limit (1-128) and coordinator command')
  const renderer = await findRenderer()
  if (renderer?.kind !== 'pdftoppm' || !renderer.version)
    throw new Error('Poppler required')
  const { profile, guard } = configuration()
  const initial = stamp(pdf)
  const hash = new Bun.CryptoHasher('sha256')
  for await (const chunk of Bun.file(pdf).stream())
    hash.update(chunk)
  const job: OffloadJob = { ...profile, readers, worker: crypto.randomUUID(), asset, limit, bytes: Bun.file(pdf).size,
    total: await pageCountViaPdfinfo(pdf), sha256: hash.digest('hex'), poppler: renderer.version }
  function check() {
    guard()
    if (process.memoryUsage().rss > 1024 ** 3)
      throw new Error('Worker exceeded memory reserve')
    if (stamp(pdf) !== initial)
      throw new Error('Changed PDF')
  }
  check()
  console.error(encode(job).trim())
  const proc = Bun.spawn(command, { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' })
  const receive = receiver(proc.stdout)
  async function send(value: unknown) {
    proc.stdin.write(encode(value))
    await proc.stdin.flush()
  }
  const children: ReturnType<typeof startReader>[] = []
  let queue: OrderedReads<PageResult> | undefined
  let count = 0
  let last = 0
  try {
    await send(job)
    while (true) {
      const message = await receive()
      if (message.preview || message.complete) {
        if (message.complete && (!count || (queue && !queue.complete)))
          throw new Error('Missing checkpoint acknowledgement')
        console.log(encode(message).trim())
        break
      }
      const { pages, ticket }: { pages: number[], ticket: string } = message
      if (typeof ticket !== 'string' || !Array.isArray(pages) || !pages.length || pages.length > 2 || count + pages.length > limit
        || pages.some((page, i) => !Number.isInteger(page) || page <= (pages[i - 1] ?? last) || page > job.total))
        throw new Error('Invalid page request')
      check()
      if (readers > 1 && !count) {
        const schedule = message.schedule
        if (!Array.isArray(schedule) || schedule.length > limit || schedule.some(page => page > job.total)
          || pages.some((page, index) => schedule[index] !== page))
          throw new Error('Invalid parallel schedule')
        const width = Math.min(readers, schedule.length)
        capacityForReaders(width)
        for (let i = 0; i < width; i++)
          children.push(startReader(pdf, initial, profile, job.poppler))
        queue = new OrderedReads(schedule, children.map(child => child.read), true)
      }
      else if (message.schedule !== undefined) {
        throw new Error('Unexpected parallel schedule')
      }
      const readings: Array<{ page: number, text: string, confidence: number }> = []
      try {
        for (const page of pages) {
          check()
          const { reading, timing } = queue ? await queue.take(page) : await readPage(pdf, page)
          readings.push(reading)
          console.error(encode(timing).trim())
        }
      }
      catch (error) {
        await send({ ticket, failed: true })
        throw error
      }
      check()
      await send({ ticket, readings })
      last = pages.at(-1)!
      count += pages.length
    }
  }
  finally {
    queue?.close()
    proc.stdin.end()
    await Promise.all(children.map(child => child.close()))
    if (await proc.exited !== 0)
      throw new Error('Coordinator exited unsuccessfully')
  }
}

const [mode, ...args] = process.argv.slice(2)
if (mode === 'coordinator' && args.length <= 3)
  await coordinate(args[0]!, args[1]!, args[2])
else if (mode === 'read' && args.length === 1)
  await readLoop(args[0]!)
else if (mode === 'worker')
  await work(args[0]!, Number(args[1]), Number(args[2]), args.slice(3))
else
  throw new Error('Choose coordinator or worker')
