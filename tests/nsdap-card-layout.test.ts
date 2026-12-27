import { expect, test } from 'bun:test'
import { locateNameRegions } from '../app/Lib/nsdap-card-layout'

const size = { width: 1200, height: 1600 }
const pattern = /^(?:zu)?name/i
function box(text: string, left: number, top: number) {
  return { text, left, top, width: 45, height: 25, conf: 84 }
}

test('two cards keep their own name evidence despite reversed OCR order', () => {
  const bottom = [box('Name', 220, 850), box('Two', 410, 850)]
  const top = [box('Name:', 220, 200), box('One', 470, 198), box('Other', 640, 200)]
  const regions = locateNameRegions([...bottom, ...top, top[0]!], size, pattern)
  expect(regions.map(r => [r.position, r.fieldOcr])).toEqual([[1, 'One'], [2, 'Two']])
  expect(locateNameRegions(bottom, size, pattern)[0]?.position).toBe(2)
})

test('centered and handwritten forms use the correct column at different raster sizes', () => {
  const region = locateNameRegions([box('Zuname', 510, 520), box('Test', 913, 514)], size, pattern)[0]!
  expect(region.position).toBe(1)
  expect(region.fieldOcr).toBe('Test')
  expect(region.bounds!.x + region.bounds!.w).toBeGreaterThan(950)
  const doubled = locateNameRegions([box('Zuname', 1020, 1040)], { width: 2400, height: 3200 }, pattern)
  expect(Math.abs(doubled[0]!.bounds!.w - region.bounds!.w * 2)).toBeLessThanOrEqual(1)
})

test('label width, repeated addresses and border noise cannot select the wrong name', () => {
  const anchor = box('Name:', 245, 212)
  const noise = [box('Wohnung', 660, 396), box('Name', 14, 134), box('Wohnung', 644, 861)]
  expect(locateNameRegions(noise, size, pattern)).toEqual([])
  const original = locateNameRegions([anchor, ...noise], size, pattern)
  expect(original).toHaveLength(1)
  expect(locateNameRegions([{ ...anchor, width: 12 }], size, pattern)[0]?.bounds).toEqual(original[0]?.bounds)
  expect(original[0]!.bounds!.w).toBeGreaterThan(360)
})
