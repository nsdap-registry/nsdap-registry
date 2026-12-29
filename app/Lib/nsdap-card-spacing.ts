import type { RollPageSurnameEntry } from './nsdap-htr'
import { projectInkBytes, projectInkRowsBytes } from 'zig-ocr'
import { matchesRollInitial } from './nsdap-card-parse'
import { type PngDimensions, readPngDimensionsFromBytes } from './nsdap-htr-preprocess'
import { HISTORICAL_GERMAN_GIVEN_NAMES } from './nsdap-german-names'

interface Reading {
  text: string | null
  rawText: string
  confidence: number
}

interface RunOptions {
  verifiedSplit?: boolean
  stripWidth?: number
  comma?: boolean
}

// On these forms a typewriter advances twice between emphasized letters.
// Compare the faintest letter to the darkest gap, including the edges.
// A dotted line through the word contributes to both measurements.
function measureRun(ink: Uint32Array, pageWidth: number | undefined, letters: number, first: boolean, given: string, options: RunOptions = {}) {
  const { verifiedSplit, stripWidth = ink.length, comma = false } = options
  const givenLength = given.length
  const count = letters + Number(comma)
  // Strip coordinates cover the name column up to the address divider.
  const width = pageWidth ?? ink.length
  const minPitch = Math.max(8, Math.round(width * (pageWidth ? 0.014 : 0.046)))
  const maxPitch = width * (pageWidth ? 0.024 : 0.074)
  const headingWidth = width * (pageWidth ? 0.026 : 0.06)
  // A divider limits usable ink, but the left edge and heading stay put.
  const firstLimit = pageWidth ? pageWidth * 0.093 : stripWidth * 0.28
  const sum = new Float64Array(ink.length + 1)
  for (const [i, value] of ink.entries())
    sum[i + 1] = sum[i]! + value
  function average(center: number, radius: number) {
    const a = Math.round(center - radius)
    const b = Math.round(center + radius)
    return (sum[b]! - sum[a]!) / (b - a)
  }

  // With only two gaps, cursive loops can resemble three spaced
  // letters. Look for a separate word at normal typewriter pitch.
  function ordinaryWord(left: number, right: number, cell: number, threshold: number) {
    const printed = (pos: number) => average(pos, cell * 0.4) > threshold
    for (let start = left + cell / 2; start + (givenLength + 0.4) * cell <= right; start += 2) {
      if (printed(start - cell) || printed(start + givenLength * cell))
        continue
      let n = 0
      while (n < givenLength && printed(start + n * cell) === (given[n] !== ' '))
        n++
      if (n === givenLength)
        return true
    }
    return false
  }

  let best: { center: number, pitch: number, contrast: number } | undefined
  for (let pitch = minPitch; pitch <= maxPitch; pitch++) {
    const span = (count - 1) * pitch
    // Leave room for the heading, the ordinary name and the two margins.
    const margin = Math.max(Math.round(headingWidth), Math.ceil(1.35 * pitch))
    const other = pitch * (givenLength * 0.38 + 1)
    const start = first ? margin : Math.ceil(margin + other)
    const end = ink.length - span - (first ? other : pitch * 1.35)
    for (let x = start; x <= end; x += 2) {
      if (first ? x > firstLimit : x + span < ink.length * 0.46)
        continue
      let gap = average(x - pitch / 2, pitch * 0.15)
      let faintest = Infinity
      let weakest = 0
      let second = Infinity
      let total = 0
      for (let i = 0; i < letters; i++) {
        const center = x + i * pitch
        const letter = average(center, pitch * 0.21)
        total += letter
        second = Math.min(second, Math.max(faintest, letter))
        if (letter < faintest) {
          weakest = center
          faintest = letter
        }
        gap = Math.max(gap, average(center + pitch / 2, pitch * 0.15))
        if (faintest <= gap)
          break
      }
      const mean = total / letters
      if (mean < 140 || faintest <= gap)
        continue
      if (comma) {
        // A comma sits on the same grid but uses less ink than a letter.
        // Require a small mark between clear gaps in its own cell.
        gap = Math.max(gap, average(x + span + pitch / 2, pitch * 0.15))
        const mark = average(x + span, pitch * 0.28) - gap
        if (mark < Math.max(40, (mean - gap) * 0.12) || mark > (mean - gap) * 0.8
          || average(x + span, pitch * 0.14) - gap < mark * 1.4)
          continue
      }
      let contrast = (faintest - gap) / mean
      // An extra letter on either side would make this a substring.
      const limit = gap + (mean - gap) * 0.32
      const before = average(x - pitch, pitch * 0.32)
      const after = average(x + span + pitch, pitch * 0.32)
      const far = first ? before : after
      const near = first ? after : before
      // A distinct punctuation cell anchors the word boundary even
      // when one letter or the following given name is faint.
      const minimumContrast = comma ? 0.2 : 0.30
      const adjacentContrast = comma ? minimumContrast : 0.35
      let outer = Math.max(before, after)
      if (!pageWidth && near > limit && far <= limit && contrast >= adjacentContrast) {
        // A normal word can start one pitch beyond the last letter.
        // Require ink at half-pitch intervals to rule out a longer run.
        const direction = first ? pitch : -pitch
        const endLetter = first ? x + span : x
        const threshold = comma ? gap + (mean - gap) * 0.1 : limit
        let connected = true
        for (let j = 0; j <= Math.min(givenLength - 1, 3) * 2; j++) {
          const pos = endLetter + direction * (1 + j * 0.25)
          if (pos < pitch * 0.18 || pos + pitch * 0.18 > ink.length || average(pos, pitch * 0.18) <= threshold)
            connected = false
        }
        if (connected)
          outer = far
      }
      // A faded initial can leave much less ink than the rest of the
      // type. On a strip, require five strong following letters, clear
      // gaps and an independently measurable word at ordinary pitch.
      const faintInitial = !pageWidth && first && !comma && letters >= 6 && weakest === x
        && contrast < minimumContrast && contrast >= 0.05 && faintest - gap >= 80
        && second - gap >= mean * 0.4 && gap <= mean * 0.16
        && ordinaryWord(Math.round(x + span + pitch), ink.length, pitch / 2, gap + (mean - gap) * 0.18)
      if (faintest - gap < 65 || (contrast < minimumContrast && !faintInitial) || outer > limit) {
        // In a raised, letter-spaced row the printed heading can reach
        // into the previous cell. Require continuous heading ink from
        // the left edge, a clear gap and all but one strong letter.
        if (!verifiedSplit || !first || count < 8 || x - pitch > width * 0.03
          || average(x + span + pitch, pitch * 0.32) > limit
          || average(x, pitch * 0.21) <= limit || average(x + span, pitch * 0.21) <= limit
          || second <= limit || faintest - gap < 30)
          continue
        const adjacent = Math.max(average(weakest - pitch / 2, pitch * 0.15), average(weakest + pitch / 2, pitch * 0.15))
        contrast = (faintest - adjacent) / mean
        if (faintest - adjacent < 80 || contrast < 0.10)
          continue
        const heading = ink.subarray(0, x - pitch)
        if (!heading.length || heading.filter(v => v > limit).length < heading.length * 0.8)
          continue
      }
      if (best && contrast <= best.contrast)
        continue
      // Expect ordinary type on the opposite side of the gap. Exclude
      // the printed heading so a lone surname cannot support a pair.
      const left = first ? Math.round(x + span + pitch) : margin
      const right = first ? ink.length : Math.round(x - pitch)
      if (letters === 3) {
        // A dotted rule raises all gaps. Connecting strokes raise
        // only the interior gaps relative to the outer two.
        const edges = Math.max(average(x - pitch / 2, pitch * 0.15), average(x + span + pitch / 2, pitch * 0.15))
        if (gap > faintest * 0.35 || gap - edges > faintest * 0.2
          || !ordinaryWord(left, right, pitch / 2, gap + (mean - gap) * 0.18))
          continue
      }
      let coverage = 0
      for (let i = left; i < right; i++) {
        if (ink[i]! > gap + (mean - gap) * 0.25)
          coverage++
      }
      if (coverage >= pitch * givenLength * 0.10)
        best = { center: x, pitch, contrast }
    }
  }
  return best
}

