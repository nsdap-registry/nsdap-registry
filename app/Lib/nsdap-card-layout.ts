import type { PngDimensions } from './nsdap-htr-preprocess'
import type { OcrWord } from './nsdap-ocr'
import { HISTORICAL_GERMAN_GIVEN_NAMES } from './nsdap-german-names'
import { MAX_MEMBERSHIP_NUMBER, normalizeGermanDate } from './nsdap-normalize'
import { isPrintedOccupation } from './nsdap-occupations'
import { hasReferenceSlipHints } from './nsdap-reference-slips'

export const nameHeading = /^[^\wÄÖÜäöüß]{0,2}(?:(?:zu)?m?[nm][ao]{1,2}m[ec][rsz]?(?:[.:;,/_-]|$)|m?[nm][ao]m[ec][rsz][A-ZÄÖÜ]|z[uvwa]n?a?m)/i

export interface FieldRegion {
  label: OcrWord
  residenceEntry?: OcrWord
  position?: 1 | 2
  bounds?: { x: number, y: number, w: number, h: number }
  fieldOcr?: string
}

type Band = 'upper' | 'center' | 'lower'

// The border around the same form varies with the microfilm camera.
// Tall scans can be as narrow as 0.624 of the frame height.
export function isCardFrame(width: number, height: number): boolean {
  const ratio = width / height
  return ratio >= 0.62 && ratio <= 0.93
}

/** Keep the complete page for inspection, including unplaced words and
 * reference slips. Only attach a reading to a physically located field. */
export function frameOcrEvidence(words: OcrWord[], size: PngDimensions, options: { readNumbers?: boolean } = {}) {
  const slip = hasReferenceSlipHints(words.map(w => w.text).join(' '))
  const regions = slip ? [] : locateNameRegions(words, size, nameHeading)
  const names = regions.flatMap(({ position, bounds, fieldOcr }) => {
    if (!position || !bounds)
      return []
    // Some forms run off the film. A field reaching the boundary can
    // still contain a complete name if the final word ends well inside.
    const atFilmEdge = bounds.x > size.width * 0.65 && bounds.x + bounds.w === size.width
      && words.some(w => w.top >= bounds.y && w.top < bounds.y + bounds.h * 0.6
        && w.left + w.width >= size.width * 0.985 && /[\p{L}\d]/u.test(w.text))
    return [{ position, bounds, text: fieldOcr || null, ...(atFilmEdge ? { atFilmEdge } : {}) }]
  })
  const numbers = slip ? [] : locateNumberRegions(words, size, names, options.readNumbers, regions[0]?.residenceEntry)
  const occupations = locateOccupations(words, size, regions)
  const warningCards = regions.flatMap(({ label, position }) => {
    // Other cards can mention a Warnungskarte in their remarks. Require
    // the block heading over the number column on this particular card.
    if (!position || label.left < size.width * 0.35)
      return []
    const title = words.find(w => /^WARNUNGSK?ARTE$/.test(w.text)
      && w.left >= size.width * 0.1 && w.left < size.width * 0.35
      && label.top - w.top >= size.height * 0.01 && label.top - w.top <= size.height * 0.04)
    return title ? [{
      position, text: title.text, confidence: title.conf,
      bounds: { x: title.left, y: title.top, w: title.width, h: title.height },
    }] : []
  })
  return { size, words, possible_reference: slip, warning_cards: warningCards, names, numbers, occupations }
}

// On typed forms the occupation sits one row below Name. Some forms
// have it on the left, others under the given name. Keep the word box
// and literal text so a reader can verify it on the complete scan.
function locateOccupations(words: OcrWord[], { width, height }: PngDimensions, regions: FieldRegion[]) {
  return regions.flatMap(({ label, position, bounds }) => {
    if (!position || !bounds || bounds.x >= width * 0.3 || !nameHeading.test(label.text)
      || regions.filter(r => r.position === position).length !== 1)
      return []
    const row = words.filter((w) => {
      const dx = (w.left - label.left) / width
      const dy = (w.top - label.top) / height
      return dy >= 0.011 && dy <= 0.029 && dx >= -0.025 && dx < 0.3
    })
    const candidates = row.filter(w => isPrintedOccupation(w.text))
    const word = candidates[0]
    if (!word || candidates.length !== 1 || word.conf < 90 || word.width <= 0 || word.height <= 0
      || word.left + word.width > label.left + width * 0.3)
      return []
    // Never extract a surname after Geborene or part of a longer job.
    // Printed labels to the right delimit the end of the occupation.
    if (row.some(w => w !== word && /\p{L}/u.test(w.text)
      && !(w.left >= word.left + word.width && /^(?:beruf|geborene|verehlichte|ortsgr|wohnung)[.:]*$/i.test(w.text))))
      return []
    return [{
      position, text: word.text, confidence: word.conf,
      bounds: { x: word.left, y: word.top, w: word.width, h: word.height },
    }]
  }).sort((a, b) => a.position - b.position)
}

interface NumberRegion {
  requiresCheck?: true
  portraitEntry?: OcrWord
  includesNr?: true
  joinedLabel?: string
  readmissionHeading?: string
  groupedWord?: string
  punctuatedWord?: string
  focusedDigits?: string
  position: 1 | 2
  digits: string
  confidence: number
  bounds: { x: number, y: number, w: number, h: number }
}

function reverseNameHeading(first: OcrWord, and: OcrWord, last: OcrWord, width: number) {
  return /^zu[.-]?$/i.test(first.text) && /^und$/i.test(and.text) && /^vo(?:rn|m)ame[-.:,_]*$/i.test(last.text)
    && first.left < and.left && and.left < last.left && last.left - first.left < width * 0.08
}

function serialNameHeading(first: OcrWord, next: OcrWord, third: OcrWord | undefined, width: number) {
  // A short hyphen can join the first two words on a sloping line.
  const joined = /^vor[.-]?und$/i.test(first.text)
  const last = joined ? next : third
  if (!last || last.left < width * 0.34 || last.left > width * 0.51)
    return false
  if (joined) {
    if (first.left + first.width > last.left || last.left - first.left >= width * 0.08)
      return false
  }
  else if (reverseNameHeading(first, next, last, width)) {
    return true
  }
  else if (!/^vor[.-]?$/i.test(first.text) || !/^und$/i.test(next.text)) {
    return false
  }
  return /^zuname[-.:,_]*$/i.test(last.text)
}

// Early forms carry the number in the name heading. The heading can sit
// above the usual lower stamp band. Require the full row on both sides
// of the number before assigning it to the name's physical position.
function headingNumbers(words: OcrWord[], { width, height }: PngDimensions): NumberRegion[] {
  const found: NumberRegion[] = []
  for (const label of words) {
    const slot = band(label.top / height)
    if (!slot || label.left < width * 0.1 || label.left > width * 0.26 || !/^m[iü]tglieds[.-]?$/i.test(label.text))
      continue
    const [nr, number, first, next, third] = words.filter(w => w.top === label.top && w.height === label.height
      && w.left > label.left).sort((a, b) => a.left - b.left)
    if (!nr || !number || !first || !next || !/^nr[.:]*$/i.test(nr.text)
      || !serialNameHeading(first, next, third, width))
      continue
    // Faint end digits in these headers can vanish into the rule.
    // Require a high-confidence reading spanning the number box.
    const digits = number.text.replace(/\.$/, '')
    const gap = first.left - nr.left - nr.width
    const left = number.left - nr.left - nr.width
    const right = first.left - number.left - number.width
    // A centered six-wheel stamp leaves about two blank cells at each
    // end. Losing one digit would shift the margins by a full cell.
    const pitch = number.width / 6
    const centered = digits.length === 6 && number.conf >= 95 && number.width >= gap * 0.55
      && pitch >= width * 0.01 && pitch <= width * 0.013 && Math.abs(left - right) <= pitch / 2
      && label.conf >= 90 && nr.conf >= 80 && first.conf >= 90 && next.conf >= 90
      && third && third.conf >= 90 && /^und$/i.test(next.text)
    if ((!centered && (number.conf < 97 || number.width < gap * 0.6)) || left < 0 || right < 0
      || !/^[1-9]\d{4,7}$/.test(digits)
      || Number(digits) > MAX_MEMBERSHIP_NUMBER || /^(\d)\1+$/.test(digits))
      continue
    found.push({
      position: slot === 'lower' ? 2 : 1, digits, confidence: number.conf,
      bounds: { x: number.left, y: number.top, w: number.width, h: number.height },
    })
  }
  return found
}

/** Keep only complete, plausibly grouped digits. Never map letters to digits. */
export function membershipDigits(text: string): string | null {
  // OCR can split a thousands dot into a separate word. Join it only
  // between digits, then validate every group as usual.
  const grouped = text.trim().replace(/\.$/, '').replace(/(\d) ?\. ?(?=\d)/g, '$1.')
  if (!/^[1-9](?:\d{4,7}|\d{0,2}(?:[. ]\d{3}){1,2})$/.test(grouped))
    return null
  const digits = grouped.replace(/[. ]/g, '')
  // A dotted rule can appear as a single repeated character.
  return digits.length < 5 || Number(digits) > MAX_MEMBERSHIP_NUMBER || /^(\d)\1+$/.test(digits) ? null : digits
}

function hasApplicationRow(words: OcrWord[], word: OcrWord, end: OcrWord, width: number, height: number) {
  return words.some((w) => {
    if (!/^aufnahme$/i.test(w.text) || w.conf < 80 || Math.abs(w.left - word.left) > width * 0.015
      || w.top - word.top < height * 0.012 || w.top - word.top > height * 0.026)
      return false
    const [verb, on] = words.filter(v => v.top === w.top && v.left > w.left && v.left < end.left).sort((a, b) => a.left - b.left)
    return verb && on && /^beantragt$/i.test(verb.text) && /^am[.:]*$/i.test(on.text)
  })
}

// Page OCR can join Mitgl.-Nr., its colon and the entire number. Locate
// the word without trusting an impossible eighth digit at the join.
// These are search windows only. Both close-ups must read the label
// with punctuation and all seven digits before a field can be returned.
export function joinedNumberChecks({ possible_reference, words, size, numbers, names }: ReturnType<typeof frameOcrEvidence>) {
  const { width, height } = size
  if (possible_reference || !isCardFrame(width, height))
    return []
  const checks: NumberRegion[] = []
  for (const { position, bounds } of names) {
    if (bounds.x >= width * 0.3 || names.filter(n => n.position === position).length !== 1
      || numbers.some(n => n.position === position))
      continue
    for (const word of words) {
      const token = word.text.match(/^mitgl[.-]*nr([2-9]\d{7})$/i)?.[1]
      const dy = (word.top - bounds.y) / height
      if (!token || word.conf < 80 || dy < 0.055 || dy > 0.08 || Math.abs(word.left - bounds.x) > width * 0.02
        || word.width < width * 0.095 || word.width > width * 0.14 || word.height <= 0 || word.height > height * 0.03)
        continue
      const digits = membershipDigits(token.slice(1))
      if (!digits)
        continue
      const end = words.filter(w => w.top === word.top && w.height === word.height && w.left >= word.left + word.width)
        .sort((a, b) => a.left - b.left)[0]
      if (!end || end.left < width * 0.26 || end.left > width * 0.45 || end.conf < 70 || !/^\p{P}?auf/iu.test(end.text))
        continue
      if (words.some(w => w !== word && /[\d?]/.test(w.text) && w.left < end.left && w.left + w.width > word.left
        && Math.abs(w.top + w.height / 2 - word.top - word.height / 2) < word.height * 0.4))
        continue
      if (hasApplicationRow(words, word, end, width, height)) {
        checks.push({
          position, digits, confidence: word.conf, requiresCheck: true, joinedLabel: word.text,
          bounds: { x: word.left, y: word.top, w: word.width, h: word.height },
        })
      }
    }
  }
  return checks.filter(c => checks.filter(other => c.position === other.position).length === 1)
}

// On centered cards the number label and name can both be damaged.
// Use the application, readmission and exit rows to locate a review
// window. Agreement on its digits cannot establish the missing label.
export function readmissionNumberChecks({ possible_reference, words, size, numbers, names }: ReturnType<typeof frameOcrEvidence>) {
  const { width, height } = size
  if (possible_reference || !isCardFrame(width, height) || numbers.length || names.some(n => n.position === 2))
    return []
  const headings = words.filter(w => /^[wm]?iederau[fſ]n\p{P}*$/iu.test(w.text) && w.conf >= 85)
  const heading = headings[0]
  if (!heading || headings.length !== 1 || heading.left < width * 0.08 || heading.left > width * 0.24)
    return []
  const line = (anchor: OcrWord) => words.filter(w => w.top === anchor.top && w.height === anchor.height
    && w.left >= heading.left - width * 0.015 && w.left < width * 0.5).sort((a, b) => a.left - b.left)
  const [first, verb, on] = line(heading)
  if (first !== heading || !verb || verb.conf < 85 || verb.left < heading.left + heading.width)
    return []
  const aligned = words.filter(w => Math.abs(w.left - heading.left) <= width * 0.015)
  // A fused prompt loses the horizontal anchor at "am". Require
  // the full application prompt above it with matching word edges.
  const joined = /^beantragtam\p{P}*$/iu.test(verb.text)
  if (joined) {
    if (verb.left + verb.width - heading.left > width * 0.15)
      return []
  }
  else if (!on || on.conf < 70 || !/^beantragt$/i.test(verb.text) || !/^am\p{P}*$/iu.test(on.text)
    || on.left < verb.left + verb.width || on.left - heading.left > width * 0.13) {
    return []
  }
  if (!aligned.some(w => w.top - heading.top >= height * 0.01 && w.top - heading.top <= height * 0.025
    && w.conf >= 80 && /^\p{L}ustritt\p{P}*$/iu.test(w.text)))
    return []
  const checks: NumberRegion[] = []
  for (const value of words) {
    const dy = (heading.top - value.top) / height
    if (dy < 0.035 || dy > 0.055 || value.top < height * 0.3 || value.top > height * 0.45
      || value.conf < 90 || !/^[1-9]\d{6}$/.test(value.text) || !membershipDigits(value.text)
      || value.width < width * 0.07 || value.width > width * 0.12 || value.height <= 0 || value.height > height * 0.035)
      continue
    const [stub, number, admission] = line(value)
    if (!stub || number !== value || !admission || Math.abs(stub.left - heading.left) > width * 0.015
      || stub.left + stub.width > value.left || value.left - stub.left < width * 0.03
      || (joined
        ? !/^mitgl\p{L}{0,5}\p{P}*$/iu.test(stub.text) || value.left - stub.left > width * 0.12
        : !/^\p{L}{1,2}\p{P}*$/u.test(stub.text) || value.left - stub.left > width * 0.085)
      || admission.left < value.left + value.width || admission.left - value.left - value.width > width * 0.05)
      continue
    // A date stamped over Aufn. can obscure the label. Require a clear
    // Nr. and the entire aligned application prompt before re-reading.
    const obscured = !/^\p{P}?au\p{L}/iu.test(admission.text)
    if (obscured && (joined || stub.conf < 85 || !/^nr[.:-]*$/i.test(stub.text)
      || !/^a\p{L}{2,6}\d/iu.test(admission.text)))
      continue
    if (!aligned.some((w) => {
      if (w.top - value.top < height * 0.012 || heading.top - w.top < height * 0.01)
        return false
      if (!joined && !obscured)
        return on && /^au\p{L}{3,8}$/iu.test(w.text)
          && line(w).some(t => /^a[mn]\p{P}*$/iu.test(t.text) && Math.abs(t.left - on.left) < width * 0.015)
      const [label, action, at] = line(w)
      const end = joined ? verb : on
      return end && label === w && action && at && w.conf >= 85 && action.conf >= 85 && at.conf >= 70
        && /^aufnahme$/i.test(w.text) && /^beantragt$/i.test(action.text) && /^am\p{P}*$/iu.test(at.text)
        && action.left >= w.left + w.width && at.left >= action.left + action.width
        && Math.abs(action.left - verb.left) < width * 0.015
        && Math.abs(at.left + at.width - end.left - end.width) < width * 0.015
    }))
      continue
    if (words.some(w => w !== value && /[\d?]/.test(w.text) && w.left < admission.left
      && w.left + w.width > stub.left && Math.abs(w.top + w.height / 2 - value.top - value.height / 2) < value.height * 0.4))
      continue
    checks.push({
      position: 1, digits: value.text, confidence: value.conf, requiresCheck: true, readmissionHeading: heading.text,
      bounds: { x: value.left, y: value.top, w: value.width, h: value.height },
    })
  }
  return checks.length === 1 ? checks : []
}

// On narrow typewritten forms the damaged Nr. is directly under Name.
// Require a separate two-letter stub, a single compact value and the
// admission heading. A birth date can also look like seven digits.
function compactNumberRow(row: OcrWord[], label: OcrWord, nameX: number, width: number) {
  const [stub, value] = row
  return row.length === 2 && stub && value && /^at?ufn/i.test(label.text)
    && /^[a-z]{2}[.:-]*$/i.test(stub.text) && Math.abs(stub.left - nameX) <= width * 0.02
    && stub.left + stub.width <= value.left && value.left - stub.left >= width * 0.03
    && value.conf >= 97 && /^\d{7}$/.test(value.text)
    && value.width >= width * 0.045 && value.width <= width * 0.065
}

// A rule through a thousands dot can make a plus sign. Keep the
// literal token and all seven page digits for comparison only. Never
// interpret an expression or repair a digit from its neighbors.
function damagedGroupedNumber(words: OcrWord[], value: OcrWord, nameX: number, width: number, height: number) {
  if (value.conf < 75 || value.height > height * 0.03 || value.width < width * 0.06
    || !/^[1-9](?:\+\d{3}\.|\.\d{3}\+)\d{3}$/.test(value.text))
    return null
  const row = words.filter(w => w.top === value.top && w.height === value.height && w.left > width * 0.08)
    .sort((a, b) => a.left - b.left)
  const [stub, number, end] = row
  if (!stub || number !== value || !end || stub.conf < 80 || end.conf < 80
    || !/^mitgl[. -]*nr[.:]*$/i.test(stub.text) || !/^aufn(?:ahme)?[.:]*$/i.test(end.text)
    || Math.abs(stub.left - nameX) > width * 0.02 || stub.left + stub.width > value.left
    || end.left < width * 0.26 || end.left > width * 0.45 || end.left < value.left + value.width)
    return null
  if (words.some(w => w !== value && w.left < end.left && w.left + w.width > stub.left + stub.width
    && Math.abs(w.top + w.height / 2 - value.top - value.height / 2) < value.height * 0.4))
    return null
  return membershipDigits(value.text.replace(/[+.]/g, ''))
}

// A trailing comma may be noise or part of another character.
// Preserve the literal token and ask for independent close-ups only
// when the application line below locates this field.
function punctuatedNumber(words: OcrWord[], value: OcrWord, nameX: number, width: number, height: number) {
  const digits = membershipDigits(value.text.slice(0, -1))
  const [stub, field, end] = words.filter(w => w.left > width * 0.08
    && Math.abs(w.top + w.height / 2 - value.top - value.height / 2) < value.height * 0.4)
    .sort((a, b) => a.left - b.left)
  if (!digits || field !== value || !stub || !end || !/^(?:nr[.:]*|[^\p{L}\d?]{1,3})$/iu.test(stub.text)
    || Math.abs(stub.left - nameX) > width * 0.02 || stub.left + stub.width > value.left
    || !/^(?:aufn(?:ahme)?|[a-z]{2,3})[.:-]*$/i.test(end.text) || /^(?:geb|ort|dat)/i.test(end.text)
    || end.left < value.left + value.width || end.left < width * 0.26 || end.left > width * 0.45)
    return null
  const application = words.some(w => /^au[fſ][nr]ahme[.:]*$/iu.test(w.text) && Math.abs(w.left - stub.left) < width * 0.015
    && w.top - value.top >= height * 0.012 && w.top - value.top <= height * 0.026
    && words.some(d => d.top === w.top && d.left > value.left && d.left < end.left && /^\d{1,2}[.,:/]\d{3,6}$/.test(d.text)))
  return application ? digits : null
}

// A stamped number can span more than a typed field. When both labels
// are damaged, require the birth and application headings in this column.
function bracketedStamp(words: OcrWord[], aligned: OcrWord[], stub: OcrWord, value: OcrWord, end: OcrWord, height: number) {
  if (value.conf < 90 || !/^[1-9]\d{6}$/.test(value.text) || value.height > height * 0.035
    || !/^[a-z]r[.:-]*$/i.test(stub.text) || !/^\p{P}?au[fſ]?[.:-]*$/iu.test(end.text))
    return false
  const line = (anchor: OcrWord) => words.filter(w => w.top === anchor.top && w.height === anchor.height && w.left >= anchor.left && w.left < end.left)
    .sort((a, b) => a.left - b.left)
  const birth = aligned.some((w) => {
    if (w.conf < 80 || !/^geb[.:-]*$/i.test(w.text) || value.top - w.top < height * 0.005 || value.top - w.top > height * 0.025)
      return false
    const [first, date] = line(w)
    return first === w && date && date.conf >= 80 && date.left >= w.left + w.width && date.left < value.left && /^datum[.:-]*$/i.test(date.text)
  })
  return birth && aligned.some((w) => {
    if (w.top - value.top < height * 0.012 || w.top - value.top > height * 0.03 || !/^\p{L}{6,10}$/u.test(w.text))
      return false
    const [first, verb, on] = line(w)
    return first === w && verb && on && verb.left >= w.left + w.width && on.left >= verb.left + verb.width
      && /^beantragt$/i.test(verb.text) && /^a[mn][.:-]*$/i.test(on.text)
  })
}

// On short forms Nr. and Aufn. can be almost illegible. Use
// the adjacent printed rows to locate a box for two further readings.
// A partial group must never be checked in isolation.
function typedNumberChecks(words: OcrWord[], { width, height }: PngDimensions, names: Pick<NumberRegion, 'position' | 'bounds'>[]) {
  const found: NumberRegion[] = []
  for (const { position, bounds } of names) {
    if (bounds.x >= width * 0.3 || names.filter(n => n.position === position).length !== 1)
      continue
    for (const value of words) {
      const dy = (value.top - bounds.y) / height
      if (dy < 0.06 || dy > 0.08 || value.width < width * 0.045 || value.width > width * 0.11
        || value.left < width * 0.16 || value.left > width * 0.34 || value.height <= 0)
        continue
      const oversized = value.width > width * 0.09
      if (oversized && !/^[1-9]\d{6}$/.test(value.text))
        continue
      const candidate = damagedGroupedNumber(words, value, bounds.x, width, height)
      if (candidate) {
        found.push({
          position, digits: candidate, confidence: value.conf, requiresCheck: true, groupedWord: value.text,
          bounds: { x: value.left, y: value.top, w: value.width, h: value.height },
        })
        continue
      }
      if (value.conf < 80)
        continue
      if (/^[1-9]\d{6},$/.test(value.text)) {
        const digits = punctuatedNumber(words, value, bounds.x, width, height)
        if (digits) {
          found.push({
            position, digits, confidence: value.conf, requiresCheck: true, punctuatedWord: value.text,
            bounds: { x: value.left, y: value.top, w: value.width, h: value.height },
          })
        }
        continue
      }
      const grouped = /^\d\.\d{3}\.\d{3}$/.test(value.text)
      const digits = membershipDigits(value.text)
      if (!digits || (!grouped && !/^\d{7}$/.test(value.text)))
        continue
      const row = words.filter(w => w.top === value.top && w.height === value.height && w.left > width * 0.08)
        .sort((a, b) => a.left - b.left)
      const [stub, number, end] = row
      const stubPattern = grouped ? /^\p{L}{2}[.:*-]*$/u : /^(?:[a-z]{1,3}|mitg[a-z.-]*|[a-z]+nr)[.:*-]*$/i
      if (!stub || number !== value || !end || Math.abs(stub.left - bounds.x) > width * 0.02
        || /^(?:geb|dat)/i.test(stub.text) || !stubPattern.test(stub.text)
        || stub.left + stub.width > value.left || value.left - stub.left < width * 0.03
        || end.left < width * 0.26 || end.left > width * 0.45 || end.left < value.left + value.width
        || /^(?:geb|ort|beruf)/i.test(end.text))
        continue
      const aligned = words.filter(w => Math.abs(w.left - stub.left) <= width * 0.015)
      const stamp = value.width > width * 0.065 && bracketedStamp(words, aligned, stub, value, end, height)
      if (!stamp && (oversized || !/^(?:[a-z]{2,10}[.:;,*>-]*|[,.:])$/i.test(end.text)))
        continue
      const birthLabels = aligned.filter(w => /^geb\W+datum/i.test(w.text)
        && value.top - w.top >= height * 0.005 && value.top - w.top <= height * 0.025)
      const birth = birthLabels.some(w => words.some(other => other.top === w.top && other.left > value.left && /^geb\W+ort/i.test(other.text)))
      // The strokes of Aufn. can merge into a single m. Require an
      // independent Nr. or Aufnahme beantragt on the next line.
      const merged = /^a?um[.:-]*$/i.test(end.text) && end.conf >= 70 && value.width >= width * 0.075
      const application = aligned.some((w) => {
        if (!/^aufnahme$/i.test(w.text) || w.top - value.top < height * 0.012 || w.top - value.top > height * 0.026)
          return false
        const [verb, on] = words.filter(other => other.top === w.top && other.left > w.left).sort((a, b) => a.left - b.left)
        return verb && verb.left < end.left && /^beantragt$/i.test(verb.text)
          && (merged || (on && /^am[.:]*$/i.test(on.text) && on.left < end.left))
      })
      const compact = value.width <= width * 0.065 && (birth || application || /^aufn/i.test(end.text))
      const wide = value.conf >= 97 && (application || (merged && /^nr[.:-]*$/i.test(stub.text)))
      // The dots widen the field. Require both surrounding headings
      // even if the undotted digits would fit a compact row.
      const headings = /^aufn[.:-]*$/i.test(end.text) && end.conf >= 80 && birthLabels.some(w => w.conf >= 80)
      if (grouped ? !headings : !compact && !wide && !stamp)
        continue
      if (words.some(w => w !== value && w !== stub && w !== end && /[\d?]/.test(w.text)
        && w.left < end.left && w.left + w.width > stub.left + stub.width
        && Math.abs(w.top + w.height / 2 - value.top - value.height / 2) < value.height * 0.4))
        continue
      found.push({
        position, digits, confidence: value.conf, requiresCheck: true,
        bounds: { x: value.left, y: value.top, w: value.width, h: value.height },
      })
    }
  }
  return found
}

