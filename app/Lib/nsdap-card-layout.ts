import type { PngDimensions } from './nsdap-htr-preprocess'
import type { OcrWord } from './nsdap-ocr'

export interface FieldRegion {
  label: OcrWord
  position?: 1 | 2
  bounds?: { x: number, y: number, w: number, h: number }
  fieldOcr?: string
}

type Band = 'upper' | 'center' | 'lower'

// Positions of printed headings relative to the name line, expressed
// in frame widths and heights. The earlier form has names on the right.
const headings = [
  { text: /^au[fs]t[er]i/i, dy: 0.103, wide: false },
  { text: /^gel[öo]sch/i, dy: 0.117, wide: false },
  { text: /^aus[fs][ci]hl/i, dy: 0.135, wide: false },
  { text: /^aufgehob/i, dy: 0.15, wide: false },
  { text: /^eingetr/i, dy: 0.089, wide: true },
  { text: /^ausgetr/i, dy: 0.114, wide: true },
  { text: /^wiedereing/i, dy: 0.135, wide: true },
]

function inferNameLines(words: OcrWord[], { width, height }: PngDimensions) {
  const anchors = words.flatMap((word) => {
    const left = word.left / width
    if (left < 0.11 || left > 0.26)
      return []
    const heading = headings.find(h => h.text.test(word.text))
    if (!heading)
      return []
    const y = word.top / height - heading.dy
    if (!band(y))
      return []
    const x = left + (heading.wide ? 0.255 : 0.002)
    return [{ word, heading, x, y }]
  })

  return anchors.flatMap(({ word, heading, x, y }) => {
    // Require another printed heading with matching geometry or visible
    // text in the predicted name line. The heading alone can be page noise.
    const pair = anchors.find(a => a.heading !== heading && heading.wide === a.heading.wide
      && Math.abs(a.x - x) < 0.01 && Math.abs(a.y - y) < 0.008)
    const name = words.find(w => Math.abs(w.top / height - y) < 0.009
      && w.left / width >= x + 0.035 && w.left / width < x + (heading.wide ? 0.35 : 0.25)
      && /\p{L}{3}/u.test(w.text))
    if (!pair && !name)
      return []
    const top = name ? name.top / height : (y + pair!.y) / 2
    return [{ word, x, y: top, wide: heading.wide }]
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

/**
 * Portrait microfilm frames hold one centered card or two stacked cards.
 * Name on the typed form ends at the column divider. On the handwritten
 * form Zuname starts near that divider and continues to the right edge.
 * Positions come from page geometry, never the order OCR returned words.
 */
export function locateNameRegions(words: OcrWord[], size: PngDimensions, pattern: RegExp): FieldRegion[] {
  const { width, height } = size
  if (width / height < 0.65 || width / height > 0.93) {
    const label = words.find(w => pattern.test(w.text))
    return label ? [{ label }] : []
  }
  const found = new Map<Band, { rank: number, region: FieldRegion }>()
  function register(word: OcrWord, x: number, y: number, wide: boolean, rank: number) {
    const slot = band(y)
    if (!slot)
      return
    const previous = found.get(slot)
    if (previous && (previous.rank > rank || (previous.rank === rank && previous.region.label.conf >= word.conf)))
      return

    // A projected line needs more room for skew and long descenders.
    const margin = rank === 0 ? 0.008 : 0
    const extraTop = rank === 0 && slot === 'center' ? 0.008 : 0
    const start = x + (wide ? 0.023 : 0.012) - margin
    const end = Math.min(0.96, x + (wide ? 0.418 : slot === 'center' ? 0.388 : 0.314))
    const bounds = {
      x: Math.round(start * width),
      y: Math.round((y - (wide ? 0.026 : 0.019) - extraTop) * height),
      w: Math.round((end - start) * width),
      h: Math.round(((wide ? 0.056 : 0.043) + margin + extraTop) * height),
    }
    const fieldOcr = rank === 0 ? undefined : words.filter((w) => {
      const mid = (w.left + w.width / 2) / width
      return w !== word && mid >= start && mid < end && w.top / height >= y - 0.02 && w.top / height <= y + 0.011
    }).sort((a, b) => a.left - b.left).map(w => w.text).join(' ').slice(0, 500)
    found.set(slot, {
      rank,
      region: { position: slot === 'lower' ? 2 : 1, label: word, bounds, fieldOcr },
    })
  }
  for (const word of words) {
    const left = word.left / width
    const top = word.top / height
    const handwritten = left >= 0.34 && left <= 0.51
    const typed = left >= 0.09 && left <= 0.27
    let y = top
    let x = left
    let rank = 0
    if ((typed || handwritten) && (pattern.test(word.text)
      || (typed && (/^(?:nme|[gk]ame|nam|nm:|ame|nane|namo)[.:,?]*$/i.test(word.text)
        || /^Name\p{Lu}\p{L}{2,}/u.test(word.text)))
      || (handwritten && /^[bv]o(?:r?n|m)ame[.:,]*$/i.test(word.text)))) {
      rank = /^(?:name|zuname)[.:,]*$/i.test(word.text) ? 4 : 3
    }
    else if (typed && /^[gb]eb[.\-,]{0,3}dat/i.test(word.text)) {
      y -= 0.041
      rank = 2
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

    register(word, x, y, handwritten && rank >= 3, rank)
  }
  for (const { word, x, y, wide } of inferNameLines(words, size))
    register(word, x, y, wide, 0)

  const upper = found.get('upper')
  const lower = found.get('lower')
  const center = found.get('center')
  if (center && center.rank > Math.max(upper?.rank ?? -1, lower?.rank ?? -1))
    return [center.region]
  return [upper, lower].flatMap(item => item ? [item.region] : [])
}
