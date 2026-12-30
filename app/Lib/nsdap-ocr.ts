import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { projectPath } from '@stacksjs/path'
import {
  OcrModel,
  ocrBinaryPath,
  recognizeBatchBytesWithModels,
  recognizeBytesWithModels,
  recognizeFileWithModels,
  trimFilmEdge,
  trimFilmEdgeBytes,
  type PageSegModeName,
} from 'zig-ocr'
import { isSliverDimensions, readPngDimensions, readPngDimensionsFromBytes } from './nsdap-htr-preprocess'
import { splitPagePngs } from './nsdap-page-pngs'
import { readPagePpm } from './nsdap-page-ppm'

/**
 * Reading text off a filmed NSDAP index card.
 *
 * The cards are photographs of microfilm: mostly typewritten Latin script,
 * with German handwriting in the amendment fields, rubber stamps, and Fraktur
 * on the pre-printed form furniture. Extraction runs cheapest-first:
 *   1. `pdftext` — native PDF text layer if present (free)
 *   2. `zig-ocr` — resident in-process pure-Zig CRNN/LSTM engine reading
 *      standard `.traineddata`, `.safetensors`, and `.mlmodel` weights with
 *      zero `libtesseract` or Python dependencies
 *   3. `vision`  — bounded paid escalation only when explicitly invoked
 */

export type OcrDriverName = 'pdftext' | 'zig-ocr' | 'tesseract' | 'vision'

export interface OcrResult {
  driver: OcrDriverName
  text: string
  /** Integer percent, 0-100. */
  confidence: number
  script: string | null
}

/** Below this, a page is queued for a human rather than published as fact. */
export const REVIEW_THRESHOLD = 70

function binary(name: string, ...candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (Bun.which(candidate))
      return candidate
  }

  const local = projectPath(`pantry/.bin/${name}`)
  return Bun.file(local).size > 0 ? local : null
}

export type Renderer = { kind: 'mutool' | 'gs' | 'pdftoppm', path: string, version: string | null }

function libraryPath(): string {
  let dirs: string[] = []
  try {
    dirs = [...new Bun.Glob('*/*/lib').scanSync({ cwd: projectPath('pantry'), onlyFiles: false })]
      .map(rel => projectPath(`pantry/${rel}`))
  }
  catch {
    dirs = []
  }
  return [...dirs, '/usr/lib'].join(':')
}

async function run(cmd: string[]): Promise<{ ok: boolean, stdout: string, stderr: string }> {
  const proc = Bun.spawn(cmd, {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      DYLD_FALLBACK_LIBRARY_PATH: libraryPath(),
      LD_LIBRARY_PATH: libraryPath(),
    },
  })

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  const code = await proc.exited
  return { ok: code === 0, stdout, stderr }
}

async function runBytes(cmd: string[]): Promise<{ ok: boolean, stdout: Uint8Array, stderr: string }> {
  const proc = Bun.spawn(cmd, {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      DYLD_FALLBACK_LIBRARY_PATH: libraryPath(),
      LD_LIBRARY_PATH: libraryPath(),
    },
  })

  const [buf, stderr] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
  ])
  const code = await proc.exited
  return { ok: code === 0, stdout: new Uint8Array(buf), stderr }
}

function isPngBytes(bytes: Uint8Array): boolean {
  return bytes.length > 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4E
    && bytes[3] === 0x47
}

async function probeRenderer(kind: Renderer['kind'], path: string, args: string[]): Promise<Renderer | null> {
  try {
    const { ok, stdout, stderr } = await run([path, ...args])
    if (/Library not loaded|error while loading shared libraries/i.test(stderr) || (!ok && !stdout))
      return null
    // Poppler and MuPDF normally print the version to stderr.
    const version = /^(?:(?:pdftoppm|mutool) version )?(\d+\.\d+(?:\.\d+)?)/im.exec(`${stdout}\n${stderr}`)?.[1]
    return { kind, path, version: version ?? null }
  }
  catch {
    return null
  }
}

let _renderer: Renderer | null | undefined

