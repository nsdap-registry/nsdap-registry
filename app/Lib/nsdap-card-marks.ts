import { cleanHtrNameReading } from './nsdap-htr'
import { editDistance1 } from './nsdap-card-parse'
import type { OcrWord } from './nsdap-ocr'

interface Area { x: number, y: number, width: number, height: number }

/** Require a continuous upright with narrow ends and a solid transverse
 * stroke through its middle. Measure relative to the typewriter pitch. */
function crossBounds(ink: Uint32Array, area: Area, pitch: number) {
  const { width, height } = area
  if (ink.length !== width * height)
    return
  const rows = Array.from({ length: height }, (_, y) => ink.subarray(y * width, (y + 1) * width))
  const top = rows.findIndex(row => row.some(Boolean))
  if (top <= 0)
    return
  const bottom = rows.findIndex((row, y) => y > top && !row.some(Boolean))
  const h = bottom - top
  if (h < pitch * 0.6 || h > pitch * 0.92)
    return

  const spans = rows.slice(top, bottom).map(row => ({
    left: row.findIndex(Boolean),
    right: row.findLastIndex(Boolean),
    count: row.filter(Boolean).length,
  }))
  const left = Math.min(...spans.map(r => r.left))
  const right = Math.max(...spans.map(r => r.right))
  const w = right - left + 1
  if (!left || right === width - 1 || w < pitch * 0.47 || w > pitch * 0.82)
    return
  const ends = spans.filter((_, i) => i < h * 0.2 || h - 1 - i < h * 0.2)
  if (Math.max(...ends.map(r => r.right)) - Math.min(...ends.map(r => r.left)) + 1 > pitch * 0.33)
    return
  if (!spans.some((r, i) => Math.abs((i + 0.5) / h - 0.5) <= 0.15
    && r.left === left && r.right === right && r.count >= w * 0.85))
    return
  for (let x = left + Math.ceil(pitch * 0.12); x <= right - pitch * 0.12; x++) {
    if (rows.slice(top, bottom).every(row => row[x]))
      return { x: area.x + left, y: area.y + top, w, h }
  }
}

// A dot on the form rule can touch the horizontal stroke from above.
// Follow each possible upright and keep the continuous run through it
// on each row. Only detached runs as small as a dot may be ignored.
function surnameMarkBounds(ink: Uint32Array, area: Area, pitch: number) {
  const { width, height } = area
  if (ink.length !== width * height)
    return
  for (let x = 1; x < width - 1; x++) {
    let run = 0
    let longest = 0
    for (let y = 0; y < height; y++) {
      run = ink[y * width + x] ? run + 1 : 0
      longest = Math.max(longest, run)
    }
    if (longest < pitch * 0.6 || longest > pitch * 0.92)
      continue
    const isolated = new Uint32Array(ink.length)
    let clean = true
    for (let y = 0; y < height && clean; y++) {
      const offset = y * width
      for (let col = 0; col < width; col++) {
        if (!ink[offset + col])
          continue
        const start = col
        while (col < width && ink[offset + col])
          col++
        if (start <= x && x < col)
          isolated.fill(1, offset + start, offset + col)
        else if (col - start > pitch * 0.2 || (start === x + 1 || col === x))
          clean = false
      }
    }
    if (clean) {
      const bounds = crossBounds(isolated, area, pitch)
      if (bounds)
        return bounds
    }
  }
}

/** The line decoder may drop a cross which the page read as one extra
 * character. Check that cell against the pitch of both words. */
