import type { SegmentationResult, StampRun } from 'zig-ocr'
import type { compareNumberReadings } from './nsdap-card-frame'
import type { PngDimensions } from './nsdap-htr-preprocess'
import { type frameOcrEvidence, membershipDigits } from './nsdap-card-layout'
import { MAX_MEMBERSHIP_NUMBER, normalizeGermanDate } from './nsdap-normalize'

interface StampSpan {
  x: number
  y: number
  pitch: number
  start: number
  end: number
  digits: string
}

interface StampAlternative {
  position: number
  digits: string
  support: number
}

function stampLeft(s: StampSpan) {
  return s.x + s.pitch * s.start
}

function stampRight(s: StampSpan) {
  return s.x + s.pitch * s.end
}

type PageEvidence = ReturnType<typeof frameOcrEvidence>
type StampPage = Pick<PageEvidence, 'words' | 'size' | 'possible_reference'> & { names?: PageEvidence['names'] }

function stampWord(stamp: StampSpan, size: PngDimensions, ocr: StampPage) {
  const scale = ocr.size.width / size.width
  const pitch = stamp.pitch * scale
  const left = stampLeft(stamp) * scale
  const right = stampRight(stamp) * scale
  const y = stamp.y * ocr.size.height / size.height
  // Allow a single missed or extra wheel. A neighboring date or a partial
  // OCR word should not be compared with a complete membership number.
  const candidates = ocr.words.filter(w => w.top <= y && w.top + w.height >= y
    && w.height <= pitch * 4 && Math.abs(w.left - left) <= pitch * 1.25
    && Math.abs(w.left + w.width - right) <= pitch * 1.25)
  return { left, right, y, pitch, candidates, word: candidates.length === 1 ? candidates[0] : undefined }
}

// Compare the ink at the adjusted stamp span, even when the small printed
// labels are illegible. Never search the page for the predicted string.
export function compareStampOcr(stamp: StampSpan | null, size: PngDimensions, ocr: StampPage) {
  if (!stamp || ocr.possible_reference)
    return null
  return compareStampWord(stamp, stampWord(stamp, size, ocr), ocr)
}

function compareStampWord(stamp: StampSpan, { word, pitch }: ReturnType<typeof stampWord>, ocr: StampPage) {
  if (!word || word.conf < 90
    || !/^[1-9](?:\d{4,7}|\d?\.\d{3}\.\d{3})\.?$/.test(word.text))
    return null
  const digits = word.text.replaceAll('.', '')
  if (Number(digits) > MAX_MEMBERSHIP_NUMBER || /^(\d)\1+$/.test(digits)
    || ocr.words.some(w => w !== word && w.top === word.top && w.height === word.height
      && w.left + w.width > word.left - pitch && w.left < word.left + word.width + pitch && /[\d?]/.test(w.text)))
    return null

  return {
    digits, confidence: word.conf,
    bounds: { x: word.left, y: word.top, w: word.width, h: word.height },
    result: digits === stamp.digits ? 'agree' : 'different',
    differences: digits.length === stamp.digits.length
      ? Array.from(digits).flatMap((digit, i) => digit === stamp.digits[i] ? [] : [i + 1])
      : null,
  }
}

type NumberField = PageEvidence['numbers'][number] & { check?: ReturnType<typeof compareNumberReadings> }
type StampPrediction = StampSpan & { score: number, unstable?: boolean, crossed?: boolean, alternative?: StampAlternative }
type StampOcr = StampPage & { numbers: NumberField[], unresolvedNumbers?: NumberField[] }
export type ReadStampNumber = (field: Pick<NumberField, 'bounds' | 'digits'>) => Promise<ReturnType<typeof compareNumberReadings>>

// A clipped stamp can score well because the missing wheels were never
// sampled. A longer word must extend past the grid and share digits at
// the aligned end. Its spelling is only grounds for review.
function longerNumberWord(digits: string, { left, right, pitch, y }: ReturnType<typeof stampWord>, { words }: StampPage) {
  return words.find((word) => {
    if (word.top > y || word.top + word.height < y || word.height > 4 * pitch || word.conf < 50)
      return false
    const before = (left - word.left) / pitch
    const after = (word.left + word.width - right) / pitch
    const overhang = Math.max(before, after)
    if (overhang < 0.5 || overhang > 3 || Math.abs(Math.min(before, after)) > 1 || (word.conf < 75 && overhang < 1))
      return false
    const token = word.text.replace(/\.$/, '')
    if (token.length <= digits.length || token.length > 8 || !/^\d*[a-z]?\d+$/i.test(token))
      return false
    if (before > after)
      return token.endsWith(digits.slice(-3))
    if (token.startsWith(digits.slice(0, 3)))
      return true
    // A leading letter can be noise or a misread first wheel.
    return /^[a-z]/i.test(token) && (token.slice(1).startsWith(digits.slice(0, 3))
      || Array.from(digits.slice(1)).filter((digit, i) => token[i + 1] === digit).length >= 3)
  })
}

// A short grid can cover a birth or application date whose punctuation
// vanished in OCR. Check for a separate number row on this card. Use the
// labels for placement only, never to supply or correct any digits.
function otherStampRow(position: number, y: number, { names, words, size }: StampPage) {
  const { width, height } = size
  const fields = names?.filter(n => n.position === position)
  const name = fields?.[0]
  if (!name || fields?.length !== 1)
    return undefined
  const dy = (y - name.bounds.y) / height
  if (name.bounds.x > width * 0.3) {
    // Older forms print the number by the name and list the entry
    // and withdrawal dates together much further down the card.
    if (dy < 0.09 || dy > 0.17)
      return undefined
    return words.find(w => w.left > width * 0.09 && w.left < width * 0.28
      && Math.abs(w.top + w.height / 2 - y) < height * 0.01 && /^einge[ti]reten/i.test(w.text) && w.conf >= 80
      && words.some(a => a.top - w.top > height * 0.014 && a.top - w.top < height * 0.034
        && Math.abs(a.left - w.left) < width * 0.012 && /^ausgetreten/i.test(a.text) && a.conf >= 85))
  }
  if (dy < 0.04 || dy > 0.12)
    return undefined
  const prefix = /^(?:mitgl[. -]*)?nr(?:\W+|$)/i
  return words.find((label) => {
    const center = label.top + label.height / 2
    const fromGrid = Math.abs(center - y) / height
    const fromName = (center - name.bounds.y) / height
    if (fromGrid < 0.012 || fromGrid > 0.03 || fromName < 0.065 || fromName > 0.095 || label.conf < 75)
      return false
    const nr = prefix.test(label.text) && Math.abs(label.left - name.bounds.x) < width * 0.025
    const admission = /^aufn/i.test(label.text) && label.left > width * 0.26 && label.left < width * 0.45
    if (!nr && !admission)
      return false
    const start = nr ? label.left : name.bounds.x - width * 0.025
    const end = admission ? label.left : width * 0.36
    const digits = words.filter(w => w.top === label.top && w.height === label.height && w.left >= start && w.left + w.width <= end)
      .map(w => w.text.replace(prefix, ''))
      .filter(text => /^[.\d_]+$/.test(text) && !/^\d{4}-\d{2}-\d{2}$/.test(normalizeGermanDate(text) ?? ''))
      .join('').replace(/\D/g, '')
    return digits.length === 7 || digits.length === 8
  })
}

// On compact forms OCR can join "Geb.-Datum" to the date and lose
// its punctuation. Identify the row by its label and alignment only.
// The date digits are unreliable even when the label is clear.
function birthDateGrid({ left, right, y, pitch }: ReturnType<typeof stampWord>, { words }: StampPage, { bounds }: NumberField) {
  const gap = bounds.y - y
  if (gap < pitch / 2 || gap > pitch * 1.5 || left > bounds.x || right < bounds.x + bounds.w / 2)
    return
  const cover = words.filter(w => w.top <= y && w.top + w.height >= y && w.left < right && w.left + w.width > left)
  const date = cover[0]
  if (!date || cover.length !== 1 || date.conf < 80 || !/^geb[.-]+datum[.:-]+\d{6,8}$/i.test(date.text)
    || date.left > left || Math.abs(date.left + date.width - right) > pitch / 2
    || Math.abs(date.top + date.height - bounds.y) > pitch / 2)
    return
  const row = words.filter(w => w.top === bounds.y && w.height === bounds.h)
  const end = bounds.x + bounds.w
  if (row.some(w => w.conf >= 85 && /^mitgl[.-]+nr[.:]*$/i.test(w.text) && Math.abs(w.left - date.left) < pitch / 2
    && w.left + w.width <= bounds.x && w.left + w.width >= bounds.x - 2 * pitch)
    && row.some(w => w.conf >= 80 && /^aufn\p{L}*[.:]*$/iu.test(w.text) && w.left >= end && w.left <= end + 2 * pitch))
    return date
}

// A short grid can start partway through a letterspaced surname.
// Require the complete labelled name line and a distinct, aligned
// number box below. Never resolve a second word over the same ink.
function surnameGrid(position: number, span: ReturnType<typeof stampWord>, page: StampPage, field: NumberField) {
  const names = page.names?.filter(n => n.position === position)
  const name = names?.[0]
  const { left, right, y, pitch } = span
  const { width, height } = page.size
  if (!name?.text || names?.length !== 1 || name.bounds.x >= width * 0.3
    || left < name.bounds.x || right > name.bounds.x + name.bounds.w || y < name.bounds.y || y > name.bounds.y + name.bounds.h
    || field.bounds.y - y < height * 0.035 || field.bounds.y - y > height * 0.065)
    return
  const words = page.words.filter(w => w.top <= y && w.top + w.height >= y)
  const cover = words.filter(w => w.left < right && w.left + w.width > left)
  const word = cover[0]
  if (!word || cover.length !== 1 || word.conf < 90 || !/^\p{L}{5,}$/u.test(word.text)
    || word.left > left || word.left + word.width < right - pitch / 2 || Math.abs(field.bounds.x - word.left) > width * 0.015)
    return
  const line = words.filter(w => w.top === word.top && w.height === word.height && w.conf >= 80)
  if (line.some(w => /^name[.:-]*$/i.test(w.text) && w.left + w.width <= word.left && Math.abs(w.left - name.bounds.x) <= width * 0.02)
    && line.some(w => w.left >= word.left + word.width && w.left + w.width <= name.bounds.x + name.bounds.w
      && /^\p{L}{2,}$/u.test(w.text) && name.text === word.text + ' ' + w.text))
    return word
}

