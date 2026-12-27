import type { PngDimensions } from './nsdap-htr-preprocess'
import type { OcrWord } from './nsdap-ocr'

export interface FieldRegion {
  label: OcrWord
  position?: 1 | 2
  bounds?: { x: number, y: number, w: number, h: number }
  fieldOcr?: string
}

type Band = 'upper' | 'center' | 'lower'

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
  for (const word of words) {
    const left = word.left / width
    const top = word.top / height
    const handwritten = left >= 0.34 && left <= 0.51
    const typed = left >= 0.09 && left <= 0.27
    let y = top
    let x = left
    let rank = 0
    if ((typed || handwritten) && (pattern.test(word.text)
      || (typed && /^(?:nme|[gk]ame|nam|nm:|ame)[.:,]*$/i.test(word.text))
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

    const slot = band(y)
    if (!slot)
      continue
    const previous = found.get(slot)
    if (previous && (previous.rank > rank || (previous.rank === rank && previous.region.label.conf >= word.conf)))
      continue

    const wide = handwritten && rank >= 3
    const start = x + (wide ? 0.023 : 0.012)
    const end = Math.min(0.96, x + (wide ? 0.418 : slot === 'center' ? 0.388 : 0.314))
    const bounds = {
      x: Math.round(start * width),
      y: Math.round((y - (wide ? 0.026 : 0.019)) * height),
      w: Math.round((end - start) * width),
      h: Math.round((wide ? 0.056 : 0.043) * height),
    }
    const fieldOcr = words.filter((w) => {
      const mid = (w.left + w.width / 2) / width
      return w !== word && mid >= start && mid < end && w.top / height >= y - 0.02 && w.top / height <= y + 0.011
    }).sort((a, b) => a.left - b.left).map(w => w.text).join(' ').slice(0, 500)
    found.set(slot, {
      rank,
      region: { position: slot === 'lower' ? 2 : 1, label: word, bounds, fieldOcr },
    })
  }

  const upper = found.get('upper')
  const lower = found.get('lower')
  const center = found.get('center')
  if (center && center.rank > Math.max(upper?.rank ?? 0, lower?.rank ?? 0))
    return [center.region]
  return [upper, lower].flatMap(item => item ? [item.region] : [])
}