export function printedCross(words: readonly OcrWord[], field: { x: number, y: number, w: number, h: number },
  size: { width: number, height: number }, whole: string | null, line: { text: string | null, confidence: number },
  suggestion: string, project: (area: Area) => Uint32Array) {
  if (!whole || field.x > size.width * 0.3 || line.confidence < 80)
    return
  const [family, raw, extra] = whole.split(' ')
  const [surname, given, more] = suggestion.split(' ')
  if (!family || !raw || extra !== undefined || more !== undefined || !surname
    || !given || !/^\p{Lu}\p{Ll}{3,}$/u.test(given))
    return
  const markedFamily = family !== surname
  // A tilted row may be segmented into separate word boxes. Only follow
  // the offset when the page actually read the plus and the close-up
  // agrees on every letter before the final mark.
  const explicit = !markedFamily && raw === given + '+' && line.confidence >= 90
    && (line.text === suggestion || line.text === whole || line.text === suggestion + 'e')
  if (markedFamily) {
    if (!/^\p{Lu}\p{Ll}{3,}$/u.test(surname) || family.slice(0, -1) !== surname || !/[«»†*+]$/.test(family)
      || line.text !== family + ' ' + given || (raw !== given && raw !== given + '-'))
      return
  }
  else {
    const stem = raw.slice(0, -1)
    if ((!explicit && line.text !== whole && line.text !== suggestion) || raw.length !== given.length + 1
      || (stem !== given && !editDistance1(stem, given)))
      return
  }
  const label = words.find(r => r.text === family && r.top >= field.y && r.top + r.height <= field.y + field.h
    && r.left >= field.x && r.left + r.width <= field.x + field.w)
  if (!label)
    return
  const following = words.filter((r) => {
    if (r.left < label.left + label.width || r.left >= field.x + field.w)
      return false
    if (!explicit)
      return r.top === label.top && r.height === label.height
    const overlap = Math.min(r.top + r.height, label.top + label.height) - Math.max(r.top, label.top)
    return Math.min(r.height, label.height) >= Math.max(r.height, label.height) * 0.85
      && overlap >= Math.min(r.height, label.height) * 2 / 3
  })
  const word = following[0]
  if (!word || following.length !== 1 || word.text !== raw || word.conf < 70)
    return
  if (explicit && (word.conf < 90 || label.conf < 90 || word.top < field.y || word.top + word.height > field.y + field.h
    || word.left + word.width > field.x + field.w))
    return
  if (markedFamily) {
    const pitch = label.width / family.length
    if (label.conf < 70 || word.left + word.width > field.x + field.w || pitch < size.width * 0.006
      || pitch > size.width * 0.0095 || Math.abs(word.width / given.length - pitch) > pitch * 0.16)
      return
    const width = Math.round(1.2 * pitch)
    const x = label.left + label.width - Math.round(1.1 * pitch)
    const area = { x, y: label.top, width, height: label.height }
    if (x < 0 || x + width > Math.min(word.left, size.width) || area.y < 0 || area.y + area.height > size.height)
      return
    const bounds = surnameMarkBounds(project(area), area, pitch)
    if (bounds)
      return { text: surname + '+ ' + given, bounds }
    return
  }
  const pitch = word.width / raw.length
  if (pitch < size.width * 0.006 || pitch > size.width * 0.0095 || Math.abs(label.width / family.length - pitch) > pitch * 0.16)
    return
  const width = Math.round(1.25 * pitch)
  const x = word.left + word.width + Math.round(pitch / 2) - width
  const area = { x, y: word.top, width, height: Math.round(word.height * (explicit ? 0.8 : 0.68)) }
  if (x < 0 || x + width > Math.min(field.x + field.w, size.width) || area.y < 0 || area.y + area.height > size.height)
    return
  const bounds = crossBounds(project(area), area, pitch)
  if (bounds)
    return { text: suggestion + '+', bounds }
}

