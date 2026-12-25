import process from 'node:process'
import { projectPath } from '@stacksjs/path'
import { isSliverDimensions, readPngDimensions } from './nsdap-htr-preprocess'

/**
 * Reading text off a filmed NSDAP index card.
 *
 * The cards are photographs of microfilm: mostly typewritten Latin script,
 * with German handwriting in the amendment fields, rubber stamps, and Fraktur
 * on the pre-printed form furniture. No single engine handles all of that, so
 * extraction is driver-based and runs cheapest-first, escalating a page only
 * when the previous driver is not confident.
 *
 * That ordering is the whole cost model. There are 16.2M page images in the
 * series; paying a per-image API price across all of them is not a decision to
 * arrive at by accident, so the paid driver is never reached automatically.
 * Low-confidence pages are parked as `needs_review` instead, and the vision
 * driver is pointed at a bounded batch deliberately.
 */

export type OcrDriverName = 'pdftext' | 'tesseract' | 'vision'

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

/**
 * Whatever PDF renderer this machine has.
 *
 * poppler (`pdftoppm`) is the one we install and the one this is tuned for.
 * mutool and gs are accepted too, since neither installs from Pantry on macOS
 * arm64 today (mupdf needs jbig2dec and harfbuzz, neither of which has a
 * downloadable build; ghostscript has no fetchable version) and an operator may
 * have provided one by other means. Order is preference, not availability.
 */
export type Renderer = { kind: 'mutool' | 'gs' | 'pdftoppm', path: string }

/**
 * Each candidate is *executed*, not just located.
 *
 * Pantry installs a `mutool` that is present on disk and fails at load time on
 * a missing library, so an existence check reports a working renderer and the
 * pipeline then records thousands of frames as blank. A tool that cannot run
 * is a tool we do not have.
 */
async function canRun(path: string, args: string[]): Promise<boolean> {
  try {
    const { ok, stdout, stderr } = await run([path, ...args])
    // A dyld failure exits non-zero, but some tools also print a usage banner
    // and exit non-zero, so a load error is matched explicitly.
    if (/Library not loaded|error while loading shared libraries/i.test(stderr))
      return false

    return ok || stdout.length > 0
  }
  catch {
    return false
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
    if (candidate.path && await canRun(candidate.path, candidate.probe)) {
      _renderer = { kind: candidate.kind, path: candidate.path }
      return _renderer
    }
  }

  _renderer = null
  return null
}

/** Used by the extract command's preflight. */
export async function rendererPath(): Promise<string | null> {
  return (await findRenderer())?.path ?? null
}

export function tesseractPath(): string | null {
  return binary('tesseract', 'tesseract')
}

/**
 * Where Tesseract's language models actually live.
 *
 * The binary is compiled with a build-time prefix (`/opt/tesseract-ocr.github.io/...`)
 * that does not exist on an installed machine, so without `TESSDATA_PREFIX` it
 * reports zero available languages and every page comes back empty rather than
 * erroring. Pantry installs the models under the package's own share dir.
 */
/** Pantry's tessdata dirs, or none when this machine has no Pantry tree. */
function pantryTessdataDirs(): string[] {
  try {
    return [...new Bun.Glob('tesseract-ocr.github.io/*/share/tessdata').scanSync({
      cwd: projectPath('pantry'),
      onlyFiles: false,
    })].map(rel => projectPath(`pantry/${rel}`))
  }
  catch {
    return []
  }
}

export function tessdataPrefix(): string | null {
  const candidates = [
    process.env.TESSDATA_PREFIX,
    ...pantryTessdataDirs(),
  ].filter(Boolean) as string[]

  for (const candidate of candidates) {
    if (Bun.file(`${candidate}/eng.traineddata`).size > 0)
      return candidate
  }

  return null
}

/**
 * Pantry's lib directories, for the dynamic loader.
 *
 * Several of these binaries link against libraries that ship in sibling Pantry
 * packages, and the recorded rpaths do not resolve to where Pantry puts them.
 * This is the same kind of environment setup the `buddy` script already does
 * with `NODE_PATH`, not a substitute for the packages being present.
 */