export async function findRenderer(): Promise<Renderer | null> {
  if (_renderer !== undefined)
    return _renderer

  const candidates: Array<{ kind: Renderer['kind'], path: string | null, probe: string[] }> = [
    { kind: 'pdftoppm', path: binary('pdftoppm', 'pdftoppm'), probe: ['-v'] },
    { kind: 'mutool', path: binary('mutool', 'mutool'), probe: ['-v'] },
    { kind: 'gs', path: binary('gs', 'gs', 'gswin64c'), probe: ['--version'] },
  ]

  for (const candidate of candidates) {
    if (!candidate.path)
      continue
    const renderer = await probeRenderer(candidate.kind, candidate.path, candidate.probe)
    if (renderer) {
      _renderer = renderer
      return renderer
    }
  }

  _renderer = null
  return null
}

export async function checkRollChecksum(pdf: string, sha256: string) {
  const hash = new Bun.CryptoHasher('sha256')
  for await (const chunk of Bun.file(pdf).stream())
    hash.update(chunk)
  if (hash.digest('hex') !== sha256)
    throw new Error('PDF checksum mismatch for ' + pdf)
}

/** Used by the extract command's preflight. */
export async function rendererPath(): Promise<string | null> {
  return (await findRenderer())?.path ?? null
}

/** Where printed OCR language models (`deu`, `deu_latf`) live on disk. */
export function ocrModelDir(): string {
  return process.env.NSDAP_OCR_MODEL_DIR || projectPath('storage/ocr/models')
}

/** Compatibility alias returning the primary OCR model directory. */
export function tessdataPrefix(): string | null {
  const dir = ocrModelDir()
  if (existsSync(dir))
    return dir
  if (process.env.TESSDATA_PREFIX && existsSync(process.env.TESSDATA_PREFIX))
    return process.env.TESSDATA_PREFIX
  return dir
}

/** Locate the native `ocr` CLI binary shipped inside `zig-ocr`. */
export function ocrCliBinary(): string | null {
  return ocrBinaryPath() ?? binary('ocr', 'ocr')
}

/** Compatibility alias: returns the native `zig-ocr` engine identifier / CLI path. */
export function tesseractPath(): string | null {
  return ocrCliBinary() ?? 'zig-ocr'
}

function modelSearchDirs(): string[] {
  const dirs = [ocrModelDir()]
  if (process.env.TESSDATA_PREFIX && !dirs.includes(process.env.TESSDATA_PREFIX))
    dirs.push(process.env.TESSDATA_PREFIX)
  return dirs.filter(d => existsSync(d))
}

/** Resolve a language code (e.g. `deu`, `deu_latf`, `frk`) to a local `.safetensors` or `.traineddata` path. */
export function resolveLanguageModelPath(lang: string): string | null {
  const clean = lang.trim()
  if (!clean)
    return null
  if (existsSync(clean))
    return clean

  for (const dir of modelSearchDirs()) {
    for (const ext of ['.safetensors', '.traineddata', '.mlmodel']) {
      const candidate = join(dir, `${clean}${ext}`)
      if (existsSync(candidate) && Bun.file(candidate).size > 0)
        return candidate
    }
  }
  return null
}

/** Resident native `zig-ocr` models cached across pages with automatic mtime hot-reload. */
const residentModels = new Map<string, { model: OcrModel, mtimeMs: number }>()

/** Close and evict all cached OCR models (useful in tests or long-running daemons). */
export function clearResidentOcrModels(): void {
  for (const entry of residentModels.values())
    entry.model.close()
  residentModels.clear()
}

export function loadResidentModels(languages: string, options: { quantizeInt8?: boolean } = {}): OcrModel[] {
  const langs = languages.split('+').map(s => s.trim()).filter(Boolean)
  const wantInt8 = options.quantizeInt8 ?? (process.env.NSDAP_OCR_INT8 === '1' || process.env.NSDAP_OCR_INT8 === 'true')
  const loaded: OcrModel[] = []
  for (const lang of langs) {
    const modelPath = resolveLanguageModelPath(lang)
    if (!modelPath)
      continue
    const mtimeMs = statSync(modelPath).mtimeMs
    const cached = residentModels.get(modelPath)
    if (cached && cached.mtimeMs === mtimeMs) {
      if (wantInt8 && !cached.model.info().quantized)
        cached.model.quantizeInt8()
      loaded.push(cached.model)
      continue
    }
    if (cached)
      cached.model.close()
    const model = OcrModel.load(modelPath)
    if (wantInt8 && !model.info().quantized)
      model.quantizeInt8()
    residentModels.set(modelPath, { model, mtimeMs })
    loaded.push(model)
  }
  return loaded
}