// A comma touching the guide has a broad head and a narrow descending
// stroke that bends left. Inspect the final typewriter cell in isolation.
function hasCommaTail(ink: Uint32Array, width: number, height: number) {
  if (ink.length !== width * height)
    return false
  const rows = Array.from({ length: height }, (_, i) => ink.subarray(i * width, (i + 1) * width))
  const bottom = rows.findLastIndex(row => row.some(Boolean))
  if (bottom < height * 0.6 || bottom >= height - 1)
    return false
  let top = bottom
  while (top && rows[top - 1]!.some(Boolean))
    top--
  const h = bottom - top + 1
  if (h < width * 0.4 || h > width * 0.72)
    return false
  const spans = rows.slice(top, bottom + 1).map(row => ({
    left: row.findIndex(Boolean),
    right: row.findLastIndex(Boolean),
    count: row.filter(Boolean).length,
  }))
  const middle = Math.ceil(h * 0.6)
  const head = Math.max(...spans.slice(0, middle).map(s => s.count))
  const tail = spans.slice(middle)
  if (head < width * 0.22 || head > width * 0.55
    || tail.some(s => s.count > head * 0.65 || s.right - s.left + 1 !== s.count))
    return false
  const base = tail.at(-1)!
  return base.right <= tail[0]!.right - width * 0.07 && base.left > 0
    && spans.every((s, i) => !i || (s.left <= spans[i - 1]!.right + 1 && s.right >= spans[i - 1]!.left - 1))
}

/** Preserve a comma after the surname or given name when the page
 * and the original close-up agree on its placement. */
export function finalNameComma(words: readonly OcrWord[], field: { x: number, y: number, w: number, h: number },
  whole: string | null, line: { text: string | null, rawText: string, confidence: number }, suggestion: string,
  project?: (area: Area) => Uint32Array) {
  if (line.confidence < 90 || !line.text || !whole)
    return
  const pair = /^(\p{Lu}\p{Ll}{2,}) (\p{Lu}\p{Ll}{2,})$/u.exec(suggestion)
  if (!pair)
    return
  const family = pair[1]!
  const given = pair[2]!
  const contained = (word: OcrWord) => word.left >= field.x && word.left + word.width <= field.x + field.w
    && word.top >= field.y && word.top + word.height <= field.y + field.h
  if (line.text !== suggestion) {
    // A combined suggestion can take one intact word from each
    // reading and lose their shared punctuation in the process.
    const pattern = /^(\p{Lu}\p{Ll}{2,}), (\p{Lu}\p{Ll}{2,})$/u
    const page = pattern.exec(whole)
    const close = pattern.exec(line.text)
    if (!page || !close || line.rawText.trim() !== line.text)
      return
    const supported = (text: string, a: string, b: string) =>
      (text === a || text === b) && a.length === b.length && (a === b || editDistance1(a, b))
    if (!supported(family, page[1]!, close[1]!) || !supported(given, page[2]!, close[2]!))
      return
    const left = words.find(w => w.text === page[1] + ',' && w.conf >= 80 && contained(w))
    if (!left)
      return
    const [right, extra] = words.filter(w => w !== left && contained(w) && w.top === left.top && w.height === left.height)
    if (right && !extra && right.text === page[2] && right.conf >= 80 && right.left > left.left + left.width)
      return family + ', ' + given
    return
  }
  const inside = (word: OcrWord) => word.conf >= 90 && contained(word)
  if (line.rawText === suggestion + ',' && (whole === given + ',' || whole === line.rawText)
    && words.some(word => inside(word) && word.text === given + ','))
    return line.rawText

  if (!project || !line.rawText.trimEnd().endsWith(given + ',') || cleanHtrNameReading(line.rawText) !== suggestion)
    return
  const page = whole.replace(/^(?:zu)?name[:®]?\s+/i, '')
  const last = page.split(' ').at(-1)!
  if (!last.startsWith(given) || !/^\.*,\.*$/.test(last.slice(given.length))
    || page !== family + ' ' + last)
    return
  const candidates = words.filter(word => inside(word) && word.text === last)
  const word = candidates[0]
  if (!word || candidates.length !== 1)
    return
  const pitch = Math.round(word.width / (given.length + 1))
  if (pitch < 12 || word.height < pitch * 1.5 || word.height > pitch * 3.5
    || !words.some(w => inside(w) && w.top === word.top && w.height === word.height && w.left + w.width <= word.left
      && w.text === family && Math.abs(w.width / family.length - pitch) <= pitch * 0.16))
    return
  const area = { x: word.left + word.width - pitch, y: word.top, width: pitch, height: word.height }
  if (hasCommaTail(project(area), pitch, word.height))
    return suggestion + ','
}