// Compare readers before consulting any transcription. Page OCR may
// locate a typed number even when there is no fixed-pitch stamp.
export function stampEvidence(position: number, stamp: StampPrediction | null, size: PngDimensions, page: StampOcr) {
  const span = stamp && !page.possible_reference ? stampWord(stamp, size, page) : null
  const comparison = stamp && span ? compareStampWord(stamp, span, page) : null
  const fields = page.numbers.filter(n => n.position === position)
  const field = fields.length === 1 && !page.possible_reference ? fields[0]! : null
  if (page.possible_reference)
    return { field, comparison, source: 'reference', digits: null } as const
  // An incomplete label or damaged separator cannot support a stamp.
  // A legible competing number on this card still warrants review.
  const unresolved = page.unresolvedNumbers?.find(n => n.position === position && (n.check?.comparison === 'conflict'
    || n.check?.readings.some(r => r.digits && ((stamp && r.digits !== stamp.digits) || (field && r.digits !== field.digits)))))
  if (unresolved)
    return { field, comparison, source: 'conflict', digits: null, unresolved } as const
  // On a single-column portrait the strongest grid can be the date
  // below the stamp. Require a separately confirmed membership row
  // and a weak grid entirely below it beside the entry heading.
  if (field?.portraitEntry && field.check?.comparison === 'agree' && field.confidence >= 90
    && span && stamp && !comparison && !stamp.crossed && stamp.score < 0.8 && stamp.digits.length < 7) {
    const entry = field.portraitEntry
    if (span.y - span.pitch / 2 > field.bounds.y + field.bounds.h && span.left >= entry.left + entry.width
      && span.y >= entry.top && span.y < entry.top + entry.height)
      return { field, comparison, source: 'field', digits: field.digits, admissionOverlap: entry } as const
  }
  // On compact forms a weak grid can start on the printed admission
  // heading and continue into the date. Only set it aside when both
  // close-ups read the whole membership field to its left on this line.
  if (field?.joinedLabel && field.check?.comparison === 'agree' && stamp && !stamp.crossed
    && stamp.score < 0.7 && stamp.digits.length < 7 && span && !span.candidates.length) {
    const { x, y, w, h } = field.bounds
    const admissionOverlap = page.words.find(word => word.top === y && word.height === h
      && word.left >= x + w && word.left <= span.left && word.left + word.width > span.left
      && span.y >= y && span.y < y + h && word.conf >= 70 && /^\p{P}?auf\p{L}+[.:]*$/iu.test(word.text))
    if (admissionOverlap)
      return { field, comparison, source: 'field', digits: field.digits, admissionOverlap } as const
  }
  // On a small residence card the birth date can be the only grid.
  // Require the date between its two labels and an independently
  // checked membership row farther down the same card.
  if (field?.includesNr && field.check?.comparison === 'agree' && span?.word && !stamp?.crossed
    && field.bounds.y - span.y > page.size.height * 0.1) {
    const date = span.word
    const line = page.words.filter(w => w.top === date.top && w.height === date.height && w.conf >= 80)
    if (date.conf >= 90 && /^\d{1,2}[.,]\d{1,2}[.,]\d{2,4}$/.test(date.text)
      && /^\d{4}-\d{2}-\d{2}$/.test(normalizeGermanDate(date.text.replaceAll(',', '.')) ?? '')
      && line.some(w => /^g[eö]b[.:]$/i.test(w.text) && w.left + w.width <= span.left)
      && line.some(w => /^ort[.:]$/i.test(w.text) && w.left >= span.right))
      return { field, comparison, source: 'field', digits: field.digits, dateOverlap: date } as const
  }
  // A broken wheel can appear twice in the page text, once as each
  // competing digit. Even two close-ups can repeat the same mistake.
  if (stamp?.alternative && span) {
    const { digits, alternative } = stamp
    const i = alternative.position - 1
    const splitWheel = span.candidates.find(({ text, conf }) => {
      if (conf < 80 || text.length !== digits.length + 1)
        return false
      const first = text.slice(0, i + 1) + text.slice(i + 2)
      const second = text.slice(0, i) + text.slice(i + 1)
      return (first === digits && second === alternative.digits) || (second === digits && first === alternative.digits)
    })
    if (splitWheel)
      return { field, comparison, source: 'conflict', digits: null, splitWheel } as const
  }
  // A second OCR box can read the same printed date as bare digits.
  // Check every box covering the grid, including overlapping passes.
  const dateOverlap = span?.candidates.find(w => w.conf >= 80 && w.text.includes('.')
    && /^\d{4}-\d{2}-\d{2}$/.test(normalizeGermanDate(w.text) ?? ''))
  if (dateOverlap)
    return { field, comparison, source: 'conflict', digits: null, dateOverlap } as const
  // A space before the year can split a single date into two boxes.
  // Require the pair to span the grid on one OCR line.
  if (span) {
    const { left, right, y, pitch } = span
    for (const day of page.words) {
      if (day.conf < 80 || day.top > y || day.top + day.height < y || day.height > 4 * pitch
        || Math.abs(day.left - left) > 0.75 * pitch || !/^\d{1,2}\.\p{L}{3,9}\.?$/u.test(day.text))
        continue
      const end = day.left + day.width
      const dateYear = page.words.find(w => w.top === day.top && w.height === day.height && w.conf >= 80
        && w.left >= end && w.left <= end + pitch && Math.abs(w.left + w.width - right) <= 0.75 * pitch
        && /^(?:18|19)\d{2}$/.test(w.text) && /^\d{4}-\d{2}-\d{2}$/.test(normalizeGermanDate(day.text + w.text) ?? ''))
      if (dateYear)
        return { field, comparison, source: 'conflict', digits: null, dateOverlap: day, dateYear } as const
    }
  }
  // OCR can damage a spelled-out month. The day and year beside
  // the admission label still identify the row, never the date itself.
  if (span && stamp && stamp.digits.length < 7) {
    const date = span.candidates.find(w => w.conf >= 80
      && /^(?:0?[1-9]|[12]\d|3[01])\.\p{L}{3,9}\.?19\d{2}\.?$/u.test(w.text)
      && page.words.some(label => label.top === w.top && label.height === w.height
        && label.conf >= 80 && /^aufn(?:ahme)?[.:]*$/i.test(label.text)
        && label.left + label.width <= w.left && label.left + label.width >= w.left - 2 * span.pitch))
    if (date)
      return { field, comparison, source: 'conflict', digits: null, dateOverlap: date } as const
  }
  if (field?.check?.comparison === 'agree' && field.confidence >= 90 && field.digits.length === 7
    && span && stamp && !stamp.crossed && stamp.score < 0.8 && stamp.digits.length < 7) {
    const birthDate = birthDateGrid(span, page, field)
    if (birthDate)
      return { field, comparison, source: 'field', digits: field.digits, dateOverlap: birthDate } as const
    const nameOverlap = surnameGrid(position, span, page, field)
    if (nameOverlap)
      return { field, comparison, source: 'field', digits: field.digits, nameOverlap } as const
  }
  const otherRow = span && stamp && stamp.digits.length < 7 && otherStampRow(position, span.y, page)
  if (otherRow)
    return { field, comparison, source: 'conflict', digits: null, otherRow } as const
  // On older forms the final wheel can include ink from the V in
  // "Vor- und Zuname". OCR can read the overlapping strokes as a W.
  if (span) {
    const { right, pitch, y } = span
    const labelOverlap = page.words.find(w => w.top <= y && w.top + w.height >= y && w.height <= 4 * pitch
      && w.left >= right - pitch && w.left <= right - pitch / 3 && w.left + w.width > right
      && w.conf >= 85 && /^[vw]or-?$/i.test(w.text)
      && page.words.some(next => next.top === w.top && next.height === w.height && next.conf >= 85
        && next.left >= w.left + w.width && next.left <= w.left + w.width + pitch && /^und$/i.test(next.text)))
    if (labelOverlap)
      return { field, comparison, source: 'conflict', digits: null, labelOverlap } as const
  }
  // Spaced type can look like a row of stamp wheels. OCR also misreads
  // real stamps as letters, so require a literal word inside the name
  // field on the same card before flagging the overlap.
  if (span?.word && span.word.conf >= 80) {
    const { word, left, right, y } = span
    const token = word.text.match(/^\p{P}*(\p{L}{4,})\p{P}*$/u)?.[1]
    if (token && page.names?.some(n => n.position === position && left >= n.bounds.x && right <= n.bounds.x + n.bounds.w
      && y >= n.bounds.y && y <= n.bounds.y + n.bounds.h && n.text?.split(/\P{L}+/u).includes(token)))
      return { field, comparison, source: 'conflict', digits: null, nameOverlap: word } as const
  }
  if (span && stamp && stamp.digits.length < 7) {
    // A faint wheel may leave the next digit detached. Do not join
    // the two words or treat the shorter agreement as confirmation.
    const word = span.word
    if (word && word.conf >= 90 && word.text === stamp.digits) {
      const adjacentDigit = page.words.find(w => w.top === word.top && w.height === word.height && w.conf >= 75
        && /^\d$/.test(w.text) && w.width <= span.pitch
        && ((w.left >= word.left + word.width && w.left <= word.left + word.width + span.pitch)
          || (w.left + w.width <= word.left && w.left + w.width >= word.left - span.pitch)))
      if (adjacentDigit)
        return { field, comparison, source: 'conflict', digits: null, adjacentDigit } as const
    }
    const longerWord = longerNumberWord(stamp.digits, span, page)
    if (longerWord)
      return { field, comparison, source: 'conflict', digits: null, longerWord } as const
  }
  if (stamp?.crossed || fields.length > 1 || field?.check?.comparison === 'conflict'
    || comparison?.result === 'different' || (stamp && field && stamp.digits !== field.digits))
    return { field, comparison, source: 'conflict', digits: null } as const
  // Keep the raw grid prediction in the scan output. Apply the same
  // plausibility check as the page reader before offering a number.
  if (stamp && membershipDigits(stamp.digits) !== stamp.digits)
    return { field, comparison, source: 'invalid', digits: null } as const
  // Five wheels are the detector minimum. Even a perfect match can be
  // a fragment because the score only measures the sampled wheels.
  const supportsStamp = field?.requiresCheck ? field.check?.comparison === 'agree' : field || comparison
  if (stamp && !supportsStamp && (stamp.digits.length === 5 || stamp.unstable || stamp.score < (stamp.digits.length === 6 ? 0.8 : 0.7)))
    return { field, comparison, source: 'weak', digits: null } as const
  if (stamp)
    return { field, comparison, source: supportsStamp ? 'both' : 'stamp', digits: stamp.digits } as const
  // Without a stamp, require both focused readings to agree with the page.
  if (field?.check?.comparison === 'agree')
    return { field, comparison, source: 'field', digits: field.digits } as const
  return { field, comparison, source: 'missing', digits: null } as const
}

// Even a matching page word can repeat a worn wheel. If the page
// reader did not already check the field, read the full adjusted
// span directly from the PDF. Never substitute the competing number.
export async function verifyStampEvidence(position: number, stamp: StampPrediction | null, size: PngDimensions, page: StampOcr, read: ReadStampNumber) {
  const evidence = stampEvidence(position, stamp, size, page)
  if (!stamp?.alternative || !evidence.digits || evidence.source === 'field' || evidence.field?.check)
    return evidence
  const sx = page.size.width / size.width
  const sy = page.size.height / size.height
  const x = Math.round(stampLeft(stamp) * sx)
  const y = Math.round((stamp.y - stamp.pitch) * sy)
  const w = Math.round(stampRight(stamp) * sx) - x
  const h = Math.round((stamp.y + stamp.pitch) * sy) - y
  const bounds = { x, y, w, h }
  const stampCheck = { bounds, ...await read({ bounds, digits: stamp.digits }) }
  if (stampCheck.comparison === 'conflict')
    return { ...evidence, source: 'conflict', digits: null, stampCheck } as const
  return { ...evidence, stampCheck }
}

export function stampEvidenceReport() {
  const totals = { exact: 0, different: 0, missing: 0, invalid: 0, weak: 0, conflict: 0, reference: 0, fieldOnly: 0, agreed: 0, agreedWrong: 0 }
  function count({ source, digits }: ReturnType<typeof stampEvidence>, expected: number) {
    if (source === 'reference' || source === 'conflict' || source === 'missing' || source === 'invalid' || source === 'weak') {
      totals[source]++
      return
    }
    const exact = digits === String(expected)
    totals[exact ? 'exact' : 'different']++
    if (source === 'field')
      totals.fieldOnly++
    if (source === 'both') {
      totals.agreed++
      if (!exact)
        totals.agreedWrong++
    }
  }
  return { count, totals }
}

// A single form may sit low on an otherwise empty frame. Look for
// successive lines on its left side and a clear upper card area.
// Ignore the film counter, edge strips and short specks.
function centeredForm({ width, height, lines }: SegmentationResult) {
  let middle = 0
  for (const { bbox: [x, y, w, h] } of lines) {
    if (x <= width * 0.045 || x >= width * 0.36 || w <= width * 0.08
      || h <= height * 0.005 || h >= height * 0.06)
      continue
    const top = y / height
    if (top > 0.06 && top < 0.26)
      return false
    if (top >= 0.27 && top < 0.47)
      middle++
  }
  return middle >= 2
}

/** Assign each run to at most one physical position before looking at labels. */
export function splitStampRuns(runs: StampRun[], height: number, layout?: () => SegmentationResult): [StampRun[], StampRun[]] {
  const slots: [StampRun[], StampRun[]] = [[], []]
  // An upper stamp distinguishes a pair from a lone centered form.
  // The lower number can sit above its printed heading, just below
  // the midpoint. Keep the extra tolerance only for ambiguous frames.
  const upper = runs.some(run => run.y / height >= 0.08 && run.y / height < 0.26)
  const boundary = upper ? 0.5 : 0.51
  const single = layout && !upper && runs.some(run => run.y / height >= boundary && run.y / height <= 0.69)
    && centeredForm(layout())
  for (const run of runs) {
    const y = run.y / height
    if (y >= 0.08 && y <= 0.69)
      slots[single || y < boundary ? 0 : 1].push(run)
  }
  return slots
}

export function stampGroups(training: string, evaluation: string, assets: ReadonlyMap<number, { roll: number | null, sha256: string }>) {
  const seen = new Set<string>()
  const rolls = new Set<number>()
  function group(ids: string) {
    return ids.split(',').map((part) => {
      const id = Number(part)
      const source = assets.get(id)
      if (!/^[1-9]\d*$/.test(part) || !Number.isSafeInteger(id) || !source?.sha256 || !source.roll
        || seen.has(source.sha256) || rolls.has(source.roll))
        throw new Error('Expected distinct rolls with located cards and unique PDF hashes')
      seen.add(source.sha256)
      rolls.add(source.roll)
      return id
    })
  }
  return { train: group(training), evaluate: group(evaluation) }
}