function stripWords(text: string, rollInitial?: string) {
  const match = /^(\p{Lu}\p{Ll}{2,})(,?) (?:\p{Lu}\p{Ll}{2,} )?(\p{Lu}\p{Ll}{2,})$/u.exec(text)
  if (!match)
    return
  // Keep the original order. Only switch the search to the last
  // word when the roll rules out the first one as a surname.
  const first = matchesRollInitial(match[1]!, rollInitial)
  const comma = match[2] === ','
  if (!first && (comma || !matchesRollInitial(match[3]!, rollInitial)))
    return
  const family = match[first ? 1 : 3]!
  const given = first ? text.slice(text.indexOf(' ') + 1) : text.slice(0, text.lastIndexOf(' '))
  if (family.length > 12)
    return
  return { family, given, first, comma }
}

/** A strip can challenge the spacing of an otherwise supported reading.
 * It cannot establish the spelling or authorize a promotion. */
export function measureStripSpacing(text: string, ink: Uint32Array, rollInitial?: string, stripWidth = ink.length) {
  const words = stripWords(text, rollInitial)
  if (!words)
    return
  const { family, given, first, comma } = words
  const run = measureRun(ink, undefined, family.length, first, given, { stripWidth, comma })
  if (!run)
    return
  // Check for a faded capital one cell before a strong suffix. A
  // complete longer run makes the proposed letter count ambiguous.
  if (first && !comma && family.length >= 5 && run.center >= run.pitch * 2) {
    const longer = measureRun(ink, undefined, family.length + 1, first, given, { stripWidth })
    if (longer && Math.abs(longer.center + longer.pitch - run.center) <= run.pitch * 0.3)
      return
  }
  const spaced = [...family].join(' ') + (comma ? ' ,' : '')
  return { ...run, count: family.length + Number(comma), text: first ? spaced + ' ' + given : given + ' ' + spaced }
}

