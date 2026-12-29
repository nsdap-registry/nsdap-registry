import type { Database } from 'bun:sqlite'
import { projectInkRowsBytes } from 'zig-ocr'
import { nameStripBounds } from './nsdap-card-divider'
import { readOriginalFrame } from './nsdap-card-frame'
import { readPngDimensionsFromBytes } from './nsdap-htr-preprocess'
import { recropSource } from './nsdap-htr-review'
import { availableLanguages, checkRollChecksum, ocrLanguages, renderFieldBytes } from './nsdap-ocr'
import { locateStrip, matchingInk, nameCoverage } from './nsdap-strip-match'

// Locate the old ink on the cited page before rendering a new line.
// Neither the OCR text nor the stored name is part of the blind review.
export async function renderNameRecrop(db: Database, root: string, id: number, pdf: string) {
  const { bytes, review } = recropSource(db, root, id)
  await checkRollChecksum(pdf, review.asset_sha256)
  const frame = await readOriginalFrame(pdf, review.page_number, ocrLanguages(await availableLanguages()), 200)
  if (!frame.ocr || frame.ocr.possible_reference)
    throw new Error('Expected an original membership card')
  const page = matchingInk(frame.bytes, frame.dpi)
  const old = matchingInk(bytes, 600)
  const match = page && old ? locateStrip(page, old, frame.dpi) : null
  const names = frame.ocr.names.filter(n => n.position === review.card_position)
  if (!match || names.length !== 1 || names[0]!.atFilmEdge)
    throw new Error('Cannot locate a complete name on the cited card')
  const { size } = frame.ocr
  const regions = frame.ocr.names.map(n => ({
    position: n.position,
    bounds: nameStripBounds(n.initialBounds ?? n.bounds, size,
      (area, bands, cutoff) => projectInkRowsBytes(frame.bytes, area, cutoff, bands)),
  }))
  const coverage = nameCoverage(match, review.card_position, regions)
  // Matching samples at 100 dpi can introduce a pixel of rounding.
  if (!coverage?.samePosition || Math.max(...Object.values(coverage.outside)) <= frame.dpi / 100)
    throw new Error('No extension of the matched name field')
  const bounds = regions.find(r => r.position === review.card_position)!.bounds
  const candidate = await renderFieldBytes(pdf, review.page_number, bounds, frame.dpi)
  const dimensions = candidate && readPngDimensionsFromBytes(candidate)
  if (!candidate || !dimensions || dimensions.width !== bounds.w * 3 || dimensions.height !== bounds.h * 3)
    throw new Error('Replacement name extends beyond the original page')
  await checkRollChecksum(pdf, review.asset_sha256)
  const replacement_sha256 = Bun.SHA256.hash(candidate, 'hex')
  if (replacement_sha256 === review.crop_sha256)
    throw new Error('Replacement matches the previous strip')
  return {
    candidate,
    review: { ...review, frame_sha256: frame.pngSha256, dpi: frame.dpi, original: match.bounds, bounds, replacement_sha256 },
  }
}
