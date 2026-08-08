import process from 'node:process'
import { projectPath } from '@stacksjs/path'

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

export function mutoolPath(): string | null {
  return binary('mutool', 'mutool')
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
export function tessdataPrefix(): string | null {
  const candidates = [
    process.env.TESSDATA_PREFIX,
    ...[...new Bun.Glob('tesseract-ocr.github.io/*/share/tessdata').scanSync({
      cwd: projectPath('pantry'),
      onlyFiles: false,
    })].map(rel => projectPath(`pantry/${rel}`)),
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
  const dirs = [...new Bun.Glob('*/*/lib').scanSync({ cwd: projectPath('pantry'), onlyFiles: false })]
    .map(rel => projectPath(`pantry/${rel}`))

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
  deu: 'modern German, the typed card bodies',
  deu_frak: 'Fraktur, the printed field labels',
}

/**
 * Driver 1: the PDF's own text layer.
 *
 * Free and exact when it exists. For this corpus it usually does not, because
 * the pages are scans, but checking costs one cheap call and a roll that was
 * OCR'd before deposit would otherwise be re-read for nothing.
 */
export async function extractTextLayer(pdfPath: string, page: number): Promise<OcrResult | null> {
  const mutool = mutoolPath()
  if (!mutool)
    return null

  const { ok, stdout } = await run([mutool, 'draw', '-F', 'txt', '-o', '-', pdfPath, String(page)])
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

/** Render one page to a PNG that Tesseract can read. */
export async function renderPage(pdfPath: string, page: number, outPath: string, dpi = 300): Promise<boolean> {
  const mutool = mutoolPath()
  if (!mutool)
    return false

  const { ok } = await run([
    mutool,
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

/**
 * Parse Tesseract's TSV output into text plus a real confidence.
 *
 * Tesseract reports per-word confidence and `-1` for layout rows that carry no
 * word. Averaging the word rows gives a page score that actually tracks
 * legibility; a plain character count does not, and the score is what decides
 * whether a reading reaches the public side of the site.
 */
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
export async function extractWithTesseract(imagePath: string, languages = 'deu+deu_frak'): Promise<OcrResult | null> {
  const tesseract = tesseractPath()
  if (!tesseract)
    return null

  const { ok, stdout } = await run([tesseract, imagePath, 'stdout', '-l', languages, '--psm', '6', 'tsv'])
  if (!ok)
    return null

  const { text, confidence } = parseTesseractTsv(stdout)
  if (!text)
    return null

  return { driver: 'tesseract', text, confidence, script: languages }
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