/** Language models available in `storage/ocr/models` (or `NSDAP_OCR_MODEL_DIR`). */
export async function availableLanguages(): Promise<string[]> {
  const found = new Set<string>()
  for (const dir of modelSearchDirs()) {
    try {
      for (const entry of readdirSync(dir)) {
        const match = entry.match(/^([a-z0-9_-]+)\.(?:safetensors|traineddata|mlmodel)$/i)
        if (match?.[1])
          found.add(match[1])
      }
    }
    catch {
      continue
    }
  }
  return [...found].sort()
}

/** The models this corpus needs, and what each is for. */
export const REQUIRED_LANGUAGES: Record<string, string> = {
  deu: 'modern German, the typed and handwritten card values',
}

const FRAKTUR_CANDIDATES = ['deu_latf', 'frk', 'deu_frak']

/** The Fraktur model this machine actually has, if any. */
export function frakturLanguage(available: string[]): string | null {
  return FRAKTUR_CANDIDATES.find(lang => available.includes(lang)) ?? null
}

/** The language spec for this machine: German plus whichever Fraktur model is present. */
export function ocrLanguages(available: string[]): string {
  const fraktur = frakturLanguage(available)
  return fraktur ? `deu+${fraktur}` : 'deu'
}

/** Driver 1: the PDF's own text layer (free and exact when present). */
export async function extractTextLayer(pdfPath: string, page: number): Promise<OcrResult | null> {
  const renderer = await findRenderer()
  if (renderer?.kind !== 'mutool')
    return null

  const { ok, stdout } = await run([renderer.path, 'draw', '-F', 'txt', '-o', '-', pdfPath, String(page)])
  if (!ok)
    return null

  const text = stdout.trim()
  if (text.length < 40)
    return null

  return { driver: 'pdftext', text, confidence: 100, script: null }
}

/**
 * Render one page directly to in-memory grayscale PNG bytes (zero temp-file disk I/O)
 * when `pdftoppm` or `mutool` is active; returns `null` for renderers that require a file path.
 */
export async function renderPageBytes(pdfPath: string, page: number, scale: number | { longEdge: number } = 300): Promise<Uint8Array | null> {
  const renderer = await findRenderer()
  if (!renderer)
    return null
  const size = typeof scale === 'number' ? scale : scale.longEdge
  if (!Number.isFinite(size) || size <= 0 || (typeof scale !== 'number' && !Number.isSafeInteger(size)))
    throw new Error('Invalid render scale')
  const dimensions = typeof scale === 'number'
    ? ['-r', String(size)]
    : renderer.kind === 'pdftoppm'
      ? ['-scale-to', String(size)]
      : ['-w', String(size), '-h', String(size)]

  if (renderer.kind === 'mutool') {
    const { ok, stdout } = await runBytes([
      renderer.path,
      'draw',
      '-F',
      'png',
      ...dimensions,
      '-o',
      '-',
      pdfPath,
      String(page),
    ])
    return ok && isPngBytes(stdout) ? stdout : null
  }

  if (renderer.kind === 'pdftoppm') {
    const { ok, stdout } = await runBytes([
      renderer.path,
      '-png',
      '-gray',
      ...dimensions,
      '-f',
      String(page),
      '-l',
      String(page),
      pdfPath,
    ])
    return ok && isPngBytes(stdout) ? stdout : null
  }

  return null
}

/** Full RGB raster, same Poppler composition and resolution as the PNG
 * route. Callers must consume one frame at a time to bound raw raster RAM.
 * Complex pages still include masks, overlaid text and all image objects. */