function normalize(cell: number[]) {
  let sum = 0
  for (const value of cell)
    sum += value * value
  const length = Math.sqrt(sum) || 1
  return Float32Array.from(cell, x => x / length)
}

// A form rule or the next stamp wheel can intrude into a 10 by 14 cell.
// Taper the outer rows and columns without discarding faint strokes.
const centerWeights = Array.from({ length: 140 }, (_, i) => {
  const x = (i % 10 - 4.5) / 4.5
  const y = (Math.floor(i / 10) - 6.5) / 6.5
  return (1 - 0.6 * x * x) * (1 - 0.7 * y * y)
})

function centralInk(vector: Float32Array) {
  return normalize(Array.from(vector, (value, i) => value * centerWeights[i]!))
}

// Compare local changes in ink density. A constant background cancels
// out. Use pairs from the same cell, never across a row boundary.
function gradients(vector: Float32Array) {
  const changes: number[] = []
  for (let i = 0; i < vector.length; i++) {
    const column = i % 10
    if (column > 0 && column < 9)
      changes.push(vector[i + 1]! - vector[i - 1]!)
    if (i >= 10 && i < vector.length - 10)
      changes.push(vector[i + 10]! - vector[i - 10]!)
  }
  return normalize(changes)
}

// An overlapping date can supply the apparent diagonal of a four.
// Check the unshifted cell for a straight lower stem without a bar
// extending to the left. A worn four can also pass this shape check.
function narrowStem(cell: number[]) {
  const peak = Math.max(...cell)
  if (!peak)
    return false
  for (const x of [4, 5, 6]) {
    let straight = true
    for (let y = 5; y <= 9; y++) {
      const row = y * 10
      if (cell[row + x]! < peak / 2 || Math.max(...cell.slice(row + 1, row + x - 1)) > peak / 6) {
        straight = false
        break
      }
    }
    if (straight)
      return true
  }
  return false
}

// A six high in the grid can look like a one. Look for a detached
// tip, white space below it, then two sides of the lower loop.
function brokenSix(cell: number[], offset: number) {
  const peak = Math.max(...cell)
  if (!peak)
    return false
  const right = (row: number) => Math.max(cell[(row + offset) * 10 + 7]!, cell[(row + offset) * 10 + 8]!)
  if (right(1) < peak / 3 || right(3) > peak / 10 || right(4) > peak / 5)
    return false
  for (let row = 2; row <= 8; row++) {
    const start = (row + offset) * 10
    if (Math.max(cell[start + 3]!, cell[start + 4]!) < peak / 3)
      return false
    if (row >= 6 && (right(row) < peak / 3 || Math.max(cell[start + 5]!, cell[start + 6]!) > peak / 10))
      return false
  }
  return true
}

// A worn final six can leave a wide, straight stem and two small
// patches on the right. The tip must be detached from the bowl.
function wornSix(cell: number[]) {
  const peak = Math.max(...cell)
  if (!peak)
    return false
  const right = (row: number) => Math.max(cell[row * 10 + 7]!, cell[row * 10 + 8]!)
  if (Math.max(right(1), right(2), right(3)) < peak / 5 || right(8) < peak / 5
    || Math.max(right(7), right(9)) < peak / 5)
    return false
  if (![3, 4, 5].some(row => Math.max(right(row), right(row + 1)) < peak / 10))
    return false
  let wide = 0
  for (let row = 3; row <= 8; row++) {
    const i = row * 10
    if (Math.max(cell[i + 3]!, cell[i + 4]!) < peak / 6 || cell[i + 6]! > peak / 10)
      return false
    if (Math.min(cell[i + 3]!, cell[i + 4]!) >= peak / 10)
      wide++
  }
  return wide >= 4
}

// If one side of a zero prints much more lightly than the other,
// the dark stem alone can score as a confident one. Look for a
// second stroke and a clear gap enclosed at both ends.
function hollowOne(ink: Float32Array) {
  for (const x of [2, 3, 4, 5, 6]) {
    const cap = (row: number) => Math.max(ink[row * 10 + x]!, ink[row * 10 + x + 1]!)
    let full = Math.min(cap(2), cap(11)) >= 0.08
    // With the caps closer together, require a cleaner gap and
    // stronger sides for five consecutive rows instead of six.
    const compact = Math.min(cap(3), cap(10)) >= 0.04
    if (!full && !compact)
      continue
    let clear = 0
    for (let row = 4; row < 10; row++) {
      const i = row * 10 + x
      const left = Math.max(ink[i - 2]!, ink[i - 1]!)
      const right = Math.max(ink[i + 2]!, ink[i + 3]!)
      const gap = cap(row)
      const weak = Math.min(left, right)
      const strong = Math.max(left, right)
      if (gap > 0.025 || weak <= gap + 0.01 || strong < 0.15)
        full = false
      clear = gap <= 0.015 && weak >= 0.04 && strong >= 0.18 ? clear + 1 : 0
      if (compact && clear === 5)
        return true
    }
    if (full)
      return true
  }
  return false
}

// A single break in the outline can leave a zero looking like a
// six or nine. Require a longer clear path between the caps, with
// a strong opposite edge even where the outline breaks.
function brokenZeroSide(ink: Float32Array) {
  for (let row = 5; row <= 8; row++) {
    if (Math.max(ink[row * 10 + 4]!, ink[row * 10 + 5]!) > 0.015)
      return false
  }
  for (const x of [4, 5]) {
    for (const start of [3, 4]) {
      const top = start * 10 + x
      if (Math.max(ink[top - 10]!, ink[top - 20]!) < 0.05 || Math.max(ink[top + 70]!, ink[top + 80]!) < 0.05)
        continue
      let gap = -1
      let taper = -1
      let leftGap = false
      let row = 0
      for (; row < 7; row++) {
        const i = top + row * 10
        if (ink[i]! > 0.015)
          break
        const left = Math.max(ink[i - 3]!, ink[i - 2]!, ink[i - 1]!)
        const right = Math.max(ink[i + 1]!, ink[i + 2]!, ink[i + 3]!)
        if (Math.max(left, right) < 0.1)
          break
        const side = Math.min(left, right)
        if (side >= 0.04)
          continue
        if (row === 0 || row === 6)
          break
        // A stroke may fade in the row immediately beside a break.
        // The faint ink must be on the same side as the gap.
        if ((gap >= 0 || taper >= 0) && leftGap !== (left < right))
          break
        leftGap = left < right
        if (side <= 0.015 && gap < 0)
          gap = row
        else if (side >= 0.025 && taper < 0)
          taper = row
        else
          break
      }
      if (row === 7 && gap >= 0 && (taper < 0 || Math.abs(gap - taper) === 1))
        return true
    }
  }
  return false
}

// A leaning stamp can shift its open center one column between the
// top and bottom halves. Require two clear columns between continuous
// sides for six rows, allowing only one change in alignment.
function slopingZeroCenter(ink: Float32Array) {
  function clear(x: number, start: number, end: number) {
    for (let row = start; row < end; row++) {
      const i = row * 10 + x
      const gap = Math.max(ink[i]!, ink[i + 1]!)
      const left = Math.max(ink[i - 3]!, ink[i - 2]!, ink[i - 1]!)
      const right = Math.max(ink[i + 2]!, ink[i + 3]!, ink[i + 4]!)
      if (gap > 0.015 || Math.min(left, right) <= gap + 0.02)
        return false
    }
    return true
  }

  // A worn crossbar can leave a straight gap through a six or nine.
  // Only follow a bend if no fixed column pair spans both halves.
  if (clear(3, 4, 10) || clear(4, 4, 10) || clear(5, 4, 10))
    return false

  for (let bend = 6; bend <= 8; bend++) {
    for (const x of [3, 5]) {
      if ((clear(x, 4, bend) && clear(4, bend, 10)) || (clear(4, 4, bend) && clear(x, bend, 10)))
        return true
    }
  }
  return false
}

// A small gap can split one stroke of a zero. Require both caps,
// a dark unbroken opposite edge and six rows clear of any crossbar.
function splitOval(ink: Float32Array) {
  const cap = (i: number) => Math.min(ink[i + 4]!, ink[i + 5]!)
  if (Math.max(cap(20), cap(30)) < 0.1 || Math.max(cap(100), cap(110)) < 0.1)
    return false
  let gap = false
  for (let i = 40; i <= 90; i += 10) {
    if (Math.max(ink[i + 4]!, ink[i + 5]!) > 0.015 || Math.max(ink[i + 1]!, ink[i + 2]!) < 0.17)
      return false
    const right = Math.max(ink[i + 6]!, ink[i + 7]!, ink[i + 8]!)
    if (right >= 0.1)
      continue
    if (gap || i === 40 || i === 90 || right > 0.03)
      return false
    gap = true
  }
  return gap
}

// A longer break can erase the middle of the outer curve. Look for
// both ends of that curve, an intact spine and a broad lower cap.
// As with splitOval, turn a nine before checking the right side.
function wornOval(ink: Float32Array) {
  const side = (i: number) => Math.max(ink[i]!, ink[i + 1]!, ink[i + 2]!)
  const cap = (i: number) => Math.min(ink[i + 4]!, ink[i + 5]!)
  if (Math.max(cap(20), cap(30)) >= 0.05 || Math.max(cap(100), cap(110)) < 0.12 || side(46) < 0.04 || side(96) < 0.12)
    return false
  for (let i = 40; i <= 90; i += 10) {
    if (side(i + 1) < 0.15 || ink[i + 5]! > 0.015 || (i < 90 && ink[i + 4]! > 0.025))
      return false
  }
  // The gap must span the center, with ink on at least one shoulder.
  return side(66) < 0.015 && side(76) < 0.015 && Math.max(side(56), side(86)) >= 0.05
}

// A tall oval can leave a faint corner and an extra row between
// its caps. Require both caps to span the entire opening and both
// edges to continue through all seven rows.
function tallZero(ink: Float32Array) {
  const span = (row: number) => Math.min(ink[row * 10 + 4]!, ink[row * 10 + 5]!)
  for (const start of [3, 4]) {
    if (Math.max(span(start - 1), span(start - 2)) < 0.12 || Math.max(span(start + 7), span(start + 8)) < 0.12)
      continue
    let row = start
    for (; row < start + 7; row++) {
      const i = row * 10
      const left = Math.max(ink[i + 1]!, ink[i + 2]!, ink[i + 3]!)
      const right = Math.max(ink[i + 6]!, ink[i + 7]!, ink[i + 8]!)
      if (Math.min(left, right) < 0.05 || Math.max(left, right) < 0.15
        || Math.max(ink[i + 4]!, ink[i + 5]!) > 0.02 || span(row) > 0.01)
        break
    }
    if (row === start + 7)
      return true
  }
  return false
}

// When both sides fade, trace the outline from cap to cap. A six or
// nine may have a washed-out crossbar, but usually lacks one corner.
function cappedZero(ink: Float32Array) {
  for (const start of [3, 4]) {
    for (const x of [4, 5]) {
      const top = start * 10 + x
      if (Math.min(ink[top - 10]!, ink[top + 70]!) < 0.08)
        continue
      let row = 0
      for (; row < 7; row++) {
        const i = top + row * 10
        const left = Math.max(ink[i - 3]!, ink[i - 2]!, ink[i - 1]!)
        const right = Math.max(ink[i + 1]!, ink[i + 2]!, ink[i + 3]!)
        if (ink[i]! > 0.01 || Math.min(left, right) < 0.02 || Math.max(left, right) < 0.07)
          break
        if ((row < 2 || row > 4) && Math.min(left, right) < 0.1)
          break
        if (row >= 2 && row <= 4 && Math.max(ink[i - x + 4]!, ink[i - x + 5]!) > 0.015)
          break
      }
      if (row === 7)
        return true
    }
  }
  return false
}

// Look for a clear two-column channel flanked by continuous strokes.
// In the 10 x 14 grid, a six or nine usually crosses the channel or
// loses a side within six rows. Allow one sample of alignment drift.
function openZeroCenter(ink: Float32Array, margin: number) {
  for (let y = 3; y <= 5; y++) {
    for (let x = 3; x <= 5; x++) {
      let side = 1
      let center = 0
      let leftInk = 0
      let rightInk = 0
      for (let row = y; row < y + 6; row++) {
        const i = row * 10 + x
        const left = Math.max(ink[i - 3]!, ink[i - 2]!, ink[i - 1]!)
        const right = Math.max(ink[i + 2]!, ink[i + 3]!, ink[i + 4]!)
        leftInk += left
        rightInk += right
        side = Math.min(side, left, right)
        center = Math.max(center, ink[i]!, ink[i + 1]!)
      }
      if (margin < 0.02 && side > center + 0.05)
        return true
      // Uneven pressure can leave a continuous but very pale outline.
      // Require a completely blank channel and a much lighter side.
      // A worn crossbar alone can leave the same gap in a six or nine.
      if (center === 0 && side > 0.01 && Math.max(leftInk, rightInk) > 1.5 * Math.min(leftInk, rightInk))
        return true
    }
  }
  return slopingZeroCenter(ink) || (margin < 0.02 && (cappedZero(ink) || tallZero(ink)))
}

