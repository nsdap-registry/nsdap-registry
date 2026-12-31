import type { FrameRenders } from './nsdap-frame-renders'
import { type OcrModel, projectInkBytes, projectInkRowsBytes, recognizeBytesWithModels } from 'zig-ocr'
import { correctionAboveStrike, includeHeadingNote, locateNameDivider, nameStripBounds, raisedHeadingBounds } from './nsdap-card-divider'
import { frameOcrEvidence, handwritingRow, joinedNumberChecks, membershipDigits, printedNameSpacing, readmissionNumberChecks, typedGivenBounds, typedNameRow, typewriterRetry } from './nsdap-card-layout'
import { finalNameComma, printedCross } from './nsdap-card-marks'
import { HISTORICAL_GERMAN_GIVEN_NAMES } from './nsdap-german-names'
import { hasPrintedHook, measureCommaSpacing, measureNameSpacing } from './nsdap-card-spacing'
import { editDistance1, levenshtein } from './nsdap-card-parse'
import { buildFamilyLexicon, cleanHtrNameReading, isFilingVariant, literalGivenNames, readSingleRollWithContext, type RollPageSurnameEntry } from './nsdap-htr'
import { isSliverDimensions, type PngDimensions, readPngDimensionsFromBytes } from './nsdap-htr-preprocess'
import { findRenderer, loadResidentModels, recognizePageWordsBytes, renderFieldBytes, renderPageBytes, type OcrWord } from './nsdap-ocr'

type FrameName = ReturnType<typeof frameOcrEvidence>['names'][number]
interface NameSuggestion {
  spacingCheck?: {
    initialContextText: string
    text: string
    ink?: { x: number, pitch: number, contrast: number, cutoff?: number }
  }
  contextText?: string | null
  surnameCheck?: {
    initialContextText: string
    line: NameReading
    selected: boolean
  }
}
interface HandwritingReading extends NameSuggestion {
  unfilteredCheck?: { initialContextText: string, low: NameReading, high: NameReading, selected: boolean }
  bounds: FrameName['bounds']
  line: NameReading | null
}
type ComparedName = FrameName & NameSuggestion & {
  initialBounds?: FrameName['bounds']
  line?: NameReading | null
  givenCheck?: string
  commaCheck?: { initialContextText: string, text: string }
  markCheck?: { initialContextText: string, text: string, bounds: FrameName['bounds'] }
  contextOnlyAgreement?: boolean
  endingCheck?: { suffix: string, initialPrint: string, initialHandwriting: string }
  trailingLetters?: { print: string, handwriting: string, initialPrint: string, initialHandwriting: string }
  handwriting?: HandwritingReading & {
    headingCheck?: Awaited<ReturnType<typeof readHeading>>
    dividerCheck?: ReturnType<typeof compareHandwritingRows>['dividerCheck']
  }
  spacingRetry?: { bounds: FrameName['bounds'], lines: NameReading[] }
  initialCheck?: { initialContextText: string, text: string }
  wordCheck?: {
    reason: 'stamp' | 'damaged'
    surname: FrameName & { line?: NameReading | null }
    first: FrameName & { line?: NameReading | null }
    initialContextText: string
    selected: boolean
  }
  typedCheck?: {
    part: 'given' | 'pair' | 'label'
    bounds: FrameName['bounds']
    initialContextText?: string
    line: NameReading
    selected: boolean
  }
  typedRow?: {
    bounds: FrameName['bounds']
    text: string
    line: NameReading
    initialContextText?: string | null
    contextText?: string | null
    selected: boolean
  }
}
interface NameReading {
  pngSha256?: string
  text: string | null
  rawText: string
  confidence: number
  dpi: number
}

/** Check the same position at both scales before applying a roll lexicon. */
export function hasLiteralFrameName(whole: string | null, line: NameReading): boolean {
  if (!whole || !line.text || line.confidence < 90 || cleanHtrNameReading(line.rawText) !== line.text || trailingLetter(line.rawText, line.text))
    return false
  const family = line.text.split(' ')[0]!
  if (!/^[A-ZÄÖÜ][a-zäöüßé-]{3,}$/.test(family))
    return false
  // Preserve an initial J printed in place of I. Both scales must
  // agree on the complete pair, allowing only a damaged Name heading.
  const initial = line.text.match(/^\p{Lu}\p{Ll}+ J(\p{Ll}{2,})$/u)?.[1]
  if (initial && (whole === line.text || (/^[wnm]am[ae][sn]? /i.test(whole) && /^me: /i.test(line.rawText)
    && whole.slice(whole.indexOf(' ') + 1) === line.text))
    && literalGivenNames(family, family + ' I' + initial) === 'I' + initial)
    return true
  // A trailing title is not another given name. Require the title and
  // punctuation to agree before checking the names without it.
  if (whole === line.text) {
    // Some forms give the forename first. Check its spelling without
    // changing the printed order or accepting the next column's label.
    const reversed = /^\p{Lu}\p{Ll}{3,} (\p{Lu}\p{Ll}{4,})$/u.exec(whole)?.[1]
    if (reversed && !/^(?:Wohnung|Ortsgruppe|Geboren|Beruf|Stand|Verehlichte)/i.test(reversed)
      && literalGivenNames(reversed, reversed + ' ' + family) === family)
      return true
    const title = / (?:Dr|Dipl\.[ -]?Ing)\.$/.exec(whole)
    if (title)
      return !!literalGivenNames(family, whole.slice(0, title.index))
    // A surname after a spaced hyphen is not a given name for the
    // lexicon to rewrite. Require the same separator at both scales.
    const compound = /^\p{Lu}\p{Ll}{3,} - \p{Lu}\p{Ll}{2,} (\p{Lu}\p{Ll}{2,})$/u.exec(whole)
    if (compound)
      return literalGivenNames(family, family + ' ' + compound[1]) === compound[1]
  }
  if (!literalGivenNames(family, line.rawText))
    return false
  if (whole === line.text || whole === line.text + '.' || whole === line.text + ',')
    return true
  // The preprinted rule can surface as dots and a long stroke
  // between words. Keep ordinary hyphens and initials significant.
  const given = line.text.slice(family.length + 1)
  if (/^\p{Lu}\p{Ll}{3,}$/u.test(given) && whole.replace(/^\.{2,} /, '') === family + ' —' + given)
    return true
  // A split capital can leave an extra lowercase stroke on the page.
  // Require one complete given name and the identical raw line above.
  if (/^\p{Lu}\p{Ll}{3,}$/u.test(given) && whole === family + ' ' + given[0]!.toLowerCase() + given)
    return true
  // The preprinted label can absorb the initial. Require the entire
  // remaining name and a long stem, with at most a label before them.
  const tail = line.text.slice(1)
  return family.length >= 6 && (whole === tail || (whole.endsWith(tail) && /:\s*[^\p{L}\p{N}]*$/u.test(whole.slice(0, -tail.length))))
}

function substitutions(a: string, b: string): number {
  if (a.length !== b.length)
    return Infinity
  return [...a].filter((letter, i) => letter !== b[i]).length
}