// Some older name images extend into the address column. Locate a
// vertical rule across most of the strip before estimating the pitch.
function nameColumnWidth(size: PngDimensions, pixels: Uint32Array, bands: number) {
  const { width, height } = size
  if (height < 24 || bands < 32)
    return width
  const start = Math.round(height * 0.22)
  const end = Math.round(height * 0.88)
  const threshold = 28 * width / bands
  const distance = Math.max(2, Math.round(bands * 0.018))
  function coverage(j: number) {
    let rows = 0
    for (let y = start; y < end; y++) {
      const idx = y * bands + j
      if (pixels[idx]! + pixels[idx + 1]! >= threshold)
        rows++
    }
    return rows / (end - start)
  }
  for (let j = Math.round(bands * 0.50); j < bands * 0.91 && j + distance + 1 < bands; j++) {
    if (coverage(j) >= 0.78 && coverage(j - distance) < 0.42 && coverage(j + distance) < 0.42)
      return Math.floor(j * width / bands)
  }
  return width
}

// Some name strips include a rule or several other fields. Check overlapping
// horizontal bands for the same run, excluding the lower quarter where dates
// and occupations commonly occur. A short word needs three aligned bands.
export function measureStripBands(text: string, size: PngDimensions, pixels: Uint32Array, bands: number, rollInitial?: string, middle?: Uint32Array) {
  const { height } = size
  if (bands < 1 || bands > size.width || pixels.length !== height * bands || (middle && middle.length !== size.width))
    return
  const width = nameColumnWidth(size, pixels, bands)
  if (middle) {
    const run = measureStripSpacing(text, middle.subarray(0, width), rollInitial, size.width)
    if (run)
      return run
  }
  // The horizontal extent of the address field varies with the crop.
  // Check both line heights, always excluding ink beyond the rule.
  const depth = (span: number) => Math.min(Math.round(span * 0.047), Math.floor(height * 0.45))
  for (const band of new Set([depth(width), depth(size.width)])) {
    if (band < 4)
      continue
    const run = scanBands(text, size, pixels, bands, width, band, rollInitial)
    if (run)
      return run
  }
}