// Typewriters often leave a space between thousands. Read the complete
// field to the left of Aufn. on one OCR line, keeping it independent of
// the fixed-pitch stamp classifier and any previously recorded number.
function locateNumberRegions(words: OcrWord[], { width, height }: PngDimensions, names: Pick<NumberRegion, 'position' | 'bounds'>[], focused = false, residenceEntry?: OcrWord) {
  if (!isCardFrame(width, height))
    return []
  const numberLabel = /^(?:mitgl[. -]*)?[.-]*nr\W*/i
  const found = headingNumbers(words, { width, height })
  for (const label of words) {
    const brokenAdmission = /^atufn/i.test(label.text)
    const damaged = !brokenAdmission && !/^(?:aufn|aufsahme|mufn\W|afn\W)/i.test(label.text)
    if ((damaged && (!focused || label.conf < 70 || !/^\p{P}?auf\p{L}{1,5}[.:]*$/iu.test(label.text)))
      || label.left < width * 0.26 || label.left > width * 0.45)
      continue
    const y = label.top / height
    if (y < 0.12 || y > 0.68)
      continue
    const position = y < 0.51 ? 1 : 2
    const row = words.filter(w => w.top === label.top && w.height === label.height
      && w.left < label.left && w.left > width * 0.08).sort((a, b) => a.left - b.left)
    const nr = row.findLastIndex(w => numberLabel.test(w.text))
    // A damaged Nr. needs a separately located name on the typed form.
    if (nr < 0 || brokenAdmission) {
      const name = names.find(n => n.position === position && n.bounds.x < width * 0.3
        && y - n.bounds.y / height >= 0.055 && y - n.bounds.y / height <= 0.09)
      if (!name || ((label.conf < 80 || brokenAdmission) && !compactNumberRow(row, label, name.bounds.x, width)))
        continue
    }

    // Keep the actual word box when the label and digits share one token.
    const start = nr < 0 ? row.findIndex(w => /\d/.test(w.text)) : nr
    if (start < 0)
      continue
    const field = row.slice(start)
      .map((w, i) => i === 0 && nr >= 0 ? { ...w, text: w.text.replace(numberLabel, '') } : w)
      .filter(w => !/^[.:]*$/.test(w.text))
    const first = field[0]
    const last = field.at(-1)
    if (!first || !last || first.left < width * 0.16 || first.left > width * 0.34
      || last.left + last.width > label.left || field.some((w, i) => w.conf < 90 || w.width <= 0
        || (i > 0 && field[i - 1]!.left + field[i - 1]!.width > w.left)))
      continue
    const text = field.map(w => w.text).join(' ')
    // For a damaged admission heading, require the complete printed label,
    // three spaced groups and the aligned application row on the same card.
    if (damaged) {
      const stub = row[0]
      const span = last.left + last.width - first.left
      const card = names.filter(n => n.position === position)
      const name = card[0]?.bounds
      if (nr !== 0 || row.length !== 4 || !stub || stub.conf < 90 || !/^mitgl[. -]*nr[.:-]*$/i.test(stub.text)
        || stub.left + stub.width > first.left || !/^[1-9] \d{3} \d{3}$/.test(text) || field.length !== 3
        || span < width * 0.05 || span > width * 0.09 || first.height <= 0 || first.height > height * 0.03
        || field.some((w, i) => i > 0 && w.left - field[i - 1]!.left - field[i - 1]!.width > width * 0.02)
        || card.length !== 1 || !name || name.x >= width * 0.3 || Math.abs(name.x - stub.left) > width * 0.02
        || y - name.y / height < 0.055 || y - name.y / height > 0.08 || !hasApplicationRow(words, stub, label, width, height))
        continue
    }
    let digits = membershipDigits(text)
    // Between separate printed labels OCR may merge two adjacent groups
    // of 1 234 567 or read the dotted baseline as a dash in one gap.
    if (!digits && nr >= 0 && row[nr]!.left + row[nr]!.width <= first.left) {
      if ((field.length === 1 || last.left - first.left - first.width <= first.height)
        && /^(?:\d{4}[. ]\d{3}|\d[. ]\d{6})$/.test(text))
        digits = membershipDigits(text.replace(/[. ]/, ''))
      else if (/^\d(?:\.\d{3}-|-\d{3}\.)\d{3}$/.test(text))
        digits = membershipDigits(text.replace('-', '.'))
    }
    if (!digits)
      continue
    found.push({
      position, digits, confidence: Math.min(...field.map(w => w.conf)),
      ...(damaged ? { requiresCheck: true as const } : {}),
      bounds: { x: first.left, y: first.top, w: last.left + last.width - first.left, h: first.height },
    })
  }
  if (focused) {
    const missing = names.filter(n => !found.some(r => r.position === n.position))
    found.push(...typedNumberChecks(words, { width, height }, missing))
    if (!found.length) {
      const number = residenceEntry
        ? residenceNumber(words, residenceEntry, width)
        : !names.some(n => n.position === 2) && portraitNumber(words, { width, height })
      if (number)
        found.push(number)
    }
  }
  return found.filter(r => !found.some(other => other !== r && other.position === r.position))
    .sort((a, b) => a.position - b.position)
}

// Use these Fraktur variants only as a pair. Geboren on its own can
// introduce a birth date on a different form.
const birthHeading = /^\P{L}*(?:[gs][ec]b[oe]rene|geberne)\P{L}*$/iu
const marriedHeading = /^\P{L}*[vydb]e[rg]eh(?:e)?lichte\P{L}*$/iu
const joinedHeadingValue = /[:;][\p{L}\p{N}]/u

/** On typed cards the two small surname labels are a single row apart.
 * Split their overlapping OCR line boxes instead of applying the generous
 * padding used for free-standing handwriting. */
export function pairedSurnameBounds(field: string, label: OcrWord, words: OcrWord[], widthFactor: number): FieldRegion['bounds'] {
  if (field !== 'geborene' && field !== 'verehelichte')
    return
  const first = field === 'geborene'
  // If OCR joins a value to its heading, the full box includes the
  // value we want to keep. Use the adjacent printed label for scale.
  const joined = joinedHeadingValue.test(label.text)
  const neighbor = first ? marriedHeading : birthHeading
  const adjacent = words.filter((word) => {
    if (!neighbor.test(word.text) && (first || !/^geboren\P{L}*$/iu.test(word.text)))
      return false
    if (joinedHeadingValue.test(word.text))
      return false
    const unit = Math.min(label.width, word.width)
    const step = (word.top - label.top) * (first ? 1 : -1)
    return unit > 0 && Math.abs(word.left - label.left) < unit / 4
      && (joined ? word.width <= label.width : Math.max(label.width, word.width) < unit * 1.5)
      && step >= unit * 0.18 && step <= unit * 0.6
      && Math.min(word.height, label.height) >= unit * 0.12
      && Math.max(word.height, label.height) <= unit * 0.65
  })
  const other = adjacent[0]
  if (!other || adjacent.length !== 1)
    return
  const [upper, lower] = first ? [label, other] : [other, label]
  const boundary = Math.round((upper.top + upper.height + lower.top) / 2)
  if (boundary >= lower.top + lower.height / 2 || boundary <= upper.top + upper.height / 2)
    return
  const y = first ? upper.top : boundary
  const width = joined ? other.width : label.width
  const x = Math.round(label.left + width * 0.93)
  return {
    x,
    y,
    w: Math.round(label.left + Math.max(width * (1 + widthFactor), label.width)) - x,
    h: (first ? boundary : lower.top + lower.height) - y,
  }
}

const entryHeading = { text: /^eingetr/i, damaged: /^fingetreten\P{L}*$/iu }

// Positions of printed headings relative to the name line, expressed
// in frame widths and heights. The earlier form has names on the right.
const headings = [
  { text: /^(?:[am]u|mhu)[fs]t[er]i/i, damaged: /^\p{L}{1,2}ustritt\P{L}*$/iu, dy: 0.103, wide: false },
  { text: /^gel[öo]sch/i, damaged: /^[gb]el[öo][fs]c?ht\P{L}*$/iu, dy: 0.117, wide: false },
  { text: /^aus[fs][ci]hl/i, damaged: /^\p{L}us[fs](?:c?h|eb)lu(?:ß|ss)t?\P{L}*$/iu, dy: 0.135, wide: false },
  { text: /^[am]ufgehob/i, damaged: /^\p{L}{1,2}ufge[bh]oben\P{L}*$/iu, dy: 0.15, wide: false },
  { ...entryHeading, dy: 0.089, wide: true },
  { text: /^ausgetr/i, damaged: /^aus?geti[ec]ten\P{L}*$/iu, dy: 0.114, wide: true },
  { text: /^wiedereing/i, damaged: /^wicdereingetr\p{L}*\P{L}*$/iu, dy: 0.135, wide: true },
]

function inferNameLines(words: OcrWord[], { width, height }: PngDimensions) {
  const anchors = words.flatMap((word) => {
    const left = word.left / width
    if (left < 0.11 || left > 0.26)
      return []
    // A printed rule can merge with the heading. Normalize only for
    // matching the form, leaving the original word and names intact.
    const label = word.text.replace(/^[-–—]+/, '').replaceAll('ſ', 's')
    const heading = headings.find(h => h.text.test(label) || h.damaged?.test(label))
    if (!heading)
      return []
    const y = word.top / height - heading.dy
    if (!band(y))
      return []
    const x = left + (heading.wide ? 0.255 : 0.002)
    return [{ word, heading, label, x, y }]
  })

  return anchors.flatMap(({ word, heading, label, x, y }) => {
    // Require another printed heading with matching geometry or visible
    // text in the predicted name line. The heading alone can be page noise.
    let pairedY = anchors.find(a => a.heading !== heading && heading.wide === a.heading.wide
      && Math.abs(a.x - x) < 0.01 && Math.abs(a.y - y) < 0.008)?.y
    // The first address sits one row below the handwritten name. Only
    // accept it at the predicted column and height, since Wohnung repeats.
    if (pairedY === undefined && heading.wide) {
      const address = words.find(w => /^wohnung[.:]?$/i.test(w.text)
        && Math.abs(w.left / width - x - 0.075) < 0.012 && Math.abs(w.top / height - y - 0.044) < 0.009)
      if (address)
        pairedY = address.top / height - 0.044
    }
    // A damaged Fraktur heading (MNustritt, Wicdereingetr) is useful only
    // when a second heading independently predicts the same name line.
    if (pairedY === undefined && !heading.text.test(label))
      return []
    const name = words.find(w => Math.abs(w.top / height - y) < 0.009
      && w.left / width >= x + 0.035 && w.left / width < x + (heading.wide ? 0.35 : 0.25)
      && /\p{L}{3}/u.test(w.text))
    if (pairedY === undefined && !name)
      return []
    const top = name ? name.top / height : (y + pairedY!) / 2
    return [{ word, x, y: top, wide: heading.wide, pairedY }]
  })
}

function band(y: number): Band | undefined {
  if (y >= 0.075 && y <= 0.20)
    return 'upper'
  if (y >= 0.22 && y <= 0.45)
    return 'center'
  if (y >= 0.475 && y <= 0.61)
    return 'lower'
}

// Missing one label must not turn the other into a full-height handwriting
// crop. Restrict it to its own line and trim overlap with adjacent lines.
function singleSurnameBounds(label: OcrWord, words: OcrWord[], widthFactor: number): FieldRegion['bounds'] {
  if (label.width <= 0 || label.height < label.width * 0.12 || label.height > label.width * 0.65)
    return
  const x = Math.round(label.left + label.width * 0.93)
  const end = Math.round(label.left + label.width * (1 + widthFactor))
  let y = label.top
  let bottom = y + label.height
  const center = (bottom + y) / 2
  for (const word of words) {
    if (word.left >= end || word.left + word.width <= label.left + label.width)
      continue
    const mid = word.top + word.height / 2
    if (mid < label.top)
      y = Math.max(y, word.top + word.height)
    else if (mid > label.top + label.height)
      bottom = Math.min(bottom, word.top)
    else if (word.top < label.top && word.top + word.height > label.top + label.height && word.height > 2 * label.height)
      return
  }
  if (y >= center || bottom <= center || bottom - y < label.height / 2)
    return
  return { x, y, w: end - x, h: bottom - y }
}

// A damaged birth heading can lose its middle letters and its partner.
// Require the surrounding printed grid and a value on the very same OCR
// line. The name line's full OCR box can overlap the top of this row.
function shortBirthBounds(label: OcrWord, words: OcrWord[], size: PngDimensions, widthFactor: number): FieldRegion['bounds'] {
  const { left, top, width, height } = label
  if (width < size.width * 0.025 || width > size.width * 0.05 || height < width * 0.18 || height > width * 0.65)
    return
  const above = words.find(w => nameHeading.test(w.text) && left - w.left > width * 1.5 && left - w.left < width * 3
    && top - w.top > height * 0.8 && top - w.top < height * 2.5)
  if (!above)
    return
  const date = words.find(w => /^geb[. -]*d/i.test(w.text) && Math.abs(w.left - above.left) < width / 4
    && w.top - top > height / 2 && w.top - top < height * 2)
  const address = words.find(w => /^ortsgr/i.test(w.text) && w.left > size.width * 0.42
    && w.left < size.width * 0.6 && Math.abs(w.top - top) < height)
  if (!date || !address)
    return
  const x = Math.round(left + width * 0.93)
  const end = Math.round(left + width * (1 + widthFactor))
  const value = words.some(w => w.top === top && w.height === height && w.left > left + width && w.left < end
    && w.left + w.width < address.left - size.width * 0.01 && /\p{L}{2}/u.test(w.text))
  if (!value)
    return
  return { x, y: top, w: end - x, h: Math.min(height, date.top - top) }
}

/** These two labels sit in the left column of the typed form. A match
 * on one card says nothing about the presence of either label on its neighbor. */
export function locateSurnameRegions(field: string, words: OcrWord[], size: PngDimensions, pattern: RegExp, widthFactor: number): FieldRegion[] {
  const { width, height } = size
  if ((field !== 'geborene' && field !== 'verehelichte') || !isCardFrame(width, height))
    return []
  const found = new Map<Band, FieldRegion>()
  const heading = field === 'geborene' ? birthHeading : marriedHeading
  const allowPair = pattern.test(field === 'geborene' ? 'Geborene:' : 'Verehlichte:')
  for (const label of words) {
    const direct = pattern.test(label.text)
    const shortBirth = allowPair && field === 'geborene' && /^gebene:$/i.test(label.text)
    if (!direct && !shortBirth && !(allowPair && heading.test(label.text)))
      continue
    const x = label.left / width
    const slot = band((label.top + label.height / 2) / height)
    if (!slot || x < 0.2 || x > 0.4)
      continue
    const bounds = shortBirth
      ? shortBirthBounds(label, words, size, widthFactor)
      : pairedSurnameBounds(field, label, words, widthFactor)
    if ((!direct || shortBirth || joinedHeadingValue.test(label.text)) && !bounds)
      continue
    const existing = found.get(slot)
    // Prefer a pair with a known boundary, then the clearer label.
    if (existing?.bounds && !bounds)
      continue
    if (existing && Boolean(existing.bounds) === Boolean(bounds) && existing.label.conf >= label.conf)
      continue
    found.set(slot, { label, bounds, position: slot === 'lower' ? 2 : 1 })
  }
  if (found.has('center') && found.size > 1)
    return []
  return [...found.values()].sort((a, b) => a.label.top - b.label.top).flatMap((region) => {
    const bounds = region.bounds ?? singleSurnameBounds(region.label, words, widthFactor)
    if (!bounds)
      return []
    // A narrow heading can underestimate the line length. Finish only
    // words already crossing the edge, stopping before the address column.
    const edge = bounds.x + bounds.w
    let end = edge
    let limit = width
    for (const word of words) {
      if (/^(?:m?[wmb]ohnun|ortsgr)/i.test(word.text)) {
        if (word.left > width * 0.42 && Math.abs(word.top - bounds.y) < height * 0.04)
          limit = Math.min(limit, word.left - width * 0.01)
        continue
      }
      const mid = word.top + word.height / 2
      if (mid >= bounds.y && mid < bounds.y + bounds.h && word.left >= bounds.x && word.left < edge
        && word.left + word.width > edge && /\p{L}{2}/u.test(word.text))
        end = Math.max(end, word.left + word.width + Math.round(bounds.h / 4))
    }
    // The configured strip itself can cross the column, even without
    // extending to finish a word. Respect a visible address heading.
    const extended = Math.max(edge, Math.min(end, Math.floor(width / 2)))
    bounds.w = Math.min(extended, Math.floor(limit)) - bounds.x
    if (bounds.w <= 0)
      return []
    return [{ ...region, bounds }]
  })
}

// Dotted rules can join both names into one OCR word or leave marks
// after a full given name. Keep initials and unfinished compounds intact.
function withoutPrintedRule(line: string): string {
  if (!/[.—-]/.test(line))
    return line
  const pair = /^(?:\.+ )?(\p{Lu}\p{Ll}{2,})(?:\.{2,}| [.—]+ | )(\p{Lu}\p{Ll}{3,})(?:\.+|-{2,})?$/u.exec(line)
  return pair && HISTORICAL_GERMAN_GIVEN_NAMES.includes(pair[2]!) ? pair[1] + ' ' + pair[2] : line
}

