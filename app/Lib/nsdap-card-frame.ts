import { frameOcrEvidence } from './nsdap-card-layout'
import { readPngDimensionsFromBytes } from './nsdap-htr-preprocess'
import { recognizePageWordsBytes, renderPageBytes } from './nsdap-ocr'

/** Render a page from a checksum-verified roll. Keep the original pixels
 * and their OCR coordinates together even when a stamp scan uses another scale. */
export async function readOriginalFrame(pdf: string, page: number, languages: string | null, dpi = 200) {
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
  return { bytes, dpi, ocr }
}