// Store the same pixel from every example together. One pass over a
// nonblank pixel updates all dot products in their original pixel order.
function transpose(samples: Float32Array[]) {
  const scores = new Float64Array(samples.length)
  const columns = Array.from({ length: samples[0]!.length }, (_, i) => Float32Array.from(samples, sample => sample[i]!))
  return { columns, scores }
}

type StampBank = ReturnType<typeof transpose>

// Average the three closest exemplars per digit. A single mislabeled
// or badly worn stamp should not decide the classification on its own.
function similarity(pixel: Float32Array, { columns, scores }: StampBank) {
  scores.fill(0)
  for (let i = 0; i < pixel.length; i++) {
    const value = pixel[i]!
    if (value === 0)
      continue
    const column = columns[i]!
    for (let j = 0; j < scores.length; j++)
      scores[j] = scores[j]! + column[j]! * value
  }
  let first = 0
  let second = 0
  let third = 0
  for (const score of scores) {
    if (score > first) {
      third = second
      second = first
      first = score
    }
    else if (score > second) {
      third = second
      second = score
    }
    else if (score > third) {
      third = score
    }
  }
  return (first + second + third) / 3
}

export interface StampExample {
  number: number
  runs: StampRun[]
}

// A clipped grid can look convincing because the missing digit never
// reached the classifier. Compare the span in page coordinates across
// different sampling pitches. Every existing digit must stay in place.
function extensionOffset(base: StampSpan, other: StampPrediction) {
  const extra = other.digits.length - base.digits.length
  if (extra < 1 || other.score < 0.8 || other.digits.startsWith('0')
    || Number(other.digits) > MAX_MEMBERSHIP_NUMBER || Math.abs(other.y - base.y) >= base.pitch * 0.75)
    return null
  const dx = (stampLeft(base) - stampLeft(other)) / base.pitch
  const before = Math.round(dx)
  const after = (stampRight(other) - stampRight(base)) / base.pitch
  if (before < 0 || before > extra || Math.abs(dx - before) >= 0.5 || Math.abs(after - (extra - before)) >= 0.5)
    return null
  return before
}

// Two grids can put the same extra digit just outside the fitted cells
// without scoring high enough to restore it. A full fit can also disagree
// with another grid about the extra digit. Both need a separate check.
function unresolvedExtension(base: StampSpan, candidates: (StampPrediction & { fitted: string })[]) {
  const extensions = candidates.filter(s => !s.crossed && s.digits.length === base.digits.length + 1)
    .map(s => ({ s, before: extensionOffset(base, s) }))
  return extensions.some(({ s, before }) => {
    if (before === null || !s.digits.startsWith(base.digits, before))
      return false
    return extensions.some(({ s: other, before: offset }) => {
      if (offset !== before || other.pitch === s.pitch)
        return false
      if (s.digits === other.digits)
        return s.fitted === base.digits && other.fitted === base.digits
      if (s.fitted === s.digits)
        return other.digits.startsWith(base.digits, before)
      // Two new spacings can agree on the length while disagreeing
      // about the margin or the fitted wheel touching it. Require the
      // same outer digit if the neighboring fitted wheel changes.
      if (s.pitch === base.pitch || other.pitch === base.pitch || s.fitted !== base.digits
        || other.fitted.length !== base.digits.length || other.start !== s.start)
        return false
      if (other.fitted === base.digits)
        return s.score >= 0.9 && other.score >= 0.9
      const joint = before ? 1 : base.digits.length - 1
      return s.digits.slice(0, joint) === other.digits.slice(0, joint)
        && s.digits.slice(joint + 1) === other.digits.slice(joint + 1)
    })
  })
}

export function longerStamp<T extends StampSpan & { score: number, fitted: string, crossed?: boolean }>(
  base: T,
  candidates: T[],
  confirm?: (full: T) => { best: T, support: number } | null,
) {
  const groups = new Map<string, T[]>()
  for (const other of candidates) {
    const before = extensionOffset(base, other)
    if (before === null)
      continue
    // Count competing full spans too, even if one interior digit differs.
    const key = before + ':' + other.digits
    const group = groups.get(key) ?? []
    group.push(other)
    groups.set(key, group)
  }
  // Different requests can land on the same spacing. A small shift
  // along the same line does not independently confirm an extra digit.
  const pitches = (group: T[]) => new Set(group.map(s => s.pitch)).size
  // Keep the veto from repeated competing spans even at one pitch.
  const supported = [...groups.values()].filter(group => group.length >= 2)
  if (supported.length !== 1)
    return null
  const group = supported[0]!
  let support = pitches(group)
  let best = group.sort((a, b) => b.score - a.score)[0]!
  // Inferred neighbors alone need two strong reads. A complete fitted
  // grid can support a fainter reading at another spacing.
  if (best.score < 0.85 || (!group.some(s => s.fitted === s.digits) && pitches(group.filter(s => s.score >= 0.9)) < 2))
    return null
  if (group.some(s => !s.digits.startsWith(base.digits, Math.round((stampLeft(base) - stampLeft(s)) / base.pitch))))
    return null
  if (support < 2) {
    // A full fit and a shorter grid that inferred the same number
    // locate the extra wheel, but cannot confirm it at one spacing.
    const full = group.find(s => s.fitted === s.digits)
    if (!full || base.crossed || group.some(s => s.crossed) || !group.some(s => s.fitted.length < s.digits.length))
      return null
    const fresh = confirm?.(full)
    if (!fresh)
      return null
    best = fresh.best
    support = fresh.support
  }
  return { ...best, adjacent: true, resampled: { original: base.digits, support } }
}

// Several pitch requests can yield exactly the same grid. Count each
// fit once and keep alternatives on the same ink together.
function alignedGrids<T extends StampSpan & { score: number }>(base: T, candidates: T[], sameWheels: boolean) {
  const groups = new Map<string, T[]>()
  for (const other of candidates) {
    if (other.score < 0.8 || membershipDigits(other.digits) !== other.digits)
      continue
    if (sameWheels && (other.digits.length !== base.digits.length
      || Math.abs(stampLeft(other) - stampLeft(base)) >= base.pitch / 2 || Math.abs(stampRight(other) - stampRight(base)) >= base.pitch / 2))
      continue
    const overlap = Math.min(stampRight(base), stampRight(other)) - Math.max(stampLeft(base), stampLeft(other))
    if (overlap < 0.75 * Math.max(stampRight(base) - stampLeft(base), stampRight(other) - stampLeft(other)))
      continue
    const group = groups.get(other.digits) ?? []
    if (!group.some(s => s.y === other.y && s.pitch === other.pitch && stampLeft(s) === stampLeft(other)))
      group.push(other)
    groups.set(other.digits, group)
  }
  return groups
}

function repeatedStamp<T extends StampSpan & { score: number }>(groups: Map<string, T[]>, sameWheels: boolean) {
  const repeated = [...groups.values()].filter(group => group.length >= 2)
  if (repeated.length !== 1 || repeated[0]!.length < (sameWheels ? 4 : 3))
    return null
  const group = repeated[0]!
  const best = group.sort((a, b) => b.score - a.score)[0]!
  if (best.score < 0.85 || group.some(s => Math.abs(stampLeft(s) - stampLeft(best)) >= best.pitch / 2
    || Math.abs(stampRight(s) - stampRight(best)) >= best.pitch / 2 || Math.abs(s.y - best.y) >= best.pitch * 0.75))
    return null
  return group
}

// A handwritten correction sometimes covers just one digit. Look for
// a bar at least two samples thick that is darker than the other wheels.
// Check the space above and below it to exclude solid patches of ink.
function crossedWheel(cells: number[][]) {
  const peaks = cells.map(cell => Math.max(...cell)).sort((a, b) => a - b)
  const typical = peaks[Math.floor(peaks.length / 2)]
  if (!typical || typical + 40 > peaks.at(-1)!)
    return undefined
  const threshold = Math.max(140, typical + 40)
  for (const [index, cell] of cells.entries()) {
    if (Math.max(...cell) < threshold)
      continue
    for (let y = 3; y <= 9; y++) {
      let width = 0
      let distinct = 0
      for (let x = 0; x < 10; x++) {
        const i = y * 10 + x
        const ink = Math.min(cell[i]!, cell[i + 10]!)
        if (ink < threshold) {
          width = 0
          distinct = 0
          continue
        }
        width++
        if (ink > Math.max(cell[i - 20]!, cell[i + 30]!) + 40)
          distinct++
        if (width >= 7 && distinct >= 6)
          return index + 1
      }
    }
  }
}

// Cancellation marks cross the white space between adjacent wheels.
// Look for an X or two separated parallel slashes. A single diagonal
// or a horizontal form rule cannot establish cancellation.
function crossedStamp(cells: number[][]) {
  const width = cells.length * 10
  if (!width)
    return false
  // Sample either side of the projected line. Compare against nearby
  // ink to avoid counting a solid dark band as a pen stroke.
  function continuous(start: number, end: number) {
    let contrast = 0
    let centered = 0
    let visible = 0
    let clear = 0
    let total = 0
    let gap = 0
    for (let x = 0; x < width; x++) {
      const cell = cells[Math.floor(x / 10)]!
      const column = x % 10
      const y = start + (end - start) * x / (width - 1)
      if (y < 0 || y > 13)
        continue
      total++
      const row = Math.round(y)
      const ink = Math.max(cell[Math.floor(y) * 10 + column]!, cell[Math.ceil(y) * 10 + column]!)
      const above = cell[Math.max(row - 2, 0) * 10 + column]!
      const below = cell[Math.min(row + 2, 13) * 10 + column]!
      const background = Math.min(above, below)
      // A real pen stroke peaks along its center. Following one edge
      // of a thick printed rule leaves darker ink on the other side.
      const difference = cell[row * 10 + column]! - Math.max(above, below)
      if (difference > 6)
        contrast++
      if (difference < -6)
        contrast--
      // Sampling both adjacent rows can make a shallow rule appear
      // steeper. Most of the stroke must also follow the nearest row.
      if (cell[row * 10 + column]! > background + 6)
        centered++
      // A faded segment can bridge a short break. Most of each
      // stroke still needs clear contrast against the background.
      if (ink > background + 12)
        clear++
      if (ink > background + 6) {
        visible++
        gap = 0
      }
      else if (++gap > 3) {
        return false
      }
    }
    return total >= width * 0.6 && visible >= total * 0.9 && centered >= total * 0.7
      && clear >= total * 0.75 && contrast >= total * 0.1
  }

  // A replacement above a stamp can be paired with several shallow
  // strike-throughs. Two parallel lines alone can be printed borders.
  // Require a third stroke between them, visible in the gaps where
  // the digits themselves cannot supply its contrast.
  function middleStroke(start: number, slope: number) {
    let peaks = 0
    for (let i = 1; i < cells.length; i++) {
      const left = cells[i - 1]!
      const right = cells[i]!
      const center = start + slope * i / cells.length
      function peak(cell: number[], column: number) {
        for (let y = Math.floor(center); y <= Math.ceil(center); y++) {
          const j = y * 10 + column
          if (cell[j]! > Math.max(cell[j - 10]!, cell[j + 10]!) + 12)
            return true
        }
        return false
      }
      if (peak(left, 9) && peak(right, 0))
        peaks++
    }
    return peaks >= 4 && peaks >= (cells.length - 1) * 0.75
  }

  if (cells.length >= 5) {
    for (let slope = -4; slope <= 4; slope++) {
      const min = Math.max(0, -slope)
      const max = Math.min(13, 13 - slope)
      for (let start = min; start <= max - 6; start++) {
        if (!continuous(start, start + slope))
          continue
        for (let last = start + 6; last <= max; last++) {
          if (middleStroke((start + last) / 2, slope) && continuous(last, last + slope))
            return true
        }
      }
    }
  }

  let rising = false
  let falling = false
  for (let slope = -13; slope <= 13; slope++) {
    if (Math.abs(slope) < 5)
      continue
    let first: number | undefined
    // A slash can continue above or below the sampled cells.
    for (let start = -4; start <= 17; start++) {
      const end = start + slope
      if (!continuous(start, end))
        continue
      if (first === undefined)
        first = start
      else if (start - first >= 5)
        return true
      if (start < 0 || start > 13 || end < 0 || end > 13)
        continue
      if (start >= 9 && end <= 4)
        rising = true
      if (start <= 4 && end >= 9)
        falling = true
      if (rising && falling)
        return true
    }
  }
  return false
}