export async function renderOcrFrame(pdfPath: string, page: number, dpi: number): Promise<Uint8Array> {
  const renderer = await findRenderer()
  if (renderer?.kind !== 'pdftoppm' || !Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(dpi) || dpi < 1)
    throw new Error('Invalid Poppler frame request')
  const args = ['-r', String(dpi), '-f', String(page), '-l', String(page), pdfPath]
  const libraries = libraryPath()
  const proc = Bun.spawn([renderer.path, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, DYLD_FALLBACK_LIBRARY_PATH: libraries, LD_LIBRARY_PATH: libraries },
  })
  const warnings = new Response(proc.stderr).text()
  let ppm
  try {
    ppm = await readPagePpm(proc.stdout)
  }
  finally {
    if (!ppm && proc.exitCode === null)
      proc.kill()
    await proc.exited
  }
  const stderr = await warnings
  if (ppm && !stderr.trim() && proc.exitCode === 0)
    return ppm

  // An oversized or unsupported PPM can still fit as a lossless PNG.
  const png = await runBytes([renderer.path, '-png', '-gray', ...args])
  if (!png.ok || png.stderr.trim() || !splitPagePngs(png.stdout, 1))
    throw new Error('Could not verify rendered PDF page')
  return png.stdout
}

/** Only pdftoppm has this stdout format. The caller renders individually
 * when a renderer cannot supply the entire consecutive range. */
export async function renderConsecutivePages(pdfPath: string, pages: readonly number[], dpi: number): Promise<Uint8Array[] | null> {
  const first = pages[0]
  if (!first || first < 1 || pages.length < 2 || pages.length > 4
    || !Number.isSafeInteger(dpi) || dpi <= 0
    || pages.some((page, i) => !Number.isSafeInteger(page) || page !== first + i))
    return null
  const renderer = await findRenderer()
  if (renderer?.kind !== 'pdftoppm')
    return null
  const { ok, stdout, stderr } = await runBytes([
    renderer.path, '-png', '-gray', '-r', String(dpi),
    '-f', String(first), '-l', String(pages.at(-1)), pdfPath,
  ])
  return ok && !stderr.trim() ? splitPagePngs(stdout, pages.length) : null
}

/** Render one page to a grayscale PNG with whichever PDF renderer is present. */
export async function renderPage(pdfPath: string, page: number, outPath: string, dpi = 300): Promise<boolean> {
  const renderer = await findRenderer()
  if (!renderer)
    return false

  if (renderer.kind === 'mutool') {
    const { ok } = await run([
      renderer.path,
      'draw',
      '-F',
      'png',
      '-r',
      String(dpi),
      '-o',
      outPath,
      pdfPath,
      String(page),
    ])
    return ok
  }

  if (renderer.kind === 'gs') {
    const { ok } = await run([
      renderer.path,
      '-dNOPAUSE',
      '-dBATCH',
      '-dQUIET',
      '-sDEVICE=pnggray',
      `-r${dpi}`,
      `-dFirstPage=${page}`,
      `-dLastPage=${page}`,
      `-sOutputFile=${outPath}`,
      pdfPath,
    ])
    return ok
  }

  const prefix = outPath.replace(/\.png$/, '')
  const { ok } = await run([
    renderer.path,
    '-png',
    '-gray',
    '-r',
    String(dpi),
    '-f',
    String(page),
    '-l',
    String(page),
    pdfPath,
    prefix,
  ])

  if (!ok)
    return false

  const dir = prefix.slice(0, prefix.lastIndexOf('/')) || '.'
  const base = prefix.slice(prefix.lastIndexOf('/') + 1)

  for (const rel of new Bun.Glob(`${base}-*.png`).scanSync({ cwd: dir })) {
    const produced = Bun.file(`${dir}/${rel}`)
    if (await produced.exists()) {
      await Bun.write(outPath, produced)
      if (`${dir}/${rel}` !== outPath)
        await Bun.file(`${dir}/${rel}`).delete().catch(() => {})
      return true
    }
  }

  return await Bun.file(outPath).exists()
}

/** One OCR'd word and where it sat on the page, in pixels at the render DPI. */
export interface OcrWord {
  text: string
  conf: number
  left: number
  top: number
  width: number
  height: number
}

function psmToMode(psm: string): PageSegModeName {
  switch (psm) {
    case '7':
    case 'line':
      return 'line'
    case '4':
    case 'column':
      return 'column'
    case '6':
    case 'block':
      return 'block'
    case '11':
    case 'sparse':
      return 'sparse'
    case 'multi':
      return 'multi'
    default:
      return 'auto'
  }
}