function scanBands(text: string, size: PngDimensions, pixels: Uint32Array, bands: number, width: number, band: number, rollInitial?: string) {
  const { height } = size
  const columns = new Uint32Array(width)
  const limit = Math.round(width * bands / size.width)
  // A faint initial can disappear at the edges of a band. Sample
  // short runs more closely and still require three aligned bands.
  const short = stripWords(text, rollInitial)?.family.length === 3
  const step = Math.round(band * (short ? 0.25 : 0.42))
  function project(top: number, bottom: number) {
    for (let j = 0; j < limit; j++) {
      let total = 0
      for (let i = top; i < bottom; i++)
        total += pixels[i * bands + j]!
      const x = Math.floor(j * size.width / bands)
      const end = Math.floor((j + 1) * size.width / bands)
      columns.fill(Math.round(total / (end - x)), x, end)
    }
  }

  const matches = []
  for (let y = Math.round(height * 0.15); y + band / 2 <= height * 0.75; y += step) {
    project(y, y + band)
    const run = measureStripSpacing(text, columns, rollInitial, size.width)
    if (run)
      matches.push({ ...run, y })
  }
  for (const run of matches) {
    const long = run.count >= 6
    const aligned = matches.filter(m => Math.abs(m.center - run.center) <= run.pitch * 0.3
      && Math.abs(m.pitch - run.pitch) <= run.pitch * 0.1 && Math.abs(m.y - run.y) <= step)
    const stable = long
      ? run.contrast >= 0.5 || aligned.length >= 2
      : aligned.length >= 3 && aligned.some(m => m.contrast >= 0.45)
    if (!stable)
      continue

    // A slice across handwriting can hit only the tops of the loops.
    // Require the same gaps to stay open above and below that slice.
    const { pitch, center, y } = run
    const pad = Math.round(pitch * 0.55)
    project(Math.max(0, y - pad), Math.min(height, y + band + pad))
    const mean = (offset: number, radius: number) => {
      const left = Math.round(center + (offset - radius) * pitch)
      const right = Math.round(center + (offset + radius) * pitch)
      let total = 0
      for (let x = left; x < right; x++)
        total += columns[x]!
      return total / (right - left)
    }
    const letters = Array.from({ length: run.count }, (_, i) => mean(i, 0.20))
    const gaps = Array.from({ length: run.count - 1 }, (_, i) => mean(i + 0.5, 0.15))
    if (Math.min(...letters) > Math.max(...gaps))
      return run
  }
}

// Ignore neighboring rows at the upper and lower edges of the strip.
export function checkStripSpacing(text: string, bytes: Uint8Array, rollInitial?: string) {
  const size = readPngDimensionsFromBytes(bytes)
  if (!size || size.height < 4)
    throw new Error('Cannot measure spacing on an invalid name strip')
  const words = stripWords(text, rollInitial)
  if (!words)
    return
  // Include faint strokes when testing the short, double-pitch pattern.
  const cutoff = words.family.length === 3 ? 225 : 175
  const { width, height } = size
  const bands = Math.ceil(width / 6)
  const rows = projectInkRowsBytes(bytes, { x: 0, y: 0, width, height }, cutoff, bands)
  const y = Math.round(height * 0.25)
  const ink = projectInkBytes(bytes, { x: 0, y, width, height: height - 2 * y }, cutoff)
  return measureStripBands(text, size, rows, bands, rollInitial, ink)
}

