import { recognizeBytesWithModels } from 'zig-ocr'
import { frameOcrEvidence } from './nsdap-card-layout'
import { cleanHtrNameReading, literalGivenNames, readSingleRollWithContext, type RollPageSurnameEntry } from './nsdap-htr'
import { isSliverDimensions, readPngDimensionsFromBytes } from './nsdap-htr-preprocess'
import { loadResidentModels, recognizePageWordsBytes, renderFieldBytes, renderPageBytes } from './nsdap-ocr'

type FrameName = ReturnType<typeof frameOcrEvidence>['names'][number]
type ComparedName = FrameName & { line?: NameReading | null, contextText?: string | null }
interface NameReading {
  text: string | null
  rawText: string
  confidence: number
  dpi: number
}

/** Check the same position at both scales before applying a roll lexicon. */
export function hasLiteralFrameName(whole: string | null, line: NameReading): boolean {
  if (!whole || !line.text || line.confidence < 90 || cleanHtrNameReading(line.rawText) !== line.text)
    return false
  const family = line.text.split(' ')[0]!
  if (!/^[A-ZÄÖÜ][a-zäöüßé-]{3,}$/.test(family) || !literalGivenNames(family, line.rawText))
    return false
  if (whole === line.text)
    return true
  // The preprinted label can absorb the initial. Require the entire
  // remaining name and a long stem, with at most a label before them.
  const tail = line.text.slice(1)
  return family.length >= 6 && (whole === tail || (whole.endsWith(tail) && /:\s*[^\p{L}\p{N}]*$/u.test(whole.slice(0, -tail.length))))
}

/** Recover a name when the focused line picks up a rule dot or corrupts letters. */
export function supportedFrameName(whole: string | null, focused: string | null): string | null {
  if (!whole || !focused || whole === focused)
    return null
  const [family, given, extra] = whole.split(/\s+/)
  const [surname, reading, more] = focused.split(/\s+/)
  if (!family || !given || !reading || extra || more
    || !/^[A-ZÄÖÜ][a-zA-ZäöüÄÖÜßé-]{2,}$/.test(family)
    || literalGivenNames(family, whole) !== given)
    return null
  if (surname === family + '.' && reading === given)
    return whole
  if (surname !== family || given.length < 4 || given.length !== reading.length || !/^\p{L}+$/u.test(reading)
    || literalGivenNames(family, focused))
    return null
  const letters = reading.toLowerCase()
  const differences = [...given.toLowerCase()].filter((letter, i) => letter !== letters[i])
  return differences.length <= 2 && differences.length * 4 <= given.length ? whole : null
}

/** Preserve both independent readings, including disagreements and blanks. */
export async function readFrameNames(pdf: string, page: number, dpi: number, names: FrameName[], pageSurnames?: readonly RollPageSurnameEntry[]) {
  const fields: ComparedName[] = []
  if (!names.length)
    return fields
  const models = loadResidentModels('deu')
  if (!models.length)
    throw new Error('Focused name readings require the deu model')
  const readDpi = 600
  for (const name of names) {
    const bytes = await renderFieldBytes(pdf, page, name.bounds, dpi, readDpi)
    const size = bytes && readPngDimensionsFromBytes(bytes)
    if (!bytes || !size)
      throw new Error('Failed to render name on page ' + page + ' with pdftoppm')
    if (isSliverDimensions(size.width, size.height)) {
      fields.push({ ...name, line: null })
      continue
    }
    const settings = {
      mode: 'line',
      preprocess: 'cardStrip',
      cleanFormName: true,
      threads: 1,
      beamWidth: 5,
      tta: true,
    } as const
    const reading = recognizeBytesWithModels(models, bytes, settings)
    const field: ComparedName = {
      ...name,
      line: reading.rejectedSliver ? null : {
        text: cleanHtrNameReading(reading.text) || null,
        rawText: reading.rawText,
        confidence: reading.confidence,
        dpi: readDpi,
      },
    }
    // Resolve one card at a time. The other name on this frame is not
    // independent evidence, even when both cards have the same family.
    if (field.line && pageSurnames?.length) {
      const supported = supportedFrameName(name.text, field.line.text)
      if (supported || hasLiteralFrameName(name.text, field.line)) {
        field.contextText = supported ?? field.line.text
        fields.push(field)
        continue
      }
      const item = { path: pdf, pageNumber: page, id: name.position, field: 'name' }
      const first = { ...item, ...field.line, ok: true, text: field.line.text ?? '', model: 'deu' }
      const [candidate] = await readSingleRollWithContext([item], {
        pageSurnames,
        precomputedFirstPass: [first],
      }, async (batch, options) => batch.map((input) => {
        const result = recognizeBytesWithModels(models, bytes, { ...settings, lexicon: options?.lexicon })
        return {
          ...input,
          model: 'deu',
          ok: !result.rejectedSliver,
          text: cleanHtrNameReading(result.text),
          rawText: result.rawText,
          confidence: result.confidence,
        }
      }))
      field.contextText = candidate?.ok && candidate.text ? candidate.text : null
    }
    fields.push(field)
  }
  return fields
}

/** Render a page from a checksum-verified roll. Keep the original pixels
 * and their OCR coordinates together even when a stamp scan uses another scale. */
export async function readOriginalFrame(pdf: string, page: number, languages: string | null, dpi = 200, options: { readNames?: boolean, pageSurnames?: readonly RollPageSurnameEntry[] } = {}) {
  if (!Number.isSafeInteger(dpi) || dpi < 1)
    throw new Error('Expected a positive integer dpi')
  const bytes = await renderPageBytes(pdf, page, dpi)
  if (!bytes)
    throw new Error('Failed to render original page ' + page)
  if (!languages)
    return { bytes, dpi, ocr: undefined }
  const size = readPngDimensionsFromBytes(bytes)
  if (!size)
    throw new Error('Invalid frame dimensions on page ' + page)
  const result = await recognizePageWordsBytes(bytes, languages, 'auto', { threads: 1 })
  if (result.error)
    throw new Error('OCR failed on page ' + page + ' - ' + result.error)
  const ocr = { languages, text: result.text, ...frameOcrEvidence(result.words, size) }
  const names: ComparedName[] = options.readNames || options.pageSurnames
    ? await readFrameNames(pdf, page, dpi, ocr.names, options.pageSurnames)
    : ocr.names
  return { bytes, dpi, ocr: { ...ocr, names } }
}
