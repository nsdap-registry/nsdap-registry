/** Private, lockstep OCR over an operator-provided authenticated pipe.
 * Only the coordinator opens SQLite. No service, inbound port or shared DB. */
import type { OffloadJob } from '../app/Lib/nara-offload'
import { Database } from 'bun:sqlite'
import { existsSync, lstatSync, readFileSync, statfsSync } from 'node:fs'
import process from 'node:process'
import { version } from 'zig-ocr'
import { beginOffload, planOffload } from '../app/Lib/nara-offload'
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
      import.meta.path, ...['nsdap-ocr', 'nsdap-page-ppm', 'nsdap-page-pngs', 'nara-extract', 'nara-offload']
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
    function capacity() {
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
          const stalls = /^full avg10=([\d.]+)/m.exec(readFileSync(file, 'utf8'))
          if (!stalls || Number(stalls[1]) >= 40)
            throw new Error('Coordinator under resource pressure')
        }
      }
    }
    capacity()
    const session = beginOffload(db, job, profile, token)
    let lost = false
    const timer = setInterval(() => {
      try {
        session.renew()
      }
      catch {
        lost = true
        clearInterval(timer)
      }
    }, 60_000)
    console.error(encode({ at: new Date(), job, token }).trim())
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
        capacity()
        session.accept(reply)
        console.error(encode({ at: new Date(), worker: job.worker, asset: job.asset, token, pages: request.pages,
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

async function work(pdf: string, asset: number, limit: number, command: string[]) {
  if (!pdf || !command.length || !Number.isSafeInteger(asset) || asset <= 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 128)
    throw new Error('Expected PDF, asset, limit (1-128) and coordinator command')
  const renderer = await findRenderer()
  if (renderer?.kind !== 'pdftoppm' || !renderer.version)
    throw new Error('Poppler required')
  const { profile, guard } = configuration()
  const initial = stamp(pdf)
  const hash = new Bun.CryptoHasher('sha256')
  for await (const chunk of Bun.file(pdf).stream())
    hash.update(chunk)
  const job: OffloadJob = { ...profile, worker: crypto.randomUUID(), asset, limit, bytes: Bun.file(pdf).size,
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
  let count = 0
  let last = 0
  try {
    await send(job)
    while (true) {
      const message = await receive()
      if (message.preview || message.complete) {
        if (message.complete && !count)
          throw new Error('Missing checkpoint acknowledgement')
        console.log(encode(message).trim())
        break
      }
      const { pages, ticket }: { pages: number[], ticket: string } = message
      if (typeof ticket !== 'string' || !Array.isArray(pages) || !pages.length || pages.length > 2 || count + pages.length > limit
        || pages.some((page, i) => !Number.isInteger(page) || page <= (pages[i - 1] ?? last) || page > job.total))
        throw new Error('Invalid page request')
      check()
      const readings: Array<{ page: number, text: string, confidence: number }> = []
      try {
        for (const page of pages) {
          check()
          const start = performance.now()
          const image = await renderOcrFrame(pdf, page, 300)
          const ready = performance.now()
          const [result] = await extractBatchWithOcrBytes([image], 'deu+deu_latf', { threads: 1, autoDeskew: false })
          readings.push({ page, text: result?.text ?? '', confidence: result?.confidence ?? 0 })
          console.error(encode({ page, renderMs: ready - start, ocrMs: performance.now() - ready, rss: process.memoryUsage().rss }).trim())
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
    proc.stdin.end()
    if (await proc.exited !== 0)
      throw new Error('Coordinator exited unsuccessfully')
  }
}

const [mode, ...args] = process.argv.slice(2)
if (mode === 'coordinator' && args.length <= 3)
  await coordinate(args[0]!, args[1]!, args[2])
else if (mode === 'worker')
  await work(args[0]!, Number(args[1]), Number(args[2]), args.slice(3))
else
  throw new Error('Choose coordinator or worker')