function inkRows(pixels: number[], start = 0) {
  return Array.from({ length: 14 }, (_, y) => {
    let sum = 0
    for (let x = start; x < 10; x++)
      sum += pixels[y * 10 + x]!
    return sum
  })
}

function cellExtent(pixels: number[]) {
  const profile = inkRows(pixels)
  const total = profile.reduce((sum, v) => sum + v, 0)
  const top = profile.findIndex(v => v > total / 40)
  const bottom = profile.findLastIndex(v => v > total / 40)
  return { top, bottom, total }
}

// On shaded paper a printed rule can score like a digit even when
// nothing rises above it. Require a broad band darker than every
// stroke through the middle of the cell before rejecting a neighbor.
function onlyRule(cell: number[]) {
  let peak = 0
  let floor = Infinity
  for (let i = 30; i < 110; i++) {
    peak = Math.max(peak, cell[i]!)
    floor = Math.min(floor, cell[i]!)
  }
  // Even a broken stem can stand out against the paper while
  // remaining much lighter than the printed line.
  if (peak > floor * 2)
    return false
  for (const row of [0, 1, 12, 13]) {
    let dark = 0
    for (let x = 0; x < 10; x++) {
      if (cell[row * 10 + x]! > peak * 1.5)
        dark++
    }
    if (dark >= 8)
      return true
  }
  return false
}

function peakColumn(cell: number[], row: number) {
  let peak = 0
  for (let x = 1; x < 10; x++) {
    if (cell[row * 10 + x]! > cell[row * 10 + peak]!)
      peak = x
  }
  return peak
}

// A stamp touching "Nr." can fit the N as a full wheel and the r
// inside the next wheel. Look for both letters before shortening an
// impossible eight-digit reading. The short r must start below the N.
function fittedNumberLabel(cell: number[], first: number[]) {
  const { total, top, bottom } = cellExtent(cell)
  const next = cellExtent(first)
  if (top <= next.top || bottom - top > 7 || next.bottom - next.top < 8)
    return false
  // Five diagonal rows followed by the foot must fit in the cell.
  for (let y = top; y <= Math.min(8, bottom - 4); y++) {
    const start = peakColumn(cell, y)
    if (start < 3 || start > 5 || y < next.top + 2)
      continue
    const axis = y * 10 + start
    // The right upright and the foot of the left upright distinguish
    // the N from a diagonal stroke or a clipped digit.
    if (cell[axis + 50]! < total / 100
      || cell[axis + 4]! < total / 60 || cell[axis + 14]! < total / 60)
      continue
    if (![0, 1, 2, 3, 4].every(i => peakColumn(cell, y + i) === start + i && cell[axis + 11 * i]! > total / 20))
      continue
    for (let x = 0; x <= 2; x++) {
      const stem = (y + 3) * 10 + x
      if (Math.min(first[stem]!, first[stem + 10]!, first[stem + 20]!) > next.total / 30
        && first[stem - 20]! < next.total / 100 && first[stem - 30]! < next.total / 100)
        return true
    }
  }
  return false
}

// The N in "Nr." sometimes occupies the cell before the first wheel.
// Its short diagonal descends to the right. Compare it with two full
// wheels so a single tall stroke cannot make a neighbor look small.
function leadingLabel(cell: number[], first: number[], second: number[]) {
  const { top, bottom, total } = cellExtent(cell)
  if (bottom - top < 4 || bottom - top > 6)
    return false
  for (const wheel of [first, second]) {
    const digit = cellExtent(wheel)
    if (total >= digit.total * 0.5 || top < digit.top + 3 || Math.abs(bottom - digit.bottom) > 2)
      return false
  }
  let previous = -1
  let start = 0
  for (let y = bottom - 4; y <= bottom; y++) {
    const peak = peakColumn(cell, y)
    if (previous < 0)
      start = peak
    else if (peak < previous || peak > previous + 2)
      return false
    previous = peak
  }
  // A bare diagonal lacks the upright at the left of the N.
  const stem = bottom * 10 + start
  return start >= 4 && previous >= start + 3
    && Math.min(cell[stem]!, cell[stem - 10]!) > total / 100
}

// On older forms the next field starts with "Vor-". Its short V
// and the edge of the smaller o can look like one more stamp wheel.
// Require both steps down from the preceding digit to the two letters.
function trailingLabel(previous: number[], cell: number[]) {
  const { top, bottom, total } = cellExtent(cell)
  const prior = cellExtent(previous)
  if (total >= prior.total * 0.8 || prior.top < 0 || top < prior.top + 2 || bottom - top >= 8)
    return false
  const edge = inkRows(cell, 8)
  const edgeInk = edge.reduce((sum, v) => sum + v, 0)
  const start = edge.findIndex(v => v > total / 40)
  if (edgeInk < total / 10 || start < top + 2)
    return false
  if (total < prior.total * 0.6)
    return true
  // A wider slice of the o can make the pair too heavy. Exclude
  // its ink only when the edge stroke continues for three rows.
  return total - edgeInk < prior.total * 0.6 && start + 2 <= bottom
    && edge[start + 1]! > total / 40 && edge[start + 2]! > total / 40
}

