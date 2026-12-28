import { recognizeBytesWithModels } from 'zig-ocr'
import { frameOcrEvidence } from './nsdap-card-layout'
import { cleanHtrNameReading } from './nsdap-htr'
import { isSliverDimensions, readPngDimensionsFromBytes } from './nsdap-htr-preprocess'
import { loadResidentModels, recognizePageWordsBytes, renderFieldBytes, renderPageBytes } from './nsdap-ocr'

type FrameName = ReturnType<typeof frameOcrEvidence>['names'][number]
type ComparedName = FrameName & { line?: NameReading | null }
interface NameReading {
  text: string | null
  rawText: string
  confidence: number
  dpi: number
}

/** Preserve both independent readings, including disagreements and blanks. */
export async function readFrameNames(pdf: string, page: number, dpi: number, names: FrameName[]) {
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
    const reading = recognizeBytesWithModels(models, bytes, {
      mode: 'line',
      preprocess: 'cardStrip',
      cleanFormName: true,
      threads: 1,
      beamWidth: 5,
      tta: true,
    })
    fields.push({
      ...name,
      line: reading.rejectedSliver ? null : {
        text: cleanHtrNameReading(reading.text) || null,
        rawText: reading.rawText,
        confidence: reading.confidence,
        dpi: readDpi,
      },
    })
  }
  return fields
}

/** Render a page from a checksum-verified roll. Keep the original pixels
 * and their OCR coordinates together even when a stamp scan uses another scale. */
export async function readOriginalFrame(pdf: string, page: number, languages: string | null, dpi = 200, options: { readNames?: boolean } = {}) {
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
  const names: ComparedName[] = options.readNames ? await readFrameNames(pdf, page, dpi, ocr.names) : ocr.names
  return { bytes, dpi, ocr: { ...ocr, names } }
}