// Page OCR sometimes drops isolated leading capitals. Require the
// complete surname on the line and a matching suffix on the page.
// Check the given name in both places to rule out an adjacent field.
function missingPrefix(whole: string | null, literal: string[], family: string, given: string) {
  const page = whole?.match(/^(\p{Ll}{4,}) (\p{Lu}\p{Ll}{3,})$/u)
  if (!page || literal.length !== 2 || literal[0] !== family || !/^\p{Lu}\p{Ll}+$/u.test(literal[1]!))
    return false
  const suffix = page[1]!
  const close = (word: string) => word.length === page[2]!.length
    && [...word].filter((letter, i) => letter !== page[2]![i]).length <= 1
  return family.endsWith(suffix) && family.length - suffix.length <= 2
    && close(given) && close(literal[1]!)
}

// A roll spelling can displace a literal surname and its comma. Require
// both close-ups to see the punctuation and a separate cell for it.
export function measureCommaSpacing(text: string, wide: Reading, whole: string | null, row: { text: string, line: Reading }, width: number, project: (cutoff: 225) => Uint32Array) {
  if (!whole || row.text !== whole || row.line.text !== whole || row.line.rawText.trim() !== whole
    || row.line.confidence < 90 || wide.confidence < 90 || !wide.text || wide.rawText.trim().replace(/ \|$/, '') !== wide.text)
    return
  const pair = /^(\p{Lu}\p{Ll}{4,11}), (\p{L}\p{Ll}{3,})$/u.exec(whole)
  const suggestion = /^\p{Lu}\p{Ll}+,? (\p{L}+)$/u.exec(text)
  if (!pair || !suggestion)
    return
  const family = pair[1]!
  const given = pair[2]!
  // A lowercase fragment stays incomplete. Only resolve a disputed
  // ending of that fragment, never substitute a different full name.
  if (wide.text !== whole && (!/^\p{Ll}/u.test(given) || wide.text.slice(0, -1) !== whole.slice(0, -1) || !/\p{Ll}$/u.test(wide.text)))
    return
  if (suggestion[1] !== given && suggestion[1] !== wide.text.split(' ')[1])
    return
  const run = measureRun(project(225), width, family.length, true, given, { comma: true })
  if (run && run.contrast >= 0.55)
    return { ...run, cutoff: 225, text: [...family].join(' ') + ' , ' + given }
}

/** Add spaces to an existing suggestion. Measure the original page only
 * when the same surname is visible at two scales or recurs on the roll. */