function libraryPath(): string {
  // A machine without Pantry is a supported machine: the server installs
  // tesseract and poppler from apt, and its binaries resolve their own
  // libraries. `scanSync` THROWS on a missing cwd rather than returning
  // nothing, so this crashed the sample builder on the box with a bare
  // `ENOENT: ... open '<project>/pantry'` — a message that says nothing about
  // OCR, from a function that only needed to contribute no paths.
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
  const prefix = tessdataPrefix()

  const proc = Bun.spawn(cmd, {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      DYLD_FALLBACK_LIBRARY_PATH: libraryPath(),
      LD_LIBRARY_PATH: libraryPath(),
      ...(prefix ? { TESSDATA_PREFIX: prefix } : {}),
    },
  })

  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  const code = await proc.exited
  return { ok: code === 0, stdout, stderr }
}

/**
 * Language models Tesseract can actually load.
 *
 * Checked up front because a missing model is not an error Tesseract raises:
 * asking for `deu` when only `eng` is installed reads German cards with an
 * English model and returns confident nonsense.
 */
export async function availableLanguages(): Promise<string[]> {
  const tesseract = tesseractPath()
  if (!tesseract)
    return []

  const { ok, stdout } = await run([tesseract, '--list-langs'])
  if (!ok)
    return []

  return stdout.split('\n').map(l => l.trim()).filter(l => l && !l.includes(' '))
}

/** The models this corpus needs, and what each is for. */
export const REQUIRED_LANGUAGES: Record<string, string> = {
  deu: 'modern German, the typed and handwritten card values',
}

/**
 * Fraktur reads the printed field labels, and its model has three names.
 *
 * `deu_latf` is what tessdata_best calls it, `frk` is what Debian ships in
 * `tesseract-ocr-frk`, and `deu_frak` is the legacy name that only exists in
 * the old tessdata repo. Requiring one specific name meant extract refused to
 * start on the server, which has a perfectly good Fraktur model under a
 * different label.
 */
const FRAKTUR_CANDIDATES = ['deu_latf', 'frk', 'deu_frak']

/** The Fraktur model this machine actually has, if any. */
export function frakturLanguage(available: string[]): string | null {
  return FRAKTUR_CANDIDATES.find(lang => available.includes(lang)) ?? null
}

/** The `-l` value for this machine: German plus whichever Fraktur it has. */
export function ocrLanguages(available: string[]): string {
  const fraktur = frakturLanguage(available)
  return fraktur ? `deu+${fraktur}` : 'deu'
}

/**
 * Driver 1: the PDF's own text layer.
 *
 * Free and exact when it exists. For this corpus it usually does not, because
 * the pages are scans, but checking costs one cheap call and a roll that was
 * OCR'd before deposit would otherwise be re-read for nothing.
 */
export async function extractTextLayer(pdfPath: string, page: number): Promise<OcrResult | null> {
  const renderer = await findRenderer()

  // Only mutool reads a text layer; gs and pdftoppm rasterize only. With
  // either of those the pipeline goes straight to OCR, which is the right
  // answer for this corpus anyway since the pages are photographs.
  if (renderer?.kind !== 'mutool')
    return null

  const { ok, stdout } = await run([renderer.path, 'draw', '-F', 'txt', '-o', '-', pdfPath, String(page)])
  if (!ok)
    return null

  const text = stdout.trim()

  // A handful of stray characters is what a scanned page yields from stray
  // vector artifacts, not a real text layer. Treating that as success would
  // skip the OCR that actually reads the card.
  if (text.length < 40)
    return null

  return { driver: 'pdftext', text, confidence: 100, script: null }
}