export function buildStampReader(training: StampExample[]) {
  const minimumGridScore = 20
  const examples = Array.from({ length: 10 }, (): Float32Array[] => [])
  const prefixes: Float32Array[] = []
  const suffixes: Float32Array[] = []
  let used = 0
  for (const { number, runs } of training) {
    const line = runs[0]
    const digits = String(number)
    // Select by geometry alone. Never search the image for an arrangement
    // that agrees with a known answer.
    if (!line || line.score < minimumGridScore || line.cells.length !== digits.length)
      continue
    line.cells.forEach((cell, i) => examples[Number(digits[i])]!.push(normalize(cell)))
    prefixes.push(normalize(line.before))
    suffixes.push(normalize(line.after))
    used++
  }
  if (examples.some(group => group.length < 3))
    throw new Error('Insufficient training stamps for all ten digits')

  const fullCells = examples.map(transpose)
  const centered = examples.map(group => transpose(group.map(centralInk)))
  const strokes = examples.map(group => transpose(group.map(gradients)))
  const leftLabels = transpose(prefixes)
  const rightLabels = transpose(suffixes)

  function classify(vector: Float32Array, trainingSet: StampBank[]) {
    const ranked = trainingSet.map((group, digit) => ({ digit, score: similarity(vector, group) }))
      .sort((a, b) => b.score - a.score)
    const winner = ranked[0]!
    return { ...winner, vector, second: ranked[1]!.digit, margin: winner.score - ranked[1]!.score }
  }

  function align(cell: number[]) {
    let best = classify(normalize(cell), fullCells)
    if (best.score > 0.9 && best.margin > 0.06)
      return best
    // Worn boundaries can shift the fitted grid by a sample. Translate
    // within this cell only, with white padding and no row wrap.
    for (const offset of [-10, 10, -1, 1]) {
      const adjusted = cell.map((_, i) => {
        if ((offset === -1 && i % 10 === 0) || (offset === 1 && i % 10 === 9))
          return 0
        return cell[i + offset] ?? 0
      })
      const next = classify(normalize(adjusted), fullCells)
      if (next.score + next.margin / 2 > best.score + best.margin / 2 + 0.008)
        best = next
    }
    return best
  }

  type Digit = ReturnType<typeof align>

  function inkOffset(cell: number[]) {
    let mass = 0
    let moment = 0
    for (let i = 0; i < cell.length; i++) {
      mass += cell[i]!
      moment += cell[i]! * (Math.floor(i / 10) - 6.5)
    }
    return moment / (mass || 1)
  }

  function inkTrend(cells: number[][]) {
    const offsets = cells.map(inkOffset)
    const mid = (offsets.length - 1) / 2
    const average = offsets.reduce((sum, value) => sum + value, 0) / offsets.length
    let covariance = 0
    let variance = 0
    for (const [i, value] of offsets.entries()) {
      covariance += (i - mid) * (value - average)
      variance += (i - mid) ** 2
    }
    const slope = covariance / variance
    const expected = (i: number) => average + slope * (i - mid)
    return { slope, expected, consistent: offsets.every((value, i) => Math.abs(value - expected(i)) <= 1) }
  }

  // On a sloping stamp the grid can miss a digit by several rows.
  // Keep the original scores for line selection and trimming.
  function followInk(cell: number[], full: Digit) {
    if (full.score >= 0.9 && full.margin >= 0.05)
      return full
    const shift = Math.round(inkOffset(cell))
    if (Math.abs(shift) < 2 || Math.abs(shift) > 3)
      return full
    let best = full
    for (const dx of [0, -1, 1]) {
      const adjusted = cell.map((_, i) => {
        const x = i % 10 + dx
        return x < 0 || x > 9 ? 0 : cell[i + shift * 10 + dx] ?? 0
      })
      const next = classify(normalize(adjusted), fullCells)
      if (next.score > best.score + 0.02 && next.margin > best.margin)
        best = next
    }
    return best
  }

  function readDigit(full: Digit) {
    // Only reconsider close calls after alignment. Keep line selection
    // and boundary scores on the same full-cell scale.
    if (full.margin >= 0.05)
      return full.digit
    const inner = classify(centralInk(full.vector), centered)
    if (inner.score > full.score && inner.margin > full.margin + 0.01 && inner.digit !== full.digit)
      return inner.digit

    if (full.second === 0 && (full.digit === 6 || full.digit === 9)) {
      if (openZeroCenter(full.vector, full.margin))
        return 0
      // Turn a nine so its broken side faces right, like a six.
      if (full.margin < 0.03) {
        const ink = full.digit === 6 ? full.vector : full.vector.toReversed()
        if (splitOval(ink) || (full.margin < 0.02 && wornOval(ink)))
          return 0
      }
    }

    // Limit the stroke comparison to the two closest digits. Require a
    // clear advantage even on a tie, and more as the ink scores diverge.
    const edges = gradients(full.vector)
    const first = similarity(edges, strokes[full.digit]!)
    const second = similarity(edges, strokes[full.second]!)
    if (full.margin < 0.02 && second > first
      && ((full.digit === 0 && (full.second === 6 || full.second === 9))
        || (full.second === 0 && (full.digit === 6 || full.digit === 9)))) {
      // Turning the cell upside down exchanges six and nine. Zero
      // keeps its shape. Both stroke comparisons must favor the same
      // alternative, with a clear combined advantage.
      const turned = gradients(full.vector.toReversed())
      const opposite = (digit: number) => digit === 0 ? 0 : 15 - digit
      const lead = similarity(turned, strokes[opposite(full.second)]!) - similarity(turned, strokes[opposite(full.digit)]!)
      if (lead > full.margin && lead + second - first > 0.04)
        return full.second
    }
    return second > first + 2 * full.margin + 0.04 ? full.second : full.digit
  }

  // A date can enter the bottom of several consecutive cells. Use the
  // clear majority on the left to locate the stamp baseline. Only remove
  // the lower band if it starts together and every affected fit improves.
  function separateDate(line: StampRun, cells: Digit[]) {
    const start = cells.findIndex(d => d.score < 0.8)
    if (start <= cells.length / 2 || start > cells.length - 2)
      return cells
    const bottoms = line.cells.slice(0, start).map(c => cellExtent(c).bottom)
    const end = Math.max(...bottoms)
    if (end < 7 || end > 10 || Math.min(...bottoms) < end - 1)
      return cells
    const tail = line.cells.slice(start)
    for (const split of [end + 2, end + 1]) {
      const separate = tail.every((cell) => {
        const rows = inkRows(cell)
        return rows[split]! > 2 * rows[split - 1]!
          && rows[split + 1]! > rows[split - 1]!
      })
      if (!separate)
        continue
      const upper = tail.map(cell => align(cell.slice().fill(0, split * 10)))
      if (upper.some((d, i) => d.score < 0.7 || d.score <= cells[start + i]!.score + 0.02 || d.margin < 0.01))
        continue
      // A stroke on the dividing row must not decide any digit.
      if (upper.every((d, i) => {
        const tighter = align(tail[i]!.slice().fill(0, (split - 1) * 10))
        return tighter.margin >= 0.02 && readDigit(tighter) === readDigit(d)
      }))
        return [...cells.slice(0, start), ...upper]
    }
    return cells
  }

  // When only the last wheel overlaps a date there is no shared
  // baseline to follow. Check both sides of a trough above a dense
  // three-row band, then request independent fits of the full stamp.
  function aboveBand(cell: number[], digit: Digit) {
    if (digit.score >= 0.8)
      return
    const rows = inkRows(cell)
    const band = Math.min(...rows.slice(-3))
    if (band <= 3 * Math.max(rows[9]!, rows[10]!))
      return
    const upper = [10, 11].map(row => align(cell.slice().fill(0, row * 10)))
    const candidate = upper[0]!.digit
    if (candidate !== readDigit(digit) && upper.every(d => d.digit === candidate && d.margin >= 0.05 && d.score > digit.score + 0.08))
      return candidate
  }

  // Form labels can look periodic too. Compare an isolated weak endpoint
  // with the interior, or check for strong digit evidence one cell beyond
  // the fitted grid. Never resolve a tie by consulting the reference number.
  function boundaries(line: StampRun, cells: Digit[], details: boolean) {
    const strength = (d: Digit) => d.score + d.margin / 2
    const interior = cells.slice(1, -1)
    const mean = interior.reduce((sum, d) => sum + strength(d), 0) / interior.length
    const strong = (d: Digit) => strength(d) >= 0.8 && d.margin > 0.03

    // Only use a recentered neighbor when the ink beyond it follows the same slope.
    // Project from the fitted cells alone so the neighbor cannot tilt the line.
    function edge(cell: number[], index: number) {
      const base = align(cell)
      if (strong(base) || cells.length < 3)
        return base
      const adjusted = followInk(cell, base)
      if (!strong(adjusted))
        return base
      const { slope, expected, consistent } = inkTrend(line.cells)
      if (!consistent || Math.abs(slope) < 0.3 || Math.abs(inkOffset(cell) - expected(index)) > 1)
        return base
      return adjusted
    }

    const before = edge(line.before, -1)
    const after = edge(line.after, cells.length)
    const aligned = separateDate(line, cells.map((d, i) => followInk(line.cells[i]!, d)))
    const digits = aligned.map(readDigit)
    const fitted = digits.join('')
    let start = 0
    let end = cells.length
    // The A in "Aufn." can resemble a 4 even on a clear scan. Compare
    // the unshifted edge with the same side of training stamps and
    // check for label evidence stronger than the best aligned digit.
    function weak(index: number, labels: StampBank) {
      const digit = cells[index]!
      const score = strength(digit)
      if (score >= mean - 0.1)
        return false
      if (index === cells.length - 1 && trailingLabel(line.cells[index - 1]!, line.cells[index]!))
        return true
      // Nearby digits often fade together. Only cut a weak endpoint in
      // isolation, or when the form label is a clearly better match.
      const outOfRange = Number(fitted) > MAX_MEMBERSHIP_NUMBER
      const neighbor = cells[index === 0 ? 1 : index - 1]!
      if (score < 0.7 && (outOfRange || strength(neighbor) > score + 0.1))
        return true
      const label = similarity(normalize(line.cells[index]!), labels)
      // A near tie with the label cannot rule out a plausible number.
      if (label > digit.score + (outOfRange ? 0 : 0.02))
        return true
      // An unfamiliar label or punctuation can be part of the fitted grid.
      // Require a gap to every other digit before shortening an impossible
      // number. A weak interior or opposite end makes the cut ambiguous.
      return outOfRange
        && cells.every((other, i) => i === index || strength(other) > score + 0.1)
    }
    // A faint digit can be weaker than an ordinary stamp cell. Require
    // a clear run and a better match to digits than to the printed label.
    // Ink concentrated on a rule or the edges of a box is insufficient.
    function faint(cell: number[], digit: Digit, labels: StampBank) {
      if (strength(digit) < 0.65 || digit.margin < 0.04 || cells.some(d => strength(d) < 0.8)
        || digit.score < similarity(normalize(cell), labels) + 0.06)
        return false
      let total = 0
      let upper = 0
      let middle = 0
      let peak = 0
      for (let row = 0; row < 14; row++) {
        let ink = 0
        for (let x = 0; x < 10; x++)
          ink += cell[row * 10 + x]!
        total += ink
        if (row < 7)
          upper += ink
        if (row >= 2 && row < 12)
          middle += ink
        peak = Math.max(peak, ink)
      }
      return Math.min(upper, total - upper) >= total * 0.2 && middle >= total * 0.6 && peak < total * 0.5
    }
    const left = weak(0, leftLabels) || (cells.length === 8 && Number(fitted) > MAX_MEMBERSHIP_NUMBER
      && membershipDigits(fitted.slice(1)) === fitted.slice(1) && fittedNumberLabel(line.cells[0]!, line.cells[1]!))
    const right = weak(cells.length - 1, rightLabels)
    if (cells.length > 5 && left !== right) {
      if (left) {
        start++
        digits.shift()
      }
      else {
        end--
        digits.pop()
      }
    }
    else {
      // Check both neighbors together. If their combined span is
      // impossible, keep the original grid and flag the adjacent ink.
      const leftRule = onlyRule(line.before)
      const rightRule = onlyRule(line.after)
      const prefix = !leftRule && strong(before) ? [readDigit(before)] : []
      const suffix = !rightRule && strong(after) ? [readDigit(after)] : []
      const fits = (head: number[], tail: number[]) => (head[0] ?? digits[0]) !== 0
        && Number([...head, ...digits, ...tail].join('')) <= MAX_MEMBERSHIP_NUMBER
      // A clear neighbor can leave the opposite edge clipped. Only add
      // one faint wheel, and never displace a stronger one to make room.
      if (!left && !right && cells.length + prefix.length + suffix.length < 8) {
        const first = !leftRule && !prefix.length && faint(line.before, before, leftLabels)
        const last = !rightRule && !suffix.length && faint(line.after, after, rightLabels)
        if (first && !last) {
          const extra = readDigit(before)
          if (fits([extra], suffix))
            prefix.push(extra)
        }
        if (last && !first) {
          const extra = readDigit(after)
          if (fits(prefix, [extra]))
            suffix.push(extra)
        }
      }
      if (prefix.length && cells.length >= 2 && leadingLabel(line.before, line.cells[0]!, line.cells[1]!))
        prefix.pop()
      if (suffix.length && trailingLabel(line.cells[cells.length - 1]!, line.after))
        suffix.pop()
      if (fits(prefix, suffix)) {
        start -= prefix.length
        end += suffix.length
        digits.unshift(...prefix)
        digits.push(...suffix)
      }
    }
    const result = { fitted, start, end, digits: digits.join(''), adjacent: before.score >= 0.75 || after.score >= 0.75 || start < 0 || end > cells.length }
    // The margin compares full-cell scores before the stroke and center
    // checks. Index the final span, including any restored neighbors.
    const wheels = [line.before, ...line.cells, line.after].slice(start + 1, end + 1)
    const band = details && start === 0 && end === cells.length
      ? aboveBand(wheels.at(-1)!, aligned.at(-1)!) : undefined
    const checks = details
      ? [before, ...aligned, after].slice(start + 1, end + 1)
          .map(({ digit, second, margin, vector }, i) => ({
            position: i + 1, digit: digits[i]!, first: digit, second, margin,
            ...(i === digits.length - 1 && band !== undefined && { aboveBand: band }),
            ...(digit === 4 && second === 1 && digits[i] === 4 && narrowStem(wheels[i]!) && { narrowFour: true }),
            ...(digit === 1 && digits[i] === 1 && brokenSix(wheels[i]!, 0) && { raisedSix: true }),
            ...(digit === 1 && digits[i] === 1 && brokenSix(wheels[i]!, 1) && { lowerSix: true }),
            ...(i === digits.length - 1 && digit === 1 && digits[i] === 1 && wornSix(wheels[i]!) && { wornSix: true }),
            ...(digit === 1 && digits[i] === 1 && hollowOne(vector) && { hollowOne: true }),
            ...(margin < 0.02 && second === 0 && (digit === 6 || digit === 9)
              && brokenZeroSide(vector) && { brokenZero: true }),
          }))
          .sort((a, b) => a.margin - b.margin)
      : undefined
    // A heavy correction can make the endpoint look like a weak digit
    // and get trimmed. Keep its position in the original fitted grid.
    const crossedDigit = crossedWheel(line.cells)
    const crossed = crossedDigit !== undefined || crossedStamp(wheels)
    return { ...result, ...(crossed && { crossed }), ...(crossedDigit && { crossedDigit }), ...(checks && { checks }) }
  }

  function readGrid(runs: StampRun[], details = false) {
    const readings = runs.map((line) => {
      const digits = line.cells.map(align)
      const minimum = Math.min(...digits.map(d => d.score))
      const average = digits.reduce((sum, d) => sum + d.score, 0) / digits.length
      const margin = Math.min(...digits.map(d => d.margin))
      const score = margin + (minimum + average) / 2
      // Admission dates can have clearer digits but tighter spacing than
      // the number on the same card. Give wider pitch a sublinear advantage
      // within this slot, independent of digit count and image scale.
      return { line, digits, score, rank: score * Math.sqrt(line.pitch) }
    })
    const strongest = readings.sort((a, b) => b.rank - a.rank)[0]
    if (!strongest)
      return null
    // Earlier forms put the admission date several lines below the number,
    // sometimes at the same pitch. In a close call, prefer the upper
    // row if it qualifies for training and has a comparable grid score.
    const best = readings.find((r) => {
      const lower = strongest.line
      if (r.rank < strongest.rank * 0.9 || r.line.y >= lower.y - 2 * lower.pitch)
        return false
      if (r.line.score >= minimumGridScore && r.line.score >= lower.score * 0.9)
        return true
      // Wide spaces in a date can outweigh the clearer digits above.
      // For two weak grids, require a longer stamp in the same column
      // with stronger digit evidence and a much better detector score.
      return lower.cells.length === 5 && strongest.score < 0.8 && lower.score < minimumGridScore
        && r.line.cells.length >= 7 && Math.abs(r.line.x - lower.x) < lower.pitch / 2
        && r.line.score >= Math.max(minimumGridScore * 0.75, 1.5 * lower.score)
        && r.score >= 0.8 && r.digits.every(d => d.margin >= 0.02)
    }) ?? strongest
    const { x, y, pitch } = best.line
    return { x, y, pitch, score: best.score, ...boundaries(best.line, best.digits, details) }
  }
  type Reading = NonNullable<ReturnType<typeof readGrid>> & {
    unstable?: boolean
    resampled?: { original: string, support: number }
    alternative?: StampAlternative
  }

  // A tight grid can split both sides of a wide digit into separate
  // ones. The number of wheels is then unreliable. Require complete,
  // untrimmed grids that cover the original ink at two wider pitches.
  function widerStamp(base: Reading, candidates: Reading[], resample?: Resample) {
    const wide = candidates.filter((other) => {
      const overlap = Math.min(stampRight(base), stampRight(other)) - Math.max(stampLeft(base), stampLeft(other))
      return other.pitch >= base.pitch * 1.25 && other.score >= 0.9
        && overlap >= (stampRight(base) - stampLeft(base)) * 0.75
        && other.fitted === other.digits && membershipDigits(other.digits) === other.digits
        && other.checks!.every(c => c.margin >= 0.03)
    })
    const best = wide.sort((a, b) => b.score - a.score)[0]
    if (!best || base.crossed || best.digits === base.digits || wide.some(other => other.crossed || other.digits !== best.digits
      || Math.abs(stampLeft(other) - stampLeft(best)) >= best.pitch / 2
      || Math.abs(stampRight(other) - stampRight(best)) >= best.pitch / 2))
      return null
    const pitches = new Set(wide.map(other => other.pitch))
    // A five-cell minimum can favor fragments even at the correct pitch.
    // Search again at the proposed length. Reject any conflicting full fit.
    if (pitches.size === 1 && resample && base.digits.length === 5 && base.digits === base.fitted
      && best.digits.length > base.digits.length) {
      const fits = completeFits(best, best.digits.length, best.x, resample)
      if (fits.some(fit => fit.crossed || fit.digits !== best.digits))
        return null
      for (const fit of fits) {
        if (fit.pitch >= base.pitch * 1.25 && fit.score >= 0.9
          && fit.checks!.every(c => c.first === c.digit && c.margin >= 0.03))
          pitches.add(fit.pitch)
      }
    }
    const support = pitches.size
    return support >= 2 ? { ...best, resampled: { original: base.digits, support } } : null
  }

  function uncertainZero(base: Reading) {
    const weakest = base.checks![0]
    return weakest && weakest.margin >= 0.02 && weakest.margin < 0.05
      && weakest.first === 0 && weakest.digit === 0 && (weakest.second === 6 || weakest.second === 9)
      && base.digits === base.fitted && !base.crossed
  }

  // A faint wheel can fall outside the first two guesses at one pitch.
  // Require three spacings to repeat the entire number. At two of them
  // every wheel must be clear, including the one that changes.
  function clearPitches(base: Reading, group: Reading[], groups: Map<string, Reading[]>) {
    if (base.crossed || new Set(group.map(s => s.pitch)).size < 3 || group.some(s => s.crossed))
      return null
    const digits = group[0]!.digits
    const changes = base.checks!.filter(c => digits[c.position - 1] !== base.digits[c.position - 1])
    if (changes.length !== 1)
      return null
    const change = changes[0]!
    const best = group[0]!
    const clear = (s: Reading) => s.score > base.score && s.checks!.every(c => c.margin >= 0.02 && c.first === c.digit)
    // A dark stem can have a large lead over every other digit.
    // Require the entire group to move up and read the loop directly.
    if (change.raisedSix && digits[change.position - 1] === '6'
      && group.every(s => s.y <= base.y - 2 && s.fitted === digits && s.score >= 0.9
        && s.checks!.every(c => c.first === c.digit && c.margin >= 0.05)))
      return best
    if (!clear(best))
      return null
    const complete = group.filter(s => s.fitted === digits && clear(s))
    const pitches = new Set(complete.map(s => s.pitch))
    // One row lower, the loop can be clear at the original height.
    // Require five stronger complete spacings and no competing full fit.
    if (change.lowerSix && digits[change.position - 1] === '6' && base.digits === base.fitted
      && pitches.size >= 5 && complete.length === group.length
      && [...groups].every(([number, fits]) => number === digits || fits.every(s => s.fitted !== number)))
      return best
    if (change.margin >= 0.02 && !(change.hollowOne && digits[change.position - 1] === '0')) {
      // A faded loop can leave a zero ahead even after alignment.
      // Only its runner-up may replace it. Every grid must read the
      // loop directly and beat the original fit. Require a larger
      // margin on that wheel in the strongest complete grid.
      if (change !== base.checks![0] || !uncertainZero(base) || pitches.size < 2
        || group.some(s => s.fitted !== digits || s.score <= base.score
          || !s.checks!.some(c => c.position === change.position && c.first === change.second && c.digit === c.first)))
        return null
      return best.checks!.some(c => c.position === change.position && c.margin > change.margin) ? best : null
    }
    if (best.fitted === digits)
      return pitches.size >= 2 ? best : null
    // An inferred edge can leave the strongest fit one wheel short.
    // Require three complete fits, no competing reading, and a direct
    // reading of the disputed digit. Keep the strongest complete grid.
    const index = best.start + change.position - 1
    if (groups.size !== 1 || pitches.size < 3 || index < 0 || index >= best.fitted.length)
      return null
    return complete[0]!
  }

  type Resample = (minCells?: number) => StampRun[][]

  function completeFits(base: Reading, length: number, expected: number, resample: Resample) {
    return resample(length).flatMap((runs) => {
      const aligned = runs.filter(r => r.cells.length === length
        && Math.abs(r.y - base.y) < base.pitch * 0.75
        && Math.abs(r.x - expected) < base.pitch / 2
        && Math.abs(r.x + length * r.pitch - (expected + length * base.pitch)) < base.pitch / 2)
      const fit = readGrid(aligned, true)
      return fit && fit.score >= 0.8 && fit.digits === fit.fitted ? [fit] : []
    })
  }

  // A narrow fit can stop twice, first before a faint wheel and then
  // on the inferred wheel. The two longer spans must be nested, and
  // a fresh search for full grids must independently confirm the end.
  function nestedStamp(base: Reading, candidates: Reading[], resample: Resample) {
    if (base.digits.length !== 5 || base.fitted !== base.digits || base.crossed)
      return null
    const longer = candidates.filter(s => s.score >= 0.8 && s.digits.length > base.digits.length
      && stampLeft(s) < stampRight(base) && stampRight(s) > stampLeft(base))
    const partial = longer.filter(s => s.digits.length === 6 && s.end === 6 && s.fitted.length === 5)
    const full = longer.filter(s => s.digits.length === 7 && s.digits === s.fitted)
    const target = full[0]
    if (!target || longer.length !== partial.length + full.length
      || new Set(partial.map(s => s.pitch)).size < 2 || new Set(full.map(s => s.pitch)).size < 2
      || !target.digits.startsWith(base.digits.slice(0, -1)) || membershipDigits(target.digits) !== target.digits
      || longer.some(s => s.crossed || !target.digits.startsWith(s.digits)
        || Math.abs(stampLeft(s) - stampLeft(base)) >= base.pitch / 2
        || Math.abs(stampRight(s) - (target.x + s.digits.length * target.pitch)) >= base.pitch / 2
        || s.checks!.some(c => c.first !== c.digit || c.margin < 0.02)))
      return null
    const fits = completeFits(target, target.digits.length, target.x, resample)
    const best = fits.sort((a, b) => b.score - a.score)[0]
    if (!best || best.score < 0.85 || fits.some(s => s.crossed || s.digits !== target.digits))
      return null
    const clear = fits.filter(s => s.checks!.every(c => c.first === c.digit && c.margin >= 0.02))
    const support = new Set(clear.map(s => s.pitch)).size
    if (support < 4 || !clear.includes(best))
      return null
    // The last cell of a tight grid can straddle two wheels. Only
    // reconsider it when every full fit is wider and the best scores higher.
    if (!best.digits.startsWith(base.digits) && (best.score <= base.score || clear.some(s => s.pitch <= base.pitch)))
      return null
    return { ...best, adjacent: true, resampled: { original: base.digits, support } }
  }

  // A wheel inferred just outside the grid can be a clipped fragment.
  // Keep all fitted wheels in place and require complete, clearer fits
  // at four different spacings to replace only the inferred endpoint.
  function refitMargin(base: Reading, candidates: Reading[]) {
    const left = base.start === -1
    const right = base.end > base.fitted.length
    if (left === right || base.crossed || base.digits.length !== base.fitted.length + 1
      || candidates.some(s => s.score >= 0.8 && s.digits.length > base.digits.length
        && stampLeft(s) < stampRight(base) && stampRight(s) > stampLeft(base)))
      return null
    const groups = alignedGrids(base, candidates, true)
    if (groups.size !== 1 || groups.has(base.digits))
      return null
    const group = [...groups.values()][0]!
    if (group.some(s => s.crossed) || !group[0]!.digits.startsWith(base.fitted, left ? 1 : 0))
      return null
    const clear = group.filter(s => s.fitted === s.digits && s.score > base.score && s.score >= 0.9
      && s.checks!.every(c => c.first === c.digit && c.margin >= 0.02))
    const support = new Set(clear.map(s => s.pitch)).size
    if (support < 4)
      return null
    const best = clear.sort((a, b) => b.score - a.score)[0]!
    return { ...best, adjacent: true, resampled: { original: base.digits, support } }
  }

  // A fitted grid samples only one extra cell on each side. If several
  // pitches end at that same extra cell, ask the detector to fit the
  // entire longer span. Always return a fully fitted grid.
  function beyondMargin(base: Reading, candidates: Reading[], resample: Resample) {
    if (base.crossed || !base.adjacent)
      return null
    const groups = alignedGrids(base, candidates, true)
    const repeated = groups.get(base.digits) ?? []
    if (repeated.some(s => s.crossed) || new Set(repeated.map(s => s.pitch)).size < 2)
      return null
    let left = base.start === -1
    if (base.fitted === base.digits && !base.resampled) {
      // The default grid may fit all the visible digits, while shorter
      // grids repeatedly infer the same endpoint in their margin.
      const shorter = repeated.filter(s => s.fitted.length + 1 === base.digits.length)
      if (groups.size !== 1 || new Set(shorter.map(s => s.pitch)).size < 2)
        return null
      left = shorter[0]!.start === -1
      // Even identical spans can come from grids with opposite margins.
      if (candidates.some(s => s.digits === base.digits && s.fitted.length + 1 === s.digits.length
        && (s.start === -1) !== left && Math.abs(stampLeft(s) - stampLeft(base)) < base.pitch / 2))
        return null
    }
    else if (base.digits.length !== base.fitted.length + 1)
      return null
    const length = base.digits.length + 1
    const expected = stampLeft(base) - (left ? base.pitch : 0)
    // A retry may itself stop in the margin. Only search again if an
    // independent fit already found the next wheel in the same place.
    const witness = base.resampled && candidates.find(s => !s.crossed && s.score >= 0.9
      && s.digits.length === length && s.fitted === base.digits
      && s.digits.startsWith(base.digits, left ? 1 : 0)
      && Math.abs(stampLeft(s) - expected) < base.pitch / 2
      && Math.abs(stampRight(s) - (expected + length * base.pitch)) < base.pitch / 2
      && s.checks!.every(c => c.first === c.digit && c.margin >= 0.02))
    if (base.resampled && !witness)
      return null
    const fits = completeFits(base, length, expected, resample)
    const best = fits.sort((a, b) => b.score - a.score)[0]
    if (!best || best.score < 0.85 || membershipDigits(best.digits) !== best.digits
      || !best.digits.startsWith(base.digits, left ? 1 : 0)
      || fits.some(s => s.crossed || s.digits !== best.digits)
      || candidates.some(s => s.score >= 0.8 && s.digits.length >= length && s.digits !== best.digits
        && stampLeft(s) < stampRight(base) && stampRight(s) > stampLeft(base)))
      return null
    const clear = fits.filter(s => s.checks!.every(c => c.first === c.digit && c.margin >= 0.02))
    const pitches = new Set(clear.map(s => s.pitch))
    if (witness && witness.digits === best.digits)
      pitches.add(witness.pitch)
    if (pitches.size < 3 || !clear.includes(best))
      return null
    const original = base.resampled?.original ?? base.digits
    return { ...best, adjacent: true, resampled: { original, support: pitches.size } }
  }

  // On older forms the admission date starts below and just to the
  // right of the membership stamp. A tight grid on the stamp can lose
  // to a weak date with an inferred prefix. Require a single upper grid
  // and the same complete number at two wider spacings over that ink.
  function aboveDate(base: Reading, runs: StampRun[], samples: StampRun[][]) {
    const upper = runs.filter(line => line.score >= minimumGridScore
      && line.pitch * 1.25 < base.pitch && line.cells.length >= 6
      && line.y < base.y - 2 * base.pitch && line.y >= base.y - 10 * base.pitch
      && Math.abs(line.x + line.pitch * line.cells.length - stampLeft(base)) < base.pitch)
    if (upper.length !== 1)
      return null
    const narrow = readGrid(upper, true)!
    if (narrow.crossed || narrow.fitted !== narrow.digits)
      return null
    const fits = samples.flatMap(lines => lines.filter(line =>
      line.score >= minimumGridScore && Math.abs(line.y - narrow.y) < narrow.pitch * 0.75)
      .map(line => readGrid([line], true)!))
    if (fits.some(r => r.crossed))
      return null
    const wider = widerStamp(narrow, fits)
    if (!wider)
      return null
    return { ...wider, resampled: { ...wider.resampled, original: base.digits } }
  }

  // The printed "Nr." can take two slots at the expense of the last
  // two wheels. Require the same five or more overlapping digits at
  // their original coordinates and unanimous, complete fits to the right.
  function shiftedStamp(base: Reading, candidates: Reading[]) {
    const fits = candidates.filter(s => s.score >= 0.8)
    // One spacing may leave a close call on a worn endpoint. Require
    // two independent spacings to read every digit with a clear margin.
    const clear = fits.filter(s => s.checks!.every(c => c.margin >= 0.02))
    const best = clear.sort((a, b) => b.score - a.score)[0]
    const support = new Set(fits.map(s => s.pitch)).size
    const offset = 2 * base.pitch
    if (!best || support < 3 || new Set(clear.map(s => s.pitch)).size < 2
      || membershipDigits(best.digits) !== best.digits
      || best.digits.length !== base.digits.length || !best.digits.startsWith(base.digits.slice(2))
      || fits.some(s => s.crossed || s.adjacent || s.digits !== best.digits || s.fitted !== best.digits
        || s.score < 0.85 || s.checks!.some(c => c.first !== c.digit)
        || Math.abs(stampLeft(s) - stampLeft(base) - offset) >= base.pitch / 4
        || Math.abs(stampRight(s) - stampRight(base) - offset) >= base.pitch / 4))
      return null
    return { ...best, resampled: { original: base.digits, support } }
  }

  // A level grid can clip the last wheels on a rising stamp. The
  // higher grids must follow a measurable incline across the fitted
  // cells and recover the same prefix from the lower left neighbor.
  function risingStamp(base: Reading, candidates: Reading[], samples: StampRun[][]) {
    const fits = candidates.filter(s => s.score >= 0.8)
    const support = new Set(fits.map(s => s.pitch)).size
    const best = fits.sort((a, b) => b.score - a.score)[0]
    if (!best || support < 3 || best.score < 0.88 || membershipDigits(best.digits) !== best.digits
      || best.digits.length !== base.digits.length || !best.digits.startsWith(base.digits.slice(0, 3)) || best.digits === base.digits)
      return null
    const lines = samples.flat()
    for (const s of fits) {
      if (s.crossed || s.start !== -1 || s.fitted !== best.digits.slice(1) || s.digits !== best.digits
        || s.score < 0.84 || s.y > base.y - base.pitch / 3
        || Math.abs(stampLeft(s) - stampLeft(base)) >= base.pitch / 2
        || Math.abs(stampRight(s) - stampRight(base)) >= base.pitch / 2
        || s.checks!.some(c => c.first !== c.digit || c.margin < 0.02))
        return null
      const matching = lines.filter(l => l.x === s.x && l.y === s.y && l.pitch === s.pitch)
      if (!matching.every((line) => {
        const { slope, consistent } = inkTrend(line.cells)
        return consistent && slope <= -0.5
      }))
        return null
    }
    return { ...best, resampled: { original: base.digits, support } }
  }

  function disputedFour(base: Reading, groups: Map<string, Reading[]>) {
    for (const { position, narrowFour } of base.checks!) {
      if (!narrowFour)
        continue
      const rival = base.digits.slice(0, position - 1) + '1' + base.digits.slice(position)
      const fits = groups.get(rival)?.filter(s => s.pitch !== base.pitch && s.score >= 0.85
        && !s.crossed && s.fitted === rival && s.checks!.every(c => c.first === c.digit && c.margin >= 0.02))
      if (fits && new Set(fits.map(s => s.pitch)).size >= 2)
        return true
    }
    return false
  }

  function retry(base: Reading, runs: StampRun[], resample: Resample): Reading {
    const invalid = base.digits.startsWith('0') || Number(base.digits) > MAX_MEMBERSHIP_NUMBER
    const short = !invalid && Number(base.digits) * 10 <= MAX_MEMBERSHIP_NUMBER && base.digits.length < 8
    const close = base.checks!.filter(c => c.margin < 0.02)
    const crowded = base.adjacent && close.length > 1
    const split = !invalid && base.score < 0.85 && base.digits.includes('111')
    const faint = close.length > 1 && base.score < 0.85 && base.fitted === base.digits
    const band = base.checks!.find(c => c.aboveBand !== undefined)
    const narrow = !invalid && !base.crossed && !close.length && base.digits === base.fitted
      && base.checks!.some(c => c.narrowFour)
    const weakPrefix = !invalid && !short && !base.crossed && base.adjacent && base.score < 0.85
      && base.digits.length >= 7 && base.fitted === base.digits
      && base.checks!.slice(0, 2).every(c => c.position <= 2 && c.margin < 0.05)
    const worn = !invalid && !short && !base.crossed && base.digits === base.fitted && base.checks!.some(c => c.wornSix)
    if (!worn && !narrow && !weakPrefix && !band && !invalid && !short && !split && close.length !== 1 && !crowded && !faint
      && !uncertainZero(base) && !base.checks!.some(c => c.hollowOne || c.raisedSix || c.lowerSix))
      return base
    const samples = resample()
    const candidates = samples.flatMap((lines) => {
      const sameRow = lines.filter(line => Math.abs(line.y - base.y) < base.pitch * 0.75)
      const other = readGrid(sameRow, true)
      return other ? [other] : []
    })
    if (!invalid && !short && !base.crossed && !base.adjacent && base.score < 0.8
      && base.fitted === base.digits && base.digits.length >= 7 && close.length === 1) {
      const rising = risingStamp(base, candidates, samples)
      if (rising)
        return rising
    }
    if (weakPrefix) {
      const shifted = shiftedStamp(base, candidates)
      if (shifted)
        return shifted
    }
    if (short && !base.crossed && base.score < 0.8 && base.fitted.length === 5
      && base.start === -1 && close.length >= 2 && !candidates.some(r => r.score >= 0.85)) {
      const upper = aboveDate(base, runs, samples)
      if (upper)
        return upper
    }
    if (split) {
      const wider = widerStamp(base, candidates, resample)
      if (wider)
        return wider
    }
    if (short) {
      const longer = longerStamp(base, candidates, (full) => {
        const fits = completeFits(full, full.digits.length, full.x, resample)
        if (fits.some(s => s.crossed))
          return null
        const clear = fits.filter(s => s.checks!.every(c => c.digit === c.first && c.margin >= 0.02))
        const support = new Set(clear.map(s => s.pitch)).size
        const best = clear.sort((a, b) => b.score - a.score)[0]
        if (!best || best.score < 0.85 || support < 3 || clear.some(s => s.digits !== full.digits))
          return null
        return { best, support }
      })
      const selected = longer ?? nestedStamp(base, candidates, resample)
        ?? refitMargin(base, candidates) ?? base
      if (base.crossed || Number(selected.digits) * 10 > MAX_MEMBERSHIP_NUMBER)
        return selected
      const extended = beyondMargin(selected, candidates, resample)
      if (extended || selected !== base)
        return extended ?? selected
      // A weak endpoint can still be a digit. If a second spacing
      // reads the original grid intact, keep the shorter prediction
      // for inspection but require independent confirmation.
      const trimmed = base.fitted.length === base.digits.length + 1 && candidates.some(s =>
        !s.crossed && s.pitch !== base.pitch && s.score >= 0.85 && s.digits === base.fitted && s.fitted === s.digits
        && extensionOffset(base, s) === base.start && s.checks!.every(c => c.first === c.digit && c.margin >= 0.02))
      if (trimmed || unresolvedExtension(base, candidates) || (narrow && disputedFour(base, alignedGrids(base, candidates, true))))
        return { ...base, unstable: true }
      return base
    }
    const groups = alignedGrids(base, candidates, !invalid)
    if (worn) {
      // Only the last wheel may change. Require four distinct spacings
      // and two stronger, clear readings of the entire stamp. A complete
      // competing number leaves the original in need of confirmation.
      const digits = base.digits.slice(0, -1) + '6'
      const fits = groups.get(digits)?.filter(s => !s.crossed && s.fitted === digits && s.pitch !== base.pitch
        && s.checks!.every(c => c.first === c.digit))
      if (fits && new Set(fits.map(s => s.pitch)).size >= 4) {
        const stronger = fits.filter(s => s.score > base.score && s.checks!.every(c => c.margin >= 0.05))
        if (new Set(stronger.map(s => s.pitch)).size < 2
          || [...groups].some(([number, others]) => number !== digits && others.some(s => s.fitted === number)))
          return { ...base, unstable: true }
        const best = stronger.sort((a, b) => b.score - a.score)[0]!
        return { ...best, resampled: { original: base.digits, support: fits.length } }
      }
    }
    if (narrow && disputedFour(base, groups))
      return { ...base, unstable: true }
    if (band && !invalid && !base.crossed && base.digits === base.fitted) {
      const digits = base.digits.slice(0, -1) + band.aboveBand
      const higher = [...groups.values()].flat().filter(s => s.y <= base.y - 2)
      const support = new Set(higher.map(s => s.pitch)).size
      if (support >= 3 && higher.every(s => s.digits === digits && s.fitted === digits && !s.crossed && s.score > base.score
        && s.checks!.every(c => c.first === c.digit && c.margin >= (c.position === digits.length ? 0.05 : 0.01)))) {
        const best = higher.sort((a, b) => b.score - a.score)[0]!
        return { ...best, resampled: { original: base.digits, support } }
      }
    }
    const group = repeatedStamp(groups, !invalid)
    const confirmed = invalid || !group ? null : clearPitches(base, group, groups)
    // A faded stroke can yield three different digits as the grid
    // moves. If a clear alternative repeats and a third fit supports
    // neither reading, require confirmation even if the original repeats.
    // With one close wheel the original can be the only vote for
    // itself. Keep a correction already confirmed at distinct pitches.
    const disputed = close.length === 1 ? !confirmed && groups.size >= 2 : close.length > 1 && groups.size >= 3
    if (disputed && !invalid && !base.crossed && base.fitted === base.digits) {
      for (const change of close) {
        const i = change.position - 1
        const rivals = [...groups.entries()].filter(([digits, fits]) => digits !== base.digits
          && digits.slice(0, i) === base.digits.slice(0, i) && digits.slice(i + 1) === base.digits.slice(i + 1)
          && fits.some(s => !s.crossed && s.fitted === digits))
        if (rivals.length < 2)
          continue
        for (const [, fits] of rivals) {
          const clear = fits.filter(s => !s.crossed && s.fitted === s.digits && s.score > base.score
            && s.checks!.every(c => c.first === c.digit && c.margin >= 0.02))
          if (new Set(clear.map(s => s.pitch)).size >= 2)
            return { ...unresolved(), unstable: true }
        }
      }
    }

    // Ink at an edge can shift multiple wheels. If separate fits repeat
    // an alternative and none confirms the original, flag it for review.
    // Never replace several uncertain digits by voting.
    if (!invalid && crowded)
      return !groups.has(base.digits) && [...groups.values()].some(g => g.length >= 2) ? { ...base, unstable: true } : base
    // Preserve a repeatable disagreement for a focused reading. Count
    // distinct fits over the same ink and change only the tied wheel.
    function unresolved(): Reading {
      if (invalid || base.crossed || close.length !== 1 || membershipDigits(base.digits) !== base.digits)
        return base
      const { position, first, second, digit } = close[0]!
      const rival = digit === first ? second : first
      const digits = base.digits.slice(0, position - 1) + rival + base.digits.slice(position)
      const fits = groups.get(digits)
      if (!fits || fits.length < Math.max(2, groups.get(base.digits)?.length ?? 0) || fits.some(s => s.crossed))
        return base
      const alternative = { position, digits, support: fits.length }
      // After a close call, every stronger grid can favor the runner-up
      // yet disagree on its neighbor. A check of one wheel cannot settle
      // both. Keep the original and require evidence for the whole stamp.
      const stronger = (s: Reading) => !s.crossed && s.digits === s.fitted && s.score > base.score
      if (!groups.has(base.digits) && new Set(fits.filter(stronger).map(s => s.pitch)).size >= 2) {
        for (const i of [position - 2, position]) {
          if (i < 0 || i >= digits.length)
            continue
          const variants = [...groups.entries()].filter(([number, readings]) =>
            number.slice(0, i) === digits.slice(0, i) && number.slice(i + 1) === digits.slice(i + 1)
            && readings.some(stronger))
          if (variants.length >= 3)
            return { ...base, alternative, unstable: true }
        }
      }
      return { ...base, alternative }
    }
    if (!group)
      return unresolved()
    const best = confirmed ?? group[0]!
    if (!invalid && !confirmed) {
      // With weaker support, only resolve a single near tie between
      // the two original guesses.
      if (close.length !== 1)
        return base
      const change = close[0]!
      const alternative = base.digits.slice(0, change.position - 1) + change.second + base.digits.slice(change.position)
      if (change.first !== change.digit || best.digits !== alternative)
        return unresolved()
      const stronger = group.filter(s => s.score > base.score && s.checks?.some(c =>
        c.position === change.position && c.first === change.second && c.margin >= 0.02))
      if (stronger.length < 2) {
        // The open center alone can also be a worn six or nine.
        // Require three different pitches to favor zero directly,
        // before any stroke correction, and a better overall fit.
        if (!change.brokenZero || base.crossed || best.score <= base.score || group.some(s => s.crossed))
          return unresolved()
        const zeros = group.filter(s => s.score >= 0.9 && s.fitted === s.digits
          && s.checks!.some(c => c.position === change.position && c.first === 0))
        if (!zeros.includes(best) || new Set(zeros.map(s => s.pitch)).size < 3)
          return unresolved()
      }
    }
    return { ...best, resampled: { original: base.digits, support: group.length } }
  }

  function read(runs: StampRun[], details = false, resample?: Resample): Reading | null {
    const base = readGrid(runs, details || !!resample)
    const result = base && resample && !base.crossedDigit ? retry(base, runs, resample) : base
    if (result && !details)
      delete result.checks
    return result
  }
  return { used, read }
}
