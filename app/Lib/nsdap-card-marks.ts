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

/** The line decoder may drop a cross which the page read as one extra
 * letter. Inspect just that final cell, above the dotted form rule. */
export function printedCross(words: readonly OcrWord[], field: { x: number, y: number, w: number, h: number },
  size: { width: number, height: number }, whole: string | null, line: { text: string | null, confidence: number },
  suggestion: string, project: (area: Area) => Uint32Array) {
  if (!whole || field.x > size.width * 0.3 || line.confidence < 80 || (line.text !== whole && line.text !== suggestion))
    return
  const [family, raw, extra] = whole.split(' ')
  const [surname, given, more] = suggestion.split(' ')
  if (!family || !raw || extra !== undefined || more !== undefined || family !== surname
    || !given || !/^\p{Lu}\p{Ll}{3,}$/u.test(given) || raw.length !== given.length + 1)
    return
  const stem = raw.slice(0, -1)
  if (stem !== given && !editDistance1(stem, given))
    return
  const label = words.find(r => r.text === family && r.top >= field.y && r.top + r.height <= field.y + field.h
    && r.left >= field.x && r.left + r.width <= field.x + field.w)
  if (!label)
    return
  const following = words.filter(r => r.top === label.top && r.height === label.height
    && r.left >= label.left + label.width && r.left < field.x + field.w)
  const word = following[0]
  if (!word || following.length !== 1 || word.text !== raw || word.conf < 70)
    return
  const pitch = word.width / raw.length
  if (pitch < size.width * 0.006 || pitch > size.width * 0.0095 || Math.abs(label.width / family.length - pitch) > pitch * 0.16)
    return
  const width = Math.round(1.25 * pitch)
  const x = word.left + word.width + Math.round(pitch / 2) - width
  const area = { x, y: word.top, width, height: Math.round(word.height * 0.68) }
  if (x < 0 || x + width > Math.min(field.x + field.w, size.width) || area.y < 0 || area.y + area.height > size.height)
    return
  const bounds = crossBounds(project(area), area, pitch)
  if (bounds)
    return { text: suggestion + '+', bounds }
}

/** A final comma is normally removed with noise around the strip.
 * Keep it in the suggestion when both scales agree on the given name
 * and its punctuation, even if the heading swallowed the surname. */
export function finalNameComma(words: readonly OcrWord[], field: { x: number, y: number, w: number, h: number },
  whole: string | null, line: { text: string | null, rawText: string, confidence: number }, suggestion: string) {
  if (line.confidence < 90 || line.text !== suggestion || line.rawText !== suggestion + ',')
    return
  const given = /^\p{Lu}\p{Ll}{2,} (\p{Lu}\p{Ll}{2,})$/u.exec(suggestion)?.[1]
  if (!given || (whole !== given + ',' && whole !== line.rawText))
    return
  if (words.some(word => word.conf >= 90 && word.text === given + ','
    && word.left >= field.x && word.left + word.width <= field.x + field.w
    && word.top >= field.y && word.top + word.height <= field.y + field.h))
    return line.rawText
}