const typedLabel = /^(?:[a-zı]?ame[.:-]+|[a-zı]me[ı.:]|[ıil]m[ec]:|me[ı.:-]|m\d['’]) /u

/** Recover an intact given name when the focused line has corrupted letters. */
export function supportedFrameName(whole: string | null, focused: string | null): string | null {
  if (!whole || !focused)
    return null
  if (whole === focused) {
    // The crossbar of a faded t can survive as a high tick. Keep the
    // hyphen and require an intact second name and a unique first name.
    const match = /^(\p{Lu}\p{Ll}{3,}) (\p{Lu}\p{Ll}{3,})‘-(\p{Lu}\p{Ll}{2,})$/u.exec(whole)
    if (!match)
      return null
    const stem = match[2]!
    if (HISTORICAL_GERMAN_GIVEN_NAMES.includes(stem) || !HISTORICAL_GERMAN_GIVEN_NAMES.includes(match[3]!))
      return null
    const names = HISTORICAL_GERMAN_GIVEN_NAMES.filter(n => n.length === stem.length + 1 && n.startsWith(stem))
    return names.length === 1 && names[0] === stem + 't' ? whole.replace('‘-', 't-') : null
  }
  const [family, given, extra] = whole.split(/\s+/)
  // The initial can lose its capital and a final I in a Roman
  // numeral can pick up the baseline. Preserve the page spelling
  // only when the two scales otherwise agree letter for letter.
  if (family && given && /^\p{Lu}\p{Ll}{3,}$/u.test(family)) {
    if (!extra && focused === family.toLowerCase() + ' ' + given && literalGivenNames(family, whole) === given)
      return whole
    // The lobes of ß can read as an internal capital, sometimes
    // duplicating the original glyph. Require the rest of both names.
    if (!extra && family.includes('ß') && literalGivenNames(family, whole) === given
      && ['B', 'S', 'Bß'].some(shape => focused === family.replace('ß', shape) + ' ' + given))
      return whole
    if (extra && /^I{2,3}$/.test(given) && whole === [family, given, extra].join(' ')
      && focused === [family, given.slice(0, -1) + 'L', extra].join(' ')
      && literalGivenNames(family, family + ' ' + extra) === extra)
      return whole
  }
  if (typedLabel.test(focused) && family && given && !extra
    && /^\p{Lu}\p{Ll}{3,}$/u.test(family) && literalGivenNames(family, whole) === given) {
    const rest = focused.replace(typedLabel, '')
    if (rest === whole || rest === family + '. ' + given)
      return whole
  }
  const [surname, reading, more] = focused.split(/\s+/)
  // An underline can look like a digit before the family name. Each
  // scale must contain one complete word and all remaining letters.
  if (family && given && surname && reading && !extra && !more && /^\d\p{Lu}\p{Ll}{4,}$/u.test(family)
    && family.slice(1) === surname && /^\p{Ll}{4,}$/u.test(reading) && given.slice(1) === reading
    && literalGivenNames(surname, surname + ' ' + given) === given)
    return surname + ' ' + given
  if (!family || !given || !reading || !surname || extra || more
    || !/^[A-ZÄÖÜ][a-zA-ZäöüÄÖÜßé-]{2,}$/.test(family)
    || given.length < 4 || given.length !== reading.length || !/^\p{L}+$/u.test(reading)
    || literalGivenNames(surname, surname + ' ' + given) !== given || literalGivenNames(surname, focused))
    return null
  if (family !== surname) {
    // A split capital can generate two glyphs, sometimes with stray dots.
    // Keep the focused surname and require every following stroke to agree.
    if (!/^\p{Lu}\p{Ll}{4,}$/u.test(surname) || family[0] !== surname[0] || family.slice(2) !== surname.slice(1)
      || family[1]!.normalize('NFD')[0] !== surname[0]!.normalize('NFD')[0]
      || given.length < 5 || given.slice(1) !== reading.slice(1))
      return null
    return surname + ' ' + given
  }
  const differences = substitutions(given.toLowerCase(), reading.toLowerCase())
  return differences <= 2 && differences * 4 <= given.length ? whole : null
}

/** A title after the given name can be mistaken for a second given name.
 * Only restore it when the decoder retained every other word. */
export function supportedFrameTitle(whole: string | null, line: string | null, candidate: string | null): string | null {
  if (!whole || !line || !candidate)
    return null
  const [family, given, title, more] = line.split(/\s+/)
  if (!family || !given || more || (title !== 'Frau' && title !== 'Herr')
    || !whole.endsWith(' ' + given + ' ' + title) || literalGivenNames(family, family + ' ' + given) !== given)
    return null
  const [surname, first, second, extra] = candidate.split(/\s+/)
  return surname === family && first === given && second && !extra && literalGivenNames(family, candidate) ? line : null
}

// A missing stem can look like punctuation. If the dictionary expanded
// the suffix to a separate given name, require the original two words at
// both scales and account for every letter before dropping the expansion.
function expandedEnding(token: string, surname: string, inserted: string): boolean {
  const gap = /^(\p{Lu}\p{Ll}{3,})[;._](\p{Ll}{3,})$/u.exec(token)
  if (!gap || !/^\p{Lu}\p{Ll}+$/u.test(surname) || token[0] !== surname[0])
    return false
  const suffix = gap[2]!
  return surname.endsWith(suffix) && substitutions(token, surname) <= 2
    && inserted.toLowerCase().startsWith(suffix) && inserted.length <= suffix.length + 1
}

// An opening quote can occupy the first letter of a surname.
function quotedInitial(word: string, surname: string) {
  return /^[“„"]/.test(word) && word.slice(1) === surname.slice(1)
}

// Keep the historical initial only if the two passes agree on the
// entire name and the printed stroke itself distinguishes J from I.
export function printedInitial(words: OcrWord[], field: FrameName['bounds'], size: PngDimensions, text: string, ink: (bounds: FrameName['bounds']) => Uint32Array) {
  const pair = /^(\p{Lu}\p{Ll}{3,}) (I\p{Ll}{3,})$/u.exec(text)
  if (!pair || literalGivenNames(pair[1]!, text) !== pair[2] || typedNameRow(words, field, size)?.text !== text)
    return null
  const given = words.find(w => w.text === pair[2] && w.left > field.x && w.left + w.width <= field.x + field.w
    && w.top >= field.y && w.top + w.height <= field.y + field.h)
  const pitch = Math.round(size.width * 0.0105)
  if (!given || given.conf < 90 || pitch < 12 || Math.abs(given.width / given.text.length - pitch) > pitch * 0.2
    || !words.some(w => w.text === pair[1] && w.top === given.top && w.height === given.height
      && w.left >= field.x && w.left + w.width < given.left - pitch
      && Math.abs(w.width / w.text.length - pitch) <= pitch * 0.2))
    return null
  return initialHasHook(given, size, pitch, Math.round(pitch * 0.82), ink) ? pair[1] + ' J' + given.text.slice(1) : null
}

// The page may already show J while the dictionary prefers I. Check
// the unchanged family and suffix before trusting a hook on the scan.
export function printedPageInitial(words: OcrWord[], field: FrameName['bounds'], size: PngDimensions, page: string, line: NameReading, candidate: string, ink: (bounds: FrameName['bounds']) => Uint32Array) {
  const pair = /^(\p{Lu}\p{Ll}{2,}) J(\p{Ll}{2,})$/u.exec(page)
  if (!pair || page === candidate || !line.text || line.confidence < 70 || cleanHtrNameReading(line.rawText) !== line.text)
    return null
  const family = pair[1]!
  const suffix = pair[2]!
  const normalized = family + ' I' + suffix
  if (literalGivenNames(family, normalized) !== 'I' + suffix)
    return null
  const close = line.text.replace(typedLabel, '').replace(/_+ /g, ' ')
  // A damaged heading can contaminate the entire roll suggestion.
  // In that case the wide line must give the complete normalized pair.
  if (candidate === normalized) {
    const first = close.slice(family.length + 1)
    if (!close.startsWith(family + ' ') || !/^[IJ\p{Ll}]/u.test(first) || first.slice(1) !== suffix)
      return null
  }
  else if (line.confidence < 85 || !typedLabel.test(candidate) || !typedLabel.test(line.text) || close !== normalized) {
    return null
  }

  const row = typedNameRow(words, field, size)
  if (!row || row.text !== page || !typedGivenBounds(words, row, size))
    return null
  const given = words.find(w => w.text === 'J' + suffix && w.left >= row.bounds.x && w.left + w.width <= row.bounds.x + row.bounds.w
    && w.top >= row.bounds.y && w.top + w.height <= row.bounds.y + row.bounds.h)
  if (!given)
    return null
  // Measure pitch on this word. Film magnification varies between
  // frames and the shared OCR box includes space below the baseline.
  const pitch = Math.round(given.width / given.text.length)
  if (pitch < 12 || pitch < size.width * 0.007 || pitch > size.width * 0.012)
    return null
  return initialHasHook(given, size, pitch, Math.round(given.height * 0.4), ink) ? page : null
}

function initialHasHook(given: OcrWord, size: PngDimensions, pitch: number, split: number, ink: (bounds: FrameName['bounds']) => Uint32Array) {
  const pad = Math.round(pitch * 0.7)
  const box = { x: given.left - pad, y: given.top, w: pad * 3, h: split }
  if (given.height < pitch * 1.5 || given.top < 0 || given.top + given.height > size.height || box.x < 0 || box.x + box.w > size.width)
    return false
  return hasPrintedHook(pitch, ink(box), ink({ ...box, y: box.y + split, h: given.height - split }))
}

// A stamp above a typed line can be segmented as extra words. Require
// a broad mark above the gap and an empty baseline directly beneath it.
export function stampedNamePair(words: OcrWord[], field: FrameName['bounds'], size: PngDimensions, ink: (bounds: FrameName['bounds']) => Uint32Array) {
  if (field.h < 10 || field.y + field.h > size.height || field.x > size.width * 0.30 || field.w > size.width * 0.36)
    return null
  const row = words.filter(w => w.left >= field.x - size.width * 0.02 && w.left < field.x + field.w
    && w.top >= field.y && w.top < field.y + field.h * 0.60).sort((a, b) => a.left - b.left)
  const heading = row[0]
  const last = row.at(-1)
  const family = heading?.text.match(/^Name[:.]+(\p{Lu}\p{Ll}{3,})$/u)?.[1]
  if (!heading || !last || !family || heading.conf < 85 || last.conf < 85 || !/^\p{Lu}\p{Ll}{3,}$/u.test(last.text)
    || heading.top !== last.top || heading.height !== last.height || last.left + last.width > field.x + field.w
    || heading.top - field.y < field.h * 0.3 || row.length < 3)
    return null
  const left = heading.left + heading.width
  const gap = last.left - left
  if (gap < size.width * 0.038 || gap > size.width * 0.10
    || row.slice(1, -1).some(w => w.left < left || w.left + w.width > last.left || w.conf > 65
      || /^(\p{Lu}[\p{L}.]*|[ivx]+)$/u.test(w.text)))
    return null
  const pad = Math.round(size.width * 0.005)
  const region = { x: left + pad, w: gap - pad * 2 }
  if (region.w <= 0)
    return null
  const upper = ink({ ...region, y: field.y, h: heading.top - field.y })
  if (upper.filter(v => v > 0).length < region.w * 0.4
    || ink({ ...region, y: field.y + Math.round(field.h * 0.76), h: Math.round(field.h * 0.11) }).some(v => v > 0))
    return null
  const x = field.x + Math.round(size.width * 0.045)
  const y = heading.top - pad
  const h = field.y + field.h - y + pad
  const start = last.left - Math.round(size.width * 0.014)
  if (left - x < size.width * 0.045 || y < 0 || y + h > size.height)
    return null
  return { family, given: last.text, surname: { x, y, w: left + pad - x, h },
    first: { x: start, y, w: Math.min(field.x + field.w, last.left + last.width + pad * 2) - start, h } }
}

// A scratch above the type can look like an umlaut and break the
// surname in the close-up. Re-read the exact height of both word boxes
// without the damaged area. Neither pass gets the suggested spelling.
export function damagedPrintPair(words: OcrWord[], field: FrameName['bounds'], size: PngDimensions, whole: string | null, line: string, candidate: string) {
  const page = whole?.match(/^([ÄÖÜ]\p{Ll}{5,}) (\p{Lu}\p{Ll}{4,})$/u)
  if (!page || typedNameRow(words, field, size)?.text !== whole)
    return null
  const family = page[1]!.normalize('NFD').replace('\u0308', '').normalize('NFC')
  const [fragment, given, extra] = candidate.split(' ')
  if (!fragment || !given || extra || line !== fragment + ' ' + page[2]
    || fragment.length < 4 || fragment.length + 2 > family.length
    || fragment[0] !== family[0] || !family.endsWith(fragment.slice(1))
    || !editDistance1(given, page[2]!) || literalGivenNames(fragment, line) || literalGivenNames(fragment, candidate) !== given)
    return null
  const row = words.filter(w => w.top >= field.y && w.top < field.y + field.h * 0.60
    && w.left >= field.x - size.width * 0.02 && w.left < field.x + field.w).sort((a, b) => a.left - b.left)
  const [label, a, b] = row
  const pad = Math.round(size.width * 0.01)
  if (row.length !== 3 || !label || !a || !b || !/^Name[.:-]?$/.test(label.text)
    || a.text !== page[1] || b.text !== page[2] || row.some(w => w.top !== a.top || w.height !== a.height || w.conf < 85)
    || label.left + label.width > a.left - pad || a.left + a.width + pad * 2 > b.left || b.left + b.width + pad > field.x + field.w)
    return null
  const box = (w: OcrWord) => ({ x: w.left - pad, y: w.top, w: w.width + pad * 2, h: w.height })
  return { family, given, surname: box(a), first: box(b) }
}

export function confirmedPrintWords(pair: { family: string, given: string }, surname: NameReading, first: NameReading) {
  if (!first.text || surname.text !== pair.family || surname.confidence < 95 || first.confidence < 95
    || surname.rawText.trim() !== surname.text || first.rawText.trim() !== first.text
    || (first.text !== pair.given && (!editDistance1(first.text, pair.given) || HISTORICAL_GERMAN_GIVEN_NAMES.includes(pair.given))))
    return null
  const text = pair.family + ' ' + first.text
  return literalGivenNames(pair.family, text) === first.text ? text : null
}

// Raised type can overlap the dotted rule at the beginning of the
// close-up. Verify the complete pair above the printed Name heading.
export function raisedPrintPair(words: OcrWord[], field: FrameName['bounds'], size: PngDimensions, whole: string | null, line: NameReading): string | null {
  if (!whole || !line.text || line.confidence < 85 || field.x > size.width * 0.30 || field.w > size.width * 0.36
    || !/^\p{Lu}\p{Ll}{3,} \p{Lu}[\p{Ll}1]{3,}$/u.test(line.text))
    return null
  const label = words.find(w => /^Name[.:r-]?$/.test(w.text) && w.conf >= 80
    && Math.abs(w.left - field.x) < size.width * 0.02 && w.top > field.y && w.top + w.height <= field.y + field.h)
  if (!label)
    return null
  const row = words.filter(w => w.left >= label.left + label.width && w.left < field.x + field.w
    && w.top >= field.y && w.top < label.top).sort((a, b) => a.left - b.left)
  const [family, given] = row
  if (row.length !== 2 || !family || !given || family.top !== given.top || family.height !== given.height
    || family.top + family.height < label.top || family.left > field.x + size.width * 0.12
    || given.left < family.left + family.width + size.width * 0.01 || given.left + given.width > field.x + field.w
    || family.conf < 95 || given.conf < 85 || !line.text.startsWith(family.text + ' '))
    return null
  const pair = family.text + ' ' + given.text
  if (whole === pair && pair === line.text && given.conf >= 95
    && line.rawText.trim().replace(/^[„‚]/, '').replace(/\s+/g, ' ') === pair)
    return literalGivenNames(family.text, pair) === given.text ? pair : null

  // Repeated vertical strokes can look like ones. Only substitute
  // digits, preserving every surviving letter at both resolutions.
  const focused = line.text.slice(family.text.length + 1)
  if (line.confidence < 95 || cleanHtrNameReading(line.rawText) !== line.text
    || whole.replace(/^N\.{2,} /, '') !== pair || !/11[il]$/.test(given.text) || !/111$/.test(focused))
    return null
  const matches = (name: string, text: string) => name.length === text.length
    && [...name].every((c, i) => c === text[i] || (text[i] === '1' && (c === 'l' || c === 'i')))
  const names = HISTORICAL_GERMAN_GIVEN_NAMES.filter(n => matches(n, given.text) && matches(n, focused))
  return names.length === 1 ? family.text + ' ' + names[0] : null
}

// A roll dictionary can replace an uncommon given name even when
// the type agrees at both scales. Require a complete aligned Name
// row and the literal close-up before retaining an unlisted spelling.
export function alignedPrintPair(words: OcrWord[], field: FrameName['bounds'], size: PngDimensions, line: NameReading, ink: (word: OcrWord) => number): string | null {
  if (!line.text || line.confidence < 95 || field.x > size.width * 0.30 || field.w > size.width * 0.40
    || !/^\p{Lu}\p{Ll}{3,} \p{Lu}\p{Ll}{2,}$/u.test(line.text)
    || line.rawText.trim().replace(/^[-:]\s+/, '').replace(/\s+/g, ' ') !== line.text)
    return null
  const heading = words.find(w => /^Name[.:-]?$/.test(w.text) && w.conf >= 80
    && Math.abs(w.left - field.x) < size.width * 0.02 && w.top >= field.y
    && w.top + w.height <= field.y + field.h + size.height * 0.003)
  if (!heading)
    return null
  const row = words.filter(w => w !== heading && w.top === heading.top && w.height === heading.height
    && w.left >= heading.left && w.left < field.x + field.w).sort((a, b) => a.left - b.left)
  // A faint rule can register as a digit or a count between the
  // names. Preserve initials, titles, numerals and other annotations.
  const noise = row.find(w => (w.conf < 50 && /^\d$/.test(w.text))
    || (w.conf <= 80 && /^\dx\.$/.test(w.text) && w === row[1]))
  const pair = row.filter(w => w !== noise)
  const [first, last] = pair
  if (row.length > 3 || pair.length !== 2 || !first || !last || first.conf < 90 || last.conf < 90
    || first.left < heading.left + heading.width || first.left > field.x + size.width * 0.13
    || last.left < first.left + first.width + size.width * 0.01 || last.left + last.width > field.x + field.w
    || /^(?:Wohnung|Ortsgruppe|Geboren|Beruf|Stand|Verehlichte)/i.test(last.text))
    return null
  if (first.text.replace(/,$/, '') + ' ' + last.text !== line.text)
    return null
  if (!noise)
    return first.text.endsWith(',') && literalGivenNames(first.text.slice(0, -1), line.text) ? line.text : null
  // Check the pixels above the dotted rule. An empty box is only
  // meaningful if both neighbors have visible strokes at this cutoff.
  return ink(noise) === 0 && ink(first) > 0 && ink(last) > 0 ? line.text : null
}

// A more frequent spelling can add or replace a letter even though
// both scans kept the same ending. Require a unique historical variant
// and keep the proposed surname unchanged.
export function supportedGivenEnding(words: OcrWord[], field: FrameName['bounds'], size: PngDimensions, line: string, candidate: string): string | null {
  const [family, given, extra] = candidate.split(' ')
  const [first, reading, other] = line.split(' ')
  if (!family || family.length < 4 || !given || extra || !first || !reading || other
    || !HISTORICAL_GERMAN_GIVEN_NAMES.includes(given) || literalGivenNames(first, line)
    || !/^\p{L}{5,}$/u.test(reading) || field.x > size.width * 0.30 || field.w > size.width * 0.4)
    return null
  const pair = words.filter(w => w.left >= field.x + size.width * 0.035 && w.left + w.width <= field.x + field.w
    && w.top >= field.y && w.top < field.y + field.h * 0.6 && /\p{L}/u.test(w.text)).sort((a, b) => a.left - b.left)
  const [surname, name] = pair
  if (!surname || !name || pair.length !== 2 || surname.top !== name.top || surname.height !== name.height
    || surname.left + surname.width >= name.left || name.conf < 80 || !/^\p{L}{6,}$/u.test(name.text)
    || literalGivenNames(family, family + ' ' + name.text) || ![first, surname.text].every(s => s.startsWith(family.slice(0, 2))))
    return null
  // At most two initial letters may be unclear. With two, also
  // require a fully legible surname at both resolutions.
  let length = Math.min(name.text.length - 1, reading.length)
  while (length >= 5 && name.text.slice(-length) !== reading.slice(-length))
    length--
  if (length < 5 || given.endsWith(name.text.slice(-length)) || reading.length > length + 2 || name.text.length > length + 2
    || (name.text.length > length + 1 && (family !== first || family !== surname.text)))
    return null
  const variants = HISTORICAL_GERMAN_GIVEN_NAMES.filter(g => g.length === name.text.length
    && g.endsWith(name.text.slice(-length)) && editDistance1(given, g))
  return variants.length === 1 ? family + ' ' + variants[0] : null
}

// A dot on the rule can attach to the given name. Keep its literal
// spelling when both scales agree and the decoder retained the surname.
function sharedGivenName(whole: string, line: string, candidate: string): string | null {
  const [family, given, extra] = whole.split(' ')
  const [focused, first, more] = line.split(' ')
  const [surname, proposed, other] = candidate.split(' ')
  // An underline can surface as a dot or an underscore. When both
  // scans agree on every letter, keep the ending lost by the lexicon.
  if (!extra && !more && !other && surname && /^\p{Lu}\p{Ll}{3,}$/u.test(surname)
    && family === surname + '.' && focused === surname + '_' && given && given === first
    && /^\p{Lu}\p{Ll}{5,}$/u.test(given) && proposed && given.startsWith(proposed)
    && given.length > proposed.length && given.length <= proposed.length + 2
    && literalGivenNames(surname, candidate) === proposed)
    return surname + ' ' + given
  // Digits can obscure the page surname. Preserve a given name seen
  // twice if the decoder changes only the case of the focused surname.
  if (family && /\d/.test(family) && surname && !extra && !more && !other
    && given && given === first && proposed && proposed !== given
    && /^\p{Lu}\p{Ll}{3,}$/u.test(surname) && focused !== surname && focused?.toLowerCase() === surname.toLowerCase()
    && literalGivenNames(surname, surname + ' ' + given) === given)
    return surname + ' ' + given
  if (!family || !given || !focused || !first || !proposed || extra || more || other
    || family !== surname || proposed === given || first.replace(/\.$/, '') !== given
    || !/^\p{Lu}\p{Ll}{3,}$/u.test(family) || literalGivenNames(family, whole) !== given)
    return null
  const clipped = family.length >= 6 && quotedInitial(focused, family)
  return clipped || focused === family || focused === family.slice(1) ? whole : null
}

// When the two scales lose different parts of the name, use the roll
// suggestion only for the part that still agrees with the printed text.
function corroboratedParts(whole: string, line: string, candidate: string): string | null {
  const [family, given, second, extra] = whole.split(' ')
  const [focused, first, last, more] = line.split(' ')
  const [surname, proposed, other, fourth] = candidate.split(' ')
  if (!family || !given || !focused || !first || !surname || !proposed || extra || more || fourth)
    return null
  if (!second && !last && !other && family.endsWith(',') && focused.endsWith(',')
    && /^\p{Lu}\p{Ll}{4,}$/u.test(surname) && given === proposed && literalGivenNames(surname, candidate) === given) {
    // Digits can cover a letter in one or both scans. Allow a single
    // one on the close-up only when the entire given name survived.
    const matches = (token: string, limit: number) => token.length === surname.length + 1
      && [...surname].every((c, i) => c.toLowerCase() === token[i]!.toLowerCase() || /\d/.test(token[i]!))
      && (token.match(/\d/g)?.length ?? 0) <= limit
    if (matches(family, 2) && matches(focused, first === given ? 1 : 0)
      && (first === given || (given.length >= 6 && substitutions(first, given) === 1
        && !literalGivenNames(surname, surname + ' ' + first))))
      return surname + ', ' + given
  }
  if (!second && !last && !other && family === surname && /^\p{Lu}\p{Ll}{3,}$/u.test(surname)
    && /^\p{Lu}\p{Ll}{3,}$/u.test(focused) && literalGivenNames(surname, candidate) === proposed
    && /^\d\p{Ll}{5,}$/u.test(first) && focused[0] === family[0] && substitutions(family, focused) <= 1) {
    const printed = given.replace(/,$/, '')
    const name = family + ' ' + printed
    if (first.slice(1) === printed.slice(1) && literalGivenNames(family, name) === printed)
      return name
  }
  // The roll decoder can shorten a second name to a common variant.
  // Both readings must retain its ending. Check the first given name
  // and both surname stems before keeping the decoder's family name.
  if (second && second === last && other && second.length >= 6 && second.slice(0, -1) === other
    && given === proposed && given.length >= 5 && substitutions(first, given) === 1 && !literalGivenNames(focused, line)
    && /^\p{Lu}\p{Ll}{5,}$/u.test(surname) && family[0] === surname[0] && focused[0] === surname[0]
    && [family, focused].every(word => substitutions(word.replace(/n$/, 'm'), surname.replace(/n$/, 'm')) <= 2)
    && literalGivenNames(surname, candidate) === given + ' ' + other
    && literalGivenNames(family, whole) === given + ' ' + second)
    return surname + ' ' + given + ' ' + second
  // A clipped family initial must be the only missing letter. Require the
  // complete pair of given names on the page and in the roll suggestion.
  if (second && last && given === proposed && second === other && first === given
    && /^\p{Lu}\p{Ll}{5,}$/u.test(focused) && family === focused.slice(1)
    && /^\p{Lu}\p{Ll}{5,}$/u.test(surname) && surname[0] === focused[0] && substitutions(surname, focused) === 1
    && /^\p{Lu}\p{Ll}{3,}$/u.test(last) && substitutions(second, last) === 1
    && literalGivenNames(surname, candidate) === given + ' ' + second && !literalGivenNames(focused, line))
    return focused + ' ' + given + ' ' + second
  return null
}

function otherPages(entries: readonly RollPageSurnameEntry[], page: number) {
  return entries.filter(e => e.page !== page && Math.abs(e.page - page) <= 60)
}

function nearbySurname(entries: readonly RollPageSurnameEntry[], page: number, target: string, minimum: number, fraction = 0.75) {
  const nearby = new Map<number, string | null>()
  for (const entry of entries) {
    const seen = nearby.get(entry.page)
    nearby.set(entry.page, seen === undefined || seen === entry.surname ? entry.surname : null)
  }
  // Mixed pages cannot establish which surname goes with either position.
  const votes = [...nearby].filter(([, word]) => word !== null)
  const support = votes.filter(([, word]) => word?.toLowerCase() === target)
  if (support.length < minimum || support.length < votes.length * fraction
    || !support.some(([p]) => p < page) || !support.some(([p]) => p > page))
    return null
  return support[0]![1]
}

/** Preserve a typed space inside a surname when the two unaltered
 * fragments together match a family on both sides of this page. */
export function hasSplitFrameSurname(line: NameReading, page: number, entries: readonly RollPageSurnameEntry[]): boolean {
  if (!line.text || line.confidence < 90 || line.rawText.trim().replace(/\s+/g, ' ') !== line.text)
    return false
  const parts = line.text.match(/^(\p{Lu}\p{Ll}{3,}) (\p{Ll}{4,}) (\p{Lu}\p{Ll}{2,})$/u)
  if (!parts)
    return false
  const family = parts[1]! + parts[2]!
  const given = parts[3]!
  return literalGivenNames(family, family + ' ' + given) === given
    && nearbySurname(otherPages(entries, page), page, family.toLowerCase(), 6) === family
}

/** A roll can identify a damaged surname without providing evidence
 * for a different given name on the handwritten line. */
export function supportedHandwritingName(line: NameReading, candidate: string | null, page: number, entries: readonly RollPageSurnameEntry[]): string | null {
  if (!line.text || !candidate || line.confidence < 95 || line.rawText !== line.text)
    return null
  const [family, given, extra] = line.text.split(' ')
  const [proposed, first, more] = candidate.split(' ')
  if (!family || !given || extra || !proposed || !first || more || first === given || given.length < 4
    || literalGivenNames(family, line.text) !== given || !editDistance1(family, proposed))
    return null
  const close = otherPages(entries, page)
  if (close.some(e => e.surname === family))
    return null
  const surname = nearbySurname(close, page, proposed.toLowerCase(), 6)
  return surname === proposed ? surname + ' ' + given : null
}

/** Cleaning a handwritten row can obscure the initial. Check short
 * names when the dictionary kept both ends but changed the middle. */
export function unfilteredGivenCheck(line: NameReading, candidate: string, page: number, entries: readonly RollPageSurnameEntry[]) {
  if (!line.text || line.text !== line.rawText || line.confidence < 85)
    return null
  const pair = /^(\p{Lu}\p{Ll}{5,}) (\p{Lu}\p{Ll}{3})$/u
  const before = line.text.match(pair)
  const after = candidate.match(pair)
  if (!before || !after)
    return null
  const family = after[1]!
  const given = before[2]!
  if (family === before[1] || family[0] !== before[1]![0] || levenshtein(before[1]!, family) > 3
    || isFilingVariant(before[1]!, family) || literalGivenNames(before[1]!, line.text)
    || literalGivenNames(family, candidate) !== after[2] || given[0] !== after[2]![0]
    || given[3] !== after[2]![3] || substitutions(given, after[2]!) !== 2)
    return null
  const close = otherPages(entries, page)
  if (close.some(e => e.surname === before[1]) || nearbySurname(close, page, family.toLowerCase(), 6) !== family)
    return null
  return { family, given, terms: [...new Set(close.map(e => e.surname))] }
}

export function confirmsUnfilteredGiven(check: NonNullable<ReturnType<typeof unfilteredGivenCheck>>, low: NameReading, high: NameReading): boolean {
  if (low.dpi !== 300 || high.dpi !== 600 || low.confidence < 85 || high.confidence < 75
    || !low.text || low.rawText !== low.text || !high.text)
    return false
  const [family, given] = low.text.split(' ')
  if (!family || !given || given[0] === check.given[0] || given.slice(1) !== check.given.slice(1)
    || literalGivenNames(family, low.text) !== given || high.text !== check.family + ' ' + given)
    return false
  // Both raw readings must have the same ending before substitution.
  return [low.rawText, high.rawText].every((text) => {
    const [word, first, extra] = text.split(' ')
    return word && !extra && first === given && /^\p{Lu}\p{Ll}+$/u.test(word)
      && word[0] === check.family[0] && !isFilingVariant(check.family, word) && levenshtein(word, check.family) <= 3
  })
}

async function compareUnfilteredGiven(pdf: string, page: number, dpi: number, row: HandwritingReading, model: OcrModel, entries: readonly RollPageSurnameEntry[]) {
  if (!row.line || !row.contextText || row.surnameCheck)
    return
  const check = unfilteredGivenCheck(row.line, row.contextText, page, entries)
  if (!check)
    return
  const settings = { mode: 'line', preprocess: 'none', cleanFormName: true, threads: 1, beamWidth: 10, tta: true } as const
  async function read(resolution: number, lexicon?: ReturnType<typeof buildFamilyLexicon>) {
    const bytes = await renderFieldBytes(pdf, page, row.bounds, dpi, resolution)
    if (!bytes)
      throw new Error('Failed to render handwriting on page ' + page)
    const result = recognizeBytesWithModels([model], bytes, { ...settings, lexicon, lexiconWeight: 0.65 })
    const text = result.rejectedSliver ? null : cleanHtrNameReading(result.text) || null
    return { text, rawText: result.rawText, confidence: result.confidence, dpi: resolution, pngSha256: Bun.SHA256.hash(bytes, 'hex') }
  }
  const low = await read(300)
  using lexicon = buildFamilyLexicon(check.terms, { includeGermanGivenNames: true, commonGivenNamesOnly: true })
  const high = await read(600, lexicon)
  const selected = confirmsUnfilteredGiven(check, low, high)
  row.unfilteredCheck = { initialContextText: row.contextText, low, high, selected }
  if (selected)
    row.contextText = high.text
}

// Letter-spaced type can split a surname into a short family and an
// invented given name. Only retry when the raw line has one internal
// capital and is a single deletion away from the local spelling.
function splitHandwritingSurname(text: string, candidate: string, page: number, entries: readonly RollPageSurnameEntry[]) {
  const raw = text.match(/^(\p{Lu}\p{Ll}{3,}\p{Lu}\p{Ll}+) (\p{Lu}\p{Ll}{3,})$/u)
  const split = candidate.match(/^(\p{Lu}\p{Ll}{3,}) (\p{Lu}\p{Ll}{2,}) (\p{Lu}\p{Ll}{3,})$/u)
  if (!raw || !split || !raw[1]!.startsWith(split[1]!) || !raw[1]!.endsWith(split[2]!.slice(-1))
    || !editDistance1(raw[2]!, split[3]!) || literalGivenNames(raw[1]!, text)
    || literalGivenNames(split[1]!, candidate) !== split[2] + ' ' + split[3])
    return null
  const close = otherPages(entries, page)
  const terms = [...new Set(close.map(e => e.surname))]
  const compact = raw[1]!.toLowerCase()
  if (terms.some(word => word.toLowerCase() === compact))
    return null
  for (const word of terms) {
    if (word.startsWith(split[1]!) && word.length === compact.length + 1
      && !isFilingVariant(word, compact) && editDistance1(word.toLowerCase(), compact)
      && nearbySurname(close, page, word.toLowerCase(), 6) === word)
      return { expected: word + ' ' + split[3], terms, expectedRaw: text }
  }
  return null
}

/** A local dictionary is only worth another decoding pass when the
 * first two readings agree on an unattested spelling close to a strong
 * local surname. Keep alternative spellings in the dictionary. */
export function handwritingSurnameCheck(line: NameReading, candidate: string | null, page: number, entries: readonly RollPageSurnameEntry[]): { expected: string, terms: string[], expectedRaw?: string } | null {
  if (!line.text || !candidate || line.confidence < 85 || cleanHtrNameReading(line.rawText) !== line.text)
    return null
  const [family, given, extra] = candidate.split(' ')
  if (extra && line.confidence >= 95 && line.rawText === line.text)
    return splitHandwritingSurname(line.text, candidate, page, entries)
  const [first, reading, more] = line.text.split(' ')
  if (!family || !given || extra || !reading || more || first !== family || !/^\p{Lu}\p{Ll}{3,}$/u.test(family)
    || literalGivenNames(family, candidate) !== given || literalGivenNames(family, line.text))
    return null

  const close = otherPages(entries, page)
  const pages = new Map<string, Set<number>>()
  for (const entry of close) {
    if (entry.surname === family)
      return null
    const set = pages.get(entry.surname) ?? new Set<number>()
    set.add(entry.page)
    pages.set(entry.surname, set)
  }
  const terms = [...pages.keys()].filter(word => pages.get(word)!.size >= 2)
  for (const word of terms) {
    if (word.length < 4 || word[0] !== family[0] || pages.get(word)!.size < 6 || isFilingVariant(word, family)
      || levenshtein(family, word) > 2)
      continue
    // A repeated handwritten stroke can be misread twice (kk as hh).
    // A common spelling with two different letters cannot resolve that.
    if (word.length === family.length && [...family].some((letter, i) =>
      i > 0 && letter === family[i - 1] && word[i] !== word[i - 1]))
      continue
    const expected = word + ' ' + given
    if (nearbySurname(close, page, word.toLowerCase(), 6) === word)
      return { expected, terms }

    // At a filing boundary the wider window also includes the next
    // family. Require an uninterrupted run across this card, with at
    // least two distinct pages on each side and just one extra letter.
    if (line.confidence < 90 || word.length < 6 || family.length !== word.length + 1
      || !editDistance1(family, word) || substitutions(reading, given) !== 1)
      continue
    const support = [...pages.get(word)!]
    const firstPage = Math.min(...support)
    const lastPage = Math.max(...support)
    if (support.filter(p => p < page).length >= 2 && support.filter(p => p > page).length >= 2
      && !close.some(e => e.surname !== word && e.page >= firstPage && e.page <= lastPage))
      return { expected, terms, expectedRaw: word + ' ' + reading }
  }
  return null
}

/** Reassemble letter-spaced surnames only when distinct nearby pages
 * on both sides corroborate the letters. Never use the other card as a vote. */
export function supportedRollName(whole: string | null, line: string | null, candidate: string | null, page: number, entries: readonly RollPageSurnameEntry[]): string | null {
  if (!line || !candidate)
    return null
  if (whole) {
    const restored = sharedGivenName(whole, line, candidate) ?? corroboratedParts(whole, line, candidate)
    if (restored)
      return restored
  }
  const pieces = line.split(/\s+/)
  const last = pieces.pop()
  if (!last || !pieces.length || !/^(?:\p{L}{3,}|\p{L}{3,}[@#?]\p{L}+)$/u.test(last))
    return null
  // Dotted rules can fill every gap in a letter-spaced surname.
  // Require the entire sequence, preserving isolated initials.
  if (pieces.length === 1 && /^\p{Lu}(?:\.{1,3}\p{Ll}){3,}$/u.test(pieces[0]!))
    pieces.splice(0, 1, ...pieces[0]!.split(/\.+/))
  const spaced = pieces.length > 1 && pieces.every(part => /^\p{L}{1,3}$/u.test(part) || /^\p{L}-$/u.test(part))
  let target = pieces.join('').replaceAll('-', '').toLowerCase()
  // Ignore a rule mark between two words or after the final word.
  // Keep hyphens within names and the original page reading intact.
  const words = whole?.replace(/ \.$/, '').replace(/^(\p{L}+) [.-] (?=\p{L}+$)/u, '$1 ')
  const [family, given, extra] = words?.split(/\s+/) ?? []
  const [proposedFamily, proposedGiven, more, fourth] = candidate.split(/\s+/)
  // The dictionary can repair a long surname and replace the intact
  // given name in the same pass. Keep the latter only when both scales
  // agree and other pages independently establish the repaired spelling.
  const focused = pieces[0]
  if (pieces.length === 1 && focused && family && given === last && !extra && !more
    && proposedFamily && proposedGiven && proposedGiven !== given && given.length >= 4
    && /^\p{Lu}\p{Ll}{7,}$/u.test(proposedFamily) && /^\p{L}+$/u.test(focused)
    && family[0] === proposedFamily[0] && family !== proposedFamily && focused !== proposedFamily
    && substitutions(family, proposedFamily) <= 2 && substitutions(focused, proposedFamily) <= 3
    && literalGivenNames(proposedFamily, proposedFamily + ' ' + given) === given) {
    const close = otherPages(entries, page)
    if (!close.some(e => e.surname === family || e.surname.toLowerCase() === focused.toLowerCase())
      && nearbySurname(close, page, proposedFamily.toLowerCase(), 6) === proposedFamily)
      return proposedFamily + ' ' + given
  }
  // Keep the proposed surname. Restore just the initial capital when
  // both line readings retained every letter of the printed given name.
  if (pieces.length === 1 && family && given && proposedFamily && !extra && !more && proposedGiven === last
    && /^\p{Lu}\p{Ll}+$/u.test(proposedFamily) && /^\p{Ll}+$/u.test(last)
    && given === last[0]!.toUpperCase() + last.slice(1) && literalGivenNames(proposedFamily, proposedFamily + ' ' + given) === given)
    return proposedFamily + ' ' + given
  // Both scales can agree on a surname the roll tries to shorten
  // or replace. Require every letter of the proposed given name on
  // at least one scale, with no competing reading of a known name.
  if (words && family && given && pieces.length === 1 && family === pieces[0] && !extra && !more
    && proposedFamily && proposedGiven && /^\p{Lu}\p{Ll}{3,}$/u.test(family)) {
    const recase = family === proposedFamily && /^\p{Ll}{6,}$/u.test(proposedGiven)
      && given[0] === proposedGiven[0]!.toUpperCase()
    const name = recase ? given.charAt(0) + proposedGiven.slice(1) : proposedGiven
    if ((recase || (family !== proposedFamily && editDistance1(family, proposedFamily)))
      && /^\p{Lu}\p{Ll}{5,}$/u.test(name) && literalGivenNames(family, family + ' ' + name) === name) {
      const stray = last === name && /^\p{Ll}\p{Lu}/u.test(given) && given.slice(1) === last
      const complementary = substitutions(given, name) === 1 && substitutions(last, name) === 1
        && substitutions(given, last) === 2 && !literalGivenNames(family, line) && !literalGivenNames(family, words)
      if (stray || complementary)
        return family + ' ' + name
    }
  }
  // When both scales damaged the same surname, first verify that the
  // proposed spelling is close to each and supported on independent pages.
  const recheck = pieces.length === 1 && family && given && proposedFamily && proposedGiven && !extra && !more
    && given !== last && proposedGiven !== given && /^\p{Lu}\p{Ll}{5,}$/u.test(proposedFamily)
    && family[0] === proposedFamily[0] && pieces[0]![0] === family[0]
    && substitutions(family, proposedFamily) <= 1 && substitutions(pieces[0]!, family) <= 1
    && substitutions(given, last) === 1
  const expanded = whole === line && pieces.length === 1 && proposedFamily && proposedGiven
    && more === last && !fourth && expandedEnding(pieces[0]!, proposedFamily, proposedGiven)
    && literalGivenNames(proposedFamily, proposedFamily + ' ' + last) === last
  // A faint letter can become a gap in the line and an unrecognized
  // stroke on the page. Both intact stems must match exactly. Even a
  // minority spelling on a mixed page makes that letter ambiguous.
  const stems = family?.match(/^(\p{Lu}\p{Ll}{2,})[ı\d\uFFFD](\p{Ll}{3,})$/u)
  const gap = family && whole && stems && pieces.length === 2 && !extra && given === last
    && pieces[0] === stems[1] && pieces[1] === stems[2] && literalGivenNames(family, whole) === last
  const doubled = pieces.length === 1 && family === pieces[0] + '.' && /^\p{Lu}\p{Ll}{4,}nm\.$/u.test(family)
    && !extra && given === last && literalGivenNames(pieces[0]!, line) === last
  let splitFinal = false
  if (gap) {
    target = ''
  }
  else if (recheck || expanded) {
    target = proposedFamily.toLowerCase()
  }
  else if (doubled) {
    // The rule can split a final m into nm at both scales.
    splitFinal = true
    target = target.slice(0, -2) + 'm'
  }
  else if (!spaced) {
    // A stray rule dot, clipped ending or digits are useful only
    // when the full frame has an intact name with the same given name.
    if (pieces.length !== 1 || !family || extra || given !== last || !/^\p{Lu}\p{Ll}{3,}$/u.test(family))
      return null
    const clipped = /^\p{Ll}{1,2}$/u.test(pieces[0]!) && family.endsWith(target)
    const numeric = /\d/.test(target) && /\p{L}/u.test(target) && family.length === target.length
      && [...target].every((c, i) => /\d/.test(c) || c === family[i]!.toLowerCase())
    const dotted = pieces[0] === family + '.'
    splitFinal = family.endsWith('m') && pieces[0]!.replace(/nm?$/, 'm') === family && pieces[0] !== family
    if (!clipped && !numeric && !dotted && !splitFinal)
      return null
    target = family.toLowerCase()
  }
  const close = otherPages(entries, page)
  for (const entry of close) {
    if (gap && entry.surname.length === family.length && entry.surname.startsWith(stems[1]!) && entry.surname.endsWith(stems[2]!)) {
      if (target && entry.surname.toLowerCase() !== target)
        return null
      target = entry.surname.toLowerCase()
    }
    // A final n may be genuine. Even a mixed page that shows this
    // spelling prevents treating it as a broken final m.
    if ((splitFinal && entry.surname === pieces[0]) || (doubled && entry.surname === pieces[0]!.slice(0, -1)))
      return null
    if (recheck && entry.surname !== proposedFamily && (entry.surname === family || entry.surname === pieces[0]))
      return null
  }
  const surname = nearbySurname(close, page, target, gap || splitFinal || recheck || expanded ? 6 : 4)
  if (!surname)
    return null
  if (gap || doubled || expanded)
    return surname + ' ' + last
  if (recheck)
    return supportedFrameName(surname + ' ' + given, surname + ' ' + last)
  const corrected = candidate.split(/\s+/).at(-1)!
  const name = literalGivenNames(surname, surname + ' ' + last) ?? corrected
  if (literalGivenNames(surname, surname + ' ' + name) !== name || name.length !== last.length
    || substitutions(name.toLowerCase(), last.toLowerCase()) > 1)
    return null
  // The decoder can expand the first fragment to the complete surname
  // and leave the second fragment in place. Remove only that exact echo
  // when both readings agree on the given name.
  if (pieces.length === 2 && given === last && last === name && !extra
    && candidate === [surname, pieces[1], name].join(' '))
    return surname + ' ' + name
  if (family && words && literalGivenNames(family, words) && (given !== name || extra || (family !== surname && !/\d/.test(family))))
    return null
  return surname + ' ' + name
}

/** Preserve both independent readings, including disagreements and blanks. */
export async function readFrameNames(pdf: string, page: number, dpi: number, names: FrameName[], pageSurnames?: readonly RollPageSurnameEntry[], handwriting?: OcrModel, readDpi: 300 | 600 = 600) {
  const fields: ComparedName[] = []
  if (!names.length)
    return fields
  const model = handwriting ? 'handwriting' : 'deu'
  const models = handwriting ? [handwriting] : loadResidentModels('deu')
  if (!models.length)
    throw new Error('Focused name readings require the deu model')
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
        pngSha256: Bun.SHA256.hash(bytes, 'hex'),
        rawText: reading.rawText,
        confidence: reading.confidence,
        dpi: readDpi,
      },
    }
    // Resolve one card at a time. The other name on this frame is not
    // independent evidence, even when both cards have the same family.
    // At the film boundary the missing part of a name may never
    // have been photographed. Retain raw evidence from both readers.
    if (field.line && !name.atFilmEdge && pageSurnames?.length) {
      const supported = supportedFrameName(name.text, field.line.text)
      if (supported || hasLiteralFrameName(name.text, field.line) || hasSplitFrameSurname(field.line, page, pageSurnames)) {
        field.contextText = supported ?? field.line.text
        fields.push(field)
        continue
      }
      const item = { path: pdf, pageNumber: page, id: name.position, field: 'name' }
      const first = { ...item, ...field.line, ok: true, text: field.line.text ?? '', model }
      const [candidate] = await readSingleRollWithContext([item], {
        pageSurnames,
        precomputedFirstPass: [first],
      }, async (batch, options) => batch.map((input) => {
        const result = recognizeBytesWithModels(models, bytes, { ...settings, lexicon: options?.lexicon })
        return {
          ...input,
          model,
          ok: !result.rejectedSliver,
          text: cleanHtrNameReading(result.text),
          rawText: result.rawText,
          confidence: result.confidence,
        }
      }))
      const suggestion = candidate?.ok && candidate.text ? candidate.text : null
      field.contextText = handwriting
        ? supportedHandwritingName(field.line, suggestion, page, pageSurnames) ?? suggestion
        : supportedFrameTitle(name.text, field.line.text, suggestion)
          ?? supportedRollName(name.text, field.line.text, suggestion, page, pageSurnames)
          ?? suggestion
      if (handwriting && field.contextText) {
        const check = handwritingSurnameCheck(field.line, field.contextText, page, pageSurnames)
        if (check) {
          // Reuse the same pixels. Give the decoder nearby families with
          // equal weights, never the expected pair or a forced surname.
          using lexicon = buildFamilyLexicon(check.terms, { includeGermanGivenNames: true, commonGivenNamesOnly: true })
          const retry = recognizeBytesWithModels(models, bytes, { ...settings, lexicon, beamWidth: 10, lexiconWeight: 0.65 })
          const text = retry.rejectedSliver ? null : cleanHtrNameReading(retry.text) || null
          const selected = text === check.expected && (check.expectedRaw
            ? retry.confidence >= 95 && retry.rawText === check.expectedRaw
            : retry.confidence >= 85)
          field.surnameCheck = {
            initialContextText: field.contextText,
            line: { text, pngSha256: field.line.pngSha256, rawText: retry.rawText, confidence: retry.confidence, dpi: readDpi },
            selected,
          }
          if (selected)
            field.contextText = text
        }
      }
    }
    fields.push(field)
  }
  return fields
}

// A horizontal rule sometimes decodes as runs of capital letters.
// Short lowercase fragments can also come from the printed labels.
function damagedField(text: string): boolean {
  if (/^\p{Ll}{2,5} \p{Ll}{2,4}$/u.test(text))
    return true
  const [first, second, , extra] = text.split(' ')
  const repeated = (word: string) => /^\p{Lu}{4,}$/u.test(word) && /(\p{Lu})\1/u.test(word)
    && new Set(word).size * 2 <= word.length
  return !!first && !extra && repeated(first) && (!second || repeated(second))
}

// Check a disputed initial by reading the given name in isolation.
// The result must match both the raw and cleaned word without a lexicon.
export function typedGivenCheck(whole: string, line: NameReading, candidate: string, page: number, entries: readonly RollPageSurnameEntry[]) {
  if (!line.text || line.confidence < 85 || cleanHtrNameReading(line.rawText) !== line.text)
    return null
  const [family, given, extra] = whole.split(' ')
  const [ink, first, rest] = line.text.split(' ')
  const [surname, proposed, more] = candidate.split(' ')
  if (!family || !given || extra || !ink || !first || rest || !surname || !proposed || more)
    return null
  // The page can lose a printed J while the dictionary supplies I.
  // Require the same family and closely matching lowercase letters.
  if (family === surname && family === ink && /^\p{Lu}\p{Ll}{4,}$/u.test(family)
    && /^\p{Ll}{5,}$/u.test(given) && /^J\p{Ll}+$/u.test(first) && /^I\p{Ll}+$/u.test(proposed)
    && substitutions(first.slice(1), given) <= 1 && substitutions(proposed.slice(1), given) <= 1
    && literalGivenNames(surname, candidate) === proposed) {
    const printed = 'J' + proposed.slice(1)
    return { given: printed, expected: surname + ' ' + printed }
  }
  if (line.confidence < 90 || !/^\p{Lu}\p{Ll}{4,}$/u.test(surname) || !/^\p{Lu}\p{Ll}{4,}$/u.test(given)
    || given === proposed || given === first || first.slice(1) !== given.slice(1) || !proposed.endsWith(given.slice(-4))
    || literalGivenNames(family, whole) !== given || literalGivenNames(ink, line.text)
    || literalGivenNames(surname, candidate) !== proposed)
    return null
  const close = otherPages(entries, page)
  if (family !== surname && close.some(e => e.surname === family))
    return null
  if (ink === surname) {
    if (family !== surname && !editDistance1(family, surname))
      return null
  }
  else if (surname.length < 8 || ink !== surname.slice(1) || !family.endsWith(surname.slice(-6))
    || close.some(e => e.surname !== surname && e.surname.endsWith(ink))
    || nearbySurname(close, page, surname.toLowerCase(), 6) !== surname) {
    return null
  }
  return { given, expected: surname + ' ' + given }
}

// A roll dictionary can shorten a rare surname or replace an unfamiliar
// given name. Seek a literal reading of the aligned typewritten row before
// accepting either spelling. The confirming pass never sees a lexicon.
export function typedLiteralCheck(whole: string, line: NameReading, candidate: string) {
  if (!line.text || line.confidence < 90 || cleanHtrNameReading(line.rawText) !== line.text)
    return null
  const label = /^[ıil]mes[.:] /u
  const printed = whole.match(/^(\p{Lu}\p{L}{5,}) (\p{Lu}\p{Ll}{4,})[.,]?$/u)
  const [ink, first, extra] = line.text.replace(label, '').split(' ')
  const [proposed, last, more] = candidate.replace(label, '').split(' ')
  if (!printed || !ink || !first || extra || !proposed || !last || more || first !== printed[2])
    return null
  const family = printed[1]!
  const expected = family[0] + family.slice(1).toLowerCase() + ' ' + first
  if (candidate === expected)
    return null
  // A split capital may affect the case on both passes. Require the
  // third reading to supply the complete mixed-case pair verbatim.
  // A repeated one-letter misread is common even across resolutions.
  // Only reconsider larger changes to a shared stem.
  if (first.length >= 6 && first !== last && first.startsWith(last.slice(0, 4)) && !editDistance1(first, last)
    && /^\p{Lu}\p{Ll}{4,}$/u.test(last) && ink.toLowerCase() === family.toLowerCase()
    && proposed.toLowerCase() === family.toLowerCase() && !literalGivenNames(family, family + ' ' + first))
    return { expected, minimum: 95, dpi: 300 as const }

  if (whole === expected && family.length >= 7 && family.slice(0, -1) === proposed && first === last
    && ink[0] === family[0] && ink.endsWith(family.slice(-1)) && substitutions(ink, family) === 1
    && literalGivenNames(family, whole) === first)
    return { expected, minimum: 95, dpi: 600 as const }
  return null
}

// A form label or the rule at either edge can leave punctuation outside
// the aligned pair. Require the full row and verify it again without a
// dictionary before replacing a shortened surname or a fused line.
export function typedPairCheck(whole: string, row: string, line: NameReading, candidate: string, tight?: NameReading) {
  if (!line.text || whole.replace(/^(?:\p{Ll}\.{2,}|[.]+) /u, '').replace(/ —$/, '') !== row
    || cleanHtrNameReading(line.rawText) !== line.text)
    return null
  // A faint J can disappear from the page and look like a lowercase
  // letter on the wide strip. Keep the suffix and surname fixed. The
  // aligned row must supply the entire pair at both 600 and 300 dpi.
  if (whole === row && tight?.dpi === 600 && candidate === line.text && line.confidence >= 90) {
    const lost = /^(\p{Lu}\p{Ll}{3,}) (\p{Ll}{3,})$/u.exec(row)
    if (lost) {
      const family = lost[1]!
      const suffix = lost[2]!
      const expected = family + ' J' + suffix
      const first = candidate.slice(family.length + 1)
      if (candidate.startsWith(family + ' ') && /^\p{Ll}/u.test(first) && first.slice(1) === suffix
        && literalGivenNames(family, family + ' I' + suffix) === 'I' + suffix
        && confirmsTypedSurname({ expected, minimum: 90 }, tight))
        return { expected, minimum: 85 }
    }
  }
  const [family, first, extra] = row.split(' ')
  if (!family || !first || extra || !/^\p{Lu}\p{Ll}{5,}$/u.test(family) || !/^\p{Lu}\p{L}{3,}$/u.test(first))
    return null
  const [original, given, more] = candidate.split(' ')
  // A close-up that lost a letter of the given name can also
  // misread an umlaut. Let a third scan decide between the vowels.
  if (original && !more && given === first && line.confidence >= 90
    && substitutions(family, original) === 1 && family.replace(/[äöü]/g, '*') === original.replace(/[äöü]/g, '*')
    && literalGivenNames(family, row) === first && line.text.startsWith(original + ' ')
    && substitutions(line.text, candidate) === 1 && !literalGivenNames(original, line.text))
    return { expected: row, minimum: 95 }
  if (line.confidence >= 85 && original && given && !more && /^\p{Lu}\p{Ll}{3,}$/u.test(original)
    && family.startsWith(original) && family.length >= original.length + 2
    && line.text === family + ' ' + given && first.toLowerCase() === given.toLowerCase()
    && literalGivenNames(family, line.text) === given)
    return { expected: line.text, minimum: 95 }

  const fused = line.text.match(/^me (\p{Lu}\p{Ll}+)$/u)?.[1]
  if (fused && candidate === line.text && line.confidence < 60 && family.length >= 8 && first.length >= 5
    && fused.length > family.length && fused.length <= family.length + first.length
    && fused[0] === family[0] && substitutions(fused.slice(0, 4), family.slice(0, 4)) <= 1
    && literalGivenNames(family, row) === first)
    return { expected: row, minimum: 95 }
  return null
}

// On faint type, adjacent upright strokes can look like digits or
// merge with the initial. Require the same family and intact ending
// before seeking the complete pair at a different resolution.
export function typedStrokeCheck(whole: string, line: NameReading, candidate: string) {
  if (!line.text || line.text !== candidate || line.confidence < 90 || cleanHtrNameReading(line.rawText) !== line.text)
    return null
  const match = /^(\p{Lu}\p{Ll}{3,}) ([01I])([1il])(\p{Ll}{2,})$/u.exec(candidate)
  if (!match)
    return null
  const family = match[1]!
  const initial = match[2]!
  const second = match[3]!
  const ending = match[4]!
  if (literalGivenNames(family, candidate) || !whole.startsWith(family + ' '))
    return null
  const printed = whole.slice(family.length + 1).replace(/\.$/, '')
  const upright = (text: string) => text.replace(/[Iil1]/g, '|')
  const strokes = upright(initial + second)
  if (!printed.endsWith(ending))
    return null
  const start = upright(printed.slice(0, -ending.length))
  if (start !== strokes && start !== 'T' + strokes && start !== strokes + '|' && !(initial + second === '11' && start === '|'))
    return null
  return { family, initial, second, ending }
}

export function confirmsTypedStrokes(check: NonNullable<ReturnType<typeof typedStrokeCheck>>, line: NameReading): boolean {
  if (!line.text || line.confidence < 90 || line.rawText.trim().replace(/\.(?: -)?$/, '') !== line.text)
    return false
  const { family, initial, second, ending } = check
  const given = literalGivenNames(family, line.text)
  if (!given || line.text !== family + ' ' + given || given.slice(2) !== ending)
    return false
  return (initial === '0' ? given[0] === 'O' : /^[IL]/.test(given))
    && (second === '1' ? /^[il]$/.test(given[1]!) : given[1] === second)
}

// A small gap in a typewritten surname can close at higher resolution.
// Only seek another reading if the roll decoder left the disputed
// surname untouched and the complete page supplies a plausible pair.
export function typedSurnameCheck(whole: string, focused: string, candidate: string, page: number, entries: readonly RollPageSurnameEntry[]) {
  const [family, given, extra] = whole.split(' ')
  const [ink, first, rest] = focused.split(' ')
  const [proposed, last, more] = candidate.split(' ')
  if (!family || !given || extra || !ink || !first || rest || more || !last
    || !/^\p{L}\p{Ll}{3,}$/u.test(family) || !/^\p{L}\p{Ll}{3,}$/u.test(ink)
    || first.length < 4 || given !== last || proposed !== ink || literalGivenNames(family, whole) !== given)
    return null
  const surname = family[0]!.toUpperCase() + family.slice(1)
  const expected = surname + ' ' + given
  if (expected === candidate || (first !== given && (substitutions(first, given) !== 1 || literalGivenNames(ink, focused))))
    return null
  const ending = surname.endsWith('m') && ink.endsWith('n') && surname.length >= 8
    && surname[0] === ink[0] && substitutions(surname, ink) <= 2
  if (!ending && ink !== surname.toLowerCase() && !editDistance1(ink, surname))
    return null
  // With fewer independent pages, require a clearer third reading.
  const close = otherPages(entries, page)
  if (nearbySurname(close, page, surname.toLowerCase(), 6) === surname)
    return { expected, minimum: 85 }
  if (nearbySurname(close, page, surname.toLowerCase(), 4, 0.5) === surname)
    return { expected, minimum: 90 }
  if (ending && first === given && !close.some(e => e.surname === ink))
    return { expected, minimum: 95 }
  return null
}

export function confirmsTypedSurname(check: { expected: string, minimum: number }, line: NameReading) {
  return line.confidence >= check.minimum && line.text === check.expected
    && line.rawText.trim().replace(/^[„‚]| \|$/gu, '') === check.expected
}

function disputedFinalStroke(initial: string | null | undefined, printed: string | null | undefined): boolean {
  if (!initial || !printed || initial === printed)
    return false
  const pair = /^(\p{Lu}\p{Ll}{2,})[mn] (\p{Lu}\p{Ll}{3,})$/u
  const page = printed.match(pair)
  const field = initial.match(pair)
  return !!page && !!field && page[1] === field[1] && page[2] === field[2]
}

// A typed row can lose a title, an initial or another given name.
// Retry only a damaged pair or an unmistakable piece of a form label.
function needsTypedRow(text: string | null | undefined): boolean {
  if (!text)
    return false
  if (typedLabel.test(text) || damagedField(text))
    return true
  const [family, given, more] = text.split(/\s+/)
  if (!family || !given || more || !/^[\p{L}\d]{3,}$/u.test(family) || !/^\p{L}{3,}$/u.test(given))
    return false
  return /\d/.test(family) || !literalGivenNames(family, text)
}

/** Compare a tighter PDF reading with the aligned words and the first
 * suggestion. Never let confidence alone settle a conflict. */
export function preferTypedRow(initial: string | null | undefined, printed: string, line: NameReading | null | undefined, candidate: string | null | undefined, wide?: NameReading | null): boolean {
  if (!initial || !line?.text || !candidate || candidate === initial)
    return false
  const [family, given, extra] = candidate.split(' ')
  const [ink, first, other] = printed.split(' ')
  const [focused, reading, rest] = line.text.split(' ')
  if (!family || !given || extra || !ink || !first || other || !focused || !reading || rest
    || !/^\p{Lu}\p{Ll}{2,}$/u.test(family) || literalGivenNames(family, candidate) !== given)
    return false

  // A final arch on an underlined surname can disappear at one scale.
  // Require both literal pairs, including the uncorrected tight reading.
  if (disputedFinalStroke(initial, printed))
    return line.confidence >= 95 && candidate === printed && line.text === printed && line.rawText.trim() === printed
  if (!needsTypedRow(initial))
    return false

  if (typedLabel.test(initial) && wide?.text && line.text === candidate) {
    // The occupation may dominate a blurred field. Require a complete
    // tight pair and every page letter except a terminal l read as 1.
    if (wide.confidence < 60 && typedLabel.test(wide.text) && family.length >= 6
      && family.endsWith('l') && ink === family.slice(0, -1) + '1' && first === given
      && confirmsTypedSurname({ expected: candidate, minimum: 90 }, line))
      return true
    // A single stray capital may touch the given name. Both close-ups
    // must read the same pair without it, including the raw wide line.
    if (ink === family && given.length >= 5 && /^\p{Lu}\p{Lu}/u.test(first) && first.slice(1) === given
      && wide.confidence >= 95 && line.confidence >= 95 && wide.text === initial
      && wide.rawText.trim() === initial && initial.replace(typedLabel, '') === candidate
      && line.rawText.trim().replace(/\.$/, '') === candidate)
      return true
  }

  // When the wide and tight readings agree on a long surname, the
  // page can independently confirm the tight reading's given name.
  const [original, previous, tail] = initial.split(' ')
  // A poorly inked surname can lower the score of the entire line.
  // Require the complete given name in all three readings and both
  // decoder passes to agree on the same long surname.
  if (wide?.text && wide.confidence >= 80 && line.confidence >= 80 && family.length >= 8 && given.length >= 6
    && family === original && previous && !tail && substitutions(previous, given) === 1
    && first === given && reading === given && cleanHtrNameReading(line.rawText) === line.text
    && cleanHtrNameReading(wide.rawText) === wide.text) {
    const [stem, name, suffix] = wide.text.split(' ')
    if (stem && name === given && !suffix && /^[\p{L}]+$/u.test(ink)
      && stem[0] === family[0] && ink[0] === family[0] && substitutions(stem, family) <= 3
      && levenshtein(ink, family) <= 2 && substitutions(focused, family) <= 1)
      return true
  }
  if (line.confidence >= 85 && family.length >= 8 && given.length >= 5
    && original === family && previous && !tail && substitutions(previous, given) === 1
    && ink.startsWith(family.slice(0, 3)) && substitutions(ink, family) <= 2 && first === given
    && line.text === candidate && cleanHtrNameReading(line.rawText) === candidate)
    return true
  if (line.confidence < 90)
    return false

  // Require an intact tight reading and matching surname on the wide
  // pass. The page must confirm the given name and all remaining letters.
  if (family.length >= 4 && given.length >= 4 && quotedInitial(ink, family) && first === given)
    return original === family && !!previous && !tail && substitutions(previous, given) === 1
      && line.text === candidate && line.rawText.trim() === candidate

  if (damagedField(initial)) {
    if (ink !== family || reading !== given || (focused !== family && focused !== family + '.'))
      return false
    // Require a literal pair, or a damaged ending with a long
    // matching stem. Never replace another readable given name.
    const stem = first.match(/^(\p{Lu}\p{Ll}{3,})\p{S}\.?$/u)?.[1]
    return first === given || (!!stem && stem.slice(0, 2) === given.slice(0, 2)
      && substitutions(stem, given.slice(0, -1)) <= 1 && !literalGivenNames(family, printed))
  }

  // Preserve the first surname when both literal rows misread the same
  // stem or dot and the roll decoder restored it on both passes.
  const sameFamily = family === focused && family === ink
  const repaired = initial.startsWith(family + ' ') && ink === focused && substitutions(ink, family) === 1
    && (ink.replaceAll('n', 'm') === family.replaceAll('n', 'm') || ink.replaceAll('l', 'i') === family.replaceAll('l', 'i'))
  // When a weak initial survives all three scans, allow the context
  // suggestion to repair just that letter on a long, unknown given name.
  if (sameFamily && family.length >= 7 && given.length >= 7 && reading !== given
    && reading.slice(1) === given.slice(1) && /^\p{Lu}\p{Ll}+$/u.test(reading)
    && !literalGivenNames(family, line.text) && first.replace(/,$/, '') === reading
    && line.confidence >= 95 && line.rawText.trim() === line.text
    && wide?.text && wide.confidence >= 90 && wide.rawText.trim() === wide.text) {
    const [stem, name, suffix] = wide.text.split(' ')
    if (stem && !suffix && name === reading && stem[0] === family[0] && substitutions(stem, family) <= 1)
      return true
  }
  if (!sameFamily && !repaired)
    return false
  if (!typedLabel.test(initial)) {
    if (!original || !previous || (original !== family && !/\d/.test(original)))
      return false
    if (previous !== given && !editDistance1(previous, given))
      return false
  }
  if (first === given + ',')
    return sameFamily && line.text === candidate
  const visible = first.replace(/[-.]+$/, '')
  if (given === reading)
    return visible === given || (substitutions(visible, given) === 1 && !literalGivenNames(ink, ink + ' ' + visible))

  // With a clipped initial require the complete name after the label
  // and the same legible ending in both readings.
  return given.length >= 5 && initial.endsWith(' ' + candidate)
    && reading.slice(1) === given.slice(1) && visible === given.slice(1)
}

/** Preserve the original field, including crossed-out text, even if a
 * second pass on an aligned row supplies a better context suggestion. */
async function compareTypedRows(pdf: string, page: number, dpi: number, names: ComparedName[], evidence: ReturnType<typeof frameOcrEvidence>, entries: readonly RollPageSurnameEntry[]) {
  for (const name of names) {
    // A competing literal surname on the original close-up is evidence
    // for that spelling. Recheck only a disputed dictionary correction.
    const disputed = disputedFinalStroke(name.contextText, name.text)
      && name.line?.text?.split(' ')[0] !== name.contextText?.split(' ')[0]
    if (!needsTypedRow(name.contextText) && !disputed)
      continue
    const row = typedNameRow(evidence.words, name.bounds, evidence.size)
    if (!row)
      continue
    const [alternate] = await readFrameNames(pdf, page, dpi, [{ position: name.position, text: name.text, bounds: row.bounds }], entries)
    if (!alternate?.line)
      continue
    const selected = preferTypedRow(name.contextText, row.text, alternate.line, alternate.contextText, name.line)
    name.typedRow = { ...row, line: alternate.line, contextText: alternate.contextText, initialContextText: name.contextText, selected }
    if (selected)
      name.contextText = alternate.contextText
  }
}

// The printed Name label sometimes touches the first letter. Compare
// the raw tokens before cleanup can split internal capitals into words.
function attachedLabelPair(line: NameReading) {
  if (line.confidence < 70)
    return null
  const match = /^(?:[a-zı]a?me:[.‚]*|[a-zı]ame)(\p{Lu}\p{L}{4,}) +(\p{Lu}\p{Ll}{3,})$/u.exec(line.rawText.trim())
  if (!match || literalGivenNames(match[1]!, match[1] + ' ' + match[2]) !== match[2])
    return null
  return { family: match[1]!, given: match[2]! }
}

export function confirmedLabelPair(whole: string | null, line: NameReading, retry: NameReading): string | null {
  const a = attachedLabelPair(line)
  if (!a || line.dpi === retry.dpi)
    return null
  // Keep a spelling actually present in a reading. Neither scale can
  // resolve case on its own when both have stray capitals.
  const family = a.family[0]! + a.family.slice(1).toLowerCase()
  const pair = family + ' ' + a.given
  if (whole === pair && retry.confidence >= 90 && retry.text === pair && retry.rawText.trim() === pair)
    return pair
  const b = attachedLabelPair(retry)
  if (!b || a.given !== b.given || a.family.toLowerCase() !== b.family.toLowerCase())
    return null
  if (whole)
    return whole === pair ? whole : null
  return a.family === family || b.family === family ? pair : null
}

// Dots on the printed heading can migrate to the first vowel on the
// wide line. Ask for a fresh reading that excludes both form edges.
export function typedUmlautCheck(words: OcrWord[], size: PngDimensions, field: FrameName['bounds'], whole: string, line: NameReading, candidate: string) {
  if (line.text !== candidate || line.confidence < 85 || !/^[ÄÖÜ]\p{Ll}{3,} \p{Lu}\p{Ll}{3,}$/u.test(candidate))
    return
  const expected = candidate.normalize('NFD').replace('\u0308', '').normalize('NFC')
  const raw = /^(?:[ıia]?me|Name): [„‚]?(.+?)(?: ,)?$/u.exec(line.rawText.trim())
  if (whole.replace(/ —$/, '') !== expected || raw?.[1] !== candidate)
    return
  const label = words.find(w => /^Name[.:-]?$/.test(w.text) && w.conf >= 90 && w.left <= field.x
    && w.left + w.width > field.x && w.top >= field.y && w.top < field.y + field.h)
  if (!label)
    return
  const [family, given, extra] = words.filter(w => w !== label && w.top === label.top && w.height === label.height
    && w.left >= field.x && w.left < field.x + field.w).sort((a, b) => a.left - b.left)
  if (!family || !given || extra
    || family.text + ' ' + given.text !== expected || given.conf < 90 || family.conf < 70
    || literalGivenNames(family.text, expected) !== given.text)
    return
  const pitch = given.width / given.text.length
  if (pitch < size.width * 0.007 || pitch > size.width * 0.012 || Math.abs(family.width / pitch - family.text.length) > 0.6)
    return
  const pad = Math.round(family.height / 4)
  const x = family.left - pad
  const y = family.top - pad
  const right = given.left + given.width + pad
  if (x <= label.left + label.width || family.left + family.width >= given.left || right > field.x + field.w
    || y < field.y || family.top + family.height + pad > field.y + field.h)
    return
  return { expected, minimum: 95, bounds: { x, y, w: right - x, h: family.height + 2 * pad } }
}

// An inferred field can include the divider or the beginning of
// Wohnung. Use a pair only if the page accounts for the stray ink
// and an unassisted reading confirms both words.
export function projectedPairCheck(words: OcrWord[], size: PngDimensions, field: FrameName['bounds'], line: NameReading, context?: string | null) {
  if (!line.text || line.confidence >= 80 || field.x > size.width * 0.27 || field.w > size.width * 0.41)
    return
  const right = field.x + field.w
  const row = words.filter(w => w.left >= field.x - size.width * 0.025 && w.left < right
    && w.top >= field.y && w.top < field.y + field.h * 0.6).sort((a, b) => a.left - b.left)
  const [family, given, address, extra] = row.filter(w => w.left > field.x + size.width * 0.03)
  if (!family || !given || extra || family.top !== given.top || family.height !== given.height
    || family.conf < 85 || given.conf < 90 || family.left > field.x + size.width * 0.12
    || family.height < size.height * 0.01 || family.height > size.height * 0.025)
    return
  const expected = family.text + ' ' + given.text
  if (!/^\p{Lu}\p{Ll}{3,} \p{Lu}\p{Ll}{3,}$/u.test(expected) || literalGivenNames(family.text, expected) !== given.text)
    return
  const mx = Math.round(size.width * 0.016)
  const my = Math.round(size.height * 0.005)
  const x = family.left - mx
  const y = family.top - my
  const end = given.left + given.width + mx
  const [label, other] = row.filter(w => w.left < family.left && w.top === family.top)
  if (!label || other || label.height !== family.height || label.left > field.x || label.left + label.width <= field.x
    || label.left + label.width > x || family.left + family.width + mx > given.left || end > right
    || y < field.y || family.top + family.height + my > field.y + field.h)
    return
  if (address) {
    const [surname, first, tail, more] = line.text.split(' ')
    if (address.top !== family.top || address.height !== family.height || address.left <= end || address.left + address.width / 2 <= right
      || !/^w?wohnun[ge][.:]?$/i.test(address.text) || surname !== family.text || !first || first.slice(1) !== given.text.slice(1)
      || more || !tail || !/^w\p{Ll}$/u.test(tail) || /[—_]\.?\s+(w\p{Ll})$/u.exec(line.rawText.trim())?.[1] !== tail
      || (context && context !== expected + ' ' + tail))
      return
  }
  else if (line.confidence >= 60 || line.text !== given.text[0] || line.rawText.trim().replace(/\s+\|$/, '') !== line.text
    || (context && context !== line.text)) {
    return
  }
  return { expected, bounds: { x, y, w: end - x, h: family.height + 2 * my } }
}

export function confirmsProjectedPair(check: { expected: string }, line: NameReading) {
  return line.confidence >= 95 && line.text === check.expected
    && line.rawText.trim().replace(/^_/, '').replace(/\s+/g, ' ') === check.expected
}

// A letter-spaced surname can leave the last l and comma in a
// separate box read as "1,". Measure the typewriter pitch on the
// given name and require a literal reading of the entire pair.
export function splitFinalLetterCheck(words: OcrWord[], size: PngDimensions, field: FrameName['bounds'], whole: string, candidate: string | NameReading) {
  const parts = /^(\p{Lu}\p{Ll}{3,}) 1, (\p{Lu}\p{Ll}{3,})$/u.exec(whole)
  if (!parts)
    return
  const family = parts[1]! + 'l'
  const given = parts[2]!
  if (!HISTORICAL_GERMAN_GIVEN_NAMES.includes(given))
    return
  if (typeof candidate === 'string') {
    const [proposed, first, more] = candidate.split(' ')
    if (!proposed || more || first !== given || !proposed.endsWith('l') || proposed[0] !== family[0]
      || (proposed !== family && (proposed.length !== family.length - 1 || !editDistance1(proposed, family))))
      return
  }
  else {
    // Without roll context, require a second digit-like stroke before
    // the comma. This only schedules a literal check at a third scale.
    const match = /^(\p{L}{3,})1, (\p{Lu}\p{Ll}{3,})$/u.exec(candidate.text ?? '')
    const stem = match?.[1]?.toLowerCase()
    if (!stem || ![family.slice(0, -1), family.slice(0, -2)].some(s => s.toLowerCase() === stem)
      || match?.[2]?.replaceAll('l', 'i') !== given.replaceAll('l', 'i'))
      return
  }
  const row = words.filter(w => w.top >= field.y && w.top < field.y + field.h
    && w.left >= field.x && w.left < field.x + field.w).sort((a, b) => a.left - b.left)
  const [stem, stroke, last, extra] = row
  if (!stem || !stroke || !last || extra || row.map(w => w.text).join(' ') !== whole
    || row.some(w => w.top !== stem.top || w.height !== stem.height || w.conf < 90)
    || stroke.left <= stem.left + stem.width || last.left <= stroke.left + stroke.width)
    return
  const pitch = last.width / given.length
  const span = stroke.left + stroke.width - stem.left
  if (pitch < size.width * 0.007 || pitch > size.width * 0.012 || Math.abs(stroke.width / pitch - 2) > 0.4
    || Math.abs(stem.width / pitch - (family.length * 2 - 3)) > 0.75 || Math.abs(span / pitch - family.length * 2) > 0.8)
    return
  const pad = Math.round(stem.height * 0.75)
  const x = stem.left - pad
  // Keep the same clear space above and below the type.
  const margin = Math.min(stem.top - field.y, field.y + field.h - stem.top - stem.height)
  if (margin < pitch || margin > stem.height)
    return
  const y = stem.top - margin
  const right = last.left + last.width + pad
  const bottom = stem.top + stem.height + margin
  if (x < field.x || right > field.x + field.w)
    return
  return { expected: family + ', ' + given, minimum: 90, bounds: { x, y, w: right - x, h: bottom - y } }
}

/** Recheck a disputed pair at a third scale or the given name alone,
 * without a dictionary. Preserve the earlier suggestion in both cases. */
async function verifyTypedNames(pdf: string, page: number, dpi: number, names: ComparedName[], evidence: ReturnType<typeof frameOcrEvidence>, entries: readonly RollPageSurnameEntry[]) {
  for (const name of names) {
    if (!name.line?.text || name.typedRow?.selected)
      continue
    const projected = !name.text && !name.atFilmEdge
      ? projectedPairCheck(evidence.words, evidence.size, name.bounds, name.line, name.contextText) : undefined
    const split = name.text && dpi !== 300 && !name.atFilmEdge
      ? splitFinalLetterCheck(evidence.words, evidence.size, name.bounds, name.text, name.contextText ?? name.line) : undefined
    const independent = projected ?? split
    if (independent) {
      const { bounds } = independent
      const [result] = await readFrameNames(pdf, page, dpi, [{ position: name.position, text: null, bounds }], undefined, undefined, split ? 300 : 600)
      if (result?.line) {
        const selected = split ? confirmsTypedSurname(split, result.line) : confirmsProjectedPair(independent, result.line)
        name.typedCheck = { part: 'pair', bounds, initialContextText: name.contextText ?? undefined, line: result.line, selected }
        if (selected && entries.length)
          name.contextText = result.line.text
      }
      continue
    }
    if (!name.contextText)
      continue
    if (name.line.text === name.contextText && attachedLabelPair(name.line)) {
      // Use the aligned row when the page confirms it. A second wide
      // reading can join the same printed label to the initial again.
      const row = typedNameRow(evidence.words, name.bounds, evidence.size)
      const bounds = row && row.text === name.text ? row.bounds : name.bounds
      const [result] = await readFrameNames(pdf, page, dpi, [{ ...name, bounds }], undefined, undefined, 300)
      if (result?.line) {
        const pair = confirmedLabelPair(name.text, name.line, result.line)
        name.typedCheck = { part: 'label', bounds, initialContextText: name.contextText, line: result.line, selected: !!pair }
        if (pair)
          name.contextText = pair
      }
      continue
    }
    if (!name.text)
      continue
    const focused = dpi === 300 || name.atFilmEdge ? null
      : typedUmlautCheck(evidence.words, evidence.size, name.bounds, name.text, name.line, name.contextText)
    const row = focused ? { bounds: focused.bounds, text: name.text } : typedNameRow(evidence.words, name.bounds, evidence.size)
    if (!row)
      continue
    const aligned = dpi === 300 ? null : typedPairCheck(name.text, row.text, name.line, name.contextText, name.typedRow?.line)
    if (!aligned && row.text !== name.text)
      continue
    const literal = aligned || focused ? null : typedLiteralCheck(name.text, name.line, name.contextText)
    const pair = focused ?? aligned ?? literal ?? (dpi === 300 ? null : typedSurnameCheck(name.text, name.line.text, name.contextText, page, entries))
    const word = pair ? null : typedGivenCheck(name.text, name.line, name.contextText, page, entries)
    const strokes = pair || word || dpi === 300 ? null : typedStrokeCheck(name.text, name.line, name.contextText)
    if (!pair && !word && !strokes)
      continue
    const bounds = word ? typedGivenBounds(evidence.words, row, evidence.size) : row.bounds
    if (!bounds)
      continue
    const [result] = await readFrameNames(pdf, page, dpi, [{ position: name.position, text: null, bounds }], undefined, undefined, literal?.dpi ?? (word ? 600 : 300))
    if (!result?.line)
      continue
    const { line } = result
    const selected = word
      ? line.confidence >= 90 && line.text === word.given && line.rawText.trim() === word.given
      : strokes ? confirmsTypedStrokes(strokes, line) : confirmsTypedSurname(pair!, line)
    name.typedCheck = { part: word ? 'given' : 'pair', bounds, initialContextText: name.contextText, line, selected }
    if (selected)
      name.contextText = word?.expected ?? line.text
  }
}

type FrameNumber = ReturnType<typeof frameOcrEvidence>['numbers'][number]
type NumberReading = { pngSha256?: string, rawText: string, confidence: number, rejectedSliver?: boolean }

/** A conflict at either scale warrants review, even if the other agrees.
 * Keep every raw reading and never vote away a missing leading digit. */
export function compareNumberReadings(pageDigits: string, first: NumberReading, second: NumberReading, includesNr: boolean | 'member' = false) {
  function readDigits(text: string) {
    if (includesNr === 'member') {
      const number = text.match(/^mitgl\.?-nr\.[.:]? ?(\d{7})-?$/i)?.[1]
      return number ? membershipDigits(number) : null
    }
    if (includesNr) {
      const number = text.match(/^nr[.,:] (.+)$/i)?.[1]
      return number ? membershipDigits(number) : null
    }
    // The close-up includes a margin of dotted rule. Ignore its trailing
    // dots only after an intact long number, never inside a digit group.
    return membershipDigits(text.replace(/^(\d{7,8})\.{2,}$/, '$1'))
  }
  const readings = [first, second].map(({ rawText, confidence, rejectedSliver, pngSha256 }, i) => ({
    dpi: i === 0 ? 300 : 600, rawText, confidence, pngSha256,
    digits: rejectedSliver || confidence < 90 ? null : readDigits(rawText),
  }))
  const conflict = readings.some(r => r.digits && r.digits !== pageDigits)
  const match = readings.every(r => r.digits === pageDigits)
  return { readings, comparison: conflict ? 'conflict' : match ? 'agree' : 'inconclusive' }
}

// A close-up can include part of the birth date or application line.
// Keep both ends of the number and never trim through a digit that
// reaches the top or bottom of the page OCR box.
export function numberCheckBounds({ x, y, w, h }: FrameNumber['bounds'],
  project?: (region: PngDimensions & { x: number, y: number }, cutoff: number) => Uint32Array) {
  const margin = Math.round(h / 4)
  const padded = { x: x - margin, y: y - margin, w: w + 2 * margin, h: h + 2 * margin }
  if (!project || !margin || padded.x < 0 || padded.y < 0)
    return padded
  const cutoff = 160
  const rows = project({ x: padded.x, y: padded.y, width: padded.w, height: padded.h }, cutoff)
  if (rows.length !== padded.h)
    return padded
  const full = cutoff * padded.w
  const clear = Math.ceil(h / 16)
  const boundary = (i: number) => rows.subarray(i, i + clear).every(ink => ink <= full * 0.01)
  const neighbor = rows.some((ink, i) => (i < margin || i >= margin + h) && ink >= full * 0.15)
  return neighbor && boundary(margin) && boundary(margin + h - clear)
    ? { ...padded, y, h }
    : padded
}

// Read both printed separators at both scales. The close-ups can
// disagree with the page, so preserve the original comparison.
export function confirmedGroupedNumber({ readings }: ReturnType<typeof compareNumberReadings>) {
  const [first, second] = readings
  if (!first?.digits || first.digits !== second?.digits || first.rawText !== second.rawText
    || !/^[1-9]\.\d{3}\.\d{3}$/.test(first.rawText))
    return null
  return first.digits
}

export async function readFrameNumbers<T extends Pick<FrameNumber, 'bounds' | 'digits' | 'includesNr' | 'joinedLabel' | 'groupedWord' | 'readmissionHeading'>>(pdf: string, page: number, dpi: number, numbers: T[], pageBytes?: Uint8Array) {
  const results: (T & { check: ReturnType<typeof compareNumberReadings>, focusedDigits?: string })[] = []
  const unresolvedNumbers: (T & { check: ReturnType<typeof compareNumberReadings> })[] = []
  if (!numbers.length)
    return { numbers: results, unresolvedNumbers }
  const models = loadResidentModels('deu')
  if (!models.length)
    throw new Error('Focused number readings require the deu model')
  for (const number of numbers) {
    const bounds = numberCheckBounds(number.bounds, pageBytes
      ? (region, cutoff) => projectInkRowsBytes(pageBytes, region, cutoff)
      : undefined)
    async function read(resolution: number) {
      const bytes = await renderFieldBytes(pdf, page, bounds, dpi, resolution)
      if (!bytes)
        throw new Error('Failed to render number on page ' + page + ' with pdftoppm')
      const reading = recognizeBytesWithModels(models, bytes, {
        mode: 'line', preprocess: 'cardStrip', threads: 1, beamWidth: 5, tta: true,
      })
      return { rawText: reading.rawText, confidence: reading.confidence, rejectedSliver: reading.rejectedSliver, pngSha256: Bun.SHA256.hash(bytes, 'hex') }
    }
    const check = compareNumberReadings(number.digits, await read(300), await read(600), number.joinedLabel ? 'member' : number.includesNr)
    // An unconfirmed window is never a number field. Retain both
    // crops' readings so a competing digit still reaches stamp review.
    const focusedDigits = number.groupedWord ? confirmedGroupedNumber(check) : null
    if (number.readmissionHeading || (number.joinedLabel && check.comparison !== 'agree') || (number.groupedWord && !focusedDigits))
      unresolvedNumbers.push({ ...number, check })
    else if (focusedDigits)
      results.push({ ...number, check, focusedDigits })
    else
      results.push({ ...number, check })
  }
  return { numbers: results, unresolvedNumbers }
}

// Restoring a missing stroke can also expose a label or a second line.
// Keep a legible pair when the new window returns weaker evidence.
function handwritingSupport(reading: HandwritingReading) {
  const { line, contextText } = reading
  if (!line?.text)
    return 0
  if (!contextText || line.confidence < 85 || line.text !== line.rawText.trim())
    return 1
  if (line.text === contextText && line.confidence >= 95)
    return 3
  const [family, given, extra] = contextText.split(' ')
  if (family && given && !extra && literalGivenNames(family, contextText) === given && levenshtein(line.text, contextText) <= 1)
    return line.text === contextText ? 3 : 2
  return 1
}

type HeadingReading = Pick<NameReading, 'rawText' | 'confidence' | 'dpi'> & {
  cleaned?: Pick<NameReading, 'rawText' | 'confidence'>
}

// Keep a marginal word separate from the name on the original line.
// Never resolve conflicting spellings by overwriting either raw reading.
export function headingSuggestion(low: HeadingReading, high: HeadingReading, candidate: string, page: number, entries: readonly RollPageSurnameEntry[]) {
  if (low.dpi !== 300 || high.dpi !== 600 || !/^\p{Lu}\p{Ll}{4,}$/u.test(candidate))
    return
  // A second spelling consistent across both cleaned images is evidence
  // against the dictionary, even if that spelling is absent on this roll.
  const cleaned = low.cleaned?.rawText
  if (cleaned && cleaned === high.cleaned?.rawText && cleaned !== candidate
    && cleaned !== low.rawText && cleaned !== high.rawText)
    return
  const close = otherPages(entries, page)
  for (const { rawText, confidence } of [low, high]) {
    if (confidence < 85 || !/^\p{Lu}\p{Ll}+$/u.test(rawText)
      || rawText[0] !== candidate[0] || rawText.at(-1) !== candidate.at(-1)
      || substitutions(rawText, candidate) > 1
      || (rawText !== candidate && (isFilingVariant(rawText, candidate) || close.some(e => e.surname.toLowerCase() === rawText.toLowerCase()))))
      return
  }
  const local = close.filter(e => Math.abs(e.page - page) <= 30)
  if (nearbySurname(local, page, candidate.toLowerCase(), 6) === candidate)
    return candidate
}

async function readHeading(pdf: string, page: number, dpi: number, bounds: FrameName['bounds'], model: OcrModel, entries?: readonly RollPageSurnameEntry[]) {
  const terms = entries && [...new Set(otherPages(entries, page).map(e => e.surname))]
  using lexicon = terms?.length ? buildFamilyLexicon(terms) : undefined
  async function read(resolution: number) {
    const bytes = await renderFieldBytes(pdf, page, bounds, dpi, resolution)
    if (!bytes)
      throw new Error('Failed to render handwriting above the name on page ' + page)
    const settings = { mode: 'line', threads: 1, beamWidth: 10, tta: true } as const
    const result = recognizeBytesWithModels([model], bytes, { ...settings, preprocess: 'none', lexicon, lexiconWeight: 0.65 })
    const cleaned = recognizeBytesWithModels([model], bytes, { ...settings, preprocess: 'cardStrip' })
    const reading = {
      dpi: resolution,
      pngSha256: Bun.SHA256.hash(bytes, 'hex'),
      rawText: result.rawText,
      confidence: result.confidence,
      cleaned: { rawText: cleaned.rawText, confidence: cleaned.confidence },
    }
    return { reading, candidate: result.rejectedSliver ? null : result.text }
  }
  const low = await read(300)
  const high = await read(600)
  const contextText = entries && lexicon && low.candidate && low.candidate === high.candidate
    ? headingSuggestion(low.reading, high.reading, low.candidate, page, entries)
    : undefined
  return { bounds, readings: [low.reading, high.reading], contextText }
}

export function compareHandwritingRows(initial: HandwritingReading, aligned: HandwritingReading, check: ReturnType<typeof includeHeadingNote>) {
  const selected = handwritingSupport(aligned) >= handwritingSupport(initial)
  return {
    ...(selected ? aligned : initial),
    dividerCheck: { ...check, selected, alternate: selected ? initial : aligned },
  }
}

// The two models may disagree about an initial while both preserve
// the rest of a rare name. A shared dictionary can discard that evidence.
export function checkNameEnding(name: ComparedName): ComparedName {
  const initialPrint = name.contextText
  const hand = name.handwriting
  const initialHandwriting = hand?.contextText
  if (name.atFilmEdge || !name.line || !hand?.line || !initialPrint || !initialHandwriting
    || name.line.confidence < 85 || hand.line.confidence < 85)
    return name
  const finalWord = /(?:^|\s)(\p{L}{4,})$/u
  const print = name.line.rawText.trim().match(finalWord)?.[1]
  const writing = hand.line.rawText.trim().match(finalWord)?.[1]
  if (!print || !writing || Math.abs(print.length - writing.length) > 1)
    return name
  const suffix = print === writing ? print : (print.length >= writing.length ? print : writing).slice(1)
  if (suffix.length < 4 || !print.endsWith(suffix) || !writing.endsWith(suffix))
    return name

  const whole = name.text?.match(/(?:^|\s)(\p{Lu}\p{Ll}{2,})[.,]? (\p{Lu}\p{Ll}+)[.,]?$/u)
  const literal = print === writing && whole?.[2] === print && [name.line, hand.line].some(line =>
    line?.rawText.trim() === whole[1] + ' ' + print)
  const checked = (text: string, verified?: boolean) => {
    const word = text.match(/ (\p{Lu}\p{Ll}+)$/u)?.[1]
    if (!word || verified || levenshtein(word, print) <= 1 || levenshtein(word, writing) <= 1
      || [name.text, name.typedRow?.text, name.typedRow?.line.text, name.typedCheck?.line.text]
        .some(source => source?.replace(/[.,]$/, '').split(' ').at(-1) === word))
      return text
    const family = text.slice(0, -word.length - 1)
    return literal && family.replaceAll(' ', '') === whole?.[1] ? family + ' ' + print : null
  }
  const contextText = checked(initialPrint, name.typedCheck?.selected || name.typedRow?.selected || name.wordCheck?.selected)
  const handwriting = checked(initialHandwriting, hand.surnameCheck?.selected || hand.unfilteredCheck?.selected)
  if (contextText === initialPrint && handwriting === initialHandwriting)
    return name
  // A lowercase fragment with a missing initial cannot stand on its
  // own when the competing interpretation has just been withheld.
  const missingInitial = print.length !== writing.length && /^\p{Ll}+$/u.test(suffix)
  return {
    ...name,
    contextText: !handwriting && missingInitial && print === suffix && contextText?.endsWith(' ' + suffix) ? null : contextText,
    handwriting: {
      ...hand,
      contextText: !contextText && missingInitial && writing === suffix && handwriting?.endsWith(' ' + suffix) ? null : handwriting,
    },
    endingCheck: { suffix, initialPrint, initialHandwriting },
  }
}

function trailingLetter(raw: string, prefix: string) {
  const text = raw.trim().replace(/\s+/g, ' ')
  const match = / (\p{L})$/u.exec(text)
  return match && text.slice(0, match.index) === prefix ? match[1] : undefined
}

// A faded letter can leave the end of a given name looking like
// debris. Never infer the missing spelling from the shared prefix.
export function checkTrailingLetters(name: ComparedName): ComparedName {
  const initialPrint = name.contextText
  const hand = name.handwriting
  const initialHandwriting = hand?.contextText
  if (!initialPrint || !initialHandwriting || !name.line || !hand?.line
    || name.line.confidence < 90 || hand.line.confidence < 90
    || initialPrint !== name.line.text || initialHandwriting !== hand.line.text
    || !/^\p{Lu}\p{Ll}{2,} \p{Lu}\p{Ll}{2,}$/u.test(initialPrint)
    || name.text === initialPrint || name.typedRow?.text === initialPrint
    || name.typedCheck?.selected || name.typedRow?.selected)
    return name
  const print = trailingLetter(name.line.rawText, initialPrint)
  const handwriting = trailingLetter(hand.line.rawText, initialPrint)
  if (!print || !handwriting || (initialHandwriting !== initialPrint && !initialHandwriting.startsWith(initialPrint + ' ')))
    return name
  return {
    ...name, contextText: null, handwriting: { ...hand, contextText: null },
    trailingLetters: { print, handwriting, initialPrint, initialHandwriting },
  }
}

/** Both decoders share the roll vocabulary. Mark agreements with no
 * matching full name outside that vocabulary for a visual check. */
export function contextOnlyAgreement(name: ComparedName): boolean {
  const suggestion = name.contextText
  if (!suggestion || name.handwriting?.contextText !== suggestion)
    return false
  // Surname retries use a lexicon. An isolated given name cannot
  // corroborate the entire pair either.
  const pair = name.typedCheck?.part === 'pair' ? name.typedCheck.line.text : null
  return ![name.text, name.line?.text, name.handwriting.line?.text, name.typedRow?.text, name.typedRow?.line.text, pair].includes(suggestion)
}

/** The shared vocabulary can displace a rare given name in both
 * suggestions. Offer a separate comparison, leaving both passes intact. */
export function corroboratedGivenCheck(name: ComparedName, page: number, entries: readonly RollPageSurnameEntry[]): string | null {
  const hand = name.handwriting?.line
  if (name.atFilmEdge || !name.contextText || !contextOnlyAgreement(name)
    || !hand?.text || hand.confidence < 90 || hand.rawText !== hand.text
    || !name.text || !name.line?.text || name.line.confidence < 75)
    return null
  const proposed = name.contextText.match(/^(\p{Lu}\p{Ll}{5,}) (\p{Lu}\p{Ll}{2,})$/u)
  const literal = hand.text.match(/^(\p{Lu}\p{Ll}+) (\p{Lu}\p{Ll}{4,})$/u)
  const whole = name.text.match(/^["„']?(\p{L}+) (\p{Lu}\p{Ll}+)[.-]?$/u)
  const focus = name.line.text.match(/^(\p{L}+)\.? (\p{Lu}\p{Ll}+)$/u)
  if (!proposed || !literal || !whole || !focus)
    return null
  const family = proposed[1]!
  const given = literal[2]!
  const short = literal[1]!
  if (short[0] !== family[0] || short.length !== family.length - 1 || !editDistance1(short, family)
    || ![whole[1], focus[1]].every(word => word === family || word === family.slice(1))
    || substitutions(whole[2]!, given) > 2 || substitutions(focus[2]!, given) > 1
    || [given, whole[2]!, focus[2]!].some(word => word[0] !== given[0] || word[0] === proposed[2]![0] || levenshtein(word, proposed[2]!) < 3))
    return null
  const close = otherPages(entries, page)
  if (close.some(e => e.surname === short) || nearbySurname(close, page, family.toLowerCase(), 6) !== family)
    return null
  return family + ' ' + given
}

// The page image can establish spacing without a new OCR pass. Keep
// both readings independent and retain the exact pre-spacing suggestions.
function compareInkSpacing(bytes: Uint8Array, size: { width: number, height: number }, name: ComparedName, page: number, entries: readonly RollPageSurnameEntry[]) {
  const { x, y, w, h } = name.bounds
  if (x < 0 || y < 0 || x + w > size.width || y + h > size.height || w <= 0 || h < 3)
    return
  // Ignore the tops of adjacent rows. Both readers use the same
  // coordinates even when the handwriting close-up starts lower down.
  const pad = Math.round(h * 0.18)
  const columns: Partial<Record<155 | 225, Uint32Array>> = {}
  const project = (cutoff: 155 | 225) => columns[cutoff] ??= projectInkBytes(bytes, { x, y: y + pad, width: w, height: h - 2 * pad }, cutoff)
  for (const reading of [name, name.handwriting]) {
    if (!reading?.contextText || !reading.line || reading.spacingCheck)
      continue
    const retry = reading.surnameCheck
    const split = retry?.selected && retry.initialContextText.split(' ').length === 3
    const result = measureNameSpacing(reading.contextText, reading.line, name.text, page, entries, size.width, project, split)
      ?? (reading === name && !name.atFilmEdge && name.typedRow && !name.typedRow.selected && !name.typedCheck?.selected
        ? measureCommaSpacing(reading.contextText, reading.line, name.text, name.typedRow, size.width, project)
        : undefined)
    if (result) {
      const { center, pitch, contrast, cutoff, text } = result
      reading.spacingCheck = { initialContextText: reading.contextText, text, ink: { x: x + center, pitch, contrast, cutoff } }
      reading.contextText = text
    }
  }
}

/** Render a page from a checksum-verified roll. Keep the original pixels
 * and their OCR coordinates together even when a stamp scan uses another scale. */
export async function readOriginalFrame(pdf: string, page: number, languages: string | null, dpi = 200, options: { queue?: FrameRenders, readNames?: boolean, readNumbers?: boolean, pageSurnames?: readonly RollPageSurnameEntry[], handwriting?: OcrModel } = {}) {
  if (!Number.isSafeInteger(dpi) || dpi < 1)
    throw new Error('Expected a positive integer dpi')
  const bytes = options.queue ? await options.queue.take(pdf, page, dpi) : await renderPageBytes(pdf, page, dpi)
  if (!bytes)
    throw new Error('Failed to render original page ' + page)
  const renderer = await findRenderer()
  const frame = {
    bytes, dpi,
    pngSha256: Bun.SHA256.hash(bytes, 'hex'),
    renderer: renderer && { kind: renderer.kind, version: renderer.version },
  }
  if (!languages)
    return { ...frame, ocr: undefined }
  const size = readPngDimensionsFromBytes(bytes)
  if (!size)
    throw new Error('Invalid frame dimensions on page ' + page)
  const result = await recognizePageWordsBytes(bytes, languages, 'auto', { threads: 1 })
  if (result.error)
    throw new Error('OCR failed on page ' + page + ' - ' + result.error)
  const ocr = { languages, text: result.text, ...frameOcrEvidence(result.words, size, options) }
  const fields = ocr.names.map((name) => {
    const bounds = nameStripBounds(name.bounds, size, (area, bands, cutoff) => projectInkRowsBytes(bytes, area, cutoff, bands), 'reading')
    return bounds === name.bounds ? name : { ...name, initialBounds: name.bounds, bounds }
  })
  const names: ComparedName[] = options.readNames || options.pageSurnames
    ? await readFrameNames(pdf, page, dpi, fields, options.pageSurnames)
    : fields
  if (options.pageSurnames?.length)
    await compareTypedRows(pdf, page, dpi, names, ocr, options.pageSurnames)
  if (options.readNames || options.pageSurnames?.length)
    await verifyTypedNames(pdf, page, dpi, names, ocr, options.pageSurnames ?? [])
  if (options.pageSurnames?.length) {
    for (const name of names) {
      if (!name.contextText || !name.line?.text || name.typedRow?.selected || name.typedCheck?.selected)
        continue
      const ink = ({ x, y, w, h }: FrameName['bounds']) => projectInkBytes(bytes, { x, y, width: w, height: h }, 210)
      if (name.text) {
        const text = name.text === name.line.text && name.text === name.contextText && name.line.confidence >= 85
          ? printedInitial(ocr.words, name.bounds, size, name.text, ink)
          : printedPageInitial(ocr.words, name.bounds, size, name.text, name.line, name.contextText, ink)
        if (text) {
          name.initialCheck = { initialContextText: name.contextText, text }
          name.contextText = text
          continue
        }
      }
      const stamp = stampedNamePair(ocr.words, name.bounds, size, ink)
      const pair = stamp ?? damagedPrintPair(ocr.words, name.bounds, size, name.text, name.line.text, name.contextText)
      if (pair) {
        const [surname, first] = await readFrameNames(pdf, page, dpi, [pair.surname, pair.first].map(bounds =>
          ({ position: name.position, text: null, bounds })), undefined, undefined, stamp ? 300 : 600)
        if (surname?.line && first?.line) {
          const text = confirmedPrintWords(pair, surname.line, first.line)
          name.wordCheck = { reason: stamp ? 'stamp' : 'damaged', surname, first, initialContextText: name.contextText, selected: !!text }
          if (text) {
            name.contextText = text
            continue
          }
        }
      }
      const raised = raisedPrintPair(ocr.words, name.bounds, size, name.text, name.line)
      if (raised) {
        name.contextText = raised
        continue
      }
      if (name.line.text !== name.contextText) {
        const aligned = alignedPrintPair(ocr.words, name.bounds, size, name.line, word => {
          const columns = projectInkBytes(bytes, { x: word.left, y: word.top, width: word.width, height: Math.ceil(word.height * 0.78) }, 180)
          return columns.reduce((sum, ink) => sum + ink, 0)
        })
        if (aligned) {
          name.contextText = aligned
          continue
        }
      }
      if (name.line.confidence >= 80) {
        const variant = supportedGivenEnding(ocr.words, name.bounds, size, name.line.text, name.contextText)
        if (variant) {
          name.contextText = variant
          continue
        }
      }
      // Already segmented letters must also match the individual page boxes.
      const confident = name.line.confidence >= 85 || / \p{L} \p{L} /u.test(name.line.text)
      // An aligned close-up can confirm the same letters more
      // clearly. Never substitute a competing reading for this check.
      const alternate = name.typedRow?.line
      const sameLetters = alternate?.text === name.line.text && alternate.rawText.trim() === name.line.text
        && name.line.rawText.trim().replace(/^[‚„]/, '') === name.line.text
      const line = sameLetters && alternate.confidence > name.line.confidence ? alternate : name.line
      const text = (confident || line.confidence >= 95) && printedNameSpacing(ocr.words, size, name.bounds, name.line.text, line.confidence, name.contextText, line.rawText)
      if (text) {
        name.spacingCheck = { initialContextText: name.contextText, text }
        name.contextText = text
        continue
      }
      const retry = typewriterRetry(ocr.words, size, name.bounds)
      if (!retry)
        continue
      const lines: NameReading[] = []
      for (const scale of [600, 300] as const) {
        const [result] = await readFrameNames(pdf, page, dpi, [{ position: name.position, text: null, bounds: retry.bounds }], undefined, undefined, scale)
        const line = result?.line
        if (!line?.text)
          break
        lines.push(line)
        if (line.confidence < retry.minimum || !retry.matchesRaw(line.text, line.rawText))
          break
        const spaced = retry.confirm(lines[0]!.text!, scale === 300 ? line.text : undefined)
        if (spaced) {
          name.spacingCheck = { initialContextText: name.contextText, text: spaced }
          name.contextText = spaced
          break
        }
      }
      name.spacingRetry = { bounds: retry.bounds, lines }
    }
  }
  if (options.handwriting) {
    // Never feed printed text into the handwriting pass or let either
    // decoder replace the other's suggestion.
    const rows = names.map(({ position, bounds, initialBounds, atFilmEdge }) => {
      // A high label fixes both edges of the row. Skip the printed
      // heading without moving the lower edge back to the occupation.
      if (initialBounds && bounds.y + bounds.h < initialBounds.y + initialBounds.h) {
        const left = Math.round(size.width * 0.04)
        const line = { ...bounds, x: bounds.x + left, w: bounds.w - left - Math.round(size.width * 0.011) }
        return { position, bounds: line, text: null, atFilmEdge }
      }
      const row = handwritingRow(ocr.words, initialBounds ?? bounds, size)
      // Preserve the handwriting baseline when a faint stroke raised the field.
      const extra = initialBounds && bounds.y < initialBounds.y ? Math.max(0, row.y - bounds.y) : 0
      return { position, bounds: { ...row, y: row.y - extra, h: row.h + extra }, text: null, atFilmEdge }
    })
    const readings = await readFrameNames(pdf, page, dpi, rows, options.pageSurnames, options.handwriting)
    for (const [i, { bounds, line, contextText, surnameCheck }] of readings.entries()) {
      const name = names[i]!
      const initial = { bounds, line: line ?? null, contextText, surnameCheck }
      name.handwriting = initial
      if (name.atFilmEdge)
        continue
      const project = (area: PngDimensions & { x: number, y: number }, bands: number) => projectInkRowsBytes(bytes, area, 160, bands)
      const divider = locateNameDivider(name.bounds, bounds, size, project)
      if (divider) {
        const check = includeHeadingNote(name.bounds, divider, size, area => projectInkBytes(bytes, area, 170))
        const [aligned] = await readFrameNames(pdf, page, dpi, [{ position: name.position, bounds: check.bounds, text: null }], options.pageSurnames, options.handwriting)
        if (aligned) {
          name.handwriting = compareHandwritingRows(initial, {
            bounds: aligned.bounds,
            line: aligned.line ?? null,
            contextText: aligned.contextText,
            surnameCheck: aligned.surnameCheck,
          }, check)
        }
      }
      const expanded = name.initialBounds && raisedHeadingBounds(name.initialBounds, name.bounds, size, project)
      const heading = expanded ?? correctionAboveStrike(name.bounds, bounds, size, (area, bands, cutoff) => projectInkRowsBytes(bytes, area, cutoff, bands))
      if (heading)
        name.handwriting.headingCheck = await readHeading(pdf, page, dpi, heading, options.handwriting, options.pageSurnames)
    }
  }
  if (options.pageSurnames?.length) {
    for (const [index, name] of names.entries()) {
      if (options.handwriting && name.handwriting && !name.atFilmEdge)
        await compareUnfilteredGiven(pdf, page, dpi, name.handwriting, options.handwriting, options.pageSurnames)
      compareInkSpacing(bytes, size, name, page, options.pageSurnames)
      if (!name.atFilmEdge && name.line && name.contextText) {
        const project = (area: { x: number, y: number, width: number, height: number }) =>
          projectInkRowsBytes(bytes, area, 160, area.width)
        const comma = finalNameComma(ocr.words, name.bounds, name.text, name.line, name.contextText, project)
        if (comma) {
          name.commaCheck = { initialContextText: name.contextText, text: comma }
          name.contextText = comma
        }
        const mark = printedCross(ocr.words, name.bounds, size, name.text, name.line, name.contextText, project)
        if (mark) {
          name.markCheck = { initialContextText: name.contextText, ...mark }
          name.contextText = mark.text
        }
      }
      if (name.handwriting) {
        const checked = checkNameEnding(checkTrailingLetters(name))
        names[index] = checked
        checked.contextOnlyAgreement = contextOnlyAgreement(checked)
        if (checked.contextOnlyAgreement) {
          const alternative = corroboratedGivenCheck(checked, page, options.pageSurnames)
          if (alternative)
            checked.givenCheck = alternative
        }
      }
    }
  }
  const joined = options.readNumbers ? joinedNumberChecks(ocr) : []
  const checked = options.readNumbers
    ? await readFrameNumbers(pdf, page, dpi, [...ocr.numbers, ...(joined.length ? joined : readmissionNumberChecks(ocr))].sort((a, b) => a.position - b.position), bytes)
    : undefined
  const numbers: (FrameNumber & { check?: ReturnType<typeof compareNumberReadings> })[] = checked?.numbers ?? ocr.numbers
  const unresolvedNumbers = checked?.unresolvedNumbers.length ? checked.unresolvedNumbers : undefined
  return { ...frame, ocr: { ...ocr, names, numbers, unresolvedNumbers } }
}