/** Render one page to a PNG that Tesseract can read, with whichever tool is present. */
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

  // pdftoppm appends its own `-<page>.png` suffix, zero-padded to the width of
  // the document's total page count: page 3 of a 3,000-frame roll lands at
  // `-0003.png`, not `-3.png`. Guessing the width silently produced nothing, so
  // the produced file is found by globbing the prefix instead.
  const prefix = outPath.replace(/\.png$/, '')
  const { ok, stderr } = await run([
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

/**
 * Parse Tesseract's TSV output into text plus a real confidence.
 *
 * Tesseract reports per-word confidence and `-1` for layout rows that carry no
 * word. Averaging the word rows gives a page score that actually tracks
 * legibility; a plain character count does not, and the score is what decides
 * whether a reading reaches the public side of the site.
 */
/** One OCR'd word and where it sat on the page, in pixels at the render DPI. */
export interface OcrWord {
  text: string
  conf: number
  left: number
  top: number
  width: number
  height: number
}

/**
 * Run Tesseract over an image and return its TSV, with word boxes.
 *
 * Goes through `run()` so the spawn carries `DYLD_FALLBACK_LIBRARY_PATH` and
 * `TESSDATA_PREFIX`. A caller that spawns the binary directly gets a Pantry
 * tesseract that aborts on a missing `libgif.dylib` and writes nothing to
 * stdout — indistinguishable from a blank page, which is how six frames were
 * once reported as empty film when the binary was simply crashing.
 *
 * Returns null when the run fails, so callers can tell "the tool broke" from
 * "the page held no text". The stderr is surfaced rather than swallowed.
 */
export async function tesseractTsv(
  imagePath: string,
  languages: string,
  psm = '4',
): Promise<{ tsv: string, error: string } | null> {
  const tesseract = tesseractPath()

  if (!tesseract)
    return null

  const { ok, stdout, stderr } = await run([tesseract, imagePath, 'stdout', '-l', languages, '--psm', psm, 'tsv'])

  if (!ok)
    return { tsv: '', error: stderr.trim() || 'tesseract failed with no stderr' }

  return { tsv: stdout, error: '' }
}

/** Words with their boxes. The plain text parser throws the geometry away. */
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

/**
 * The outcome of cropping one field off a page.
 *
 * Always an object, never null: a bare null could not say whether the renderer
 * was missing, the crop landed off the page, or the region held no text, and
 * those need different fixes. `path` is where the crop was left on disk.
 */
export interface StripResult {
  ok: boolean
  text: string
  confidence: number
  path: string | null
  reason: string
  geometry: { x: number, y: number, w: number, h: number }
}

/**
 * Where the card stops and the film starts.
 *
 * Two cards are photographed per frame and the unexposed film between and
 * around them renders as a dark band. A strip wide enough for a long name runs
 * into it, and the transcriber sees a black slab beside the name that reads as
 * a defect in the scan rather than the edge of the card.
 *
 * The probe is a PGM, which poppler emits natively and which is a plain header
 * plus one byte per pixel, so no image library is involved.
 *
 * Scanning inward from the right does NOT work, and that was the first attempt:
 * measured on a real frame the band occupies columns ~5700-6200 of a 6336-wide
 * page and there is *light* film beyond it, so a right-to-left scan stops on
 * the first column and reports nothing to trim. The band has to be found by
 * scanning outward from the content instead. The threshold is likewise not
 * near-black: the two bands on that frame average 32 and 44, so a `< 40` test
 * caught one and missed the other.
 */
async function contentWidth(pgmPath: string): Promise<number | null> {
  const bytes = new Uint8Array(await Bun.file(pgmPath).arrayBuffer())

  let cursor = 0
  const nextToken = (): string => {
    while (cursor < bytes.length && /\s/.test(String.fromCharCode(bytes[cursor] ?? 0))) cursor++
    if (cursor < bytes.length && String.fromCharCode(bytes[cursor] ?? 0) === '#') {
      while (cursor < bytes.length && bytes[cursor] !== 0x0A) cursor++
      return nextToken()
    }
    let out = ''
    while (cursor < bytes.length && !/\s/.test(String.fromCharCode(bytes[cursor] ?? 0))) {
      out += String.fromCharCode(bytes[cursor] ?? 0)
      cursor++
    }
    return out
  }

  if (nextToken() !== 'P5')
    return null

  const width = Number(nextToken())
  const height = Number(nextToken())
  const maxval = Number(nextToken())
  cursor++

  if (!width || !height || maxval !== 255 || bytes.length - cursor < width * height)
    return null

  // 90 rather than 40: the bands are dark grey on this film, not black.
  const DARK = 90
  const isFilm = (column: number): boolean => {
    let dark = 0
    for (let row = 0; row < height; row++) {
      if ((bytes[cursor + row * width + column] ?? 255) < DARK)
        dark++
    }
    // A pen stroke or a ruling line crossing the column is not the edge; only
    // a column that is dark almost top to bottom counts.
    return dark > height * 0.92
  }

  // A band has to be a band, not a thick stroke. At 600 DPI the film gap is
  // tens of pixels wide, while the heaviest downstroke is a few.
  const RUN = 24
  // Never cut into the first third: the value starts right after the label and
  // a dark flourish there would otherwise truncate the name itself.
  const earliest = Math.floor(width * 0.35)

  for (let column = earliest; column < width - RUN; column++) {
    if (!isFilm(column))
      continue

    let run = 0
    while (run < RUN && isFilm(column + run)) run++

    if (run >= RUN)
      return column
  }

  return null
}

export async function readFieldStrip(
  pdfPath: string,
  page: number,
  label: OcrWord,
  options: { detectDpi: number, readDpi?: number, widthFactor?: number, outPath: string },
): Promise<StripResult> {
  const fail = (reason: string, geometry = { x: 0, y: 0, w: 0, h: 0 }): StripResult =>
    ({ ok: false, text: '', confidence: 0, path: null, reason, geometry })

  const renderer = await findRenderer()

  if (renderer?.kind !== 'pdftoppm')
    return fail('no pdftoppm renderer available')

  const readDpi = options.readDpi ?? 600
  const scale = readDpi / options.detectDpi

  // The value sits to the right of its label on both forms. Pad generously
  // above and below: the geometry is derived from a printed label, and German
  // cursive runs far taller than it. At 0.6x the label height the first real
  // crops came back with every ascender sliced off — an `f` or a capital `S`
  // lost its top, which is exactly the part that distinguishes it.
  // Padding is asymmetric, and deliberately generous above.
  //
  // The box comes from a printed label, whose glyphs sit inside a tidy
  // x-height. German cursive does not: a capital Z or J on these cards throws a
  // loop far above the line, and the descender below is comparatively short.
  // Padding symmetrically — first at 0.6x, then at 1.3x — kept slicing the tops
  // off capitals while leaving empty paper underneath, and the top of a letter
  // is exactly what distinguishes it.
  const padTop = Math.round(label.height * 3 * scale)
  const padBottom = Math.round(label.height * 1.6 * scale)

  // Room to the left of where the printed label ends, too.
  //
  // The crop used to start exactly at the label's right edge, on the assumption
  // that the value begins after it. Handwriting does not respect that: a capital
  // written with a wide entry stroke starts under the tail of the label, so the
  // first letter — the one carrying most of the identifying shape — was the one
  // pressed against the edge.
  const padLeft = Math.round(label.height * 0.8 * scale)

  const x = Math.max(0, Math.round((label.left + label.width) * scale) - padLeft)
  const y = Math.max(0, Math.round(label.top * scale) - padTop)
  // The extra left margin widens the strip rather than shifting it, so nothing
  // is lost from the right where the rest of the value sits.
  const w = Math.round(label.width * (options.widthFactor ?? 6) * scale) + padLeft
  const h = Math.round(label.height * scale) + padTop + padBottom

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

  const geometry = { x, y, w, h }

  if (!ok)
    return fail(`pdftoppm failed: ${stderr.trim().split('\n')[0] || 'no stderr'}`, geometry)

  // Probe for the film edge and, if the strip runs into it, render again at the
  // narrower width. Two renders rather than one, which is worth it: the crop is
  // read by a person dozens of times an hour, and a black slab beside the name
  // reads as a defect in the scan rather than as the edge of the card.
  const probePrefix = `${prefix}-probe`
  const probe = await run([
    renderer.path,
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
    probePrefix,
  ])

  if (probe.ok) {
    const probeDir = probePrefix.slice(0, probePrefix.lastIndexOf('/')) || '.'
    const probeBase = probePrefix.slice(probePrefix.lastIndexOf('/') + 1)
    let probeFile: string | null = null

    for (const rel of new Bun.Glob(`${probeBase}-*.pgm`).scanSync({ cwd: probeDir }))
      probeFile = `${probeDir}/${rel}`

    if (probeFile) {
      const trimmed = await contentWidth(probeFile)
      await Bun.file(probeFile).delete().catch(() => {})

      if (trimmed && trimmed < w) {
        geometry.w = trimmed
        await run([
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
          String(trimmed),
          '-H',
          String(h),
          '-f',
          String(page),
          '-l',
          String(page),
          pdfPath,
          prefix,
        ])
      }
    }
  }

  const dir = prefix.slice(0, prefix.lastIndexOf('/')) || '.'
  const base = prefix.slice(prefix.lastIndexOf('/') + 1)
  let strip: string | null = null

  for (const rel of new Bun.Glob(`${base}-*.png`).scanSync({ cwd: dir }))
    strip = `${dir}/${rel}`

  if (!strip)
    return fail('pdftoppm wrote no file; the crop region is likely outside the page', geometry)

  // Move the crop to the caller's `outPath`. pdftoppm always appends its own
  // zero-padded page suffix (`-0300.png`), so without this the file the caller
  // was promised never exists. This function used to delete the crop outright
  // after reading it, which made it useless for building a transcription queue:
  // nine frames found their label and then silently produced nothing.
  if (strip !== options.outPath) {
    await Bun.write(options.outPath, Bun.file(strip))
    await Bun.file(strip).delete().catch(() => {})
    strip = options.outPath
  }

  // Reject narrow label slivers (e.g. 70x403px showing only `e:` of `Name:`)
  // before they waste family transcription time or pollute HTR training data.
  const dims = await readPngDimensions(strip)
  if (dims && isSliverDimensions(dims.width, dims.height)) {
    await Bun.file(strip).delete().catch(() => {})
    return fail(`crop is a narrow label sliver (${dims.width}x${dims.height})`, geometry)
  }

  // psm 7 reads the crop as a single text line, which is what a field is.
  const tesseract = tesseractPath()

  if (!tesseract)
    return fail('tesseract not found', geometry)

  // The crop is deliberately kept. It is the image a person is shown at
  // /transcribe and the image a model is later trained on; reading it and
  // throwing it away would mean re-rendering every strip twice.
  const res = await run([tesseract, strip, 'stdout', '-l', 'deu', '--psm', '7', 'tsv'])

  if (!res.ok)
    return { ok: true, ...parseTesseractTsv(''), path: strip, reason: 'tesseract failed to read the crop', geometry }

  return { ok: true, ...parseTesseractTsv(res.stdout), path: strip, reason: '', geometry }
}

export function parseTesseractTsv(tsv: string): { text: string, confidence: number } {
  const rows = tsv.split('\n').slice(1).filter(Boolean)
  const words: string[] = []
  const confidences: number[] = []

  for (const row of rows) {
    const cols = row.split('\t')
    if (cols.length < 12)
      continue

    const conf = Number(cols[10])
    const word = cols[11]?.trim()

    if (!word || !Number.isFinite(conf) || conf < 0)
      continue

    words.push(word)
    confidences.push(conf)
  }

  if (words.length === 0)
    return { text: '', confidence: 0 }

  const mean = confidences.reduce((a, b) => a + b, 0) / confidences.length

  return { text: words.join(' '), confidence: Math.round(mean) }
}

/**
 * Driver 2: Tesseract.
 *
 * `deu` plus `deu_frak` together: the card bodies are modern German type while
 * the printed field labels are Fraktur, and loading only `deu` reads the
 * labels as noise that then bleeds into the parsed values.
 */
export async function extractWithTesseract(imagePath: string, languages?: string): Promise<OcrResult | null> {
  const tesseract = tesseractPath()
  if (!tesseract)
    return null

  const langs = languages ?? ocrLanguages(await availableLanguages())

  /**
   * Two passes, merged.
   *
   * No single page-segmentation mode reads a whole card. Measured on a real
   * Zentralkartei frame against the values actually on it: psm 6 recovers the
   * admission year but not the membership number, psm 11 recovers the
   * membership number but not the year, and both get the surname. Running one
   * mode means losing whichever fields the other would have caught.
   *
   * Mean word confidence is not the metric to tune on here, and tuning on it
   * was a mistake worth recording: psm 4 scored highest precisely because it
   * read fewer, cleaner label words while dropping the typed numbers the
   * record depends on. Field recovery is what matters.
   *
   * Both texts are concatenated rather than reconciled, because parsing is
   * label-anchored: a field found in either pass is found, and a duplicate
   * costs nothing since the first match wins.
   */
  const modes: Array<{ psm: string, weight: number }> = [
    { psm: '6', weight: 1 },
    { psm: '11', weight: 1 },
  ]

  const texts: string[] = []
  const confidences: number[] = []

  for (const mode of modes) {
    const { ok, stdout } = await run([tesseract, imagePath, 'stdout', '-l', langs, '--psm', mode.psm, 'tsv'])
    if (!ok)
      continue

    const { text, confidence } = parseTesseractTsv(stdout)
    if (text) {
      texts.push(text)
      confidences.push(confidence)
    }
  }

  if (texts.length === 0)
    return null

  return {
    driver: 'tesseract',
    text: texts.join('\n'),
    // The best pass's score, not the mean: a mode that read almost nothing
    // should not drag down the reading that actually recovered the fields.
    confidence: Math.max(...confidences),
    script: langs,
  }
}

/**
 * Pick the reading to keep, and say whether a human still needs to see it.
 *
 * An empty result is not "confidence 0 with blank text" but a genuine absence:
 * roll leaders, target frames and blank frames are normal on microfilm, and
 * recording them as failures would bury the pages that really did fail.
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

/**
 * Page count from poppler's `pdfinfo`.
 *
 * The regex fallback reads the whole file as text to look for `/Count`, which
 * on a 400 MB scan-derived PDF finds nothing useful and costs a full read.
 * pdfinfo ships with the renderer we install and answers in milliseconds.
 */
export async function pageCountViaPdfinfo(pdfPath: string): Promise<number> {
  const renderer = await findRenderer()
  if (renderer?.kind !== 'pdftoppm')
    return 0

  // Resolved through the same helper that finds every other binary, not by
  // string-editing the renderer's path. `binary()` returns a bare command name
  // when it is on PATH — which it is, because buddy puts pantry/.bin there —
  // so the old `replace(/pdftoppm$/, 'pdfinfo')` produced the relative string
  // "pdfinfo", `Bun.file()` reported size 0 for it, and this returned 0
  // without ever running anything or logging why.
  const pdfinfo = binary('pdfinfo', 'pdfinfo')
  if (!pdfinfo)
    return 0

  const { ok, stdout, stderr } = await run([pdfinfo, pdfPath])
  if (!ok) {
    // Surfaced rather than swallowed: a zero here reaches the caller as the
    // uninformative "could not determine a page count", and the reason is
    // exactly what distinguishes a broken file from a broken toolchain.
    console.warn(`[pdfinfo] failed: ${stderr.trim().slice(0, 200) || 'no stderr'}`)
    return 0
  }

  const match = stdout.match(/^Pages:\s*(\d+)/m)

  if (!match)
    console.warn(`[pdfinfo] no Pages line in ${stdout.length} bytes of output`)

  return match ? Number(match[1]) : 0
}