// The typewriter can start directly against the printed colon. Only split
// a complete mixed-case word. Dots on the rule often read as digits or TTTT.
const joinedSurname = /^[NM%]ame[.:,‘’“”-]*(\p{Lu}\p{Ll}+(?:[-'’]\p{Lu}\p{Ll}+)*)$/u

// Zig OCR assigns the same vertical box to words on a detected line.
// A typewritten name can sit above the printed heading, leaving room for
// the next row inside the search area. Require two aligned words before
// narrowing the evidence. Keep the full image available for review.
function typedNameLine(words: OcrWord[], top: number, height: number): OcrWord[] {
  const aligned = words.filter(w => w.top <= top + height * 0.003 && /\p{L}{2}/u.test(w.text))
  const line = aligned.sort((a, b) => a.top - b.top).find(w => aligned.some(v =>
    v.left >= w.left + w.width && v.top === w.top && v.height === w.height))
  return line ? words.filter(w => w.top <= line.top + height * 0.009) : words
}

// A preprinted correction notice is separate from any later
// annotations. Only discard the notice when both words survive on
// the same line and no other writing sits above the name.
function correctionNotice(words: OcrWord[], label: OcrWord, { width, height }: PngDimensions) {
  const above = words.filter(w => label.top - w.top > height * 0.009 && label.top - w.top < height * 0.044
    && w.left >= label.left - width * 0.035 && w.left < label.left + width * 0.32 && /\p{L}{2}/u.test(w.text))
  if (!above.length || above.length > 2)
    return
  above.sort((a, b) => a.left - b.left)
  const first = above[0]!
  if (first.left > label.left + width * 0.02 || (above[1] && (above[1].top !== first.top
    || Math.abs(above[1].left - first.left - width * 0.063) > width * 0.025)))
    return
  const text = above.map(w => w.text).join('').replace(/\P{L}/gu, '')
  if (/^ka[rp][tfl]?[ec]i[bh]erich[tf]?igt$/i.test(text)
    || (above.length === 2 && /^karteiberi\p{L}{2,4}gt$/iu.test(text) && /^name[.:]?$/i.test(label.text)))
    return above
}

// If Wohnung is illegible, look for the next heading (Ortsgruppe)
// aligned directly below it in the same column.
function isAddressColumn(word: OcrWord, words: OcrWord[], width: number, height: number): boolean {
  return /^Wohnung[.:]?$/i.test(word.text) || words.some(v => /^O\p{Ll}{2}/u.test(v.text)
    && Math.abs(v.left - word.left) < width * 0.01 && v.top > word.top && v.top - word.top < height * 0.03)
}

/** A handwriting model needs the baseline and descenders, with as little
 * printed furniture as possible. Use the right edge of wide fields as
 * the fixed reference because a correction can extend the left edge.
 * Keep the original field and all its words for review. */
export function handwritingRow(words: OcrWord[], field: NonNullable<FieldRegion['bounds']>, { width, height }: PngDimensions) {
  const wide = field.x > width * 0.30
  const right = field.x + field.w
  // A single-column form can run off the film. Keep every surviving
  // stroke at the right edge, including a clipped final letter.
  if (right === width && field.x > width * 0.65)
    return field
  // The address grid already excludes the printed label and retains
  // the descenders. A second inset would cut into the surname.
  if (field.h <= height * 0.062) {
    const portrait = (addressPortrait(words, { width, height }) ?? overlappingPortrait(words, { width, height }))?.bounds
    if (portrait?.x === field.x && portrait.y === field.y && portrait.w === field.w)
      return field
  }
  const label = wide ? words.find(w => /^(?:z[uü]na|[bv]or[an])me[.:,-]*$/i.test(w.text)
    && w.left >= field.x - width * 0.04 && w.left < field.x + width * 0.10
    && w.top > field.y && w.top < field.y + field.h) : undefined
  let start = field.x + width * 0.026
  if (wide)
    start = label ? Math.min(label.left + label.width - width * 0.0025, right - width * 0.37) : right - width * 0.381
  let bottom = field.y + field.h
  // When the first line sits high in a tall field, the usual baseline
  // can land on the occupation. Follow the aligned pair only if a
  // separate row of text actually starts beneath it.
  if (!wide && field.h > height * 0.056) {
    const pair = typedNameRow(words, field, { width, height })
    const given = pair?.text.match(/^\p{Lu}\S{2,} (\p{Lu}\p{Ll}{2,})[.,]?$/u)?.[1]
    const row = pair?.bounds
    if (row && given && HISTORICAL_GERMAN_GIVEN_NAMES.includes(given)
      && row.y - field.y < field.h / 4 && row.y + row.h < field.y + field.h - height * 0.01
      && words.some(w => w.top >= row.y + row.h * 0.60 && w.top < field.y + field.h
        && w.left >= field.x - width * 0.012 && w.left + w.width <= right && /\p{L}{3}/u.test(w.text))) {
      // An address can start inside the right margin. A damaged label
      // needs a second heading directly below it in the same column.
      const address = words.find(w => w.left < right && w.left + w.width > right
        && w.top >= row.y && w.top < row.y + row.h && w.left > right - width * 0.02
        && isAddressColumn(w, words, width, height))
      if (address && words.some(w => w.text === given && w.top >= row.y && w.top < row.y + row.h
        && w.left > row.x && w.left + w.width < address.left - width * 0.01))
        return { ...row, w: Math.min(row.w, address.left - row.x - Math.round(width * 0.005)) }
      return row
    }
    // In a shorter projection only a fragment of the surname may
    // survive above the occupation. Keep the full width and require
    // a nearby Name heading or a colon with a repeated address grid.
    // In taller fields, require a separate printed label under the
    // two cursive words. A colon alone may belong to another row.
    const short = field.h < height * 0.063
    if (field.h < height * 0.08) {
      const raised = words.filter(w => w.top >= field.y && w.top < field.y + field.h * 0.22
        && w.left > field.x + width * 0.04 && w.left + w.width < right
        && w.height > height * 0.012 && /\p{L}{2}/u.test(w.text))
      const first = raised.find(w => w.left < field.x + width * 0.12 && raised.some(v => v.top === w.top
        && v.height === w.height && v.left >= w.left + w.width && v.left > field.x + width * 0.15))
      if (first) {
        const below = words.filter(w => w.top > first.top + first.height * 0.60 && w.top < first.top + height * 0.034
          && w.left >= field.x - width * 0.02 && w.left + w.width <= right)
        const label = below.some(w => w.left < field.x + width * 0.02
          && (short ? /^name/i.test(w.text) : /^nam[es][.:]$/i.test(w.text)
            && first.height > height * 0.024 && w.top < first.top + first.height))
        const colon = short && words.some(w => w.text === ':' && w.top === first.top && w.height === first.height
          && w.left > field.x && w.left + w.width <= first.left)
        if (below.some(w => w.left > field.x + width * 0.06 && /\p{L}{3}/u.test(w.text))
          && (label || (colon && addressDivider(words.filter(w => /^[mw]ohnung/i.test(w.text)),
            field.x, first.top + height * 0.006, { width, height }, true)))) {
          const x = Math.round(start)
          // Cursive descenders can run below the printed baseline.
          const y = first.top - Math.round(height * (short ? 0.009 : 0.005))
          const end = first.top + first.height + Math.round(height * (short ? 0.006 : 0.012))
          return { x, y, w: right - x - Math.round(width * 0.011), h: end - y }
        }
      }
    }
    // The projected heading can be a row too low. A damaged Name
    // label and two aligned words above a separate line of text
    // locate the handwriting without discarding the review margin.
    if (field.h > height * 0.066) {
      const headings = words.filter(w => Math.abs(w.left - field.x) < width * 0.02
        && w.top > field.y + height * 0.01 && w.top < field.y + height * 0.026
        && w.height > height * 0.021 && w.height < height * 0.04 && /\p{L}/u.test(w.text))
      for (const heading of headings) {
        const line = words.filter(w => w.top === heading.top && w.height === heading.height
          && w.left >= heading.left + heading.width && w.left > field.x + width * 0.035
          && w.left < right - width * 0.025 && /\p{L}{2}/u.test(w.text))
        // Tall letters can begin just above the printed baseline.
        // Two further addresses can recover the gutter even when
        // the given name has dropped out of page OCR altogether.
        const addresses = words.filter(w => /^[mw]ohnung/i.test(w.text))
        const column = addressDivider(addresses, field.x, heading.top + height * 0.006, { width, height }, true)
        const surviving = column && line.length === 1 && heading.height > height * 0.028
          && line[0]!.left < field.x + width * 0.13 && /\p{L}{3}/u.test(line[0]!.text)
        if (!surviving && !line.some(a => a.left < field.x + width * 0.13 && line.some(b => b.left >= a.left + a.width
          && b.left > field.x + width * 0.11 && !/^m?wohnung/i.test(b.text))))
          continue
        if (!words.some(w => w.top > heading.top + heading.height * 0.65 && w.top < bottom
          && w.left > field.x - width * 0.015 && w.left + w.width <= right && /\p{L}{3}/u.test(w.text)))
          continue
        const y = heading.top - Math.round(height * 0.01)
        const x = Math.round(start)
        const end = column && (surviving || line.some(w => w.left + w.width > right - width * 0.035))
          ? column - Math.round(width * 0.015)
          : right - Math.round(width * 0.011)
        return { x, y, w: end - x, h: heading.top + heading.height + Math.round(height * 0.005) - y }
      }
    }
    // The projection can include the tops of letters in the next row.
    // Anchor handwriting to the observed line before the extra padding.
    const projected = applicationName(words, { width, height })
    if (projected?.bounds?.x === field.x && projected.bounds.y === field.y)
      bottom = Math.min(bottom, projected.label.top + projected.label.height + Math.round(height * 0.004))
  }
  // A short-form projection may already start inside a fused first
  // word. Removing another heading width would clip its initial.
  if (field.w === Math.round(width * 0.365) && !wide) {
    const card = singleColumnName(words, { width, height })
    if (card?.bounds?.x === field.x && card.bounds.y === field.y) {
      const line = card.label
      if (/^[mb]{1,2}iedereingett/i.test(line.text))
        return field
      // On an enlarged portrait a close cursive surname can start
      // directly after the label. Follow that line up to the birth row.
      if (line.height > height * 0.024 && line.top - field.y < height * 0.02
        && words.some(w => w.top === line.top && w.height === line.height
          && w.left >= line.left + line.width && w.left < field.x + width * 0.04 && /\p{L}{3}/u.test(w.text)))
        return { ...field, h: Math.min(field.h, line.top + line.height + Math.round(height * 0.004) - field.y) }
    }
  }
  // The top of a tall name line on a sloping portrait can overlap
  // the correction notice. Anchor to the observed line and keep a
  // surname touching the heading when they share an OCR box.
  if (field.w === Math.round(width * 0.36) && field.h > height * 0.055 && !wide) {
    const portrait = leftColumnName(words, { width, height })
    if (portrait?.bounds?.x === field.x && portrait.bounds.y === field.y && portrait.label.height > height * 0.032
      && words.some(w => /^wiedereinget/i.test(w.text) && w.top > field.y + field.h
        && Math.abs(w.left - portrait.label.left) > width * 0.021)) {
      const line = portrait.label
      const x = line.width > width * 0.1 ? field.x : Math.round(start)
      const y = Math.max(field.y, line.top - Math.round(height * 0.005))
      return { x, y, w: right - x, h: line.top + line.height + Math.round(height * 0.003) - y }
    }
  }
  // The bottom of an enlarged form includes descenders from the
  // name above the birth row. Anchor the line reader on its heading.
  const enlarged = field.x >= width * 0.27 && field.x < width * 0.36 && field.w === Math.round(width * 0.36)
    ? enlargedColumn(words, { width, height })
    : undefined
  if (enlarged?.bounds?.x === field.x && enlarged.bounds.y === field.y)
    bottom = Math.min(bottom, enlarged.label.top + enlarged.label.height + Math.ceil(height * 0.005))
  const anchor = label?.top ?? bottom - height * (wide ? 0.030 : 0.024)
  const x = Math.round(Math.max(field.x, start))
  const y = Math.round(anchor - height * 0.016)
  const row = {
    x, y,
    w: Math.round(right - x - width * (wide ? 0.035 : 0.011)),
    h: Math.round(height * 0.047),
  }
  // Tall capitals can cross the upper edge of the line. Trust two boxes
  // sharing a baseline inside the name field, never a lone correction.
  // Keep the original bottom so a descender survives the adjustment.
  if (wide && (label || words.some(w => /^und$/i.test(w.text)
    && x - w.left > width * 0.03 && x - w.left < width * 0.09 && w.top >= y && w.top < anchor))) {
    const pair = words.filter(w => w.left >= x && w.left + w.width <= x + row.w
      && w.top >= field.y && w.top < y && w.top + w.height > anchor
      && w.width >= width * 0.045 && /\p{L}{3}/u.test(w.text))
      .sort((a, b) => a.left - b.left)
    const [first, second] = pair
    if (first && second && pair.length === 2 && first.top === second.top && first.height === second.height
      && first.left + first.width <= second.left
      && first.height >= height * 0.029 && first.height <= height * 0.041
      && !words.some(w => w.top === first.top && w.left >= first.left + first.width
        && w.left < second.left)) {
      const top = Math.max(field.y, first.top - Math.round(height * 0.003))
      return { ...row, y: top, h: row.h + y - top }
    }
  }
  return row
}

function typewriterWords(words: OcrWord[], { width, height }: PngDimensions, field: NonNullable<FieldRegion['bounds']>) {
  const portrait = field.x <= width * 0.37 && field.y >= height * 0.31 && field.y <= height * 0.46
    && field.w >= width * 0.35 && field.w <= width * 0.37
  if ((!portrait && field.x > width * 0.3) || field.w > width * 0.37)
    return []
  const inside = words.filter(w => w.top >= field.y && w.top < field.y + field.h * 0.71
    && w.left >= field.x + width * 0.022 && w.left < field.x + field.w
    && /[\p{L}\d,]/u.test(w.text))
  const row = inside.filter(w => /[\p{L},]/u.test(w.text) || inside.some(v => v.top === w.top && /\p{L}/u.test(v.text))).sort((a, b) => a.left - b.left)
  const first = row[0]
  const last = row.at(-1)
  if (first && last && row.length === 3) {
    // The surname heading on the next line may just enter the field.
    const next = row.find(w => /^[go]e[bd]orene[.:]?$/i.test(w.text)
      && row.every(v => v === w || v.top + v.height < w.top))
    if (next)
      return row.filter(w => w !== next)
    const middle = row[1]!
    if (middle.top === last.top && middle.height === last.height && middle.conf >= 95 && last.conf >= 95
      && /^\p{Lu}\p{Ll}{2,}$/u.test(middle.text) && /^\p{Ll}{2,}$/u.test(last.text)) {
      const pitch = middle.width / (middle.text.length * 2 - 1)
      if (Math.abs(last.left - middle.left - pitch * middle.text.length * 2) < pitch * 0.75
        && Math.abs(last.width / (last.text.length * 2 - 1) / pitch - 1) < 0.2)
        return [first, { ...middle, text: middle.text + last.text, width: last.left + last.width - middle.left }]
    }
  }
  return row
}

/** A comma can touch the final letter. Verify the advance between
 * boxes against the pitch of the text following the comma. */
function spacedBeforeComma(row: OcrWord[], width: number, text: string) {
  const match = /^(\p{Lu}\p{Ll}{4,}),(\p{Lu}\p{Ll}{2,})$/u.exec(text.replaceAll(' ', ''))
  if (!match || !HISTORICAL_GERMAN_GIVEN_NAMES.includes(match[2]!))
    return
  const family = match[1]!
  const last = row.find(w => w.text === family.slice(-1) + ',' + match[2])
  if (!last)
    return
  const line = row.filter(w => w.top === last.top && w.height === last.height)
  const pitch = last.width / last.text.length
  if (line.length < 3 || line.at(-1) !== last || row.some(w => w.top < last.top && w.top + w.height >= last.top) || pitch < width * 0.0075 || pitch > width * 0.011
    || line.map(w => w.text).join('') !== match[0] || line.some(w => w.conf < 90))
    return
  for (const [i, word] of line.entries()) {
    if (word === last)
      break
    const step = 2 * word.text.length * pitch
    if (Math.abs(line[i + 1]!.left - word.left - step) > pitch * 0.5 || Math.abs(word.width - step + pitch) > pitch * 0.6)
      return
  }
  return [...family].join(' ') + ',' + match[2]
}

// A separate comma on the name line can carry the same emphasis
// as the surname. Measure both advances from the ordinary given name.
function spacedCommaRow(row: OcrWord[], width: number, right: number, text: string, raw: string) {
  const mark = row.find(w => w.text === ',')
  if (!mark || mark.conf < 85)
    return
  const line = row.filter(w => w.top <= mark.top + mark.height)
  const [a, b, comma, given] = line
  if (!a || !b || comma !== mark || !given || line.length !== 4 || given.left + given.width > right
    || line.some(w => w.top !== mark.top || w.height !== mark.height || (w !== mark && w.conf < 95))
    || !/^\p{Lu}\p{Ll}{3,}$/u.test(a.text) || !/^\p{Ll}$/u.test(b.text) || !HISTORICAL_GERMAN_GIVEN_NAMES.includes(given.text)
    || raw.trim() !== line.map(w => w.text).join(' ') || text !== [a.text, b.text, given.text].join(' '))
    return
  const pitch = given.width / given.text.length
  if (pitch > width * 0.008 && pitch < width * 0.012 && Math.abs(a.width / pitch - (2 * a.text.length - 1)) < 1
    && Math.abs((b.left - a.left) / pitch - 2 * a.text.length) < 0.75 && Math.abs((comma.left - b.left) / pitch - 2) < 0.55
    && Math.abs((given.left - comma.left) / pitch - 2) < 0.55 && b.width < pitch * 1.2 && comma.width < pitch)
    return [...a.text, b.text, ',', given.text].join(' ')
}

/** Typewritten emphasis doubles the pitch of one word. Preserve
 * those spaces only when the page and close-up agree on the letters.
 * Keep punctuation and additional words available for review. */
export function printedNameSpacing(words: OcrWord[], { width, height }: PngDimensions, field: NonNullable<FieldRegion['bounds']>, text: string, confidence = 0, context?: string, raw?: string) {
  const row = typewriterWords(words, { width, height }, field)
  const [leading, b, c] = row
  if (!leading)
    return
  // A rule can merge into the first word. Discount only the
  // leading marks, including their share of the measured width.
  // A single dot from the printed rule can cling to the first
  // letter. Require both literal readings before removing it.
  const dottedGiven = b && !c && confidence >= 90 && leading.conf >= 95 && b.conf >= 95
    && /^\.\p{Lu}\p{Ll}{2,}$/u.test(leading.text)
    && raw?.trim().replace(/^(?:[ıa]me|me)[):]? /u, '') === text && text === leading.text.slice(1) + ' ' + b.text
  const literal = dottedGiven ? leading.text.slice(1) : leading.text.replace(/^(?:\.{2,}|[„‚])(?=\p{Lu}\p{Ll})/u, '')
  const a = { ...leading, text: literal, width: leading.width * literal.length / leading.text.length }
  if (confidence >= 95 && raw?.includes(' , ') && !text.includes(','))
    return spacedCommaRow(row, width, field.x + field.w, text, raw)
  if (confidence >= 90 && text.includes(',') && row.every(w => w.left + w.width <= field.x + field.w || /^wohnung/i.test(w.text)))
    return spacedBeforeComma(row, width, text)
  // A leading rule may widen a given name. A speck between letters
  // must leave the pitch intact. Never infer letters from the mark.
  const marked = row.find(w => w.top === a.top && /^(?:—|\p{Lu}\*)/u.test(w.text))
  if (marked && confidence >= 90 && a.conf >= 96 && marked.conf >= 85 && /^\p{Lu}\p{Ll}{3,}$/u.test(a.text)
    && a.height === marked.height && a.left + a.width < marked.left && marked.left + marked.width <= field.x + field.w
    && row.every(w => w === leading || w === marked || w.top > a.top + a.height)) {
    const rule = marked.text.startsWith('—')
    const given = marked.text.replace(/^(?:—|(\p{Lu})\*)/u, '$1')
    const pair = a.text + ' ' + given
    if (given !== marked.text && context === pair && text === (rule ? pair : a.text + ' ' + marked.text)
      && HISTORICAL_GERMAN_GIVEN_NAMES.includes(given)) {
      const pitch = a.width / (a.text.length * 2 - 1)
      if (pitch > width * 0.0075 && pitch < width * 0.010 && Math.abs(marked.width / pitch - given.length - (rule ? 2 : 0)) < 0.9)
        return [...a.text].join(' ') + ' ' + given
    }
  }
  // The page reader may join a given name to the next column.
  // Confirm the column independently before using the close-up.
  if (b && !c && confidence >= 92 && a.conf >= 95 && b.conf >= 95 && a.top === b.top && a.height === b.height
    && a.left + a.width < b.left && /^\p{Lu}\p{Ll}{3,}$/u.test(a.text) && b.text.endsWith('Wohnung')
    && context === text && raw?.trim().replace(/^(?:[ıa]me|me): /u, '') === text) {
    const given = b.text.slice(0, -'Wohnung'.length)
    const pitch = a.width / (2 * a.text.length - 1)
    const divider = addressDivider(words.filter(w => /^[mw]ohnung/i.test(w.text)), field.x - width * 0.012, a.top, { width, height }, true)
    if (divider && divider > field.x + field.w && Math.abs((b.left + b.width - divider) / width - 0.056) < 0.015
      && pitch > width * 0.008 && pitch < width * 0.012 && b.left + given.length * pitch < field.x + field.w
      && text === a.text + ' ' + given && HISTORICAL_GERMAN_GIVEN_NAMES.includes(given))
      return [...a.text].join(' ') + ' ' + given
  }
  // When the close-up splits off the final surname letter it may
  // stick to the given name. Restore spacing only within a pair that
  // the decoder already kept, with an ordinary pitch on the second word.
  if (b && confidence >= 85 && a.conf >= 94 && b.conf >= 94 && a.top === b.top && a.height === b.height
    && a.left + a.width < b.left && b.left + b.width <= field.x + field.w && a.height < height * 0.026
    && row.slice(2).every(w => w.top > a.top + a.height) && /^\p{Lu}\p{Ll}{3,}$/u.test(a.text)) {
    const given = b.text.replace(/,$/, '')
    if (context === a.text + ' ' + given && HISTORICAL_GERMAN_GIVEN_NAMES.includes(given)) {
      const split = a.text.slice(0, -1) + ' ' + a.text.at(-1)
      const agrees = b.text === given
        ? text === split + ' ' + given || text === split + given
        : confidence >= 95 && text === context && raw?.trim() === context
      const pitch = a.width / (a.text.length * 2 - 1)
      if (agrees && pitch > width * 0.008 && pitch < width * 0.012 && Math.abs(b.width / given.length / pitch - 1) < 0.25)
        return [...a.text].join(' ') + ' ' + given
    }
  }
  // Spaced type is often read as digits at page resolution. Only
  // restore spaces to a literal close-up already kept by the decoder.
  // The surname must retain its ends and twice the given name's pitch.
  if (b && confidence >= 92 && context === text && a.conf >= 60 && b.conf >= 90
    && /^\p{Lu}[\p{L}&\d]*\d[\p{L}&\d]*\p{Ll}{2}$/u.test(a.text)
    && a.left + a.width < b.left && a.height >= height * 0.01 && a.height <= height * 0.025
    && a.top === b.top && a.height === b.height && b.left + b.width <= field.x + field.w
    && row.slice(2).every(w => w.left > field.x + field.w - width * 0.01 && w.left + w.width > field.x + field.w + width * 0.02)) {
    const [family, given, extra] = text.split(' ')
    if (family && given && !extra && /^\p{Lu}\p{Ll}{4,}$/u.test(family) && b.text === given
      && HISTORICAL_GERMAN_GIVEN_NAMES.includes(given) && a.text.startsWith(family[0]!) && a.text.endsWith(family.slice(-2))
      && Math.abs(a.text.length - family.length) <= 2) {
      const pitch = a.width / (family.length * 2 - 1)
      if (pitch > width * 0.0075 && pitch < width * 0.010 && Math.abs(b.width / given.length / pitch - 1) < 0.21)
        return [...family].join(' ') + ' ' + given
    }
  }
  if (row.some(w => w.top !== a.top || w.height !== a.height
    || w.height > height * 0.026 || w.left + w.width > field.x + field.w))
    return
  // On a given-name-first card, compare the widths of both words
  // before accepting a close-up that differs by a single vertical
  // stroke. Preserve the typed punctuation, including an attached title.
  if (b && !c && a.conf >= 92 && b.conf >= 85 && confidence >= 85 && a.left + a.width < b.left) {
    const first = a.text.replace(/^Dr\./, '')
    const family = b.text.replace(/,$/, '').replace(/^(\p{Lu})1l/u, '$1l')
    const comma = b.text.endsWith(',')
    const pitch = b.width / (family.length * 2 - (comma ? 0 : 1))
    const spelling = a.text + ' ' + family
    const literal = raw?.trim().replace(/^(?:[aı]?me:|me)\s+/u, '')
    if (pitch > width * 0.008 && pitch < width * 0.012 && Math.abs(a.width / a.text.length / pitch - 1) < 0.15
      && HISTORICAL_GERMAN_GIVEN_NAMES.includes(first) && /^\p{Lu}\p{Ll}{2,}$/u.test(family)) {
      // A low-confidence digit beside l occupies no extra position.
      if (comma && first === a.text && b.conf < 95 && confidence >= 90 && b.text.length === family.length + 2
        && text === spelling && literal === spelling + ',')
        return first + ' ' + [...family].join(' ') + ' ,'
      if (b.conf >= 95 && family === b.text && family.length >= 5) {
        if (first !== a.text && literal === spelling && text === 'Dr. ' + first + ' ' + family)
          return a.text + ' ' + [...family].join(' ')
        if (first === a.text && /^L\p{Ll}{4,}$/u.test(first) && text === 'I' + spelling.slice(1) && literal === text
          && !HISTORICAL_GERMAN_GIVEN_NAMES.includes('I' + first.slice(1)))
          return first + ' ' + [...family].join(' ')
      }
    }
  }
  // Three letters give a short sample of the pitch. Require an
  // unabridged literal close-up as well as both page boxes.
  const literalPair = raw?.trim().replace(/^(?:[ıa]?me:\s+)?(?:\.\s+)?/, '')
  if (b && !c && confidence >= 95 && a.conf >= 95 && b.conf >= 85 && a.left + a.width < b.left
    && HISTORICAL_GERMAN_GIVEN_NAMES.includes(a.text) && /^\p{Lu}\p{Ll}{2}$/u.test(b.text)
    && text === a.text + ' ' + b.text && literalPair === text) {
    const pitch = b.width / 5
    if (pitch > width * 0.008 && pitch < width * 0.012 && Math.abs(a.width / a.text.length / pitch - 1) < 0.2)
      return a.text + ' ' + [...b.text].join(' ')
  }
  // The line normalizer trims trailing punctuation. Put a comma
  // back only if both scans show it and it occupies the next spaced
  // typewriter position, measured against the given name.
  if (b && !c && confidence >= 90 && a.conf >= 90 && b.conf >= 95 && a.left + a.width < b.left
    && HISTORICAL_GERMAN_GIVEN_NAMES.includes(a.text) && /^\p{Lu}\p{Ll}{3,},$/u.test(b.text)
    && text + ',' === a.text + ' ' + b.text && literalPair?.replace(/\s+_+$/, '') === text + ',') {
    const pitch = a.width / a.text.length
    const family = b.text.slice(0, -1)
    if (pitch > width * 0.008 && pitch < width * 0.012 && Math.abs(b.width / pitch - 2 * family.length) < 0.9)
      return a.text + ' ' + [...b.text].join(' ')
  }
  // Several letters may already be separate boxes. Check the
  // advance between them, even when the last box holds a group.
  if (b && c && row.length >= 4 && HISTORICAL_GERMAN_GIVEN_NAMES.includes(a.text)
    && row.every(w => w.conf >= 85) && row.map(w => w.text).join(' ') === text) {
    const step = c.left - b.left
    const tail = row.slice(1)
    const family = tail.map(w => w.text).join('')
    if (/^\p{Lu}\p{Ll}{3,}$/u.test(family) && b.text.length === 1 && c.text.length === 1
      && step > width * 0.014 && step < width * 0.035 && b.left > a.left + a.width
      && tail.every((w, i) => Math.abs(w.width - (w.text.length - 1) * step) < step * 0.60
        && (!i || Math.abs(w.left - tail[i - 1]!.left - tail[i - 1]!.text.length * step) < step * 0.20)))
      return a.text + ' ' + [...family].join(' ')
    return
  }
  let reading = text.replace(/^(?:[ıa]me|me)[):]? /u, '')
  if (b && !c && a.conf >= 95 && b.conf >= 95 && /^\p{L}+(?: \p{L}+)?$/u.test(reading)
    && reading.replace(' ', '').toLowerCase() === (a.text + b.text).toLowerCase()
    && (!reading.includes(' ') || reading.indexOf(' ') === a.text.length))
    reading = a.text + ' ' + b.text
  const pair = /^(\p{Lu}\p{Ll}{2,}) (\p{Lu}\p{Ll}{2,})(?: (\p{Lu}\p{Ll}{3,}))?$/u.exec(reading)
  if (!pair || row.length > 3)
    return
  const first = pair[1]!
  const second = pair[2]!
  if (b && c) {
    const surname = pair[3]
    if (!surname || !HISTORICAL_GERMAN_GIVEN_NAMES.includes(first) || !HISTORICAL_GERMAN_GIVEN_NAMES.includes(second)
      || surname !== c.text || c.conf < 95 || a.left + a.width >= b.left || b.left + b.width >= c.left)
      return
    const confirms = (word: OcrWord, given: string) => word.conf >= 95 && word.text === given
    const uncertain = (word: OcrWord, expected: string) => word.conf < 85 && !HISTORICAL_GERMAN_GIVEN_NAMES.includes(word.text)
      && (!/\p{L}/u.test(word.text) || word.text.startsWith(expected))
    if ((confirms(a, first) && (confirms(b, second) || uncertain(b, second))) || (uncertain(a, first) && confirms(b, second))) {
      const pitch = c.width / (surname.length * 2 - 1)
      if (pitch > width * 0.008 && pitch < width * 0.012 && Math.abs(a.width / first.length / pitch - 1) < 0.2
        && Math.abs(b.width / second.length / pitch - 1) < 0.2)
        return first + ' ' + second + ' ' + [...surname].join(' ')
    }
    return
  }
  const shortGiven = b && confidence >= 95 && a.conf >= 95 && b.conf >= 80
    && b.text.length === 3 && HISTORICAL_GERMAN_GIVEN_NAMES.includes(b.text)
  if (pair[3] || a.conf < 90 || (b && b.conf < 90 && !shortGiven))
    return
  if (!b) {
    // A joined box has no second word to measure. On single-column
    // cards the given name precedes the spaced family name.
    const pitch = a.width / (first.length + second.length * 2)
    const dotted = a.text.startsWith(first + '..') && a.text.replaceAll('.', '') === first + second
    if ((dotted ? a.conf >= 94 : a.text === first + second && a.conf >= 97) && second.length >= 5 && HISTORICAL_GERMAN_GIVEN_NAMES.includes(first)
      && pitch > width * 0.009 && pitch < width * 0.0106)
      return first + ' ' + [...second].join(' ')
    return
  }
  if (a.text !== first || b.text !== second || a.left + a.width >= b.left)
    return
  const spaced = (family: OcrWord, given: OcrWord) => {
    const pitch = family.width / (family.text.length * 2 - 1)
    return family.text.length >= 4 && HISTORICAL_GERMAN_GIVEN_NAMES.includes(given.text)
      && pitch > width * 0.008 && pitch < width * 0.012 && Math.abs(given.width / given.text.length / pitch - 1) < 0.30
  }
  if (spaced(a, b))
    return [...first].join(' ') + ' ' + second
  if (spaced(b, a))
    return first + ' ' + [...second].join(' ')
}

/** Re-read only a pair with the measured pitch of emphasized type.
 * The page remains the spelling check. A damaged character also
 * needs matching literal readings at two different resolutions. */
export function typewriterRetry(words: OcrWord[], size: PngDimensions, field: NonNullable<FieldRegion['bounds']>) {
  const { width, height } = size
  const [a, b, extra] = typewriterWords(words, size, field)
  if (!a || !b || extra || b.conf < 90 || a.top !== b.top || a.height !== b.height
    || a.height < height * 0.009 || a.height > height * 0.026 || a.left + a.width >= b.left
    || b.left + b.width > field.x + field.w || a.top + a.height > field.y + field.h)
    return
  // A noisy surname may be mostly digits while the given word is
  // legible. Measure the typewriter pitch on that word and require two
  // literal close-ups before accepting a surname of the implied length.
  if (a.conf < 80 && /^[\p{L}\d]{4,}$/u.test(a.text) && /\d{2}/.test(a.text)
    && HISTORICAL_GERMAN_GIVEN_NAMES.includes(b.text) && b.text.length >= 4) {
    const pitch = b.width / b.text.length
    const count = Math.round((a.width / (width * 0.0082) + 1) / 2)
    if (pitch < width * 0.007 || pitch > width * 0.010 || count < 5 || Math.abs(a.width / pitch - (count * 2 - 1)) > 1)
      return
    const tall = a.height > height * 0.022
    const pad = Math.round(width * (tall ? 0.016 : 0.014))
    const x = Math.max(field.x, a.left - pad)
    const margin = Math.round(height * (tall ? 0.006 : 0.010))
    const y = Math.max(field.y, a.top - margin)
    const bounds = { x, y, w: Math.min(field.x + field.w, b.left + b.width + pad) - x, h: a.top + a.height + margin - y }
    const confirm = (literal: string, other?: string) => {
      const first = literal.split(' ')[0]!
      if (literal === other && literal === first + ' ' + b.text && first.length === count
        && /^\p{Lu}\p{Ll}+$/u.test(first) && (/^\d/.test(a.text) || first[0] === a.text[0]))
        return [...first].join(' ') + ' ' + b.text
    }
    return { bounds, confirm, matchesRaw: (text: string, raw: string) => raw.trim() === text, minimum: 94 }
  }
  if (a.conf < 90)
    return
  const given = a.text.replace(/^[„‚]/u, '')
  if (!/^\p{Lu}\p{Ll}{2,}$/u.test(given) || !/^\p{Lu}\p{Ll}{3,}[\p{So}]?$/u.test(b.text))
    return
  const pitch = b.width / (b.text.length * 2 - 1)
  if (pitch <= width * 0.008 || pitch >= width * 0.012 || Math.abs(a.width / a.text.length / pitch - 1) >= 0.30)
    return
  const split = words.some(w => w.top === b.top && w.left > b.left && w.left < b.left + b.width)
  const pad = Math.round(width * (split ? 0.004 : 0.009))
  const margin = Math.round(height * (split ? 0.001 : 0.003))
  const x = Math.max(field.x, a.left - pad)
  const y = Math.max(field.y, a.top - margin)
  const bounds = { x, y, w: Math.min(field.x + field.w, b.left + b.width + pad) - x, h: a.top + a.height + margin - y }
  const confirm = (literal: string, other?: string) => {
    const pair = /^(\p{Lu}\p{Ll}{2,}) (\p{Lu}\p{Ll}{3,})$/u.exec(literal)
    if (!pair)
      return
    const first = pair[1]!
    const second = pair[2]!
    if (!HISTORICAL_GERMAN_GIVEN_NAMES.includes(first))
      return
    if (given !== first || b.text !== second) {
      if (other !== literal)
        return
      if (given !== first) {
        if (b.text !== second || HISTORICAL_GERMAN_GIVEN_NAMES.includes(given) || given.length !== first.length
          || [...given].filter((letter, i) => letter !== first[i]).length !== 1)
          return
      }
      else if (!/\p{So}$/u.test(b.text) || b.text.slice(0, -1) !== second.slice(0, -1)) {
        return
      }
    }
    return first + ' ' + [...second].join(' ')
  }
  const matchesRaw = (text: string, raw: string) => raw.trim() === text
    || (a.text !== given && raw.trim() === a.text[0] + text && text.startsWith(given + ' '))
  return { bounds, confirm, matchesRaw, minimum: 95 }
}

/** Isolate an already aligned word without clipping its neighbours. */
export function typedGivenBounds(words: OcrWord[], row: NonNullable<ReturnType<typeof typedNameRow>>, size: PngDimensions) {
  const { x, y, w, h } = row.bounds
  const pair = words.filter(word => word.left >= x && word.left + word.width <= x + w && word.top >= y && word.top + word.height <= y + h)
    .sort((a, b) => a.left - b.left)
  const [family, given] = pair
  if (pair.length !== 2 || !family || !given || given.conf < 90 || family.top !== given.top || family.height !== given.height
    || family.text + ' ' + given.text !== row.text)
    return
  // An adjacent column can overlap the right edge. A token on the same
  // baseline could still be a suffix even if it crosses that boundary.
  if (words.some(word => word.top === given.top && word.left >= x && word.left < x + w && word.left + word.width > x + w))
    return
  const margin = Math.round(size.width * 0.012)
  if (family.left + family.width >= given.left - margin || given.left + given.width + margin > x + w)
    return
  return { x: given.left - margin, y, w: given.width + 2 * margin, h }
}

/** Locate an alternate reading within a typed name field. Word boxes
 * from one OCR line share both vertical coordinates. The first row
 * can sit above Name, with an occupation underneath. Preserve the
 * full field independently for corrections and handwritten additions. */
export function typedNameRow(words: OcrWord[], field: NonNullable<FieldRegion['bounds']>, { width, height }: PngDimensions) {
  // Wide handwriting fields start around the center divider.
  if (field.x > width * 0.30 || field.w > width * 0.355)
    return
  const right = field.x + field.w
  // Specks on the film edge can be mistaken for a correction above
  // the name and enlarge the field. A later row needs a Name label
  // on that very line to distinguish it from the occupation.
  const label = words.find(w => /^name[.:,-]*$/i.test(w.text) && Math.abs(w.left - field.x) < width * 0.025
    && w.top >= field.y && w.top < field.y + field.h && w.top + w.height <= field.y + field.h)
  const candidates = words.filter(w => w.top >= field.y && (w.top < field.y + field.h * 0.60
    || (w.top === label?.top && w.height === label.height))
    && w.left > field.x + width * 0.03 && w.left + w.width <= right + width * 0.002
    && w.height >= height * 0.007 && w.height <= Math.round(height * 0.025)
    && /\p{L}{2}/u.test(w.text) && !/^m?[wmb]ohnun/i.test(w.text))
  candidates.sort((a, b) => a.top - b.top || a.left - b.left)
  const first = candidates[0]
  if (!first || first.left > field.x + width * 0.12)
    return
  const row = candidates.filter(w => w.top === first.top && w.height === first.height)
  const last = row.at(-1)!
  if (row.length < 2 || row.length > 3 || last.left < first.left + first.width)
    return

  // Short names can sit close together near the heading. Require a
  // clear space, the printed Name label on this exact baseline and no
  // extra token such as an initial or suffix inside the field.
  const compact = last.left - first.left < width * 0.045 || last.left < field.x + width * 0.10
  if (compact && (row.length !== 2 || first.top !== label?.top || first.height !== label.height
    || last.left - first.left - first.width < width * 0.01
    || words.some(w => w !== first && w !== last && w !== label
      && w.top === first.top && w.height === first.height && w.left >= field.x && w.left < right)))
    return

  // Keep room for a faint initial and the ends of long given names.
  const x = Math.max(field.x, Math.round(first.left - width * 0.016))
  const y = Math.max(field.y, Math.round(first.top - height * 0.005))
  const bottom = Math.round(first.top + first.height + height * 0.005)
  const end = compact ? Math.min(right, last.left + last.width + Math.round(width * 0.016)) : right
  const bounds = { x, y, w: Math.max(end, last.left + last.width) - x, h: bottom - y }
  return { bounds, text: row.map(w => w.text).join(' ') }
}

function addressDivider(addresses: OcrWord[], left: number, top: number, { width, height }: PngDimensions, requireRepeats = false) {
  const column = addresses.filter(a => Math.abs((a.left - left) / width - 0.38) <= 0.018)
  if (column.some(a => a.top < top - height * 0.02))
    return
  const direct = column.find(a => Math.abs(a.top - top) <= height * 0.012)
  const rows = new Map<number, OcrWord>()
  for (const address of column) {
    const offset = (address.top - top) / height
    const slot = Math.round(offset / 0.077)
    if (slot >= 1 && slot <= 4 && Math.abs(offset - slot * 0.077) < 0.015)
      rows.set(slot, address)
  }
  if ((!direct || requireRepeats) && rows.size < 2)
    return
  return direct?.left ?? Math.min(...Array.from(rows.values(), a => a.left))
}

// The last part of a hyphenated given name can sit well above a
// projected baseline. Require both halves on one line and confirm the
// next column from the following address row before moving the edge.
function hyphenatedNameEnd(words: OcrWord[], x: number, y: number, end: number, { width, height }: PngDimensions) {
  for (const dash of words) {
    if (!/^[-‐‑]$/.test(dash.text) || dash.left / width < x + 0.2 || dash.left / width > x + 0.31
      || y - dash.top / height < 0.014 || y - dash.top / height > 0.043)
      continue
    const line = words.filter(w => w.top === dash.top && w.height === dash.height && /\p{L}{2}/u.test(w.text))
    if (!line.some(w => w.left / width > x + 0.14 && w.left + w.width <= dash.left && dash.left - w.left - w.width < width * 0.02))
      continue
    const tail = line.find(w => w.left >= dash.left + dash.width && w.left - dash.left - dash.width < width * 0.02
      && (w.left + w.width) / width > end && (w.left + w.width) / width < x + 0.365 && /^\p{Lu}\p{Ll}{2}/u.test(w.text))
    if (!tail)
      continue
    const right = (tail.left + tail.width) / width
    const column = line.find(w => w.left / width > right + 0.01 && Math.abs(w.left / width - x - 0.38) < 0.02
      && words.some(v => Math.abs(v.left - w.left) < width * 0.01 && Math.abs((v.top - w.top) / height - 0.078) < 0.012
        && /^w[ao]hn[uw]ng/i.test(v.text)))
    if (column)
      return Math.min(column.left / width - 0.008, right + 0.014)
  }
  return end
}

// A faded name can merge with the rule, leaving one long box that
// finishes at the crop edge. Use the address column to find the true
// margin and leave room above the rule for a handwritten correction.
function faintNameMargin(words: OcrWord[], label: OcrWord, end: number, size: PngDimensions) {
  const { width } = size
  if (!/^name[.:]?$/i.test(label.text))
    return
  const line = words.filter(w => w.top === label.top && w.height === label.height && w.left >= label.left + label.width
    && w.left < label.left + width * 0.36 && /\p{L}{2}/u.test(w.text))
  const pair = line[0]
  if (line.length !== 1 || !pair || pair.conf >= 50 || pair.width < width * 0.16
    || Math.abs((pair.left + pair.width) / width - end) > 0.01)
    return
  const side = words.find(w => w.top === label.top && /^wohnung/i.test(w.text)
    && Math.abs((w.left - label.left) / width - 0.39) < 0.012)
  if (!side)
    return
  const addresses = words.filter(w => /^w[ao]hnung/i.test(w.text) && Math.abs(w.left - side.left) < width * 0.01)
  return addressDivider(addresses, label.left, label.top, size, true)
}

// An unusually long given name or final particle can reach
// the gutter. Measure two later address rows, allowing for skew
// and for the typist to start above the printed Name heading.
function extendToAddress(words: OcrWord[], word: OcrWord, x: number, y: number, end: number, { width, height }: PngDimensions) {
  // A faint initial or trailing particle can read as lowercase.
  // Check the neighboring address as well as the repeated rows.
  const lower = (w: OcrWord) => /^\p{Ll}{3,}$/u.test(w.text) && words.some(v => v.top === w.top && v.height === w.height
    && v.left >= w.left + w.width && Math.abs(v.left / width - x - 0.38) < 0.015 && /^wö?ohnung/i.test(v.text))
  const tail = words.find(w => w.left / width > x + 0.24 && w.left / width < x + 0.35
    && w.top / height >= y - 0.027 && w.top / height <= y + 0.001
    && (w.left + w.width) / width > end + (/^[vV]\.$/.test(w.text) || lower(w) ? -0.005 : 0.01)
    && (lower(w) || /^(?:\p{Pd}?\p{Lu}\p{Ll}{2}|[vV]\.$|\p{Lu}\p{Ll}?\p{Lu}\p{Ll}{3})/u.test(w.text)) && !/^[mnw]ohnung/i.test(w.text)
    && (w.top === word.top || words.some(v => v.top === w.top && v.height === w.height
      && v.left / width >= x + 0.038 && v.left + v.width < w.left && /\p{L}{3}/u.test(v.text))))
  if (!tail)
    return { end, partial: false }
  const original = end
  const addresses = words.filter(w => /^m?w[oa]hnung/i.test(w.text)
    && Math.abs(w.left / width - x - 0.388) < 0.018 && w.top > tail.top)
  for (const first of addresses) {
    const slot = Math.round((first.top - tail.top) / height / 0.078)
    if (slot < 1 || slot > 3 || Math.abs((first.top - tail.top) / height - slot * 0.078) > 0.02)
      continue
    const next = addresses.find(w => Math.abs(w.left - first.left) < width * 0.009
      && [1, 2, 3].some(n => slot + n <= 4 && Math.abs((w.top - first.top) / height - n * 0.078) < 0.011))
    if (!next)
      continue
    const boundary = (first.left - (next.left - first.left) * (first.top - tail.top) / (next.top - first.top)) / width
    const right = (tail.left + tail.width) / width
    if (Math.abs(boundary - x - 0.39) >= 0.022)
      continue
    if (right < boundary - 0.004)
      end = Math.max(end, Math.min(boundary - 0.005, right + 0.019))
    // When the two columns touch, a single box can span
    // them both. Require a third address and either a fused Name
    // or two separate names followed by a short overhanging word.
    if (right > boundary && right < boundary + 0.07 && tail.top === word.top
      && words.some(w => /^m?w[oa]hnung/i.test(w.text) && Math.abs(w.left - next.left) < width * 0.009
        && [1, 2, 3].some(n => Math.abs((w.top - next.top) / height - n * 0.078) < 0.011))) {
      if (/^name[.:-]\p{Lu}\p{Ll}{3}/iu.test(word.text))
        end = Math.max(end, boundary + 0.013)
      else if (right < boundary + 0.022 && /^name[.:-]$/i.test(word.text)
        && words.filter(w => w.top === word.top && w.height === word.height && w.left >= word.left + word.width
          && w.left + w.width < tail.left && /^\p{Lu}\p{Ll}{2,}$/u.test(w.text)).length === 2)
        end = Math.max(end, right + 0.006)
    }
  }
  // A word outside the evidence window would leave a plausible but
  // truncated reading. Send the complete image for independent review.
  return { end, partial: end > original && (tail.left + tail.width / 2) / width >= x + 0.314 }
}

// A horizontal rule can merge with Wohnung and move its left edge.
// Follow the right edge through four address rows before isolating a
// typed pair. Keep the page spelling even when the given name is noisy.
function ruledAddressName(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  for (const label of words) {
    if (label.left < width * 0.075 || label.left > width * 0.16 || label.top < height * 0.34 || label.top > height * 0.45
      || !/^(?:[gs]t|[nm])[ae]me[.:-]?$/i.test(label.text) || label.height < height * 0.01 || label.height > height * 0.027)
      continue
    const row = words.filter(w => w.top === label.top && w.height === label.height && w.left > label.left)
      .sort((a, b) => a.left - b.left)
    const address = row.find(w => Math.abs((w.left - label.left) / width - 0.38) < 0.015 && /ng[e.:]?$/i.test(w.text))
    if (!address || address.width < width * 0.05 || address.width > width * 0.075)
      continue
    const aligned = (w: OcrWord, slot: number) => Math.abs((w.top - label.top) / height - slot * 0.079) < 0.007
      && Math.abs(w.left + w.width - address.left - address.width) < width * 0.008
    if (!words.some(w => aligned(w, 1) && Math.abs(w.left - address.left) < width * 0.008 && /ng[e.:]?$/i.test(w.text))
      || !words.some(w => aligned(w, 2) && w.left < address.left - width * 0.015 && /^\P{L}+[mw]ohnung[.:]$/iu.test(w.text))
      || !words.some(w => aligned(w, 3) && Math.abs(w.left - address.left) < width * 0.008 && /^[mw]ohnung[.:]$/i.test(w.text)))
      continue
    const [family, given, extra] = row.filter(w => w.left < address.left && !(w.conf < 40 && /^[*,]$/.test(w.text)))
    const mx = Math.round(width * 0.016)
    const my = Math.round(height * 0.005)
    if (!family || !given || extra || family.conf < 90 || given.conf < 90
      || !/^\p{Lu}\p{Ll}{3,}$/u.test(family.text) || !/^\p{Lu}\p{Ll}{2,}[.,]?$/u.test(given.text)
      || family.left - mx <= label.left + label.width || given.left < family.left + family.width + mx
      || given.left + given.width + mx > address.left
      || words.some(w => !row.includes(w) && w.left >= label.left + label.width && w.left < address.left
        && w.top >= label.top - my && w.top < label.top + label.height / 2 && /[\p{L}\d]/u.test(w.text)))
      continue
    return {
      label, position: 1, fieldOcr: family.text + ' ' + given.text,
      bounds: { x: family.left - mx, y: label.top - my, w: given.left + given.width - family.left + 2 * mx, h: label.height + 2 * my },
    }
  }
}

// A wide or off-center form may put every address outside the
// expected column. Follow three successive rows back to the heading,
// checking both the vertical pitch and the horizontal drift.
function addressGridDivider(addresses: OcrWord[], label: OcrWord, { width, height }: PngDimensions) {
  const column = addresses.filter(w => /^[mw]ohnun(?:g|\?$)/i.test(w.text)
    && Math.abs((w.left - label.left) / width - 0.39) <= 0.03).sort((a, b) => a.top - b.top)
  if (column.some(w => w.top < label.top - height * 0.02))
    return
  const [a, b, c] = column.filter(w => w.top > label.top + height * 0.05)
  if (!a || !b || !c)
    return
  const pitch = (c.top - a.top) / 2
  const drift = (c.left - a.left) / 2
  if (pitch < height * 0.072 || pitch > height * 0.084 || Math.abs(a.top - label.top - pitch) > height * 0.016
    || Math.abs(b.top - a.top - pitch) > height * 0.005 || Math.abs(drift) > width * 0.008
    || Math.abs(b.left - a.left - drift) > width * 0.004)
    return
  const edge = a.left - drift
  const complete = [a, b, c].filter(w => /^[mw]ohnung/i.test(w.text)).length
  const first = column.find(w => Math.abs(w.top - label.top) < height * 0.014)
  if (first && complete >= 2 && /^[mw]ohnung/i.test(first.text) && Math.abs(first.left - edge) < width * 0.008)
    return first.left
  if (!first && complete === 3 && /^Name[.:-]$/.test(label.text) && label.conf >= 90)
    return edge
}

// Some single-card frames have a wider left column. A damaged Name
// heading is useful only if the address column establishes the divider.
// Later addresses repeat at regular intervals down that same column.
function centeredNameLine(words: OcrWord[], { width, height }: PngDimensions) {
  const addresses = words.filter(w => /^(?:[mw]o(?:h+|d)n(?:un|n)|meohnung)/i.test(w.text))
  if (!addresses.length)
    return
  for (const label of words) {
    const x = label.left / width
    const y = label.top / height
    const low = y > 0.45
    const shifted = x < 0.075
    if (x < 0.06 || x > 0.16 || y < 0.34 || y >= 0.475)
      continue
    const grid = !low && /^[ng][ae]me[\p{P}\p{S}]{0,2}$/iu.test(label.text)
      ? addressGridDivider(addresses, label, { width, height }) : undefined
    if (!grid && x < 0.065)
      continue
    // Near the film edge, require the address beside a damaged Name
    // heading in addition to the two later rows checked below.
    if (!grid && shifted && !/^Name[.:]$/.test(label.text)
      && !(/^Mame[.:]$/.test(label.text) && addresses.some(w => /^Wohnung[.:]?$/.test(w.text)
        && Math.abs(w.top - label.top) < height * 0.012 && Math.abs((w.left - label.left) / width - 0.38) <= 0.018)))
      continue
    // A single card can sit just above the lower band. Require two
    // later address rows and rule out a second card above this one.
    if (low && (y + label.height / height / 2 >= 0.475 || words.some(w =>
      w.top / height > 0.07 && w.top / height < 0.32 && /\p{L}{3}/u.test(w.text))))
      continue
    const fused = /^(?:[Ss]t|[NnMmRr])[aä]me[-:.]\p{Lu}\p{Ll}{2,}$/u.test(label.text)
    const distorted = /^[Nn][aä]ne[:.-]\p{Lu}\p{Ll}{2,}$/u.test(label.text) && label.width > width * 0.1
    const damaged = /^(?:[sg]t|[\p{L}%])(?:ame|äme|eme|üme)(?:t|[.:,‘’“”*-]+)?$/iu.test(label.text)
    if (!grid && !distorted && !fused && !damaged && !/^(?:\p{L}[aäü](?:m|ne)[.:-]|[gn]am|namet\p{L})$/iu.test(label.text))
      continue

    // If a given name and the first address merge, measure skew
    // from the tall combined row and require two later addresses.
    const crossing = (distorted || fused) && words.some(w => w.top === label.top && w.left > label.left + width * 0.16
      && w.left < label.left + width * 0.3 && w.left + w.width > label.left + width * 0.38)
    const baseline = label.top + (crossing ? label.height / 3 : 0)
    let divider = addressDivider(addresses, label.left, baseline, { width, height }, shifted || low || crossing || (!damaged && !fused)) ?? grid
    if (!divider && /^Name[.:-]?$/.test(label.text)) {
      const repeats = words.filter(w => /^wohmung[.:]?$/i.test(w.text) && w.top > baseline)
      if (repeats.length)
        divider = addressDivider([...addresses, ...repeats], label.left, baseline, { width, height }, true)
    }
    // Slight rotation can put later address rows outside the usual
    // divider tolerance. Project back to the first row only when two
    // more printed labels agree in both spacing and horizontal drift.
    if (!divider && !low && damaged) {
      const first = words.find(w => /^wohrung[.:]?$/i.test(w.text)
        && Math.abs((w.left - label.left) / width - 0.397) < 0.008 && Math.abs(w.top - baseline) < height * 0.016)
      if (first) {
        const next = addresses.find(w => Math.abs((w.top - first.top) / height - 0.08) < 0.008
          && Math.abs(w.left - first.left) < width * 0.007)
        if (next && words.some(w => /^m?wohnung/i.test(w.text) && Math.abs((w.top - next.top) / height - 0.077) < 0.008
          && Math.abs(w.left - 2 * next.left + first.left) < width * 0.004))
          divider = first.left
      }
    }
    if (!divider)
      continue
    const line = words.filter(w => w.left > label.left + width * 0.035
      && (w.left + w.width < divider || (crossing && w.left > label.left + width * 0.16 && w.left < divider - width * 0.065 && w.top === label.top))
      && w.top >= label.top - height * 0.018 && w.top <= label.top + height * 0.006 && /\p{L}/u.test(w.text))
    const first = line.sort((a, b) => a.left - b.left).find(w => /\p{L}{2}/u.test(w.text) && (distorted || fused || /^\p{Lu}\p{Ll}{3,}\p{Lu}\p{Ll}{2,}$/u.test(w.text)
      || line.some(v => v !== w && v.top === w.top && v.height === w.height && (v.left >= w.left + w.width || w.left >= v.left + v.width))))
    if (first && first.top / height < 0.475)
      return { label, x, y: first.top / height, divider: divider / width, fused: fused || distorted || line.some(w => w.top === first.top && /\d/u.test(w.text)) }
  }
}

// A cursive descender can continue below its OCR line. Allow for it
// on a confirmed row, but never follow a box spanning multiple rows.
function cursiveBottom(line: OcrWord, height: number, bottom: number) {
  if (line.height < height * 0.022 || line.height > height * 0.035)
    return bottom
  const margin = Math.round(height * (line.height >= height * 0.026 ? 0.009 : 0.004))
  return Math.max(bottom, Math.min(bottom + Math.round(height * 0.02), line.top + line.height + margin))
}

// On the larger application cards, even a missing address column
// leaves a measurable grid of cancellation headings below the name.
// Recover only the field. The words on this line can be badly damaged.
function cancellationColumn(words: OcrWord[], { width, height }: PngDimensions, projected = false): FieldRegion | undefined {
  const matches: FieldRegion[] = []
  for (const strike of words) {
    const x = strike.left / width
    const y = strike.top / height
    if (x < 0.06 || x > 0.21 || y < 0.52 || y > 0.63 || !/[sſf]tr\p{L}{1,5}en/iu.test(strike.text))
      continue
    const reason = words.find(w => /^wege?n\b/i.test(w.text) && w.top === strike.top
      && Math.abs((w.left - strike.left) / width - 0.063) < 0.011)
    if (!reason)
      continue
    const column = words.filter(w => Math.abs(w.left - strike.left) < width * 0.012)
    const at = (offset: number, pattern: RegExp) => column.some(w => pattern.test(w.text)
      && Math.abs((strike.top - w.top) / height - offset) < 0.008)
    const admission = at(0.15, /^geb/i) && at(0.132, /^mitgl/i) && at(0.11, /^aufnahme/i)
    // On a shifted card the earlier projection may point at the
    // birth row. Check the address grid against both cancellation
    // rows before replacing an existing field.
    if (projected || (x > 0.16 && !admission)) {
      const addresses = words.filter(w => /^w[oa]hnung/i.test(w.text)
        && Math.abs((w.left - strike.left) / width - 0.39) < 0.012)
      if (!addresses.some(w => Math.abs(w.top - strike.top + height * 0.029) < height * 0.008
        && addresses.some(v => Math.abs(v.left - w.left) < width * 0.008
          && Math.abs(v.top - strike.top - height * 0.049) < height * 0.008)))
        continue
    }
    const restored = at(-0.049, /^[ze]ur[üä](?:ck|d)ge[nu]ommen/i)
    if (!restored && !at(-0.049, /^zurü(?:ck|d)genommer\b/i))
      continue
    const lines = [
      at(0.018, /^\p{L}u[ft]gehob/iu),
      at(0.035, /^[au]u[sſf][sſfc]/i),
      at(0.053, /^\p{L}e[lt]ö[sſf]ch/iu),
      at(0.071, /^\p{L}u[sſf]tri/iu),
      at(0.089, /^\p{L}iederau/iu),
      at(0.106, /^\p{L}[ufn][fn].?ahme/iu),
    ]
    // Require an extra heading when the grid sits high on the film
    // or the end of Zurückgenommen is damaged.
    const minimum = /^wegn/i.test(reason.text) ? 5 : y < 0.54 || !restored ? 4 : 3
    if (lines.filter(Boolean).length < minimum)
      continue
    const row = words.filter(w => Math.abs(y - w.top / height - 0.19) < 0.016
      && w.left / width >= x - 0.018 && w.left / width < x + 0.36 && /\p{L}{2}/u.test(w.text))
    const label = row.find(w => w.left / width < x + 0.022)
    if (!label || !row.some(w => w.left >= label.left + label.width && w.left / width >= x + 0.04))
      continue
    const left = Math.min(label.left, strike.left) + Math.round(width * 0.006)
    // When both names sit above the heading, keep the capitals and
    // leave the occupation underneath out of the handwriting line.
    const divider = addressDivider(words.filter(w => /^wohnung/i.test(w.text)), label.left, label.top, { width, height }, true)
    const raised = row.find(w => label.top - w.top > height * (divider ? 0.008 : 0.012)
      && w.left > label.left + width * 0.04 && row.some(v => v.top === w.top && v.left >= w.left + w.width))
    const tall = admission && x > 0.16 && label.height > height * 0.028 && label.height < height * 0.04
      && row.filter(w => w.top === label.top && w.height === label.height && w.left > label.left + label.width).length >= 2
    const top = tall ? label.top - Math.round(height * 0.007)
      : raised ? raised.top - Math.round(height * 0.016)
      : strike.top - Math.round(height * (projected && label.top < strike.top - height * 0.19 ? 0.22 : 0.214))
    const end = raised && divider ? divider - Math.round(width * 0.012) : Math.round((x + 0.394) * width)
    let bottom = top + Math.round(height * 0.046)
    if (!raised && row.some(w => w.top === label.top && w.height === label.height
      && w.left >= label.left + label.width && w.left + w.width < end))
      bottom = cursiveBottom(label, height, bottom)
    matches.push({ label, position: 1, bounds: {
      x: left, y: top, w: end - left, h: bottom - top,
    } })
  }
  return matches.length === 1 ? matches[0] : undefined
}

// On the compact form the name is about six line spacings above
// Gestrichen. Confirm the scale from the monthly report and the next
// address in the other column before following a damaged Name label.
function compactCancellation(words: OcrWord[], { width, height }: PngDimensions) {
  for (const strike of words) {
    if (strike.top < height * 0.41 || strike.top > height * 0.52 || strike.left < width * 0.12 || strike.left > width * 0.23
      || !/^[gs]e[sſf]tr\p{L}{1,4}en\b/iu.test(strike.text)
      || !words.some(w => w.top === strike.top && /^wegen\b/i.test(w.text)
        && Math.abs(w.left - strike.left - width * 0.048) < width * 0.005))
      continue
    const restored = words.find(w => /^[zsb]urü(?:ck?|d)genommen/i.test(w.text)
      && Math.abs(w.left - strike.left) < width * 0.009 && Math.abs((w.top - strike.top) / height - 0.044) < 0.005)
    if (!restored)
      continue
    const report = words.find(w => /^monatsmeld/i.test(w.text)
      && Math.abs((w.left - strike.left) / width - 0.317) < 0.012 && Math.abs((w.top - strike.top) / height - 0.03) < 0.006)
    if (!report || !words.some(w => /^wohnung\b/i.test(w.text) && Math.abs(w.left - report.left) < width * 0.007
      && Math.abs((w.top - report.top) / height - 0.027) < 0.005))
      continue
    const label = words.find(w => /^\p{L}ame\b/iu.test(w.text) && Math.abs(w.left - strike.left) < width * 0.02
      && Math.abs((strike.top - w.top) / height - 0.165) < 0.009)
    if (!label)
      continue
    const line = words.filter(w => w.top === label.top && w.height === label.height && w.left >= label.left + label.width
      && w.left + w.width < report.left - width * 0.015 && /\p{L}{2}/u.test(w.text))
    if (line.some(w => w.left < label.left + width * 0.14 && line.some(v => v.left >= w.left + w.width
      && v.left > label.left + width * 0.17)))
      return { label, divider: report.left / width }
  }
}

// On centered application cards the cancellation reason and the
// withdrawal heading survive even when OCR joins the entire name.
// Check the opposite column and row spacing before projecting a field.
function centeredCancellation(words: OcrWord[], { width, height }: PngDimensions) {
  for (const strike of words) {
    const x = strike.left / width
    const y = strike.top / height
    if (x < 0.085 || x > 0.16 || y < 0.53 || y > 0.64 || !/^[gs]e[sſf]tr\p{L}{1,4}en\b/iu.test(strike.text))
      continue
    const restored = words.find(w => /^[zsb]urü(?:ck?|d)genommen/i.test(w.text)
      && Math.abs(w.left - strike.left) < width * 0.009 && Math.abs((w.top - strike.top) / height - 0.045) < 0.006)
    if (!restored || !words.some(w => w.top === strike.top && /^wegen\b/i.test(w.text)
      && Math.abs((w.left - strike.left) / width - 0.053) < 0.005))
      continue
    for (const label of words) {
      if (Math.abs(label.left / width - x) > 0.017 || Math.abs(y - label.top / height - 0.184) > 0.009
        || !/\p{L}{2}/u.test(label.text))
        continue
      // On the narrower version, a merged pair may be the only word
      // beside Name. Check the right column on two separate rows.
      if (/^\p{L}ame[.:]?$/iu.test(label.text) && words.some(w => /^wiederau/i.test(w.text)
        && Math.abs(w.left - strike.left) < width * 0.01 && Math.abs(w.top - strike.top + height * 0.086) < height * 0.008)) {
        const side = words.find(w => /^[wm]ohnung/i.test(w.text) && Math.abs(w.top - restored.top) < height * 0.006
          && Math.abs((w.left - strike.left) / width - 0.342) < 0.01)
        if (side && words.some(w => /^monatsmeld/i.test(w.text) && Math.abs(w.left - side.left) < width * 0.009
          && Math.abs(w.top - strike.top - height * 0.014) < height * 0.006)
          && words.some(w => w.top === label.top && Math.abs(w.left - side.left) < width * 0.01 && /\p{L}{3}/u.test(w.text))
          && words.some(w => w.top === label.top && w.height === label.height && w.left > label.left + label.width
            && w.width > width * 0.16 && w.left + w.width < side.left && /\p{L}{6}/u.test(w.text)))
          return { label, divider: side.left / width }
      }
      if (/^b/i.test(restored.text))
        continue
      const divider = words.find(w => Math.abs(w.top - label.top) < height * 0.01
        && Math.abs(w.left / width - x - 0.376) < 0.014 && /\p{L}{3}/u.test(w.text))
      if (!divider || label.left + label.width >= divider.left)
        continue
      const fused = label.width > width * 0.23 && /\p{L}{5}/u.test(label.text)
      const row = words.filter(w => w.top === label.top && w.height === label.height && w.left >= label.left + label.width
        && w.left + w.width < divider.left && /\p{L}{3}/u.test(w.text))
      if (fused || row.some(a => row.some(b => b.left >= a.left + a.width)))
        return { label, divider: divider.left / width }
    }
  }
}

// On some stacked forms the cancellation heading is wider and the
// name label joins the surname. Use the application and address on
// one baseline to confirm the scale before following the fused box.
function stackedApplicationRow(words: OcrWord[], strike: OcrWord, { width, height }: PngDimensions) {
  if (!/^gestrichen\b/i.test(strike.text))
    return
  const x = (w: OcrWord) => (w.left - strike.left) / width
  const up = (w: OcrWord) => (strike.top - w.top) / height
  if (!words.some(w => w.top === strike.top && w.left >= strike.left + strike.width
    && /^wegen\b/i.test(w.text) && Math.abs(x(w) - 0.057) < 0.004)
    || !words.some(w => /^zurückgenommen\b/i.test(w.text) && Math.abs(x(w)) < 0.008 && Math.abs(up(w) + 0.044) < 0.007))
    return
  const entry = words.find(w => /^auf(?:na|un)hme\b/i.test(w.text) && Math.abs(x(w)) < 0.008 && Math.abs(up(w) - 0.098) < 0.008)
  if (!entry || !words.some(w => w.top === entry.top && /^beantragt\b/i.test(w.text) && Math.abs(x(w) - 0.04) < 0.008))
    return
  const address = words.find(w => w.top === entry.top && /^wohnunge?\b/i.test(w.text) && Math.abs(x(w) - 0.323) < 0.012)
  if (!address)
    return
  const rows = words.filter(w => Math.abs(up(w) - 0.18) < 0.009 && Math.abs(x(w)) < 0.018
    && w.width > width * 0.1 && /\p{L}{3}/u.test(w.text)
    && words.some(v => v.top === w.top && v.height === w.height && v.left > w.left + w.width
      && x(v) > 0.14 && v.left + v.width < address.left - width * 0.03 && /\p{L}{3}/u.test(v.text)))
  if (rows.length === 1)
    return { top: rows[0]!.top, divider: address.left / width - 0.012 }
}

// On short two-column forms the cancellation entry and the monthly
// report bracket the last address. Their spacing fixes the scale even
// when the Name and Gestrichen headings are both damaged.
function cancellationNameRow(words: OcrWord[], strike: OcrWord, { width, height }: PngDimensions) {
  const x = (w: OcrWord) => (w.left - strike.left) / width
  const y = (w: OcrWord) => (w.top - strike.top) / height
  if (!/\p{L}{5}/u.test(strike.text) || strike.width > width * 0.055)
    return
  const address = words.find(w => /^wohnu?ng[.:]?$/i.test(w.text)
    && Math.abs(x(w) - 0.323) < 0.012 && Math.abs(y(w) - 0.033) < 0.008)
  if (!address || !words.some(w => /\p{L}{4,}me[lt]dg[.:]?$/iu.test(w.text)
    && Math.abs(w.left - address.left) < width * 0.008 && Math.abs(y(w) - 0.074) < 0.009
    && words.some(v => /^gau[.:]?$/i.test(v.text) && v.top === w.top
      && Math.abs((v.left - w.left) / width - 0.055) < 0.008)))
    return

  const row = words.filter(w => Math.abs(y(w) + 0.171) < 0.012 && x(w) > 0.034 && x(w) < 0.26
    && w.left + w.width < address.left && /\p{L}{3}/u.test(w.text))
  const starts = row.filter(a => x(a) < 0.14 && row.some(b => x(b) > 0.14
    && a.left + a.width < b.left && a.top === b.top && a.height === b.height))
  if (starts.length !== 1)
    return
  const first = starts[0]!
  // The last word can end in the vertical rule itself. Otherwise
  // allow for the slant between this row and the address below.
  const rule = row.find(w => w.top === first.top && w.text.endsWith('|')
    && Math.abs((w.left + w.width - strike.left) / width - 0.295) < 0.015)
  const divider = rule ? (rule.left + rule.width) / width + 0.01 : address.left / width - 0.012
  if (!rule && row.some(w => w.top === first.top && w.left + w.width > (divider - 0.01) * width))
    return
  return { top: first.top, divider }
}

// On centered two-column forms the application and reapplication
// rows follow the number. Use their spacing to identify the name when
// the first heading is lost. Only return geometry for this projection.
function applicationName(words: OcrWord[], { width, height }: PngDimensions, fragment?: OcrWord): FieldRegion | undefined {
  const matches: FieldRegion[] = []
  // When the application headings are unreadable, the cancellation
  // and withdrawal lines can independently locate the same column.
  const strike = words.find(w => /^gestrichen\b/i.test(w.text)
    && words.some(v => v.top === w.top && /^wegen\b/i.test(v.text) && Math.abs((v.left - w.left) / width - 0.063) < 0.012)
    && words.some(v => /^zurückgenommen/i.test(v.text) && Math.abs(v.left - w.left) < width * 0.009
      && Math.abs((v.top - w.top) / height - 0.044) < 0.009))
  for (const repeat of words) {
    const x = repeat.left / width
    const y = repeat.top / height
    const heading = /^[wmq]iederau[fſ]n?[.,:]/i.test(repeat.text)
    const projected = !heading && strike && Math.abs(repeat.left - strike.left) < width * 0.009
      && Math.abs((strike.top - repeat.top) / height - 0.092) < 0.008
    const damagedHeading = /^wieder[ao]uf[tſ]$/i.test(repeat.text)
    if (x < 0.09 || x > 0.16 || y < 0.45 || y > 0.57 || (!projected && !damagedHeading && !heading))
      continue
    const above = words.filter(w => Math.abs(w.left - repeat.left) < width * 0.009)
    const application = above.some(w => /^auf[nr]ahme/i.test(w.text)
      && Math.abs((repeat.top - w.top) / height - 0.021) < 0.009)
    const entry = application || above.some(w => Math.abs((repeat.top - w.top) / height - 0.022) < 0.008)
    const request = words.some(w => w.top === repeat.top && /^beantra/i.test(w.text)
      && Math.abs((w.left - repeat.left) / width - 0.05) < (/^beantragtam/i.test(w.text) ? 0.018 : 0.012))
    const number = words.some(w => /^[1-9]\d{4,7}[.,]?$/.test(w.text)
      && Math.abs((w.left - repeat.left) / width - 0.06) < 0.012
      && Math.abs((repeat.top - w.top) / height - 0.042) < 0.009)
    // Monthly reports repeat below the right-hand address heading.
    // They can confirm the form when the admission row has vanished.
    const report = fragment ? /^m\p{L}{3,6}me[il]dg[.:]?$/iu : /^m\p{L}{3,6}meldg[.:]?$/iu
    const reports = fragment || (damagedHeading && number)
      ? words.filter(w => report.test(w.text) && Math.abs((w.left - repeat.left) / width - 0.38) < 0.018
        && (!fragment || Math.abs(w.left - fragment.left) < width * 0.009))
      : []
    const repeated = reports.some(a => Math.abs((a.top - repeat.top) / height - (fragment ? 0.105 : 0.03)) < 0.01
      && reports.some(b => Math.abs(b.left - a.left) < width * 0.009 && Math.abs((b.top - a.top) / height - 0.077) < 0.01))
    if (fragment) {
      // A later pair of monthly reports identifies the address column
      // even when its first report was mistaken for a second Zuname.
      const damagedRequest = words.some(w => w.top === repeat.top && /^be[ao]ntr[ao]gt/i.test(w.text)
        && Math.abs((w.left - repeat.left) / width - 0.05) < 0.012)
      if (!heading || !entry || !repeated || (!request && !damagedRequest)
        || Math.abs((fragment.top - repeat.top) / height - 0.025) > 0.009)
        continue
    }
    else if (projected ? !entry || !number : damagedHeading ? !repeated : !entry || (!request && !number))
      continue

    for (const label of words) {
      const top = label.top / height
      if (top < 0.34 || top > 0.45 || Math.abs(y - top - 0.105) > 0.012
        || Math.abs(label.left / width - x) > 0.026 || !/\p{L}/u.test(label.text))
        continue
      const row = words.filter(w => w.top === label.top && w.height === label.height && w.left >= label.left + label.width)
      const direct = projected ? undefined : row.find(w => Math.abs(w.left / width - x - 0.375) < 0.022)
      const divider = direct?.left
        ?? addressDivider(words.filter(w => /^[mw]ohnung/i.test(w.text)), repeat.left, label.top, { width, height }, projected)
      if (!divider || (fragment && (!direct || Math.abs(fragment.left - divider) > width * 0.009))
        || ((damagedHeading || fragment) && !reports.some(w => Math.abs(w.left - divider) < width * 0.009)))
        continue
      const line = row.filter(w => w.left >= repeat.left + 0.035 * width && /\p{L}{2}/u.test(w.text)
        && (w.left + w.width < divider || (projected && w.left < divider - width * 0.07 && w.left + w.width < divider + width * 0.07)))
      // Dense cursive can decode as digits. Keep the field for a
      // fresh reading only when both application labels survive.
      const damaged = application && request && line.length === 1 && row.some(w => /^\p{L}\d{3,}$/u.test(w.text)
        && w.left > repeat.left + width * 0.035 && w.left + w.width < line[0]!.left)
      const fused = label.width > width * (number && request ? 0.11 : 0.12) && /\p{L}{5}/u.test(label.text)
      const joined = line.length === 1 && /^\p{Lu}\p{Ll}{3,}\p{Lu}\p{Ll}{2,}$/u.test(line[0]!.text)
      // A large box can span both names, occasionally even the label.
      // Require both application headings and two distinct capitals.
      const merged = application && request && (fused
        ? label.width > width * 0.24 && label.left + label.width < divider && /\p{Lu}\p{Ll}{3,}\p{Lu}\p{Ll}{2,}/u.test(label.text)
        : line.length === 1 && /^nam[ie][.:-]$/i.test(label.text) && line[0]!.width > width * 0.11
          && /^\p{Lu}[\p{Ll}\d]{4,}\p{Lu}\p{Ll}{2,}$/u.test(line[0]!.text))
      const pair = line.some(a => line.some(b => b.left >= a.left + a.width))
      if (!merged && (!line.length || !(fused || joined || damaged || pair)))
        continue
      const left = Math.min(label.left, repeat.left) + Math.round(width * (fused ? -0.01 : 0.008))
      const start = label.top - Math.round(height * 0.022)
      // Tall cursive strokes can overlap the next printed line.
      const padding = label.height > height * 0.03 ? 0.009 : 0.004
      const bottom = label.top + Math.round(Math.min(height * 0.045, Math.max(height * 0.032, label.height + height * padding)))
      matches.push({
        label, position: 1,
        bounds: { x: left, y: start, w: divider - Math.round(width * 0.007) - left, h: bottom - start },
      })
    }
  }
  return matches.length === 1 ? matches[0] : undefined
}

// When Name is lost, two later address rows independently establish
// the spacing back to re-entry. Check an intervening printed heading
// and require a single pair on the predicted line.
function shortFormPair(words: OcrWord[], column: OcrWord[], reentry: OcrWord, { width, height }: PngDimensions): FieldRegion | undefined {
  const addresses = column.filter(w => /^m?wohnung/i.test(w.text) && w.top > reentry.top)
  const matches: FieldRegion[] = []
  // Two address rows below a damaged short-form re-entry label
  // establish the pitch. A merged first word also needs the member
  // number heading and the entry date heading on the same line.
  if (/^[mb]{1,2}iedereingett/i.test(reentry.text)) {
    const addresses = words.filter(w => /^m?w[oe]hnung/i.test(w.text) && Math.abs(w.left - reentry.left) < width * 0.025)
    const entry = column.some(w => /^mitgl/i.test(w.text) && Math.abs((reentry.top - w.top) / height - 0.062) < 0.009
      && words.some(v => /^eingetr/i.test(v.text) && v.top === w.top && Math.abs((v.left - w.left) / width - 0.172) < 0.015))
    for (const last of addresses) {
      const pitch = (last.top - reentry.top) / 5
      if (pitch < height * 0.029 || pitch > height * 0.033
        || !addresses.some(w => Math.abs(w.top - reentry.top - 3 * pitch) < pitch * 0.2))
        continue
      for (const label of column) {
        if (Math.abs(label.top - reentry.top + 5 * pitch) > pitch * 0.65)
          continue
        const row = words.filter(w => w !== label && w.top === label.top && w.height === label.height
          && w.left > label.left + width * 0.04 && w.left + w.width < label.left + width * 0.36 && /\p{L}{2}/u.test(w.text))
        const merged = entry && label.width > width * 0.1
        if (merged ? row.length !== 1 : !/^[bn]ame/i.test(label.text) || row.length !== 2)
          continue
        const x = label.left + Math.round(width * (merged ? -0.008 : 0.012))
        const y = Math.round(Math.min(label.top, reentry.top - 5 * pitch) - height * (merged ? 0.021 : 0.026))
        const h = label.top + Math.round(height * 0.028) - y
        matches.push({ label: reentry, position: 1, bounds: { x, y, w: Math.round(width * 0.365), h } })
      }
    }
  }
  for (const last of addresses) {
    const pitch = (last.top - reentry.top) / 5
    if (pitch < height * 0.028 || pitch > height * 0.033
      || !addresses.some(w => Math.abs(w.top - reentry.top - 3 * pitch) < pitch * 0.18))
      continue
    const top = reentry.top - 5 * pitch
    if (reentry.left < width * 0.23 && !column.some(w => /^[g6]\.d[.:]?$/i.test(w.text)
      && Math.abs(w.top - top - pitch) < pitch * 0.22))
      continue
    if (!column.some(w => (/^stand?[.:]?$/i.test(w.text) && Math.abs(w.top - top - 2 * pitch) < pitch * 0.22)
      || (/^mitgl/i.test(w.text) && Math.abs(w.top - top - 3 * pitch) < pitch * 0.22)))
      continue
    const row = words.filter(w => w.left > reentry.left + width * 0.045 && w.left < reentry.left + width * 0.33
      && w.height <= height * 0.045 && w.top >= top - height * 0.02 && w.top <= top + height * 0.009 && /\p{L}{2}/u.test(w.text))
    for (const first of row) {
      if (first.left > reentry.left + width * 0.115 || !row.some(w => w.top === first.top
        && w.height === first.height && w.left >= first.left + first.width))
        continue
      const x = reentry.left + Math.round(width * 0.02)
      const y = first.top - Math.round(height * 0.013)
      const bottom = Math.max(first.top + first.height + height * 0.006, top + height * 0.034)
      matches.push({
        label: reentry, position: 1,
        bounds: { x, y, w: Math.min(width - x, Math.round(width * 0.365)), h: Math.round(bottom) - y },
      })
    }
  }
  return matches.length === 1 ? matches[0] : undefined
}

// On the service form the name spans two narrow address columns.
// Confirm both columns and the military service lines at the foot.
function serviceCardName(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  const matches: FieldRegion[] = []
  for (const label of words) {
    if (label.left < width * 0.16 || label.left > width * 0.31 || label.top < height * 0.35 || label.top > height * 0.45
      || !/^\p{L}ame[.:]?$/iu.test(label.text))
      continue
    const near = (x: number, y: number, pattern: RegExp) => words.some(w => pattern.test(w.text)
      && Math.abs(w.left - label.left - width * x) < width * 0.012
      && Math.abs(w.top - label.top - height * y) < height * 0.009)
    if (!near(0, 0.066, /^ausgeschieden/i) || !near(0, 0.082, /^wiederaufg/i)
      || !near(0, 0.173, /^wohnung/i) || !near(0.168, 0.173, /^wohnung/i)
      || !near(0, 0.277, /^zur\b/i) || !near(0.028, 0.277, /^wehrmacht/i) || !near(0, 0.295, /^dienstzeit/i))
      continue
    const name = words.filter(w => Math.abs(w.top - label.top) < height * 0.01 && /\p{L}{3}/u.test(w.text)
      && w.left >= label.left + label.width && w.left + w.width < label.left + width * 0.35)
    if (!name.some(w => w.left < label.left + width * 0.12) || !name.some(w => w.left > label.left + width * 0.17))
      continue
    const x = label.left + Math.round(width * 0.015)
    const y = label.top - Math.round(height * 0.014)
    matches.push({ label, position: 1, bounds: { x, y, w: Math.round(width * 0.34), h: Math.round(height * 0.047) } })
  }
  return matches.length === 1 ? matches[0] : undefined
}

// On compact cards re-entry is the third row. The membership
// number may be typed between the first two printed headings.
function compactNames(words: OcrWord[], column: OcrWord[], again: OcrWord, { width, height }: PngDimensions): FieldRegion[] {
  const matches: FieldRegion[] = []
  const card = column.some(w => /-karte$/i.test(w.text) && w.top > height * 0.68)
    && column.some(w => /^[o0]\.[g6]/i.test(w.text) && w.top > height * 0.59)
  for (const member of column) {
    if (Math.abs(again.top - member.top - height * 0.04) > height * 0.012)
      continue
    // A damaged membership number can still have a dated entry
    // beside it. Use both cues when the heading and name merged.
    const dated = /^mi/i.test(member.text) && words.some(w => w.top === member.top
      && Math.abs(w.left - member.left - width * 0.2) < width * 0.025 && /^e?ing[et]/i.test(w.text))
      && words.some(w => w.top === member.top && Math.abs(w.left - member.left - width * 0.265) < width * 0.024
        && /^\d{2,4}[.,]\d{2}$/.test(w.text))
    if (!dated && !card && !/^mit?gl/i.test(member.text) && !words.some(w => w.top === member.top
        && w.left > member.left + width * 0.045 && w.left < member.left + width * 0.15 && /^\d{5,8}$/.test(w.text)))
      continue
    for (const label of column) {
      const merged = dated && label.width > width * 0.17 && /^\p{Ll}{1,3}\p{Lu}\p{Ll}{5,}$/u.test(label.text)
      if (Math.abs(member.top - label.top - height * 0.035) > height * 0.008
        || (!merged && !/^\p{L}{3,5}[:.-]?$/u.test(label.text) && !/^\p{L}me\p{Lu}\p{Ll}{3,}$/u.test(label.text))
        || !words.some(w => w.top === label.top && w.left > label.left + width * 0.06
          && w.left < label.left + width * 0.31 && /\p{L}{2}/u.test(w.text)))
        continue
      const x = label.left + Math.round(width * 0.019)
      const y = label.top - Math.round(height * 0.015)
      const bottom = Math.min(member.top + height * 0.01, label.top + Math.max(height * 0.035, label.height + height * 0.012))
      matches.push({ label, position: 1, bounds: { x, y, w: Math.round(width * 0.355), h: Math.round(bottom) - y } })
    }
  }
  return matches
}

function portraitGroup(group: OcrWord, words: OcrWord[], width: number) {
  return /^ortsgruppe[.:]?$/i.test(group.text) && group.left >= width * 0.18 && group.left <= width * 0.32
    && !words.some(w => (w.left > group.left + width * 0.38 || w.left < group.left - width * 0.04) && /\p{L}{2}/u.test(w.text))
}

// The single-column portraits with and without a birth row share the
// same five lines from Ortsgruppe to Ausgetreten. The membership stamp
// is halfway down this block, even when the name is illegible.
function portraitNumber(words: OcrWord[], { width, height }: PngDimensions): NumberRegion | undefined {
  const groups = words.filter(w => portraitGroup(w, words, width) && w.conf >= 80
    && w.top >= height * 0.46 && w.top <= height * 0.58)
  const group = groups[0]
  if (!group || groups.length !== 1)
    return
  const column = words.filter(w => Math.abs(w.left - group.left) < width * 0.014 && w.conf >= 60)
  const exits = column.filter(w => /^\p{L}{1,2}sgetreten/iu.test(w.text) && w.top > group.top)
  const exit = exits[0]
  if (!exit || exits.length !== 1)
    return
  const origin = group.top
  const pitch = (exit.top - origin) / 4
  if (pitch < height * 0.027 || pitch > height * 0.043)
    return
  function at(index: number, pattern: RegExp) {
    const row = column.filter(w => Math.abs(w.top - origin - pitch * index) <= pitch * 0.35 && pattern.test(w.text))
    return row.length === 1 ? row[0] : undefined
  }
  const member = at(2, /^mi\p{L}/iu)
  const portraitEntry = at(3, /^einge/i)
  if (!member || !at(1, /^\p{P}?[gh]/iu) || !portraitEntry)
    return
  const [value, extra] = words.filter(w => w !== member && w.top === member.top && w.height === member.height)
  if (!value || extra || value.conf < 60 || value.left < member.left + member.width
    || value.left - member.left < width * 0.09 || value.left - member.left > width * 0.16
    || !/^\d{5,8}$/.test(value.text) || membershipDigits(value.text) !== value.text
    || value.width / value.text.length < width * 0.01 || value.width / value.text.length > width * 0.019)
    return
  return {
    position: 1, digits: value.text, confidence: value.conf, requiresCheck: true, portraitEntry,
    bounds: { x: value.left, y: value.top, w: value.width, h: value.height },
  }
}

// On the portrait without a birth row, Stand follows Name directly.
// Wohnung has two lines. Ortsgruppe is half way down to the exit.
function localGroupPortrait(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  const matches: FieldRegion[] = []
  for (const group of words) {
    if (!portraitGroup(group, words, width))
      continue
    const column = words.filter(w => Math.abs(w.left - group.left) < width * 0.014)
    for (const label of column) {
      const pitch = (group.top - label.top) / 4
      if (pitch < height * 0.034 || pitch > height * 0.04 || label.top < height * 0.32
        || label.top > height * 0.42 || !/\p{L}{2}/u.test(label.text))
        continue
      const at = (slot: number, pattern: RegExp) => column.find(w =>
        Math.abs(w.top - label.top - slot * pitch) < pitch * 0.34 && pattern.test(w.text))
      const stand = at(1, /^stand/i)
      const member = at(6, /^mi/i)
      if (!stand || !member || !at(2, /^w\p{L}{3,}ng/iu) || !at(5, /^g/i) || !at(7, /^einge/i)
        || !at(8, /^\p{L}{1,2}sgetreten/iu) || !words.some(w => w.top === member.top && /^\d{5,8}$/.test(w.text)
          && Math.abs((w.left - member.left) / width - 0.135) < 0.02))
        continue
      const [first, last, extra] = words.filter(w => w.top === label.top && w.height === label.height && w.left >= label.left + label.width
        && w.left + w.width < label.left + width * 0.36 && /\p{L}{2}/u.test(w.text))
        .sort((a, b) => a.left - b.left)
      if (!first || !last || extra || first.left + first.width > last.left)
        continue
      const x = label.left + Math.round(width * 0.018)
      const y = label.top - Math.round(height * 0.014)
      // A tall downstroke can cross the first rule and touch Stand.
      const bottom = label.height > height * 0.028
        ? Math.min(stand.top + Math.round(height * 0.008), label.top + Math.round(height * 0.055))
        : Math.min(stand.top - 1, label.top + Math.round(height * 0.042))
      matches.push({ label, position: 1, bounds: { x, y, w: Math.round(width * 0.35), h: bottom - y } })
    }
  }
  return matches.length === 1 ? matches[0] : undefined
}

// A lost exit row can leave the first four headings and both
// district and membership labels intact on the same vertical grid.
function portraitGrid(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  const matches: FieldRegion[] = []
  for (const label of words) {
    if (label.left >= width * 0.16 && label.left < width * 0.32 && label.top > height * 0.35 && label.top < height * 0.435
      && /^(?:nime|rame)[.:]?$/i.test(label.text)) {
      // On a tilted card the member number can be outside the
      // heading column. Follow the slope up through Stand and Wohnung.
      for (const member of words) {
        const pitch = (member.top - label.top) / 8
        if (!/^mit[ge]l[.-]?nr/i.test(member.text) || pitch < height * 0.026 || pitch > height * 0.031
          || Math.abs(member.left - label.left) > width * 0.035)
          continue
        const row = (slot: number, pattern: RegExp) => words.some(w => pattern.test(w.text)
          && Math.abs(w.top - label.top - pitch * slot) < pitch * 0.24
          && Math.abs(w.left - label.left - (member.left - label.left) * slot / 8) < width * 0.01)
        if (!row(2, /^stand/i) || !row(3, /^[wk]ohnung/i))
          continue
        const pair = words.filter(w => w.top === label.top && w.height === label.height
          && w.left > label.left + width * 0.05 && w.left + w.width < label.left + width * 0.36 && /[\p{L}\d]{2}/u.test(w.text))
        if (pair.length !== 2 || !pair.some(w => /^\p{Lu}\p{Ll}{3,}$/u.test(w.text)))
          continue
        const x = label.left + Math.round(width * 0.013)
        const y = label.top - Math.round(height * 0.012)
        matches.push({ label, position: 1, bounds: { x, y, w: Math.round(width * 0.36), h: Math.round(height * 0.044) } })
      }
    }
    if (label.left < width * 0.16 || label.left > width * 0.36 || label.top < height * 0.35 || label.top > height * 0.46
      || !/^Name(?:\p{Lu}|\P{L}*)$/u.test(label.text))
      continue
    const column = words.filter(w => Math.abs(w.left - label.left) < width * 0.018)
    for (const birth of column) {
      const pitch = birth.top - label.top
      if (pitch < height * 0.023 || pitch > height * 0.034 || !/^geb/i.test(birth.text))
        continue
      const at = (slot: number, pattern: RegExp, tolerance: number, step = pitch) => column.some(w => pattern.test(w.text)
        && Math.abs(w.top - label.top - step * slot) < step * tolerance)
      // A raised birth date can shorten the first interval. Measure
      // across all nine rows when the lower headings confirm the grid.
      const regular = at(2, /^stand/i, 0.35) && at(3, /^wohnung/i, 0.4)
        && at(6.2, /^gau\b/i, 0.6) && at(7.2, /^mitgl/i, 0.6)
      if (!regular && !column.some((again) => {
        const step = (again.top - label.top) / 9
        return /^wiedereingetreten/i.test(again.text) && step > pitch && step < pitch * 1.25 && step < height * 0.034
          && at(2, /^stand/i, 0.3, step) && at(3, /^wohnung/i, 0.4, step)
          && at(6, /^\P{L}?gau\b/iu, 0.35, step) && at(7, /^mitgl/i, 0.35, step)
      }))
        continue
      const x = label.left + Math.round(width * 0.013)
      const y = label.top - Math.round(height * 0.012)
      matches.push({ label, position: 1, bounds: { x, y, w: Math.round(width * 0.36), h: birth.top - y } })
    }
  }
  return matches.length === 1 ? matches[0] : undefined
}

// A tall cursive line can absorb both the heading and the notice
// above it. Measure back from the birth row only when the lower
// grid and either the stamp or both district and number survive.
function cursivePortrait(words: OcrWord[], column: OcrWord[], again: OcrWord, { width, height }: PngDimensions) {
  const matches: FieldRegion[] = []
  for (const birth of column) {
    const pitch = (again.top - birth.top) / 9
    if (pitch < height * 0.023 || pitch > height * 0.033 || birth.top < height * 0.39 || birth.top > height * 0.48)
      continue
    const at = (slot: number) => column.find(w => Math.abs(w.top - birth.top - pitch * slot) < pitch * 0.44)
    const district = at(5)
    if (!at(1) || !at(3.6) || !district)
      continue
    const hand = words.find(w => w.height > height * 0.04 && w.height < height * 0.07
      && w.left > birth.left + width * 0.10 && w.left + w.width < birth.left + width * 0.365
      && w.top < birth.top - pitch * 1.5 && w.top > birth.top - pitch * 3.1
      && w.top + w.height > birth.top - pitch * 1.5 && /\p{L}{3}/u.test(w.text))
    if (!hand)
      continue
    const stamped = words.some(w => /^kartei$/i.test(w.text) && Math.abs(w.left - birth.left) < width * 0.045
      && w.top < hand.top && hand.top - w.top < pitch * 1.5
      && words.some(v => v.top === w.top && /^berichtigt/i.test(v.text) && Math.abs(v.left - w.left - width * 0.065) < width * 0.02))
    const member = at(6)
    if (!stamped && (!member || !at(-1)
      || !words.some(w => w.top === district.top && Math.abs(w.left - district.left - width * 0.05) < width * 0.02 && /^\p{Lu}\p{Ll}{6}/u.test(w.text))
      || !words.some(w => w.top === member.top && Math.abs(w.left - member.left - width * 0.075) < width * 0.025 && /\d{5,8}$/.test(w.text))))
      continue
    const x = birth.left + Math.round(width * 0.012)
    const y = hand.top - Math.round(height * 0.004)
    matches.push({ label: hand, position: 1, bounds: { x, y, w: Math.round(width * 0.36), h: birth.top - Math.round(pitch * 0.70) - y } })
  }
  return matches
}

// On portrait forms a tall handwritten pair can hide Name entirely.
// Use exit and re-entry to distinguish the long and short row counts.
function portraitPair(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  const matches: FieldRegion[] = []
  for (const again of words) {
    if (!/^m?wiedereinget/i.test(again.text) || again.left < width * 0.16 || again.left > width * 0.33)
      continue
    const short = again.top > height * 0.53 && again.top < height * 0.59
    if (!short && (again.top < height * 0.66 || again.top > height * 0.75))
      continue
    const column = words.filter(w => Math.abs(w.left - again.left) < width * 0.019)
    for (const first of words) {
      if (first.top < height * 0.36 || first.top > height * 0.45 || first.height < height * 0.028 || first.height > height * 0.045
        || first.left < again.left + width * 0.015 || first.left > again.left + width * 0.14 || !/^\p{Lu}\p{L}{2,}$/u.test(first.text))
        continue
      const pitch = (again.top - first.top) / (short ? 5.5 : 9)
      if (pitch < height * 0.026 || pitch > height * 0.035)
        continue
      const at = (slot: number, pattern: RegExp) => column.some(w => pattern.test(w.text)
        && Math.abs(w.top - first.top - pitch * slot) < pitch * 0.36)
      if (!at(short ? 4.6 : 8, /^\P{L}?a?usge/iu))
        continue
      // A tilted label column may drift past the first strokes of the
      // name. Confirm the projected heading with the correction notice.
      const birth = !short && words.find(w => Math.abs(w.top - first.top - pitch) < pitch * 0.4
        && Math.abs(w.left - again.left) < width * 0.035 && first.left - w.left > width * 0.04
        && /^(?:w|geb[.:]?)$/i.test(w.text) && words.some(v => /^woh/i.test(v.text)
          && Math.abs(v.top - first.top - 3.5 * pitch) < pitch * 0.35
          && Math.abs(v.left - w.left - (again.left - w.left) * 0.3) < width * 0.01)
        && correctionNotice(words, { ...first, left: w.left }, { width, height }))
      if (!birth && (first.left < again.left + width * 0.05 || !at(1, /[\p{L}\d]{2}/u)
        || (short ? !at(2, /\p{L}/u) || !at(3, /\d{5,}/) || !at(10.6, /^m?wohnung/i)
          : !at(2, /^stand/i) || (!at(6, /^gau\b/i) && !at(5, /^[o0][.]?[g6]/i)))))
        continue
      const last = words.find(w => w.top === first.top && w.height === first.height && w.left > first.left + first.width
        && w.left + w.width < again.left + width * 0.36 && /^\p{Lu}\p{L}{2,}$/u.test(w.text))
      if (!last)
        continue
      const x = (birth ? birth.left : again.left) + Math.round(width * 0.012)
      const y = first.top - Math.round(height * 0.012)
      matches.push({ label: first, position: 1, bounds: {
        x, y, w: Math.round(width * 0.36), h: first.top + first.height + Math.round(height * 0.011) - y,
      } })
    }
  }
  return matches.length === 1 ? matches[0] : undefined
}

// The transfer instruction sits one row below re-entry on long
// single-column cards. Check the slope from the candidate heading to
// re-entry before treating a displaced address as a second card.
function transferCardName(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  const matches: FieldRegion[] = []
  for (const again of words) {
    if (again.left < width * 0.1 || again.left > width * 0.35 || again.top < height * 0.63 || again.top > height * 0.74
      || !/^[wnb]ie[db]e[rt]eingetreten/i.test(again.text))
      continue
    const footer = words.find(w => /^[üo]ber\p{L}{4,}gen/iu.test(w.text)
      && Math.abs(w.top - again.top - height * 0.03) < height * 0.012
      && Math.abs(w.left - again.left - width * 0.116) < width * 0.030)
    if (!footer || !words.some(w => w.top === footer.top && w.height === footer.height && /^um\p{L}{4,}/iu.test(w.text)
      && w.left >= footer.left + footer.width && w.left < footer.left + width * 0.105))
      continue
    for (const label of words) {
      if (label.top < height * 0.35 || label.top > height * 0.50 || Math.abs(label.left - again.left) > width * 0.04
        || !/^(?:name\P{L}*|\p{L}{1,5})$/iu.test(label.text) || /^(?:geb|stand|gau)/i.test(label.text))
        continue
      const step = (again.top - label.top) / 9
      if (step < height * 0.024 || step > height * 0.033)
        continue
      const at = (slot: number, pattern: RegExp) => words.some(w => pattern.test(w.text)
        && Math.abs(w.top - label.top - slot * step) < step * 0.46
        && Math.abs(w.left - label.left - (again.left - label.left) * slot / 9) < width * 0.014)
      // A low Name heading can look like a second card. Require
      // the whole printed column and all three footer words before
      // overriding that position or accepting a damaged re-entry.
      const offset = footer.left - again.left > width * 0.134 || label.top > height * 0.46
        || again.left < width * 0.15 || !/^[wn]iedereingetreten/i.test(again.text)
      if (offset) {
        if (!at(1, /[\p{L}\d]/u) || !at(2, /^stand/i) || !at(3, /^[wm]ohnung/i)
          || !at(6, /^[gs]au\b/i) || !at(6.75, /^mitg/i) || !at(8, /^[am]usgetreten/i)
          || !words.some(w => w.top === footer.top && /^weitere/i.test(w.text)
            && Math.abs(w.left - again.left - width * 0.09) < width * 0.013 && w.left + w.width <= footer.left))
          continue
      }
      else if (!at(1, /[\p{L}\d]{2}/u) || !at(2, /^sta?nd/i) || !at(3, /\p{L}{3}/u) || !at(8, /^ausgetreten/i))
        continue
      const clear = /^name/i.test(label.text)
      if (!at(6, /^(?:[gs]au|gu|gm)\b/i) && !(clear && at(7, /^mitgl/i)))
        continue
      const line = words.filter(w => w.top === label.top && w.height === label.height && /\p{L}/u.test(w.text)
        && w.left > label.left + width * 0.04 && w.left + w.width < label.left + width * 0.38)
      if (line.length < 2 || (!clear && !at(7, /^m/i)))
        continue
      const x = label.left + Math.round(width * 0.013)
      const y = label.top - Math.round(height * 0.01)
      // Leave room for descenders at the right edge on a downhill line.
      const drift = Math.max(0, label.left - again.left) * width * 0.1 / (again.top - label.top)
      // A tall merged box already includes the slope. Extra drift
      // would anchor the line reader on the birth date.
      const padding = offset && label.height > height * 0.03 ? height * 0.004
        : drift + height * (label.height > height * 0.024 ? 0.009 : 0.005)
      const bottom = label.top + label.height + padding
      matches.push({ label, position: 1, bounds: { x, y, w: Math.round(width * 0.36), h: Math.round(bottom) - y } })
    }
  }
  return matches.length === 1 ? matches[0] : undefined
}

// When handwriting obscures both exit headings, the two remaining
// address blocks still measure the line spacing on a short portrait.
// Require a single column, the district row and both numeric rows
// before projecting back to a damaged Name heading.
function addressPortrait(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  const matches: FieldRegion[] = []
  for (const address of words) {
    if (!/^wohnung\b/i.test(address.text) || address.left < width * 0.18 || address.left > width * 0.32
      || address.top < height * 0.58 || address.top > height * 0.68)
      continue
    const column = words.filter(w => Math.abs(w.left - address.left) < width * 0.012)
    for (const last of column) {
      const pitch = (last.top - address.top) / 2
      if (pitch < height * 0.027 || pitch > height * 0.033 || !/^\p{L}{1,2}ohnung\b/iu.test(last.text))
        continue
      const at = (slot: number, pattern: RegExp) => {
        const hits = column.filter(w => pattern.test(w.text) && Math.abs(w.top - address.top - pitch * slot) < pitch * 0.35)
        return hits.length === 1 ? hits[0] : undefined
      }
      const district = at(1, /^[o0][.-]?g/i)
      if (!district || !words.some(w => w.top === district.top && w.height === district.height && /^gau\b/i.test(w.text)
        && Math.abs(w.left - district.left - width * 0.18) < width * 0.02))
        continue
      const label = at(-8, /\p{L}{2}/u)
      const birth = at(-7, /\d.*\d/)
      const member = at(-5.4, /\d{5,}/)
      if (!label || !birth || !member || birth.top < label.top + label.height
        || !words.some(w => w.top === member.top && w.height === member.height
          && w.left > member.left + width * 0.18 && w.left < member.left + width * 0.3 && /(?:\d\D*){5}/.test(w.text)))
        continue
      const right = label.left + Math.round(width * 0.36)
      if (words.some(w => w.top > height * 0.07 && w.top < height * 0.79 && /\p{L}{2}/u.test(w.text)
        && (w.top < label.top - pitch * 0.5 || w.left < label.left - width * 0.02 || w.left >= right)))
        continue
      const x = label.left + label.width
      const row = words.filter(w => w.top === label.top && w.height === label.height && w.left >= x && /\p{L}{2}/u.test(w.text))
        .sort((a, b) => a.left - b.left)
      if (row.length !== 2 || row[0]!.left > label.left + width * 0.14 || row[1]!.left < label.left + width * 0.16
        || row[0]!.left + row[0]!.width >= row[1]!.left || row[1]!.left + row[1]!.width > right)
        continue
      // Cursive descenders can extend just into the next OCR box.
      const y = label.top - Math.round(pitch * 0.4)
      const bottom = Math.min(birth.top + Math.round(pitch * 0.16), label.top + Math.round(pitch))
      matches.push({ label, position: 1, bounds: { x, y, w: right - x, h: bottom - y } })
    }
  }
  return matches.length === 1 ? matches[0] : undefined
}

// On short portraits a sloping cursive line can overlap the OCR box
// for the birth row. Measure the row pitch to the second address
// and check the first three lines and two more landmarks. The word
// boxes locate the handwriting but cannot establish its spelling.
function overlappingPortrait(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  const content = words.filter(w => w.top > height * 0.07 && w.top < height * 0.79)
  const top = content.reduce((min, w) => Math.min(min, w.top), height)
  if (top < height * 0.34 || top > height * 0.43)
    return
  const line = content.filter(w => w.top === top && /[\p{L}\d]/u.test(w.text)).sort((a, b) => a.left - b.left)
  const [label, family, given] = line
  if (line.length !== 3 || !label || !family || !given || label.left < width * 0.16 || label.left > width * 0.28
    || label.height < height * 0.031 || label.height > height * 0.044 || label.width > width * 0.045
    || family.height !== label.height || given.height !== label.height || !/\p{L}{3}/u.test(family.text)
    || family.left < label.left + width * 0.045 || family.left > label.left + width * 0.11
    || family.left + family.width >= given.left || given.left < label.left + width * 0.19
    || given.width < width * 0.045 || given.left + given.width > label.left + width * 0.37
    || content.some(w => /\p{L}{2}/u.test(w.text) && (w.left < label.left - width * 0.025 || w.left > label.left + width * 0.39)))
    return
  const column = content.filter(w => Math.abs(w.left - label.left) < width * 0.035)
  const addresses = column.filter(w => /^wohnung\b/i.test(w.text) && (w.top - top) / height > 0.235
    && (w.top - top) / height < 0.27)
  if (addresses.length !== 1)
    return
  const address = addresses[0]!
  const pitch = (address.top - top) / 8.25
  const at = (w: OcrWord, slot: number) => Math.abs(w.top - top - slot * pitch) < pitch * 0.26
  const birth = content.filter(w => at(w, 1) && w.height >= pitch && w.top < top + label.height
    && /[\p{L}\d]{2}/u.test(w.text))
  if (!birth.some(w => w.left < label.left + width * 0.12 && birth.some(v => v.top === w.top
    && v.left > label.left + width * 0.2 && /\p{L}{2}/u.test(v.text)))
    || !column.some(w => at(w, 2) && /\p{L}{2}/u.test(w.text)))
    return
  const membership = column.some(w => at(w, 10.25) && /^wohnung\b/i.test(w.text))
    && content.some(w => at(w, 3) && w.left > label.left + width * 0.04 && w.left < label.left + width * 0.15 && /\d{5}/.test(w.text))
  const reentry = column.some(w => at(w, 5.35) && /^m?wiedereinge/i.test(w.text))
    && column.some(w => at(w, 11.2) && /^o[.-]?g/i.test(w.text))
  if (!membership && !reentry)
    return
  const x = label.left + label.width
  const y = top - Math.round(pitch * 0.35)
  const bottom = top + Math.round(pitch * 1.5)
  return { label, position: 1, bounds: { x, y, w: label.left + Math.round(width * 0.38) - x, h: bottom - y } }
}

// The short portrait has one name rule across the card. OCR may
// capture only the first letters of a given name at its far end.
// Confirm the exit and re-entry rows before using that margin.
function shortPortraitTail(words: OcrWord[], name: OcrWord, { width, height }: PngDimensions) {
  if (!/^name/i.test(name.text) || name.left < width * 0.14 || name.left > width * 0.28
    || name.top < height * 0.35 || name.top > height * 0.43)
    return false
  const line = words.filter(w => Math.abs(w.top - name.top) < height * 0.012)
  if (line.some(w => /^[mw]ohnung/i.test(w.text) && w.left > name.left + width * 0.25)
    || !line.some(w => w.top === name.top && w.height === name.height && /^\p{Lu}\p{L}+$/u.test(w.text)
      && w.left > name.left + width * 0.27 && w.left + w.width > name.left + width * 0.314
      && w.left + w.width < name.left + width * 0.36))
    return false
  return words.some(exit => /^[ay]usgetr[.:]?$/i.test(exit.text)
    && Math.abs(exit.left - name.left) < width * 0.014 && Math.abs((exit.top - name.top) / height - 0.122) < 0.008
    && words.some(again => /^m?[wm]iedereinge[tlf][rt][.:]?$/i.test(again.text)
      && Math.abs(again.left - exit.left) < width * 0.007 && Math.abs((again.top - exit.top) / height - 0.025) < 0.005))
}

// The short portrait form has three addresses below Ausgetr. and
// Wiedereingetr. A wide card has similar headings but its names are
// on the right. Measure the last address to distinguish the forms.
function shortPortrait(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  const matches: FieldRegion[] = []
  for (const again of words) {
    if (again.left < width * 0.14 || again.left > width * 0.28 || again.top < height * 0.515 || again.top > height * 0.57
      || !/^m?[wm]iedereinge[tlf][rt](?:\P{L}|$)/iu.test(again.text))
      continue
    const column = words.filter(w => Math.abs(w.left - again.left) < width * 0.027)
    if (!column.some(w => /^[ay]usgetr/i.test(w.text) && Math.abs(w.left - again.left) < width * 0.007
      && Math.abs(again.top - w.top - height * 0.025) < height * 0.005))
      continue
    for (const last of column) {
      const pitch = (last.top - again.top) / 5
      if (pitch < height * 0.029 || pitch > height * 0.032 || !/^m?wohnung/i.test(last.text))
        continue
      const at = (slot: number, pattern: RegExp) => column.some(w => pattern.test(w.text)
        && Math.abs(w.top - again.top - slot * pitch) < pitch * 0.28)
      const address = at(3, /^m?wohnung/i) || (!/eingef/i.test(again.text) && at(2.75, /\p{L}{3}/u) && at(-2.3, /^m/i))
      if (!address || !at(5.95, /[\p{L}\d]/u))
        continue
      const origin = 2 * again.left - last.left
      const row = words.filter(w => Math.abs(w.top - again.top + pitch * 5.4) < pitch * 0.43
        && w.left > origin - width * 0.02 && w.left + w.width < origin + width * 0.39 && /\p{L}{2}/u.test(w.text))
      const pair = row.find(w => (w.left > origin + width * 0.04 || w.width > width * 0.11)
        && w.left < origin + width * 0.13 && row.some(v => v.top === w.top && v.height === w.height
          && v.left >= w.left + w.width && v.left >= origin + width * 0.15))
      if (!pair)
        continue
      const x = Math.round(origin - width * 0.008)
      // A late box can miss the top of a cursive capital. Follow the
      // projected line only as far as the normal upper margin.
      const late = pair.top - (again.top - pitch * 5.4)
      const padding = pair.height < height * 0.028 ? height * 0.022 : height * 0.009 + Math.max(0, Math.min(late, height * 0.006))
      const y = pair.top - Math.round(padding)
      const bottom = cursiveBottom(pair, height, y + Math.round(height * 0.046))
      matches.push({ label: again, position: 1, bounds: { x, y, w: Math.round(width * 0.402), h: bottom - y } })
    }
  }
  return matches.length === 1 ? matches[0] : undefined
}

// A single portrait card can sit low on the left of otherwise blank
// film. Exit and re-entry are the last two lines of the same form.
// Check the intervening grid before overriding an apparent lower card.
function leftColumnName(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  if (words.some(w => w.top > height * 0.07 && w.top < height * 0.79
    && (w.top < height * 0.31 || w.left > width * 0.66) && /\p{L}{2}/u.test(w.text)))
    return
  const short = shortPortrait(words, { width, height })
  if (short)
    return short
  const matches: FieldRegion[] = []
  for (const again of words) {
    if (again.left < width * 0.09 || again.left > width * 0.37 || again.top < height * 0.45 || again.top > height * 0.77)
      continue
    const split = /^wieder\P{L}*$/iu.test(again.text) && words.some(w => w.top === again.top && w.height === again.height
      && Math.abs(w.left - again.left - width * 0.05) < width * 0.015 && /^eingetret/i.test(w.text))
    if (!split && !/^[wbkm]?ieder[es]ingetr[eo]/i.test(again.text))
      continue
    const column = words.filter(w => Math.abs(w.left - again.left) < width * 0.021)
    if (again.top <= height * 0.52) {
      matches.push(...compactNames(words, column, again, { width, height }))
      continue
    }
    if (again.top < height * 0.63)
      continue
    const exit = column.find(w => /^(?:m?au|[my]u)s+ge[ti]?r/i.test(w.text)
      && Math.abs((again.top - w.top) / height - 0.029) < 0.015)
    if (!exit)
      continue
    // Use the district row to project a sloping label column before
    // interpreting the exit heading as a second card.
    const gau = column.find(w => /^gau\b/i.test(w.text) && Math.abs((again.top - w.top) / height - 0.1) < 0.012)
    if (gau && Math.abs(gau.left - again.left) > width * 0.006) {
      const slope = (gau.left - again.left) / (gau.top - again.top)
      for (const word of words) {
        if (word.top >= gau.top || Math.abs(word.left - again.left) > width * 0.035 || column.includes(word))
          continue
        if (Math.abs(word.left - again.left - slope * (word.top - again.top)) < width * 0.011)
          column.push(word)
      }
    }
    const cursive = cursivePortrait(words, column, again, { width, height })
    if (cursive.length) {
      matches.push(...cursive)
      continue
    }
    // The name can be raised above its heading. Use the printed
    // column to measure row spacing, allowing for a skewed scan.
    const overlapped = (w: OcrWord) => w.text === 'W' && w.height > height * 0.032
      && words.filter(v => v.top === w.top && v.height === w.height && v.left > w.left + width * 0.05
        && v.left + v.width < w.left + width * 0.365 && /\p{L}{2}/u.test(v.text)).length >= 2
    const label = words.filter(w => w.top >= height * 0.35 && w.top < height * 0.495
      && (column.includes(w) || (/ame[.:]?$/i.test(w.text) && Math.abs(w.left - again.left) < width * 0.05))
      && (/\p{L}{2}/u.test(w.text) || w.text === 'N' || overlapped(w)) && !/kartei|berichti/i.test(w.text))
      .sort((a, b) => a.top - b.top)[0]
    if (!label || /^(?:geb|stand|wohnung)/i.test(label.text))
      continue
    // On a sloping card the first heading can fall just outside the
    // column while the birth row falls inside it. Do not promote the
    // birth row if a preceding text row continues the same slope.
    if (!/^name/i.test(label.text) && words.some(w => w.left < label.left + width * 0.01
      && Math.abs(w.left - label.left - (label.left - again.left) / 8) < width * 0.008
      && Math.abs(label.top - w.top - (again.top - label.top) / 8) < height * 0.005
      && /^\p{L}{1,5}$/u.test(w.text) && !/^kartei/i.test(w.text)
      && words.some(v => v.top === w.top && v.height === w.height && v.left > w.left + width * 0.04
        && v.left + v.width < w.left + width * 0.38 && /\p{L}{2}/u.test(v.text))))
      continue
    const fragment = label.text === 'N' || (/^nae$/i.test(label.text)
      && !words.some(w => w.top === label.top && w.height === label.height && w.left > label.left + width * 0.04
        && w.left + w.width < label.left + width * 0.37 && /\p{L}{3}/u.test(w.text)))
    // A damaged heading or a larger offset needs two words sharing a
    // baseline. A lone correction stamp above Name is insufficient.
    const raised = (fragment || /^name/i.test(label.text)) && words.find(w => /\p{L}{3}/u.test(w.text)
      && w.left > label.left + width * 0.05 && w.left < label.left + width * 0.18
      && label.top - w.top > height * 0.008 && label.top - w.top < height * 0.025
      && ((!fragment && label.top - w.top < height * 0.022)
        || words.some(v => v.top === w.top && v.height === w.height && v.left >= w.left + w.width
          && v.left + v.width < label.left + width * 0.37 && /\p{L}{3}/u.test(v.text))))
    if (fragment && !raised)
      continue
    const line = raised || label
    const pitch = (again.top - line.top) / 10
    if (pitch < height * 0.023 || pitch > height * 0.033)
      continue
    const at = (slot: number, pattern: RegExp) => column.some(w => pattern.test(w.text)
      && Math.abs(w.top - line.top - pitch * slot) < pitch * 0.48)
    const rows = [1, 2, 3].filter(slot => at(slot, /[\p{L}\d]/u)).length
    const district = at(6.5, /^(?:[gs]au?|gu|gauleitung)\b/i)
    if (/^y/i.test(exit.text) || (/sger/i.test(exit.text) && (!district || rows < 3 || !at(7.4, /^mi[gdt]/i))))
      continue
    const local = rows === 3 && at(5, /^[o0]\.[g60]\b/i)
    if (rows < 2 || ((fragment || label.text === 'W') && !district) || (!district && !local && !at(7.4, /^m[iü]tg/i)))
      continue
    const left = label.left + Math.round(width * 0.013)
    const additions = words.filter(w => w.left > label.left + width * 0.17 && w.left + w.width < left + width * 0.36
      && /\p{L}{3}/u.test(w.text) && !/kartei|berichtigt/i.test(w.text)
      && w.top < line.top && w.top >= line.top - height * 0.024)
    const top = Math.round(Math.min(line.top - height * 0.012, ...additions.map(w => w.top - height * 0.004)))
    const padding = line.height > height * 0.022 ? 0.011 : 0.006
    const bottom = line.top + Math.max(height * 0.028, line.height + height * padding)
    matches.push({
      label, position: 1,
      bounds: { x: left, y: top, w: Math.round(width * 0.36), h: Math.round(bottom) - top },
    })
  }
  if (!matches.length)
    return portraitGrid(words, { width, height }) ?? portraitPair(words, { width, height })
      ?? transferCardName(words, { width, height }) ?? serviceCardName(words, { width, height })
      ?? localGroupPortrait(words, { width, height })
  return matches.length === 1 ? matches[0] : undefined
}

// On enlarged one-column cards the first four headings are evenly
// spaced. The last is Wohnung on long forms and the dated membership
// stamp on short forms. Only project bounds when the grid is unique.
function enlargedColumn(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  const matches: FieldRegion[] = []
  for (const label of words) {
    const x = label.left / width
    const y = label.top / height
    if (x < 0.25 || x > 0.335 || y < 0.36 || y > 0.44 || !/^\p{L}{2,5}[.:]?$/u.test(label.text))
      continue
    const column = words.filter(w => Math.abs(w.left - label.left) < width * 0.012)
    for (const anchor of column) {
      const pitch = (anchor.top - label.top) / 3
      if (pitch < height * 0.027 || pitch > height * 0.035)
        continue
      const at = (slot: number, pattern: RegExp) => column.some(w => pattern.test(w.text)
        && Math.abs(w.top - label.top - pitch * slot) < pitch * 0.2)
      if (!at(2, /\p{L}/u))
        continue
      if (/^wohnung[.:]?$/i.test(anchor.text)) {
        if (!/me[.:]?$/i.test(label.text) || !at(1, /^[g6]\./i))
          continue
        const pair = words.filter(w => w.top === label.top && w.height === label.height && /\p{L}{3}/u.test(w.text)
          && w.left > label.left + width * 0.05 && w.left + w.width < label.left + width * 0.37)
        if (!pair.some(a => pair.some(b => b.left >= a.left + a.width)))
          continue
      }
      else if (/^mitg/i.test(anchor.text) && at(1, /\p{L}/u) && column.some(w => /^wiedereinget/i.test(w.text)
        && Math.abs((w.top - label.top) / 5 - pitch) < pitch * 0.1)) {
        const stamp = words.filter(w => w.top === anchor.top && w.left > anchor.left && w.left < anchor.left + width * 0.35)
          .sort((a, b) => a.left - b.left).map(w => w.text).join(' ')
        if (!/\b[1-9]\d{4,7}\b[\d., ]+(?:Jan|Feb|Mär|Apr|Mai|Jun|Jul|Aug|Sep|Okt|Nov|Dez)\p{L}*\.? 19[234]\d\b/iu.test(stamp))
          continue
      }
      else {
        continue
      }
      const left = label.left + Math.round(width * 0.024)
      // Cursive descenders extend below the next heading's top.
      const top = Math.round(label.top - pitch * 0.7)
      matches.push({
        label, position: 1,
        bounds: { x: left, y: top, w: Math.round(width * 0.36), h: Math.round(label.top + pitch * 1.2) - top },
      })
    }
  }
  return matches.length === 1 ? matches[0] : undefined
}

// On the small withdrawal form, the top line spans both columns.
// The printed admission row below it can resemble a Zuname heading.
function withdrawalName(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  const matches: FieldRegion[] = []
  for (const exit of words) {
    if (!/^ausgeschieden/i.test(exit.text) || exit.left < width * 0.18 || exit.left > width * 0.32
      || exit.top < height * 0.37 || exit.top > height * 0.49)
      continue
    const column = words.filter(w => Math.abs(w.left - exit.left) < width * 0.014)
    const at = (offset: number, pattern: RegExp) => column.some(w => pattern.test(w.text)
      && Math.abs(w.top - exit.top - height * offset) < height * 0.009)
    if (!at(-0.023, /^au[ft]ge/i) || !at(0.018, /^wieder/i) || !at(0.06, /^wohnung/i) || !at(0.117, /^wohnung/i))
      continue
    for (const label of column) {
      if (Math.abs(label.top - exit.top + height * 0.07) > height * 0.008 || !/\p{L}{2}/u.test(label.text))
        continue
      const row = words.filter(w => Math.abs(w.top - label.top) < height * 0.013 && /\p{L}{3}/u.test(w.text))
      if (!row.some(w => w.left >= label.left + label.width && w.left < label.left + width * 0.14)
        || !row.some(w => w.left > label.left + width * 0.19 && w.left + w.width < label.left + width * 0.37))
        continue
      const x = label.left + Math.round(width * 0.016)
      const y = label.top - Math.round(height * 0.022)
      matches.push({ label, position: 1, bounds: { x, y, w: Math.round(width * 0.36), h: Math.round(height * 0.047) } })
    }
  }
  return matches.length === 1 ? matches[0] : undefined
}

// The leading digit can be a single narrow stroke. Keep Nr. in the
// close-up to give it context. Only use the complete membership line.
function residenceNumber(words: OcrWord[], entry: OcrWord, width: number): NumberRegion | undefined {
  const row = words.filter(w => w.top === entry.top && w.height === entry.height && w.left >= entry.left)
    .sort((a, b) => a.left - b.left)
  const [, date, nr, first, middle, last] = row
  if (row.length !== 6 || !date || !nr || !first || !middle || !last
    || entry.conf < 80 || date.conf < 80 || !/^\d{1,2}\.\d{1,2}\.\d{2,4}$/.test(date.text)
    || !/^\d{4}-\d{2}-\d{2}$/.test(normalizeGermanDate(date.text) ?? '')
    || nr.conf < 80 || !/^nr[.:]$/i.test(nr.text) || first.conf < 70 || !/^[1-9]$/.test(first.text)
    || middle.conf < 90 || last.conf < 90 || !/^\d{3}$/.test(middle.text) || !/^\d{3}$/.test(last.text)
    || row.some((w, i) => w.width <= 0 || (i > 0 && w.left < row[i - 1]!.left + row[i - 1]!.width)))
    return undefined
  const digits = membershipDigits([first.text, middle.text, last.text].join(' '))
  const w = last.left + last.width - nr.left
  if (!digits || w < width * 0.09 || w > width * 0.17)
    return undefined
  return {
    position: 1, digits, confidence: Math.min(first.conf, middle.conf, last.conf), requiresCheck: true, includesNr: true,
    bounds: { x: nr.left, y: nr.top, w, h: nr.height },
  }
}

// A small typed card has one column and no re-entry line. Follow
// the pitch from Name to Wohnort and confirm the separate membership
// line below it. The intervening underlined number is not the member ID.
function residenceCardName(words: OcrWord[], { width, height }: PngDimensions, pattern: RegExp): FieldRegion | undefined {
  for (const label of words) {
    if (label.left < width * 0.21 || label.left > width * 0.36
      || label.top < height * 0.34 || label.top > height * 0.45)
      continue
    const damaged = !pattern.test(label.text)
    if (damaged && (pattern !== nameHeading || label.conf < 90 || !/^namo[.:]$/i.test(label.text)))
      continue
    const column = words.filter(w => Math.abs(w.left - label.left) < width * 0.018 && w.top > label.top)
    const address = column.find(w => /^wohnort[.:]$/i.test(w.text))
    if (!address)
      continue
    const pitch = (address.top - label.top) / 3
    if (pitch < height * 0.019 || pitch > height * 0.033)
      continue
    const birth = column.find(w => /^g[eö]b[.:]$/i.test(w.text) && Math.abs(w.top - label.top - pitch) < pitch * 0.25)
    if (!birth || birth.top <= label.top + label.height
      || !column.some(w => /^beruf[.:]$/i.test(w.text) && Math.abs(w.top - address.top + pitch) < pitch * 0.25))
      continue
    const entry = column.find(w => /^mitgl\.?seit$/i.test(w.text) && w.top > address.top + 2 * pitch && w.top < address.top + 8 * pitch)
    if (!entry || (damaged && !residenceNumber(words, entry, width))
      || !words.some(w => /^nr[.:]$/i.test(w.text) && w.top === entry.top && w.height === entry.height
      && w.left > entry.left + entry.width && w.left < entry.left + width * 0.3))
      continue
    const row = words.filter(w => w.top === label.top && w.height === label.height && w.left >= label.left + label.width)
      .sort((a, b) => a.left - b.left)
    const last = row.at(-1)
    if (!last || row.filter(w => /\p{L}{2}/u.test(w.text)).length < 2 || last.left + last.width > label.left + width * 0.42)
      continue
    const x = label.left + label.width
    const y = label.top - Math.round(label.height * 0.6)
    const right = last.left + last.width + Math.round(width * 0.02)
    return {
      label, position: 1, residenceEntry: entry, fieldOcr: row.map(w => w.text).join(' '),
      bounds: { x, y, w: right - x, h: birth.top - y - 1 },
    }
  }
}

// On the small single-column form, the exit and re-entry lines sit
// below the occupation, with all addresses farther down the same edge.
// Use this only when the ordinary name and number headings failed.
function singleColumnName(words: OcrWord[], { width, height }: PngDimensions): FieldRegion | undefined {
  for (const reentry of words) {
    const x = reentry.left / width
    const y = reentry.top / height
    const shifted = x >= 0.67 && x <= 0.76
    const offCenter = !shifted && (x < 0.25 || x > 0.335)
    if ((!shifted && (x < 0.2 || x > 0.42)) || !/^\p{L}?[mwb]ied?erein[gd]et(?:[rt]|e\P{L}*$)/iu.test(reentry.text))
      continue
    const extended = /getre[tf]en/i.test(reentry.text)
    const damaged = /ieerein|ete\P{L}*$/iu.test(reentry.text)
    const requirePair = damaged || offCenter
    if (requirePair && (shifted || extended))
      continue
    if (extended ? y < 0.59 || y > (shifted ? 0.69 : 0.74) : y < 0.44 || y > 0.59)
      continue
    if ((shifted || requirePair) && words.some(w => w.left < reentry.left - width * 0.04 && /\p{L}{2}/u.test(w.text)))
      continue
    const column = words.filter(w => Math.abs(w.left - reentry.left) <= width * 0.017)
    const exit = column.some(w => /^(?:\P{L}?[ay]usge|usget)/iu.test(w.text)
      && (reentry.top - w.top) / height >= 0.016 && (reentry.top - w.top) / height <= 0.03)
    const standard = !shifted && y <= (extended ? 0.66 : 0.52) && /iedereinget/i.test(reentry.text)
    let confirmed = exit
    if (standard && !exit) {
      const addresses = column.filter(w => /^m?wohnung/i.test(w.text) && w.top > reentry.top)
      const repeated = addresses.some(a => addresses.some(b => b.top - a.top > height * 0.038))
      const entry = words.some(w => /^[1-9]\d{4,7}$/.test(w.text)
        && Math.abs((reentry.top - w.top) / height - 0.06) < 0.008 && Math.abs(w.left / width - x - 0.065) < 0.015
        && words.some(v => v.top === w.top && v.left > w.left + w.width && /^\d{1,2}\.\d{1,2}\.\d{2}$/.test(v.text)))
      confirmed = repeated || entry
    }
    for (const label of column) {
      const top = label.top / height
      const gap = y - top
      const birth = column.find(w => (w.top - label.top) / height >= 0.017 && (w.top - label.top) / height <= 0.035)
      const atFilmEdge = shifted && words.some(w => w.top === label.top && w.height === label.height
        && w.left > label.left + label.width && w.left + w.width >= width * 0.985 && /[\p{L}\d]/u.test(w.text))
      let edgeFragment = false
      const enlarged = !standard || (!extended && gap > 0.14)
      if (requirePair && !enlarged)
        continue
      if (enlarged) {
        // At higher magnification, measure the pitch between Name and
        // re-entry. The long form has nine intervals and places addresses
        // above re-entry. The short form has five, then repeats addresses.
        const pitch = gap / (extended ? 9 : 5)
        if (pitch < 0.028 || pitch > 0.035)
          continue
        const at = (slot: number, heading?: RegExp) => column.some(w =>
          Math.abs((w.top - label.top) / height / pitch - slot) < 0.43 && (!heading || heading.test(w.text)))
        if (shifted) {
          // Confirm this is the only column on the film, not the address
          // half of a two-column form with a missing name heading.
          if (top < 0.33 || top > 0.42 || !at(extended ? 3 : 8, /^wohnung/i))
            continue
          // The film can cut through both the given name and entry
          // date. Confirm the surviving digits beside the stamp and
          // the local group and district headings between addresses.
          const beside = (slot: number, left: RegExp, right: RegExp, offset: number) => column.some(w =>
            left.test(w.text) && Math.abs((w.top - label.top) / height / pitch - slot) < 0.43
            && words.some(v => v.top === w.top && right.test(v.text)
              && Math.abs((v.left - w.left) / width - offset) < 0.015))
          const clippedStamp = atFilmEdge && !extended && at(2, /\p{L}{2}/u) && at(4, /^usgetr/i)
            && at(10, /^wo[hb]nung/i) && beside(3, /^\p{L}?\d{5,8}$/u, /^\d{3,4}$/, 0.22)
            && beside(9, /^o\.?g/i, /^g\p{L}?au/iu, 0.18)
          if (!clippedStamp && (top < 0.34 || !at(extended ? 8 : 4, /^ausge/i)))
            continue
          // When even the birth label is lost, require the occupation,
          // membership and entry headings plus a fragment at the edge.
          edgeFragment = clippedStamp || (atFilmEdge && !extended && at(2, /^stand/i)
            && words.some(w => Math.abs(w.left - label.left) < width * 0.017
              && Math.abs((w.top - label.top) / height / pitch - 1) < 0.43 && /[\p{L}\d]/u.test(w.text))
            && beside(3, /^mitgl/i, /^eingetr/i, 0.175))
          if (!edgeFragment && (top < 0.35 || !at(1, /^[g6]\.d/i)))
            continue
        }
        else if (extended) {
          // Low long forms have two consecutive headings just
          // above exit. Keep the projected name in the center band.
          const aligned = y > 0.69
            ? top <= 0.45 && at(6, /^gau/i) && at(7, /^mitgl/i) && at(8, /^ausge/i)
            : at(2, /^stand/i) && at(8, /^au/i)
          if (!aligned)
            continue
        }
        else {
          // Some short forms repeat the address heading every two
          // lines. Require both headings for a damaged re-entry label
          // or an off-center column.
          const first = at(8, /^m?wob?hnung/i)
          const second = at(10, /^m?wohnung/i)
          const later = second && at(4, /^ausge/i)
          if (![1, 2, 3, 4].every(slot => at(slot)) || (!first && !later)
            || (requirePair && !(first && second)))
            continue
        }
      }
      else {
        if (!confirmed || (extended ? gap < 0.235 || gap > 0.26 : gap < 0.108))
          continue
        if (!birth && !column.some(w => /^stand/i.test(w.text) && Math.abs((w.top - label.top) / height - 0.045) < 0.01))
          continue
      }
      const left = Math.min(label.left / width, x)
      const line = words.filter(w => w !== label && w.top === label.top && w.height === label.height
        && w.left / width > left + 0.035 && w.left / width < left + 0.33 && /\p{L}/u.test(w.text))
      if (edgeFragment && !line.some(w => w.left < width * 0.90 && /\p{L}{3}/u.test(w.text)))
        continue
      if (!line.length || (!edgeFragment && !/^name/i.test(label.text) && line.filter(w => /\p{L}{2}/u.test(w.text)).length < 2))
        continue
      const correction = words.some(w => w.left / width > left + 0.04 && w.left / width < left + 0.26
        && top - w.top / height > 0.01 && top - w.top / height < 0.04 && /^\p{L}{3}/u.test(w.text))
      // Preserve descenders even when the rule slopes down across the row.
      const start = top - (correction ? 0.05 : 0.016)
      const enlargedMargin = enlarged && !shifted ? 0.005 : 0
      const bottom = (birth ? Math.min(top + 0.034, birth.top / height + 0.008) : top + 0.033) + enlargedMargin
      const startX = Math.round((left + 0.02) * width)
      const bounds = {
        x: startX, y: Math.round(start * height),
        w: shifted ? width - startX : Math.round(width * (enlarged ? 0.365 : 0.325)), h: Math.round((bottom - start) * height),
      }
      if (requirePair)
        bounds.h = cursiveBottom(label, height, bounds.y + bounds.h) - bounds.y
      const fieldOcr = !shifted && !requirePair && !correction && /^Name[.:]?$/.test(label.text)
        && line.length >= 2 && line.every(w => /^\p{L}{2,}$/u.test(w.text))
        ? line.sort((a, b) => a.left - b.left).map(w => w.text).join(' ')
        : undefined
      return { label, position: 1, bounds, fieldOcr }
    }
    if (!extended && (!offCenter || x < 0.25) && exit && y > 0.52 && !damaged) {
      const pair = shortFormPair(words, column, reentry, { width, height })
      if (pair)
        return pair
    }
  }
}

/**
 * Portrait microfilm frames hold one centered card or two stacked cards.
 * Name on the typed form ends at the column divider. On the handwritten
 * form Zuname starts near that divider and continues to the right edge.
 * Positions come from page geometry, never the order OCR returned words.
 */
export function locateNameRegions(words: OcrWord[], size: PngDimensions, pattern: RegExp): FieldRegion[] {
  const { width, height } = size
  if (!isCardFrame(width, height)) {
    const label = words.find(w => pattern.test(w.text))
    return label ? [{ label }] : []
  }
  const found = new Map<Band, { rank: number, region: FieldRegion }>()
  function register(word: OcrWord, x: number, y: number, wide: boolean, rank: number, projected = false, divider?: number, slot = band(y)) {
    if (!slot)
      return
    const previous = found.get(slot)
    if (previous && (previous.rank > rank || (previous.rank === rank && previous.region.label.conf >= word.conf)))
      return

    // A projected line needs more room for skew and long descenders.
    const margin = projected ? 0.008 : 0
    // Marriage corrections can sit above the original surname or extend
    // left over Zuname. Only a reader can decide which spelling is current.
    // Vor- can merge with the number. Anchor the left edge on "und"
    // instead, even when OCR missed the handwriting spoiling the heading.
    const prefix = wide && words.find(w => /^und$/i.test(w.text)
      && Math.abs(w.top / height - y) < 0.012 && x - w.left / width > 0.01 && x - w.left / width < 0.045
      && words.some(v => /vor[-–—]?$/i.test(v.text) && Math.abs(v.top - w.top) < height * 0.008
        && Math.abs(v.left + v.width - w.left) < width * 0.02))
    const uncertain = prefix && (rank < 5 || words.some(w => w.left < x * width
      && w.left + w.width > prefix.left && y - w.top / height > 0.012 && y - w.top / height < 0.043
      && /\p{L}/u.test(w.text)))
    // A second OCR line overlapping a merged Vor-und prefix can be
    // the only trace of a handwritten replacement above the rule.
    let overwrittenStart: number | undefined
    if (wide) {
      for (const w of words) {
        // A replacement can span the entire heading even when the
        // printed prefix is lost. Follow the word back to its first
        // stroke only if it crosses the projected heading column.
        if (projected && w.left < (x - 0.065) * width && w.left >= (x - 0.11) * width
          && w.left + w.width >= x * width && /^\p{Lu}\p{Ll}{3,}$/u.test(w.text)
          && y - w.top / height > 0.008 && y - w.top / height < 0.043) {
          const edge = w.left / width - 0.02
          overwrittenStart = Math.min(overwrittenStart ?? edge, edge)
        }
        if (!/^[vy]or-?und$/i.test(w.text) || Math.abs(w.top / height - y) >= 0.008
          || x - w.left / width <= 0.04 || x - w.left / width >= 0.08)
          continue
        for (const v of words) {
          if (v.left < w.left - width * 0.04 || v.left >= w.left + w.width || v.left + v.width <= w.left
            || v.top >= w.top || v.top + v.height <= w.top || !/\p{L}{2}/u.test(v.text))
            continue
          // Leave room for the initial stroke beyond the OCR box.
          const edge = v.left < w.left ? v.left / width - 0.02 : w.left / width - 0.01
          overwrittenStart = Math.min(overwrittenStart ?? edge, edge)
        }
      }
    }
    const notice = slot === 'center' && !wide && !divider && !projected ? correctionNotice(words, word, size) : undefined
    const correction = overwrittenStart !== undefined || uncertain || words.some((w) => {
      if (notice?.includes(w))
        return false
      const offset = w.left / width - x
      const above = y - w.top / height
      if (offset < (wide ? -0.065 : divider ? -0.03 : 0) || offset >= 0.13 || above > 0.043)
        return false
      // An inferred baseline may follow the higher handwritten text.
      // Keep fragments to its left even when only two letters survived.
      if (wide && projected && offset < 0)
        return above > 0.008 && /\p{L}{2}/u.test(w.text)
      return above > (wide || divider ? 0.012 : 0.021) && /\p{L}{3}/u.test(w.text)
    })
    // OCR can split tall handwriting across overlapping boxes above
    // the label. Include those strokes without adding a second reading.
    const ascender = slot === 'center' && !wide && words.some(w => w.left / width >= x + 0.04 && w.left / width < x + 0.20
      && y - w.top / height > 0.018 && y - w.top / height < 0.026
      && words.some(v => v !== w && v.top > w.top && v.top < w.top + w.height
        && v.left <= w.left && v.left + v.width > w.left && /\p{L}{3}/u.test(v.text)))
    const extraTop = correction ? 0.025 : projected || ascender ? 0.008 : 0
    const correctionStart = overwrittenStart ?? (prefix ? prefix.left / width - 0.04 : x - 0.075)
    const start = correction && divider ? x - 0.04 : wide && correction ? correctionStart : x + (wide ? 0.023 : 0.012) - margin
    // Long given names sometimes straddle the divider. Keep their final
    // letters in the image without including the address in the evidence.
    const reachesDivider = !wide && words.some(w => Math.abs(w.top / height - y) <= 0.014
      && w.left / width >= x + 0.15 && w.left / width < x + 0.3 && (w.left + w.width) / width >= x + 0.29
      && /\p{L}{2}/u.test(w.text) && !/^m?[wmb]ohnun/i.test(w.text))
    const fusedAddress = !wide && words.find(w => Math.abs(w.top / height - y) < 0.012
      && w.left / width > x + 0.275 && w.left / width < x + 0.33 && /^\p{L}{2,}[.:-]wohnung/iu.test(w.text))
    let raisedBy = 0
    let lastStroke = 0
    let partial = false
    let end = divider ? divider - 0.01 : Math.min(0.96, x + (wide ? 0.418 : reachesDivider ? 0.35 : 0.314))
    // A centered single card has another column on the same line beyond the
    // normal crop. Follow a late capitalized word up to that gutter,
    // keeping page evidence fixed even if the word is only a fragment.
    if (!wide && !divider && slot === 'center') {
      if (!projected && shortPortraitTail(words, word, size)) {
        end = Math.max(end, x + 0.37)
        lastStroke = word.top + height * 0.038
      }
      // Single-column cards have no adjoining address. The re-entry
      // row confirms that even a fused name can use the whole line.
      const reentry = words.some(w => /^wiedereingetre/i.test(w.text) && Math.abs(w.left / width - x) < 0.016
        && Math.abs(w.top / height - y - 0.285) < 0.034)
      const birth = words.find(w => /^geb/i.test(w.text) && Math.abs(w.left / width - x) < 0.036
        && Math.abs(w.top / height - y - 0.033) < 0.01)
      // A stray dash joined to Name can move its left edge. Confirm
      // the true column from birth, occupation and re-entry below it.
      const inset = /^-name/i.test(word.text) && birth && birth.left - word.left > width * 0.02
        && words.some(w => /^stand/i.test(w.text) && Math.abs(w.left - birth.left) < width * 0.01
          && Math.abs((w.top - birth.top) / height - 0.03) < 0.008)
        && words.some(w => /^wiedereingetre/i.test(w.text) && Math.abs(w.left - birth.left) < width * 0.016
          && Math.abs((w.top - birth.top) / height - 0.255) < 0.02)
      const portrait = birth && (reentry || words.some(w => /^ausgetreten/i.test(w.text)
        && Math.abs(w.left - birth.left) < width * 0.015 && Math.abs(w.top / height - y - 0.246) < 0.022
        && words.some(v => /^wieder/i.test(v.text) && Math.abs(v.left - w.left) < width * 0.015
          && Math.abs(v.top - w.top - height * 0.026) < height * 0.01)))
      // A sloping portrait may have its last two headings well
      // left of Name. Project the column through the lower headings
      // and check both the birth and address rows against that slope.
      if (birth && !portrait) {
        const again = words.find(w => /^wiedereingetreten/i.test(w.text)
          && Math.abs((w.top - word.top) / height - 0.26) < 0.022
          && Math.abs(w.left - word.left) < width * 0.04)
        if (again) {
          const aligned = (w: OcrWord) => Math.abs(w.left - word.left
            - (again.left - word.left) * (w.top - word.top) / (again.top - word.top)) < width * 0.009
          const tail = words.find(w => w.top === word.top && w.left > word.left + width * 0.14
            && w.width > width * 0.17 && w.left + w.width > width * end && w.left + w.width < word.left + width * 0.38
            && /^\p{Lu}[\p{L}\d]{4,}$/u.test(w.text))
          if (tail && aligned(birth)
            && words.some(w => aligned(w) && /^wohnung/i.test(w.text) && Math.abs((w.top - word.top) / height - 0.09) < 0.011)
            && words.some(w => aligned(w) && /^ausgetreten/i.test(w.text) && Math.abs((again.top - w.top) / height - 0.025) < 0.009)) {
            end = (tail.left + tail.width) / width + 0.017
            lastStroke = tail.top + tail.height + height * 0.003
          }
        }
      }
      if (portrait && word.height > height * 0.028 && /^name\p{L}{3}/iu.test(word.text))
        lastStroke = Math.min(birth.top, word.top + word.height + height * 0.005)
      for (const w of words) {
        const right = (w.left + w.width) / width
        const above = y - w.top / height
        if (portrait && w.top === word.top && w.left > word.left + width * 0.06
          && w.width > width * 0.12 && right > end && right < x + 0.36 && /^\p{Lu}\p{L}{5}/u.test(w.text)
          && !/^\p{Lu}\p{Ll}{3,}\p{Lu}\p{Ll}{3,}$/u.test(w.text))
          end = right + 0.024
        if (inset && w.top === word.top && w.left > word.left + width * 0.15 && right >= end && right < x + 0.365
          && w.conf >= 90 && /^\p{Lu}\p{Ll}{4,}$/u.test(w.text))
          end = right + 0.016
        const marked = above >= 0.014 && w.conf >= 90 && /^\.\p{Lu}\p{Ll}{3,}$/u.test(w.text)
        if (right < end - 0.01 || right > x + 0.365 || above < -0.001 || above > 0.023 || (!marked && !/^\p{Lu}\p{Ll}{2}/u.test(w.text)))
          continue
        if (reentry && above < 0.014 && w.left / width > x + 0.045 && w.left / width < x + 0.26
          && (/^\p{Lu}\p{Ll}{3,}\p{Lu}\p{Ll}{3,}$/u.test(w.text) || w.width > width * 0.12 && w.left / width > x + 0.15)) {
          end = Math.max(end, right + 0.019)
          lastStroke = Math.max(lastStroke, w.top + w.height + height * 0.014)
          continue
        }
        // On two-column cards a raised pair needs two address
        // headings to establish how far the last word can extend.
        if (above < 0.014 || w.left / width < x + 0.23 || !words.some(v => v.top === w.top && v.height === w.height
          && v.left / width > x + 0.04 && v.left + v.width < w.left && /\p{L}{3}/u.test(v.text)))
          continue
        // The addresses align with the heading even when the typist
        // started above it. One damaged address may have lost its u.
        const column = marked
          ? addressDivider(words.filter(v => /^[mw]ohnu?ng/i.test(v.text)), word.left, word.top, size, true)
          : addressDivider(words.filter(v => /^[mw]ohnung/i.test(v.text)), word.left, w.top, size, true)
        if (column && w.left + w.width < column) {
          end = Math.max(end, column / width - 0.014)
          raisedBy = Math.max(raisedBy, above + 0.005)
        }
      }
      const edge = end - (projected ? 0.012 : 0.006)
      // A projected row can lose the final letters entirely. Use the
      // measured address column when two later rows confirm its position.
      if (projected || correction) {
        const addresses = words.filter(w => /^[mw]ohnung/i.test(w.text))
        // The heading can merge with the occupation below a raised
        // surname. With no final word box, use two later addresses.
        if (correction && /^name\p{L}{4}/iu.test(word.text) && word.width > width * 0.22) {
          const raised = words.find(w => word.top - w.top > height * 0.018 && word.top - w.top < height * 0.03
            && w.left > word.left + width * 0.04 && w.left < word.left + width * 0.13 && /\p{L}{3}/u.test(w.text))
          const column = raised && addressDivider(addresses, start * width, raised.top + height * 0.006, size, true)
          if (column)
            end = Math.max(end, column / width - 0.018)
        }
        const near = end - 0.022
        for (const w of words) {
          const right = (w.left + w.width) / width
          if (Math.abs(w.top / height - y) > 0.026 || !/[\p{L}\d]/u.test(w.text) || w.left / width < x + 0.04
            || w.left / width >= x + 0.33 || right < near || right > x + 0.37)
            continue
          const column = addressDivider(addresses, x * width, w.top, size, true)
          if (column && w.left + w.width < column)
            end = Math.max(end, column / width - 0.014)
        }
      }
      for (const w of words) {
        const right = (w.left + w.width) / width
        if (Math.abs(w.top / height - y) > 0.014 || (!projected && w.top > y * height + 1)
          || w.left / width < x + 0.15 || w.left / width >= x + 0.325 || right < edge || right > x + 0.366
          || !/^(?:\p{Lu}{1,2}\p{Ll}{2}|(?:von|van)$)/u.test(w.text) || /^m?[wmb]ohnun/i.test(w.text))
          continue
        const next = words.find(v => Math.abs(v.top - w.top) < height * 0.008 && v.left / width >= x + 0.37
          && v.left / width < x + 0.405 && v.width > width * 0.035 && v.left / width > right + 0.008)
        if (next && isAddressColumn(next, words, width, height))
          end = Math.max(end, Math.min(next.left / width - 0.008, right + 0.014))
      }
      if (projected && correction)
        end = hyphenatedNameEnd(words, x, y, end, size)
      if (!projected && end <= x + 0.351) {
        const extended = extendToAddress(words, word, x, y, end, size)
        end = extended.end
        partial = extended.partial
        const margin = !partial && faintNameMargin(words, word, end, size)
        if (margin) {
          end = margin / width - 0.016
          raisedBy = Math.max(raisedBy, 0.032)
          partial = true
        }
      }
    }
    // When the address and name touch, the combined word box extends
    // into the next column. Locate its edge from later address labels,
    // leaving room for the final strokes that cross the printed rule.
    if (fusedAddress && !divider) {
      const later = words.filter(w => /^[wm]ohnung/i.test(w.text) && w.top > fusedAddress.top
        && w.left / width > x + 0.32 && w.left / width < x + 0.36)
      const aligned = later.find(a => later.some(b => b.top - a.top > height * 0.04 && Math.abs(b.left - a.left) < width * 0.01))
      end = aligned ? aligned.left / width + 0.011 : x + 0.37
    }
    const evidenceEnd = wide || divider ? end : x + 0.314
    const bounds = {
      x: Math.round(start * width),
      y: Math.round((y - (wide ? 0.026 : 0.019) - extraTop) * height),
      w: Math.round((end - start) * width),
      h: Math.round(((wide ? 0.056 : 0.043) + margin + extraTop) * height),
    }
    if (lastStroke)
      bounds.h = Math.max(bounds.h, Math.round(lastStroke) - bounds.y)
    if (raisedBy) {
      const trim = Math.max(0, bounds.y - Math.round((y - raisedBy) * height))
      bounds.y -= trim
      bounds.h += trim
    }
    if (notice) {
      const bottom = Math.max(...notice.map(w => w.top + w.height))
      // Tall cursive strokes may overlap the notice or the next rule.
      const padding = word.height > height * 0.02 ? 0.015 : 0.009
      const top = Math.round(Math.min(word.top - height * padding, bottom - height * 0.002))
      const trim = Math.max(0, top - bounds.y)
      bounds.y += trim
      bounds.h -= trim
      if (word.height >= height * 0.023)
        bounds.h = Math.max(bounds.h, Math.round(word.top + word.height + height * 0.006) - bounds.y)
    }
    // Follow descenders on a sloping handwritten line. Limit the extension
    // to the space above the next row, without widening the OCR evidence.
    if (wide) {
      for (const w of words) {
        if (w.left / width < x + 0.04 || w.left / width >= end || Math.abs(w.top / height - y) > 0.011
          || !/\p{L}{2}/u.test(w.text))
          continue
        const bottom = Math.min(w.top + w.height + 0.004 * height, (y + 0.04) * height)
        bounds.h = Math.max(bounds.h, Math.round(bottom) - bounds.y)
      }
    }
    let fieldOcr: string | undefined
    if (!projected && !correction && !partial) {
      const candidates = words.filter((w) => {
        const mid = (w.left + w.width / 2) / width
        return w !== word && w !== fusedAddress && !notice?.includes(w) && mid >= (divider ? x + 0.035 : start) && mid < evidenceEnd && w.top / height >= y - 0.02 && w.top / height <= y + 0.011
          && !(divider && w.text === '|') && !/^m?[wmb]ohnun/i.test(w.text)
      })
      const line = wide ? candidates : typedNameLine(candidates, y * height, height)
      const text = line.sort((a, b) => a.left - b.left).map(w => w.text)
      const joined = !wide && rank >= 4 && word.text.match(joinedSurname)?.[1]
      if (joined)
        text.unshift(joined)
      // Printed rules and marks along the edge can touch the surname.
      // Retain literal words and punctuation within names and initials.
      if (!wide && text.length >= 2) {
        // A row located from Wohnung may still contain the printed
        // heading. Only split it at the projected left edge of the form.
        if (/^[wm]ohnun/i.test(word.text) && Math.abs(line[0]!.left / width - x) < 0.02)
          text[0] = text[0]!.replace(/^(?:[NKM]ame|Namo):\.?(?=\p{Lu}\p{Ll})/u, '')
        text[0] = text[0]!.replace(/^[„‚"._]+(?=\p{Lu}\p{Ll})/u, '')
        while (text.length > 2 && /^\*+$/.test(text[text.length - 1]!))
          text.pop()
      }
      const reading = text.join(' ')
      fieldOcr = (wide ? reading : withoutPrintedRule(reading)).slice(0, 500)
    }
    found.set(slot, {
      rank,
      region: { position: slot === 'lower' ? 2 : 1, label: word, bounds, fieldOcr },
    })
  }
  const inferred = inferNameLines(words, size)
  for (const word of words) {
    const left = word.left / width
    const top = word.top / height
    const handwritten = left >= 0.34 && left <= 0.51
    const typed = left >= 0.09 && left <= 0.27
    let y = top
    let x = left
    let rank = 0
    // A raised typewritten pair and its printed heading can straddle
    // the gap between bands. Use the address to confirm the baseline.
    // Assign a card only when exactly one band has supporting evidence.
    if (typed && top > 0.45 && top < 0.475 && /^Name[.:]?$/.test(word.text)) {
      for (const address of words) {
        if (!/^wohnun?g[.:]?$/i.test(address.text) || Math.abs((address.left - word.left) / width - 0.38) > 0.02
          || address.top >= word.top || word.top - address.top > height * 0.02)
          continue
        const row = words.filter(w => w.top === address.top && w.height === address.height
          && w.left >= word.left + width * 0.04 && w.left + w.width < address.left && /^\p{Lu}\p{Ll}{2}/u.test(w.text))
        const center = band(address.top / height) === 'center'
        const lower = band((word.top + word.height / 2) / height) === 'lower'
        if (center !== lower && row.some(a => row.some(b => b.left >= a.left + a.width)))
          register(word, left, address.top / height, false, 5, false, address.left / width, center ? 'center' : 'lower')
      }
      continue
    }
    // Where the label itself is damaged, require both printed rows
    // below it in the same column before overriding a name fragment.
    if (typed && /^name[ıil]$/i.test(word.text) && top >= 0.35 && top < 0.45
      && words.some(w => /^geb[.-]dat/i.test(w.text) && Math.abs(w.left - word.left) < width * 0.009
        && Math.abs(w.top - word.top - height * 0.043) < height * 0.008)) {
      const divider = addressDivider(words.filter(w => /^wohnung/i.test(w.text)), word.left, word.top, size, true)
      if (divider) {
        register(word, left, top, false, 5, true, divider / width)
        continue
      }
    }
    if (typed && /^nams[ıil]?[.:]?$/iu.test(word.text)
      && words.some(w => /^geb[.-]{0,2}da[rt]um/i.test(w.text) && Math.abs(w.left - word.left) < width * 0.01
        && Math.abs((w.top - word.top) / height - 0.032) < 0.006)
      && words.some(w => /^mitg[lt][.-]*nr/i.test(w.text) && Math.abs(w.left - word.left) < width * 0.01
        && Math.abs((w.top - word.top) / height - 0.048) < 0.006)) {
      register(word, left, top, false, 5, true)
      continue
    }
    if (handwritten && /^vo(?:rn|m)ame-$/i.test(word.text)) {
      const [and, first] = words.filter(w => w.top === word.top && w.height === word.height
        && w.left < word.left).sort((a, b) => b.left - a.left)
      if (first && and && reverseNameHeading(first, and, word, width)) {
        register(word, left, top, true, 4)
        continue
      }
    }
    // The compact form puts re-entry beside entry. On the other
    // handwritten form the same headings are stacked below birthplace.
    if (typed && (entryHeading.text.test(word.text) || entryHeading.damaged.test(word.text)) && words.some(w =>
      /^wi[ec]dereing/i.test(w.text) && Math.abs(w.top / height - top) < 0.008
      && w.left / width > left + 0.16 && w.left / width < left + 0.24)) {
      register(word, left + 0.255, top - 0.05, true, 3, true)
      continue
    }
    // On compact cards the exit heading is closer to the name. Require
    // the neighboring re-entry column and use the stamp's actual height.
    if (typed && /^ausgetreten/i.test(word.text)
      && words.some(w => /^wi[ec]der/i.test(w.text) && Math.abs(w.top / height - top + 0.03) < 0.008
        && w.left / width > left + 0.16 && w.left / width < left + 0.24)) {
      const stamp = words.find(w => /^\p{L}{0,4}\d{5,8}$/u.test(w.text) && w.left / width > left && w.left / width < left + 0.15
        && Math.abs(w.top / height - top + 0.075) < 0.008)
      if (stamp) {
        register(word, left + 0.255, stamp.top / height, true, 3, true)
        continue
      }
    }
    // A damaged entry heading needs the exclusion row below it and
    // either the stamp on the name line or a recognizable second column.
    if (typed && /^\p{L}{1,2}nget/iu.test(word.text)
      && words.some(w => /^ausgeschlossen/i.test(w.text) && Math.abs(w.left / width - left) < 0.01
        && Math.abs(w.top / height - top - 0.05) < 0.008)
      && words.some(w => (/^\p{L}{0,4}\d{5,8}$/u.test(w.text) && w.left / width > left && w.left / width < left + 0.15
        && Math.abs(w.top / height - top + 0.05) < 0.008)
      || (/^wi[ec]der[ec]ingetr/i.test(w.text) && Math.abs(w.top / height - top) < 0.008
        && w.left / width > left + 0.16 && w.left / width < left + 0.24))) {
      register(word, left + 0.255, top - 0.05, true, 3, true)
      continue
    }
    if (handwritten && /^z(?:mm|uan|usam)e\P{L}*$/iu.test(word.text)
      && words.some(w => w.left / width >= 0.1 && w.left / width < 0.26
        && Math.abs(w.top / height - top) < 0.012 && /^(?:m\p{L}{3}|\p{L}*lied)/iu.test(w.text))) {
      register(word, left, top, true, 3, true)
      continue
    }
    // On compact forms a damaged "Vor- und Zuname" can collapse into
    // one box. Require the stamp on that line and the matching form grid.
    if (handwritten && /^(?:vor-?)?undz(?:mane|uane|uname)[.:]?$/i.test(word.text)
      && word.width >= width * 0.05 && word.width <= width * 0.12
      && words.some(w => /^\d{2}\.?\d{4,6}$/.test(w.text) && w.top === word.top && w.height === word.height
        && word.left - w.left > width * 0.1 && word.left - w.left < width * 0.19 && w.left + w.width < word.left)) {
      const full = /^vor/i.test(word.text)
      const grid = full
        ? words.some(m => /^mi\p{L}{3}/iu.test(m.text) && m.top === word.top && word.left - m.left > width * 0.18
          && word.left - m.left < width * 0.23 && words.some(w => /^ausget/i.test(w.text)
            && Math.abs(w.left - m.left) < width * 0.01 && Math.abs(w.top / height - top - 0.073) < 0.009)
          && words.some(w => /^ausgesch/i.test(w.text) && Math.abs(w.left - m.left) < width * 0.01
            && Math.abs(w.top / height - top - 0.095) < 0.009))
        : words.some(w => /^v?or-?$/i.test(w.text) && w.top === word.top && w.left + w.width <= word.left
          && word.left - w.left - w.width < width * 0.02)
          && words.some(w => /^geboren/i.test(w.text) && Math.abs(left - w.left / width - 0.245) < 0.015
            && Math.abs(w.top / height - top - 0.038) < 0.009)
      if (grid) {
        register(word, (word.left + word.width) / width - 0.032, top, true, 3, true)
        continue
      }
    }
    // "und" may merge into Zuname. Pair the surviving prefix with the
    // number just to its left, allowing for a stamp above the baseline.
    const merged = /^und\p{L}?zu[nm]a[mn]e\P{L}*$/iu.test(word.text)
    if (handwritten && (merged || /^zu(?:mam|nan)e\P{L}*$/iu.test(word.text))
      && words.some(w => (merged ? /^vor-?$/i : /^und$/i).test(w.text)
        && w.top === word.top && left - w.left / width > 0.01 && left - w.left / width < 0.045)
      && words.some(w => /^\p{L}?\d{5,8}$/u.test(w.text) && left - w.left / width > 0.08
        && left - w.left / width < 0.2 && top - w.top / height >= 0 && top - w.top / height < 0.025)) {
      register(word, left + (merged ? 0.03 : 0), top, true, 1, true)
      continue
    }
    // A fragment starting with Zum can also be ordinary text. Let it
    // fill a missing slot, never outrank an independent grid projection.
    const ambiguous = /^zum/i.test(word.text)
    const clearHeading = !ambiguous && pattern.test(word.text)
    // When the last heading is illegible, the adjacent printed prefix
    // can still identify the baseline on a compact membership card. If
    // the r is lost, require a stamp fused to the hyphenated prefix.
    if (handwritten && /^z\p{L}{3,6}\P{L}*$/iu.test(word.text) && !clearHeading
      && words.some(w => /^und$/i.test(w.text) && w.top === word.top && w.left < word.left
        && word.left - w.left < width * 0.045 && words.some(v => /(?:vor-?|^\d{5,8}[vy]o-)$/i.test(v.text)
          && v.top === w.top && v.left < w.left && Math.abs(v.left + v.width - w.left) < width * 0.02))) {
      register(word, left, top, true, ambiguous ? 1 : 3, true)
      continue
    }
    // A fused heading can sit below the address line. Use the observed
    // baseline but do not turn the merged token into name evidence.
    const fused = /^(?:[Ss]|[Rr]|[Ss]?[Tt])ame[.:]\p{Lu}\p{Ll}{2,}/u.test(word.text)
    const pairedName = typed && (fused || /^(?:n?r|s?t)ame[.:,;‘’“”*-]+$/i.test(word.text))
      && words.some(w => /^m?[wmb]ohnun/i.test(w.text) && Math.abs(w.top / height - top) < 0.014
        && Math.abs(w.left / width - left - 0.325) < 0.015)
    if (pairedName && fused) {
      register(word, left, top, false, 3, true)
      continue
    }
    if ((typed || handwritten) && (pairedName || clearHeading
      || (typed && (/^(?:nme|wne|[gksnm]ame|nam|nm:|ame|nane|namo)[.:,?‘’“”*-]*$/i.test(word.text)
        || joinedSurname.test(word.text) || /^Name\p{Lu}\p{L}{2,}/u.test(word.text)))
      || (handwritten && /^[bv]o(?:r?n|m)ame[.:,]*$/i.test(word.text)))) {
      rank = /^(?:name|zuname)[.:,]*$/i.test(word.text) ? 5 : 4
      // A non-letter initial cannot establish the heading on its own.
      if (word.text.startsWith('%') && !words.some(v => v.top === word.top && v.height === word.height
        && v.left >= word.left + word.width && v.left + v.width < word.left + width * 0.314
        && HISTORICAL_GERMAN_GIVEN_NAMES.includes(v.text)))
        continue
      // A short fragment inside the name is weaker than two independent
      // printed rows agreeing on a heading column farther to the left.
      if (typed && /^nam$/i.test(word.text) && inferred.some(a => !a.wide && a.pairedY !== undefined
        && Math.abs(a.pairedY - top) < 0.018 && left - a.x > 0.04 && left - a.x < 0.1))
        continue
      // A date fragment can resemble a damaged Zuname. Even a clipped
      // Geb.-Datum or Geboren identifies the row to its right.
      if (typed && rank === 4 && words.some(w => /^(?:[gb]?eb[.,-]{0,3}dat|geboren[.:]*$)/i.test(w.text)
        && w.left < word.left && left - w.left / width < 0.14
        && Math.abs(top - w.top / height) < 0.008))
        continue
      // On the typed form the membership number is below the name.
      // A damaged "Aufnahme" just below that number can resemble "Name".
      if (typed && rank === 4 && words.some(w => /^\d{5,8}$/.test(w.text)
        && w.left / width >= left && w.left / width < left + 0.16
        && top - w.top / height > 0.01 && top - w.top / height < 0.04))
        continue
    }
    else if (typed && /^[gb]eb[.\-,]{0,3}dat/i.test(word.text)) {
      y -= 0.034
      rank = 3
    }
    else if (left >= 0.46 && left <= 0.61 && top >= 0.09 && top <= 0.155 && /^[wm]ohnun/i.test(word.text)) {
      // Later address lines repeat the heading. Only the top line can
      // independently locate a name, and only on a typed card.
      if (words.some(w => w.top < word.top && w.top / height >= top - 0.065 && /^(?:[mn]it|nr\b|\d{5,})/i.test(w.text)))
        continue
      x = left - 0.325
      rank = 1
    }
    else {
      continue
    }

    register(word, x, y, handwritten && rank >= 4, rank)
  }
  for (const { word, x, y, wide } of inferred)
    register(word, x, y, wide, wide ? 2 : 0, true)

  // On two-column forms the cancellation and withdrawal rows survive
  // even when the heading is blank. Check their scale against "wegen"
  // to distinguish the larger print on centered application cards.
  for (const word of words) {
    const x = word.left / width
    const y = word.top / height - 0.171
    const slot = band(y)
    if ((slot !== 'upper' && slot !== 'lower') || found.has(slot) || x < 0.11 || x > 0.26)
      continue
    const reason = words.find(w => /^wegen\b/i.test(w.text) && w.top === word.top && Math.abs(w.left / width - x - 0.046) < 0.007)
    if (!reason) {
      const row = stackedApplicationRow(words, word, size)
      if (row && band(row.top / height) === slot)
        register(word, x, row.top / height, false, 0, true, row.divider)
      continue
    }
    if (/^ge[sſf]tric?hen\b/i.test(word.text)
      && words.some(w => /^[zb]urü(?:ck|d)gen[oe]mmen/i.test(w.text) && Math.abs(w.left / width - x) < 0.008
        && Math.abs((w.top - word.top) / height - 0.044) < 0.007)
      && words.some(w => Math.abs(w.top / height - y) < 0.009 && w.left / width > x + 0.05
        && w.left / width < x + 0.25 && /\p{L}{3}/u.test(w.text))) {
      register(word, x + 0.005, y, false, 0, true)
      continue
    }
    if (reason.left < word.left + word.width)
      continue
    const row = cancellationNameRow(words, word, size)
    if (row && band(row.top / height) === slot)
      register(word, x, row.top / height, false, 0, true, row.divider)
  }

  if (!found.size) {
    const line = centeredNameLine(words, size)
    if (line)
      register(line.label, line.x, line.y, false, 3, line.fused, line.divider, 'center')
  }
  if (!found.size) {
    const region = residenceCardName(words, size, pattern) ?? singleColumnName(words, size) ?? applicationName(words, size)
      ?? enlargedColumn(words, size) ?? ruledAddressName(words, size)
    if (region)
      return [region]
  }
  const lower = found.get('lower')
  if (!found.has('upper') && (!found.size || (lower && lower.rank < 5 && !found.get('center')?.rank))) {
    const line = centeredCancellation(words, size) ?? (!found.size ? compactCancellation(words, size) : undefined)
    if (line) {
      // A fragment in the address column can resemble Zuname. Require
      // repeated addresses aligned with that fragment before moving it.
      const repeated = lower && addressDivider(words.filter(w => /^m?[wm]ohnung/i.test(w.text)),
        line.label.left, line.label.top, size, true)
      if (!lower || (repeated && Math.abs(repeated - lower.region.label.left) < width * 0.012))
        register(line.label, line.label.left / width, line.label.top / height, false, 5, true, line.divider, 'center')
    }
  }
  const upper = found.get('upper')
  const center = found.get('center')
  if (!upper && !center?.rank && lower?.rank === 4 && /^z/i.test(lower.region.label.text)) {
    const application = applicationName(words, size, lower.region.label)
    if (application)
      return [application]
  }
  if (!upper && !lower && (!center || center.rank < 5)) {
    const withdrawal = withdrawalName(words, size)
    if (withdrawal)
      return [withdrawal]
  }
  if (!upper && (!center || /^(?:ausgetr|wiedereingetr)/i.test(center.region.label.text))) {
    const left = leftColumnName(words, size)
    if (left)
      return [left]
  }
  if (!upper && !lower && !center?.rank) {
    const column = cancellationColumn(words, size, !!center)
    if (column)
      return [column]
  }
  if (!found.size) {
    const portrait = addressPortrait(words, size) ?? overlappingPortrait(words, size)
    if (portrait)
      return [portrait]
  }
  if (center && center.rank > Math.max(upper?.rank ?? -1, lower?.rank ?? -1))
    return [center.region]
  return [upper, lower].flatMap(item => item ? [item.region] : [])
}