export interface OcrExecutionOptions {
  /** Worker threads for multi-line pages (`0` = auto up to 4, `1` = single-threaded). */
  threads?: number
  /** Automatically deskew full-page images before segmentation. */
  autoDeskew?: boolean
}

/**
 * Run resident `zig-ocr` over an image file in-process and return exact word bounding boxes,
 * full text, and calibrated confidence (replaces `tesseract ... tsv`).
 */
export async function recognizePageWords(
  imagePath: string,
  languages: string,
  psm = '4',
  options: OcrExecutionOptions = {},
): Promise<{ words: OcrWord[], text: string, confidence: number, error: string }> {
  try {
    const models = loadResidentModels(languages)
    if (models.length === 0) {
      return {
        words: [],
        text: '',
        confidence: 0,
        error: `no zig-ocr language models found for "${languages}" in ${ocrModelDir()}`,
      }
    }
    const reading = recognizeFileWithModels(models, imagePath, {
      mode: psmToMode(psm),
      threads: options.threads,
      autoDeskew: options.autoDeskew,
    })
    return {
      words: reading.words,
      text: reading.text,
      confidence: reading.confidence,
      error: '',
    }
  }
  catch (err) {
    return {
      words: [],
      text: '',
      confidence: 0,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * Run resident `zig-ocr` over in-memory encoded image bytes (PNG/JPEG/TIFF/BMP/PNM)
 * with zero temporary-file disk I/O.
 */
export async function recognizePageWordsBytes(
  imageBytes: Uint8Array,
  languages: string,
  psm = '4',
  options: OcrExecutionOptions = {},
): Promise<{ words: OcrWord[], text: string, confidence: number, error: string }> {
  try {
    const models = loadResidentModels(languages)
    if (models.length === 0) {
      return {
        words: [],
        text: '',
        confidence: 0,
        error: `no zig-ocr language models found for "${languages}" in ${ocrModelDir()}`,
      }
    }
    const reading = recognizeBytesWithModels(models, imageBytes, {
      mode: psmToMode(psm),
      threads: options.threads,
      autoDeskew: options.autoDeskew,
    })
    return {
      words: reading.words,
      text: reading.text,
      confidence: reading.confidence,
      error: '',
    }
  }
  catch (err) {
    return {
      words: [],
      text: '',
      confidence: 0,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * Run resident `zig-ocr` across a batch of in-memory encoded page images in parallel
 * on native Zig worker threads in a single zero-disk FFI call.
 */
export async function recognizeBatchPageWordsBytes(
  pages: readonly Uint8Array[],
  languages: string,
  psm = '4',
  options: OcrExecutionOptions = {},
): Promise<Array<{ words: OcrWord[], text: string, confidence: number, error: string }>> {
  if (pages.length === 0)
    return []
  try {
    const models = loadResidentModels(languages)
    if (models.length === 0) {
      const errMsg = `no zig-ocr language models found for "${languages}" in ${ocrModelDir()}`
      return pages.map(() => ({ words: [], text: '', confidence: 0, error: errMsg }))
    }
    const readings = recognizeBatchBytesWithModels(models, pages, {
      mode: psmToMode(psm),
      threads: options.threads,
      autoDeskew: options.autoDeskew,
    })
    return readings.map(r => ({
      words: r.words,
      text: r.text,
      confidence: r.confidence,
      error: r.ok ? '' : (r.error ?? 'recognition failed'),
    }))
  }
  catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    return pages.map(() => ({ words: [], text: '', confidence: 0, error: errMsg }))
  }
}

/** Compatibility helper returning TSV-formatted output via `zig-ocr` in-process FFI. */
export async function tesseractTsv(
  imagePath: string,
  languages: string,
  psm = '4',
): Promise<{ tsv: string, error: string } | null> {
  const res = await recognizePageWords(imagePath, languages, psm)
  if (res.error)
    return { tsv: '', error: res.error }

  const header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext'
  const rows = res.words.map((w, idx) =>
    `5\t1\t1\t1\t1\t${idx + 1}\t${w.left}\t${w.top}\t${w.width}\t${w.height}\t${w.conf}\t${w.text}`,
  )
  return { tsv: [header, ...rows].join('\n'), error: '' }
}

/** Parse 12-column TSV word rows into `OcrWord[]`. */
export function parseTesseractWords(tsv: string): OcrWord[] {
  const out: OcrWord[] = []

  for (const row of tsv.split('\n').slice(1)) {
    const c = row.split('\t')
    if (c.length < 12)
      continue

    const conf = Number(c[10])
    const text = c[11]?.trim()
    if (!text || !Number.isFinite(conf) || conf < 0)
      continue

    out.push({
      text,
      conf,
      left: Number(c[6]),
      top: Number(c[7]),
      width: Number(c[8]),
      height: Number(c[9]),
    })
  }

  return out
}

export interface StripResult {
  ok: boolean
  text: string
  confidence: number
  path: string | null
  reason: string
  geometry: { x: number, y: number, w: number, h: number }
}

function scaleField(bounds: StripResult['geometry'], scale: number) {
  return {
    x: Math.round(bounds.x * scale),
    y: Math.round(bounds.y * scale),
    w: Math.round(bounds.w * scale),
    h: Math.round(bounds.h * scale),
  }
}

/** Render a located field from the original PDF at reading resolution.
 * Bounds use pixels at detectDpi, the same units as the full-frame OCR. */
export async function renderFieldBytes(
  pdfPath: string,
  page: number,
  bounds: StripResult['geometry'],
  detectDpi: number,
  readDpi = 600,
): Promise<Uint8Array | null> {
  if (![detectDpi, readDpi].every(n => Number.isSafeInteger(n) && n > 0))
    throw new Error('Invalid PDF field resolution')
  return renderFieldPng(pdfPath, page, scaleField(bounds, readDpi / detectDpi), readDpi)
}

async function renderFieldPng(pdfPath: string, page: number, geometry: StripResult['geometry'], readDpi: number) {
  const renderer = await findRenderer()
  if (renderer?.kind !== 'pdftoppm')
    return null
  const { x, y, w, h } = geometry
  if (![x, y, w, h].every(Number.isSafeInteger) || w <= 0 || h <= 0)
    throw new Error('Invalid PDF field bounds')
  const streamed = await runBytes([
    renderer.path,
    '-png',
    '-gray',
    '-r',
    String(readDpi),
    '-x',
    String(x),
    '-y',
    String(y),
    '-W',
    String(w),
    '-H',
    String(h),
    '-f',
    String(page),
    '-l',
    String(page),
    pdfPath,
  ])

  if (!streamed.ok || !isPngBytes(streamed.stdout))
    return null
  try {
    const trimmed = trimFilmEdgeBytes(streamed.stdout)
    if (trimmed.trimmed && trimmed.png)
      return trimmed.png
  }
  catch {
    // A failed edge probe still leaves the original PNG available.
  }
  return streamed.stdout
}

/**
 * Crop one field strip off a PDF page at high DPI, trim any dark unexposed
 * microfilm border directly in-place via native `zig-ocr` `trimFilmEdge()`,
 * reject degenerate narrow slivers, and run single-line `zig-ocr` recognition.
 */
export async function readFieldStrip(
  pdfPath: string,
  page: number,
  label: OcrWord,
  options: {
    detectDpi: number
    readDpi?: number
    widthFactor?: number
    outPath: string
    skipOcr?: boolean
    bounds?: StripResult['geometry']
  },
): Promise<StripResult> {
  const fail = (reason: string, geometry = { x: 0, y: 0, w: 0, h: 0 }): StripResult =>
    ({ ok: false, text: '', confidence: 0, path: null, reason, geometry })

  const renderer = await findRenderer()
  if (renderer?.kind !== 'pdftoppm')
    return fail('no pdftoppm renderer available')

  const readDpi = options.readDpi ?? 600
  const scale = readDpi / options.detectDpi

  // Clamp noisy tall/wide label boxes so a merged line box never blows up crop height into a rejected square sliver.
  const labelH = Math.min(Math.max(label.height, 14), Math.round(options.detectDpi * 0.40))
  const labelW = Math.min(Math.max(label.width, 30), Math.round(options.detectDpi * 1.40))

  const padTop = Math.round(labelH * 3 * scale)
  const padBottom = Math.round(labelH * 1.6 * scale)
  const padLeft = Math.round(labelH * 0.8 * scale)

  const bounds = options.bounds
  const geometry = bounds
    ? scaleField(bounds, scale)
    : {
        x: Math.max(0, Math.round((label.left + labelW) * scale) - padLeft),
        y: Math.max(0, Math.round(label.top * scale) - padTop),
        w: Math.round(labelW * (options.widthFactor ?? 6) * scale) + padLeft,
        h: Math.round(labelH * scale) + padTop + padBottom,
      }
  const { x, y, w, h } = geometry

  const pngBytes = await renderFieldPng(pdfPath, page, geometry, readDpi)
  if (pngBytes) {
    const dims = readPngDimensionsFromBytes(pngBytes)
    if (dims)
      geometry.w = dims.width
    if (dims && isSliverDimensions(dims.width, dims.height))
      return fail(`crop is a narrow label sliver (${dims.width}x${dims.height})`, geometry)

    await Bun.write(options.outPath, pngBytes)
    if (options.skipOcr)
      return { ok: true, text: '', confidence: 0, path: options.outPath, reason: '', geometry }
    const res = await recognizePageWordsBytes(pngBytes, 'deu', '7')
    if (res.error)
      return { ok: true, text: '', confidence: 0, path: options.outPath, reason: res.error, geometry }
    return { ok: true, text: res.text, confidence: res.confidence, path: options.outPath, reason: '', geometry }
  }

  // Fallback for pdftoppm builds that require an output prefix path on disk.
  const prefix = options.outPath.replace(/\.png$/, '')
  const { ok, stderr } = await run([
    renderer.path,
    '-png',
    '-gray',
    '-r',
    String(readDpi),
    '-x',
    String(x),
    '-y',
    String(y),
    '-W',
    String(w),
    '-H',
    String(h),
    '-f',
    String(page),
    '-l',
    String(page),
    pdfPath,
    prefix,
  ])

  if (!ok)
    return fail(`pdftoppm failed: ${stderr.trim().split('\n')[0] || 'no stderr'}`, geometry)

  const dir = prefix.slice(0, prefix.lastIndexOf('/')) || '.'
  const base = prefix.slice(prefix.lastIndexOf('/') + 1)
  let strip: string | null = null

  for (const rel of new Bun.Glob(`${base}-*.png`).scanSync({ cwd: dir }))
    strip = `${dir}/${rel}`

  if (!strip)
    return fail('pdftoppm wrote no file; the crop region is likely outside the page', geometry)

  if (strip !== options.outPath) {
    await Bun.write(options.outPath, Bun.file(strip))
    await Bun.file(strip).delete().catch(() => {})
    strip = options.outPath
  }

  // Trim dark unexposed microfilm border natively in Zig (eliminates the old
  // second pdftoppm PGM probe render and JS PGM parser).
  try {
    const trimmed = trimFilmEdge(strip)
    if (trimmed.trimmed && trimmed.width > 0)
      geometry.w = trimmed.width
  }
  catch {
    // Non-fatal: keep untrimmed PNG if edge probe cannot run.
  }

  const dims = await readPngDimensions(strip)
  if (dims && isSliverDimensions(dims.width, dims.height)) {
    await Bun.file(strip).delete().catch(() => {})
    return fail(`crop is a narrow label sliver (${dims.width}x${dims.height})`, geometry)
  }

  if (options.skipOcr)
    return { ok: true, text: '', confidence: 0, path: strip, reason: '', geometry }

  const res = await recognizePageWords(strip, 'deu', '7')
  if (res.error)
    return { ok: true, text: '', confidence: 0, path: strip, reason: res.error, geometry }

  return { ok: true, text: res.text, confidence: res.confidence, path: strip, reason: '', geometry }
}

export function parseTesseractTsv(tsv: string): { text: string, confidence: number } {
  const words = parseTesseractWords(tsv)
  if (words.length === 0)
    return { text: '', confidence: 0 }

  const mean = words.reduce((a, w) => a + w.conf, 0) / words.length
  return { text: words.map(w => w.text).join(' '), confidence: Math.round(mean) }
}

/**
 * Driver 2: resident pure-Zig `zig-ocr` running `multi` segmentation
 * (combined block + sparse passes) over German + Fraktur weights in-process.
 */
export async function extractWithOcr(
  imagePath: string,
  languages?: string,
  options: OcrExecutionOptions = {},
): Promise<OcrResult | null> {
  const langs = languages ?? ocrLanguages(await availableLanguages())
  const models = loadResidentModels(langs)
  if (models.length === 0)
    return null

  const reading = recognizeFileWithModels(models, imagePath, {
    mode: 'auto',
    threads: options.threads,
    autoDeskew: options.autoDeskew,
  })
  if (!reading.text.trim())
    return null

  return {
    driver: 'zig-ocr',
    text: reading.text,
    confidence: reading.confidence,
    script: langs,
  }
}

/**
 * Zero-temp-file variant of `extractWithOcr` accepting in-memory PNG/JPEG/TIFF bytes.
 */
export async function extractWithOcrBytes(
  imageBytes: Uint8Array,
  languages?: string,
  options: OcrExecutionOptions = {},
): Promise<OcrResult | null> {
  const langs = languages ?? ocrLanguages(await availableLanguages())
  const models = loadResidentModels(langs)
  if (models.length === 0)
    return null

  const reading = recognizeBytesWithModels(models, imageBytes, {
    mode: 'auto',
    threads: options.threads,
    autoDeskew: options.autoDeskew,
  })
  if (!reading.text.trim())
    return null

  return {
    driver: 'zig-ocr',
    text: reading.text,
    confidence: reading.confidence,
    script: langs,
  }
}

/**
 * Parallel zero-disk batch variant of `extractWithOcrBytes`: recognizes multiple
 * rendered PDF pages concurrently across native Zig worker threads in a single FFI call!
 */
export async function extractBatchWithOcrBytes(
  pages: readonly Uint8Array[],
  languages?: string,
  options: OcrExecutionOptions = {},
): Promise<Array<OcrResult | null>> {
  if (pages.length === 0)
    return []
  const langs = languages ?? ocrLanguages(await availableLanguages())
  const models = loadResidentModels(langs)
  if (models.length === 0)
    throw new Error(`No OCR model available for ${langs}`)

  const readings = recognizeBatchBytesWithModels(models, pages, {
    mode: 'auto',
    threads: options.threads,
    autoDeskew: options.autoDeskew,
  })
  if (readings.length !== pages.length)
    throw new Error('Incomplete OCR batch')
  return readings.map((reading, index) => {
    if (!reading.ok)
      throw new Error(`OCR failed at batch position ${index + 1}: ${reading.error || 'unknown error'}`)
    if (!reading.text.trim())
      return null
    return {
      driver: 'zig-ocr' as const,
      text: reading.text,
      confidence: reading.confidence,
      script: langs,
    }
  })
}

/** Compatibility alias for `extractWithOcr`. */
export const extractWithTesseract = extractWithOcr

/**
 * Pick the reading to keep, and say whether a human still needs to see it.
 */
export function decide(results: Array<OcrResult | null>): { result: OcrResult | null, status: string } {
  const found = results.filter((r): r is OcrResult => r !== null)

  if (found.length === 0)
    return { result: null, status: 'ok' }

  const best = found.reduce((a, b) => (b.confidence > a.confidence ? b : a))

  return {
    result: best,
    status: best.confidence >= REVIEW_THRESHOLD ? 'ok' : 'needs_review',
  }
}

/** Page count from poppler's `pdfinfo`. */
export async function pageCountViaPdfinfo(pdfPath: string): Promise<number> {
  const renderer = await findRenderer()
  if (renderer?.kind !== 'pdftoppm')
    return 0

  const pdfinfo = binary('pdfinfo', 'pdfinfo')
  if (!pdfinfo)
    return 0

  const { ok, stdout, stderr } = await run([pdfinfo, pdfPath])
  if (!ok) {
    console.warn(`[pdfinfo] failed: ${stderr.trim().slice(0, 200) || 'no stderr'}`)
    return 0
  }

  const match = stdout.match(/^Pages:\s*(\d+)/m)
  if (!match)
    console.warn(`[pdfinfo] no Pages line in ${stdout.length} bytes of output`)

  return match ? Number(match[1]) : 0
}