export function measureNameSpacing(text: string, line: Reading, whole: string | null, page: number, entries: readonly RollPageSurnameEntry[], width: number, project: (cutoff: 225 | 155) => Uint32Array, verifiedSplit = false) {
  if (!line.text || line.confidence < 80 || /[,;:!?-]$/.test(line.rawText.trim()) || /[,;]/.test(line.text) || (whole && /[,;]/.test(whole)))
    return
  const parts = text.split(' ')
  const literal = line.text.split(' ')
  const matches = []
  for (const first of [true, false]) {
    const given = first ? parts.at(-1) : parts[0]
    const tokens = first ? parts.slice(0, -1) : parts.slice(1)
    const family = tokens.join('')
    if (!given || !HISTORICAL_GERMAN_GIVEN_NAMES.includes(given) || !/^\p{Lu}\p{Ll}{2,11}$/u.test(family)
      || tokens.length === family.length || tokens.slice(1).some(t => !/^\p{Ll}{1,3}$/u.test(t)))
      continue
    // A recurring three-letter word alone is weak evidence. Require
    // both readings of this card to agree on the full name in order.
    if (family.length === 3 && (tokens.length !== 1 || line.text !== text || whole !== text))
      continue
    const word = literal[first ? 0 : 1]
    if (literal.length === 2 && literal[first ? 1 : 0] === given && word && word.length > family.length && /^\p{Lu}\p{Ll}+$/u.test(word))
      continue
    const printed = whole?.split(' ').includes(family) && line.text.replaceAll(' ', '').includes(family)
    // Isolated typed letters can look like digits in the full frame.
    // Require a literal close-up, the entire pair in order and strong
    // evidence of spacing before accepting one such discrepancy.
    const compact = whole?.replace(/[._\s]/g, '')
    const expected = text.replaceAll(' ', '')
    const digit = family.length >= 6 && line.text === text && line.confidence >= 95
      && compact?.length === expected.length && /^\p{L}+\d\p{L}+$/u.test(compact)
      && [...compact].every((c, i) => c === expected[i] || (/\d/.test(c)
        && (first ? i < family.length : i >= given.length)))
    const prefix = first && family.length >= 6 && line.confidence >= 85 && line.rawText === line.text
      && missingPrefix(whole, literal, family, given)
    let requireContrast = digit
    if (!printed && !digit) {
      const pages = new Set(entries.filter(e => e.surname === family && e.page !== page && Math.abs(e.page - page) <= 180).map(e => e.page))
      if (pages.size < 2) {
        if (!prefix)
          continue
        requireContrast = true
      }
    }
    let cutoff: 155 | 225 = 225
    const ink = project(cutoff)
    let run = measureRun(ink, width, family.length, first, given, { verifiedSplit })
    // On gray film the paper can dominate the profile. Isolate the
    // darker strokes only on long runs with visible surname evidence.
    if (!run && family.length >= 6 && line.text.includes(family)
      && ink.reduce((sum, value) => sum + Number(value >= 140), 0) >= ink.length * 0.8) {
      cutoff = 155
      run = measureRun(project(cutoff), width, family.length, first, given)
    }
    if (run && (!(requireContrast || cutoff === 155) || run.contrast >= 0.55)) {
      const spaced = [...family].join(' ')
      // A dotted heading may attach to the surname on the page.
      // Keep J when both readings and the raw close-up show it,
      // even if the roll dictionary supplied the modern spelling.
      const printedGiven = 'J' + given.slice(1)
      const pair = family + ' ' + printedGiven
      const raw = line.rawText.trim().replace(/^[‚„]/, '')
      const keepInitial = first && given.startsWith('I') && line.confidence >= 90
        && line.text === pair && whole?.replace(/^[a-z]\./, '') === pair
        && (raw === pair || raw === family + printedGiven)
      const name = keepInitial ? printedGiven : given
      matches.push({ ...run, cutoff, text: first ? spaced + ' ' + name : name + ' ' + spaced })
    }
  }
  return matches.length === 1 ? matches[0] : undefined
}

// Some typewriters used J for I. Only accept a clear upright stroke
// with opposite arms above and below. A serif I has a lower right arm.
// The profiles start 0.7 character pitches before the OCR word box.
export function hasPrintedHook(pitch: number, top: Uint32Array, bottom: Uint32Array): boolean {
  if (pitch < 12 || top.length !== bottom.length || top.length < pitch * 2)
    return false
  const offset = (n: number) => Math.round(n * pitch)
  let stem = offset(0.6)
  for (let i = stem + 1; i < offset(1.4); i++) {
    if (top[i]! + bottom[i]! > top[stem]! + bottom[stem]!)
      stem = i
  }
  const total = top[stem]! + bottom[stem]!
  if (total < 25 * pitch || Math.min(top[stem]!, bottom[stem]!) < total * 0.2)
    return false
  const arm = (ink: Uint32Array, from: number, to: number) =>
    Math.max(...ink.subarray(stem + offset(from), stem + offset(to))) / total
  return arm(bottom, -0.60, -0.32) > 0.25 && arm(top, -0.60, -0.32) < 0.08
    && arm(top, 0.15, 0.29) > 0.15 && arm(bottom, 0.15, 0.29) < 0.05
}
