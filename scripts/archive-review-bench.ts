import { statSync } from 'node:fs'
import process from 'node:process'
import { version } from 'zig-ocr'
import { readOriginalFrame } from '../app/Lib/nsdap-card-frame'
import { FrameRenders } from '../app/Lib/nsdap-frame-renders'
import { checkRollChecksum, findRenderer, resolveLanguageModelPath } from '../app/Lib/nsdap-ocr'
import { type BenchFrame, reviewCohort } from '../app/Lib/nsdap-review-benchmark'

function hash(value: unknown) {
  return Bun.SHA256.hash(JSON.stringify(value), 'hex')
}

function stamp(file: string) {
  const info = statSync(file, { bigint: true })
  if (!info.isFile())
    throw new Error('Expected a regular file')
  return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':')
}

async function packet() {
  let length = 0
  const chunks = []
  for await (const chunk of Bun.stdin.stream()) {
    length += chunk.length
    if (length > 256 * 1024)
      throw new Error('Cohort too large')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  return { cohort: reviewCohort(data), digest: Bun.SHA256.hash(bytes, 'hex') }
}

async function benchmark(pdf: string) {
  const { cohort, digest } = await packet()
  const renderer = await findRenderer()
  if (!renderer?.version || process.env.ZIG_OCR_LIB || ['1', 'true'].includes(process.env.NSDAP_OCR_INT8 ?? ''))
    throw new Error('Expected a versioned renderer and packaged OCR settings')
  const languages = ['deu', 'deu_latf']
  const models = languages.map((language) => {
    const file = resolveLanguageModelPath(language)
    if (!file)
      throw new Error('Missing model')
    return file
  })
  const files = [pdf, ...models]
  const initial = files.map(stamp)
  function verify() {
    if (files.some((file, i) => stamp(file) !== initial[i]) || languages.some((lang, i) => resolveLanguageModelPath(lang) !== models[i]))
      throw new Error('Source or model changed')
  }
  await checkRollChecksum(pdf, cohort.sha256)
  const profile = {
    packet: digest, engine: version(), platform: process.platform, arch: process.arch, bun: Bun.version,
    renderer: { kind: renderer.kind, version: renderer.version }, dpi: 200, languages,
    models: await Promise.all(models.map(async file => Bun.SHA256.hash(await Bun.file(file).bytes(), 'hex'))),
  }
  const serial = new Map<number, BenchFrame>()
  const prefetched = new Map<number, BenchFrame>()
  const groups = []
  const pages = cohort.pages
  // Alternate the order to reduce warm-cache bias. Keep each pair of
  // sequences identical and time drains as part of the run.
  for (let i = 0; i < pages.length; i += 4) {
    const batch = pages.slice(i, i + 4)
    for (const ahead of i % 8 ? [true, false] : [false, true]) {
      const started = performance.now()
      const cpu = process.cpuUsage()
      const frames = ahead ? prefetched : serial
      let peakRss = 0
      {
        await using queue = ahead ? new FrameRenders(pdf, profile.dpi, batch) : undefined
        for (const page of batch) {
          verify()
          const { pngSha256, ocr } = await readOriginalFrame(pdf, page, languages.join('+'), profile.dpi,
            { queue, readNames: true, readNumbers: true })
          if (!ocr)
            throw new Error('Missing OCR result')
          frames.set(page, {
            image: pngSha256, reading: hash(ocr),
            names: ocr.names.map(({ position, text }) => ({ position, text })),
            unresolvedNumbers: [
              ...ocr.numbers.filter(n => n.check?.comparison === 'conflict'),
              ...ocr.unresolvedNumbers ?? [],
            ].map(n => n.position),
            numbers: ocr.numbers.map(({ position, digits }) => ({ position, digits })),
          })
          peakRss = Math.max(peakRss, process.memoryUsage().rss)
        }
      }
      const usage = process.cpuUsage(cpu)
      groups.push({ first: i, frames: batch.length, ahead, elapsedMs: performance.now() - started,
        processCpuUs: usage.user + usage.system, sampledRssBytes: peakRss })
    }
  }
  await checkRollChecksum(pdf, cohort.sha256)
  verify()
  return { profile, groups, ...cohort.compare(serial, prefetched, hash(profile)) }
}

try {
  const pdf = process.argv[2]
  if (!pdf || process.argv.length !== 3)
    throw new Error('Missing PDF')
  const report = await benchmark(pdf)
  console.log(JSON.stringify(report))
  if (!report.equivalent)
    process.exitCode = 1
}
catch {
  // Neither parser errors nor native errors should echo private content.
  console.error('Review benchmark failed. Check the PDF, private cohort, renderer and models.')
  process.exitCode = 1
}
