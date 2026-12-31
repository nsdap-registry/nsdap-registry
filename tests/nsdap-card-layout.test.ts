import { expect, test } from 'bun:test'
import { frameOcrEvidence, handwritingRow, joinedNumberChecks, locateNameRegions, locateSurnameRegions, nameHeading, pairedSurnameBounds, printedNameSpacing, typedGivenBounds, typedNameRow, typewriterRetry } from '../app/Lib/nsdap-card-layout'

const size = { width: 1200, height: 1600 }
const pattern = /^(?:zu)?name(?:[.:]|$)/i
function box(text: string, left: number, top: number) {
  return { text, left, top, width: 45, height: 25, conf: 84 }
}

test('a fused name on a short application form needs the full grid and the address boundary', () => {
  const header = [{ ...box('_Afam', 249, 180), width: 142 }, box('einulf', 438, 180)]
  const grid = [box('Aufunhme', 238, 314), box('beantragt', 287, 314), box('Wohnunge', 627, 314),
    box('Gestrichen', 240, 471), box('wegen”', 308, 471), box('Zurückgenommen?', 241, 540)]
  const words = [...header, ...grid]
  const lower = [box('Name:', 187, 876), box('Sommer', 286, 876), box('Anna', 410, 876)]
  const find = (items: typeof words) => frameOcrEvidence([...lower, ...items], size).names
  const names = find(words.toReversed())
  expect(names.map(n => n.position)).toEqual([1, 2])
  expect(names[0]!.text).toBeNull()
  expect(names[1]).toEqual(find([])[0]!)
  const area = names[0]!.bounds
  expect(area.x).toBeLessThan(249)
  expect(area.x + area.w).toBeGreaterThan(483)
  expect(area.x + area.w).toBeLessThan(627)
  expect(area.y).toBeLessThan(180)
  expect(area.y + area.h).toBeGreaterThan(205)
  for (const omitted of words)
    expect(find(words.filter(w => w !== omitted))).toEqual(find([]))
  for (const moved of words)
    expect(find(words.map(w => w === moved ? { ...w, top: w.top + 32 } : w))).toEqual(find([]))
  expect(find(words.map(w => w === header[0] ? { ...w, width: 45 } : w))).toEqual(find([]))
  expect(find(words.map(w => w.text === 'Wohnunge' ? { ...w, left: 682 } : w))).toEqual(find([]))
})

test('a damaged cancellation heading needs the address grid and a single aligned name pair', () => {
  const row = [box('Weber', 290, 248), box('Anna', 414, 248)]
  const grid = [box('@eftrigen', 233, 517), box('wegen“', 289, 517), box('Wohnng:', 621, 569),
    box('Monatsmeldg.', 618, 635), box('Gau:', 686, 635)]
  const lower = [...row, ...grid].map(w => ({ ...w, top: w.top + 580, left: w.left - 12 }))
  const find = (...words: typeof row) => frameOcrEvidence(words, size).names
  const both = find(...grid, ...row, ...lower)
  expect(both.map(n => [n.position, n.text])).toEqual([[1, null], [2, null]])
  const b = both[0]!.bounds
  expect(b.x).toBeLessThan(row[0]!.left)
  expect(b.x + b.w).toBeGreaterThan(row[1]!.left + row[1]!.width)
  expect(b.x + b.w).toBeLessThan(grid[2]!.left)
  expect(b.y).toBeLessThan(248)
  expect(b.y + b.h).toBeGreaterThan(273)
  for (const missing of [...row, ...grid]) {
    const words = [...row, ...grid].filter(w => w !== missing)
    expect(find(...words, ...lower).map(n => n.position)).toEqual([2])
  }
  const joined = { ...box('Anna|', 414, 248), width: 172 }
  expect(find(...grid, row[0]!, { ...joined, text: 'Anna', width: 192 })).toEqual([])
  const area = find(...grid, row[0]!, joined)[0]!.bounds
  expect(area.x + area.w).toBeLessThanOrEqual(586)
  expect(area.x + area.w).toBeGreaterThan(565)
  expect(find(...grid, ...row, ...row.map(w => ({ ...w, top: 237 })))).toEqual([])
  expect(find(...grid, row[0]!, box('Anna', 637, 248))).toEqual([])
  expect(find(...grid.map(w => w.text === 'Gau:' ? { ...w, top: 682 } : w), ...row)).toEqual([])
  expect(find(...grid, ...row, box('Name:', 227, 245))[0]!.text).toBe('Weber Anna')
})

test('paired surname crops split overlapping OCR boxes without expanding into other rows', () => {
  const birth = { ...box('Geborene:', 649, 1726), width: 92, height: 43 }
  const married = { ...box('Verehlichte:', 646, 1759), width: 108, height: 24 }
  const words = [box('Otto', 800, 1668), married, birth, box('Zahorzan', 908, 1775)]
  const upper = pairedSurnameBounds('geborene', birth, words, 3)!
  const lower = pairedSurnameBounds('verehelichte', married, words, 3)!
  expect(upper.y).toBe(1726)
  expect(upper.y + upper.h).toBe(lower.y)
  expect(lower.y).toBeGreaterThan(1759)
  expect(lower.y + lower.h).toBe(1783)
  expect(upper.x).toBeLessThanOrEqual(741)
  expect(upper.x + upper.w).toBe(741 + 3 * birth.width)
})

test('only a neighboring printed label on the same card can set the boundary', () => {
  const upper = { ...box('Geborene:', 723, 1634), width: 93, height: 37 }
  const lower = { ...box('Yerehlichte:', 722, 1670), width: 96, height: 23 }
  const otherCard = { ...lower, text: 'Verehlichte:', top: 490 }
  const find = (words: typeof lower[]) => pairedSurnameBounds('geborene', upper, words, 3)
  expect(find([otherCard, lower])?.h).toBe(37)
  expect(find([otherCard])).toBeUndefined()
  expect(find([{ ...lower, left: 1120 }])).toBeUndefined()
  expect(find([{ ...lower, top: 1632 }])).toBeUndefined()
  expect(find([{ ...lower, height: 300 }])).toBeUndefined()
  expect(pairedSurnameBounds('profession', lower, [upper], 3)).toBeUndefined()
  expect(pairedSurnameBounds('verehelichte', lower, [{ ...upper, text: 'Geboren:' }], 3)?.h).toBe(22)
})

test('damaged surname headings require a matching neighbor and a shared boundary', () => {
  const frame = { width: 2340, height: 3030 }
  const find = (words: ReturnType<typeof box>[]) => [
    ...locateSurnameRegions('geborene', words, frame, /geborene/i, 3),
    ...locateSurnameRegions('verehelichte', words, frame, /verehlichte/i, 3),
  ]
  for (const [first, second] of [
    [{ ...box('“Geborene:', 621, 498), width: 100, height: 38 }, { ...box('Vegehlichte:', 630, 534), width: 93, height: 23 }],
    [{ ...box('Gcberene:', 859, 382), width: 70, height: 32 }, { ...box('Derehlichte:', 858, 405), width: 86, height: 27 }],
    [{ ...box('Geberne', 660, 376), width: 74, height: 45 }, { ...box('Verehlichte', 653, 419), width: 87, height: 23 }],
  ] as const) {
    const regions = find([second, first])
    expect(regions).toMatchObject([{ label: first, position: 1 }, { label: second, position: 1 }])
    const upper = regions[0]!.bounds!
    expect(upper.y + upper.h).toBe(regions[1]!.bounds!.y)
  }
  const damaged = { ...box('Gcberene:', 859, 382), width: 70, height: 32 }
  expect(find([damaged])).toEqual([])
  expect(find([damaged, { ...box('Derehlichte:', 858, 1760), width: 86 }])).toEqual([])
  expect(locateSurnameRegions('geborene', [damaged, { ...box('Derehlichte:', 858, 405), width: 86 }], frame, /^Other$/, 3)).toEqual([])
})

test('a lone surname heading must not expand into occupation and birth rows', () => {
  const label = { ...box('Verehlichtes', 575, 466), width: 96, height: 23 }
  const occupation = { ...box('Stenotypistin', 785, 422), width: 257, height: 49 }
  const frame = { width: 2299, height: 2987 }
  const get = (word: typeof label) =>
    locateSurnameRegions('verehelichte', [word, occupation, box('Geb-Datum', 361, 476)], frame, /verehlichte/i, 3)
  const bounds = get(label)[0]!.bounds!
  expect(bounds.y).toBeGreaterThanOrEqual(occupation.top + occupation.height)
  expect(bounds.y + bounds.h).toBe(label.top + label.height)
  expect(bounds.x).toBeLessThanOrEqual(label.left + label.width)
  expect(get({ ...label, height: 96 })).toEqual([])
  expect(get({ ...label, top: 438 })).toEqual([])
  const dateLine = { ...box('1071ET20Gu.0nDe', 550, 476), width: 428, height: 57 }
  expect(locateSurnameRegions('verehelichte', [label, occupation, dateLine], frame, /verehlichte/i, 3)).toEqual([])
  const birth = { ...box('Geborene:', 713, 1730), width: 72, height: 38 }
  const place = { ...box('hanennelbold', 731, 1750), width: 342, height: 77 }
  const [region] = locateSurnameRegions('geborene', [birth, place], frame, /geborene/i, 3)
  expect(region?.bounds).toMatchObject({ y: 1730, h: 20 })
})

test('a short heading cannot cut a word in half or pull in the next column', () => {
  const frame = { width: 2342, height: 3020 }
  const first = { ...box('Geberne', 660, 376), width: 74, height: 45 }
  const second = { ...box('Verehlichte', 653, 419), width: 87, height: 23 }
  const value = { ...box('Fabrearbe', 822, 376), width: 169, height: 45 }
  const address = { ...box('Wohnung:', 1196, 341), width: 241, height: 69 }
  const edge = (word: typeof value) => {
    const [region] = locateSurnameRegions('geborene', [first, second, address, word], frame, /geborene/i, 3)
    return region!.bounds!.x + region!.bounds!.w
  }
  expect(edge(value)).toBeGreaterThan(value.left + value.width)
  expect(edge({ ...value, top: 435 })).toBe(956)
  expect(edge({ ...value, left: 940, width: 390 })).toBeLessThan(address.left)
  expect(edge({ ...value, text: 'Wohnung:' })).toBe(956)
})

test('a value joined to a surname heading needs a separate aligned label for scale', () => {
  const frame = { width: 2288, height: 3040 }
  const joined = { ...box('"Geborene:O', 681, 1630), width: 187, height: 37 }
  const lower = { ...box('Verehlichte', 685, 1663), width: 84, height: 23 }
  const address = { ...box('Ortsgr:', 1215, 1610), width: 88, height: 48 }
  const find = (words: typeof joined[]) => locateSurnameRegions('geborene', [joined, address, ...words], frame, /geborene/i, 3)
  const region = find([lower])[0]!
  expect(region.label).toBe(joined)
  expect(region.bounds).toEqual({ x: 759, y: 1630, w: 258, h: 35 })
  expect(region.position).toBe(2)
  expect(find([])).toEqual([])
  expect(find([{ ...lower, top: 463 }])).toEqual([])
  expect(find([lower, { ...lower, left: 689 }])).toEqual([])
  expect(find([{ ...lower, text: 'Verehlichte:Müller' }])).toEqual([])
})

test('keep a long value attached to the married heading without rewriting the label', () => {
  const frame = { width: 2288, height: 3040 }
  const birth = { ...box('Geborene:', 681, 1630), width: 84, height: 30 }
  const lower = { ...box('Verehlichte:Müller', 685, 1663), width: 360, height: 23 }
  const words = [lower, birth]
  const [region] = locateSurnameRegions('verehelichte', words, frame, /verehlichte/i, 3)
  expect(region!.label).toBe(lower)
  expect(region!.bounds!.x).toBeLessThan(770)
  expect(region!.bounds!.x + region!.bounds!.w).toBe(lower.left + lower.width)
  expect(lower.width).toBe(360)
})

test('a broad configured surname strip still ends before the address heading', () => {
  const frame = { width: 2288, height: 3040 }
  const birth = { ...box('Geborene:', 681, 1630), width: 85, height: 37 }
  const address = { ...box('Wohnung:', 1160, 1584), width: 94, height: 48 }
  const [region] = locateSurnameRegions('geborene', [birth, address], frame, /geborene/i, 8)
  expect(region!.bounds!.x + region!.bounds!.w).toBeLessThan(address.left)
})

test('recover a short birth heading only between matching rows with a separate value', () => {
  const frame = { width: 2283, height: 2982 }
  const label = { ...box('Gebene:', 592, 1689), width: 91, height: 50 }
  const name = { ...box('Namer', 381, 1628), width: 87, height: 80 }
  const given = { ...box('Walter', 957, 1628), width: 99, height: 80 }
  const value = { ...box('Dreher', 911, 1689), width: 108, height: 50 }
  const date = { ...box('Geb-Drum:', 381, 1727), width: 125, height: 82 }
  const address = { ...box('Ortsgr:', 1120, 1672), width: 92, height: 62 }
  const evidence = [name, value, date, address]
  const find = (words: typeof label[], pattern = /geborene/i) =>
    locateSurnameRegions('geborene', [label, given, ...words], frame, pattern, 3)
  const [region] = find(evidence)
  expect(region?.position).toBe(2)
  expect(region?.bounds).toMatchObject({ x: 677, y: 1689, h: 38 })
  expect(region!.bounds!.x + region!.bounds!.w).toBeGreaterThan(value.left + value.width)
  expect(region!.bounds!.x + region!.bounds!.w).toBeLessThan(address.left)
  for (const word of evidence)
    expect(find(evidence.filter(w => w !== word))).toEqual([])
  expect(find(evidence, /^Other$/)).toEqual([])
  expect(find([{ ...name, top: 435 }, value, date, address])).toEqual([])
  expect(find([name, { ...value, top: date.top }, date, address])).toEqual([])
  expect(find([name, { ...value, text: '12.04' }, date, address])).toEqual([])
})

test('whole-frame OCR preserves every word and orders names by physical position', () => {
  const bottom = [box('Name:Weiß', 220, 850), box('Max', 410, 850)]
  const top = [box('Name:', 220, 200), box('Hahn', 334, 200), box('Anna', 442, 200)]
  const words = [...bottom, box('Wohnung:', 631, 199), ...top]
  const evidence = frameOcrEvidence(words, size)
  expect(evidence.words).toEqual(words)
  expect(evidence.size).toEqual(size)
  expect(evidence.names.map(n => [n.position, n.text])).toEqual([[1, 'Hahn Anna'], [2, 'Weiß Max']])
  expect(frameOcrEvidence(bottom, size).names[0]?.position).toBe(2)
  const slip = frameOcrEvidence([...top, box('Hinweis', 200, 400), box('siehe', 250, 400), box('unter', 300, 400)], size)
  expect(slip.possible_reference).toBe(true)
  expect(slip.names).toEqual([])
  const stamped = [...top, box('APO', 180, 461), box('Yh2', 238, 461), box('US-ARY', 301, 461)]
  expect(frameOcrEvidence(stamped, size)).toMatchObject({ words: stamped, possible_reference: true, names: [] })
})

test('a warning card heading belongs only to the card directly below it', () => {
  const upper = box('Zuname', 510, 200)
  const lower = box('Zuname', 510, 850)
  const warning = { ...box('WARNUNGSKARTE', 270, 164), width: 180 }
  const cards = (...extra: typeof upper[]) => frameOcrEvidence([upper, lower, ...extra], size)
  const result = cards(warning)
  expect(result.warning_cards).toEqual([{ position: 1, text: 'WARNUNGSKARTE', confidence: 84, bounds: { x: 270, y: 164, w: 180, h: 25 } }])
  expect(result.names).toEqual(cards().names)
  expect(cards({ ...warning, top: 814 }).warning_cards[0]?.position).toBe(2)
  expect(cards({ ...warning, top: 470 }, box('Warnungskarte', 270, 164)).warning_cards).toEqual([])
  expect(cards({ ...warning, left: 790 }).warning_cards).toEqual([])
})

test('a projected typed row separates a damaged heading from the surname beside it', () => {
  function read(text: string, left = 200) {
    const fused = { ...box(text, left, 200), width: 126 }
    const words = [fused, box('Heinrich', 410, 200), box('Wohnung:', 600, 200)]
    const result = frameOcrEvidence(words, size)
    expect(result.words[0]?.text).toBe(text)
    return result.names[0]?.text
  }
  expect(read('Namo:Weiß')).toBe('Weiß Heinrich')
  expect(read('Kame:.Ahrent')).toBe('Ahrent Heinrich')
  expect(read('Dr.Erich')).toBe('Dr.Erich Heinrich')
  expect(read('Kame:Ahrent', 285)).toBe('Kame:Ahrent Heinrich')
  expect(read('Namo:17')).toBe('Namo:17 Heinrich')
})

test('typed name suggestions exclude stray marks at the edges and preserve raw words', () => {
  for (const family of ['„Hahn', '‚Hahn', '"Hahn', '.Hahn', '_Hahn']) {
    const words = [box('Name:', 220, 200), box(family, 305, 200), box('Anna', 400, 200), box('*', 482, 200), box('*', 510, 200)]
    const evidence = frameOcrEvidence(words, size)
    expect(evidence.names[0]?.text).toBe('Hahn Anna')
    expect(evidence.words.map(w => w.text)).toEqual(['Name:', family, 'Anna', '*', '*'])
  }
  for (const family of ['D’Angelo', 'O\'Neill', 'Dr.', 'v.', 'Müller-Lüdenscheidt']) {
    const row = [box('Name:', 220, 200), box(family, 300, 200), box('Anna', 418, 200), box('I.', 482, 200)]
    expect(frameOcrEvidence(row, size).names[0]?.text).toBe(family + ' Anna I.')
  }
})

test('dotted rules separate a typed surname and full given name without changing the OCR words', () => {
  for (const [line, expected] of [
    ['Adamek Klaus--', 'Adamek Klaus'],
    ['. Adametz..Susanne', 'Adametz Susanne'],
    ['Adamietz Berthold.', 'Adamietz Berthold'],
    ['Ahlborn . Rudolf', 'Ahlborn Rudolf'],
    ['Allers — Anneliese', 'Allers Anneliese'],
    ['Adams W.', 'Adams W.'],
    ['Adams Wilh.', 'Adams Wilh.'],
    ['Adams Karl-', 'Adams Karl-'],
    ['Adams Karl-Heinz', 'Adams Karl-Heinz'],
    ['Adams Karl I.', 'Adams Karl I.'],
    ['Dr. Anna', 'Dr. Anna'],
    ['Adams.Karl', 'Adams.Karl'],
  ] as const) {
    const words = [box('Name:', 220, 200), ...line.split(' ').map((w, i) => box(w, 295 + i * 75, 200))]
    const evidence = frameOcrEvidence(words, size)
    expect(evidence.names[0]?.text).toBe(expected)
    expect(evidence.words.slice(1).map(w => w.text).join(' ')).toBe(line)
  }
})

test('full pages keep typed occupations beside their own card without expanding abbreviations', () => {
  const top = [box('Name:', 220, 200), box('Hahn', 334, 200), box('Anna', 442, 200)]
  const bottom = [box('Name:Weiß', 220, 850), box('Max', 410, 850)]
  const upper = { ...box('Lehrerin', 420, 230), conf: 99, width: 91 }
  const lower = { ...box('Kfm.', 225, 879), conf: 95 }
  const words = [lower, ...bottom, upper, ...top]
  const readings = frameOcrEvidence(words, size).occupations
  expect(readings).toEqual([
    { position: 1, text: 'Lehrerin', confidence: 99, bounds: { x: 420, y: 230, w: 91, h: 25 } },
    { position: 2, text: 'Kfm.', confidence: 95, bounds: { x: 225, y: 879, w: 45, h: 25 } },
  ])
  expect(frameOcrEvidence([...bottom, lower], size).occupations).toEqual(readings.slice(1))
  const centered = [...top, upper].map(w => ({ ...w, top: w.top + 300 }))
  expect(frameOcrEvidence(centered, size).occupations[0]?.position).toBe(1)
})

test('whole-page occupations exclude names, neighboring fields and uncertain fragments', () => {
  const name = [box('Name:', 220, 200), box('Hahn', 334, 200), box('Anna', 442, 200)]
  const job = { ...box('Bauer', 403, 231), conf: 99 }
  const read = (...row: typeof job[]) => frameOcrEvidence([...name, ...row], size).occupations
  expect(read(job)[0]?.text).toBe('Bauer')
  expect(read(job, box('Geborene:', 293, 231))).toEqual([])
  expect(read(job, box('Wohnung:', 300, 227))).toEqual([])
  expect(read(job, { ...job, left: 223, text: 'Lehrer' })).toEqual([])
  expect(read(job, box('Z.', 340, 231))).toEqual([])
  expect(read(job, box('und', 470, 231))).toEqual([])
  expect(read(job, box('Hinweis', 200, 400), box('siehe', 250, 400), box('unter', 300, 400))).toEqual([])
  for (const change of [
    { top: 200 }, { top: 266 }, { top: 890 }, { left: 675 }, { width: 0 },
    { conf: 80 }, { text: 'Tergmann' }, { text: 'Kfm' }, { text: 'Bauer-Straße' },
  ])
    expect(read({ ...job, ...change })).toEqual([])
  expect(frameOcrEvidence([box('Zuname', 515, 200), { ...job, left: 663 }], size).occupations).toEqual([])
})

test('whole frames retain uncertain name locations without supplying a reading', () => {
  const words = [box('Zuname', 538, 888), box('Kern', 485, 851), box('Walter', 665, 871)]
  const { names } = frameOcrEvidence(words, size)
  expect(names[0]?.position).toBe(2)
  expect(names[0]?.bounds).toBeDefined()
  expect(names[0]?.text).toBeNull()
  expect(frameOcrEvidence([], size).names).toEqual([])
  expect(frameOcrEvidence(words, { width: 1600, height: 1200 }).names).toEqual([])
})

test('two cards keep their own name evidence despite reversed OCR order', () => {
  const bottom = [box('Name', 220, 850), box('Two', 410, 850)]
  const top = [box('Name:', 220, 200), box('One', 470, 198), box('Other', 640, 200)]
  const regions = locateNameRegions([...bottom, ...top, top[0]!], size, pattern)
  expect(regions.map(r => [r.position, r.fieldOcr])).toEqual([[1, 'One'], [2, 'Two']])
  expect(locateNameRegions(bottom, size, pattern)[0]?.position).toBe(2)
})

test('birth and married surname labels can occur on opposite cards in either OCR order', () => {
  const upper = box('Geborene:', 345, 246)
  const lower = box('Verehlichte:', 348, 854)
  const birth = { ...upper, top: 838 }
  const find = (words: typeof upper[]) => locateSurnameRegions('geborene', words, size, /geborene/i, 3)
  expect(find([lower, upper])).toMatchObject([{ position: 1, label: upper }])
  expect(locateSurnameRegions('verehelichte', [upper, lower], size, /verehlichte/i, 3))
    .toMatchObject([{ position: 2, label: lower }])
  const both = find([birth, lower, upper, { ...upper }])
  expect(both.map(r => r.position)).toEqual([1, 2])
  expect(both[1]?.bounds).toEqual(pairedSurnameBounds('geborene', birth, [lower], 3))
  expect(find([{ ...upper, top: 548 }])).toMatchObject([{ position: 1 }])
  expect(find([{ ...upper, left: 1020 }, { ...upper, top: 1350 }])).toEqual([])
  expect(find([upper, { ...upper, top: 548 }])).toEqual([])
  expect(locateSurnameRegions('geborene', [upper], { width: 1600, height: 1200 }, /geborene/i, 3)).toEqual([])
})

test('centered and handwritten forms use the correct column at different raster sizes', () => {
  const region = locateNameRegions([box('Zuname', 510, 520), box('Test', 913, 514)], size, pattern)[0]!
  expect(region.position).toBe(1)
  expect(region.fieldOcr).toBe('Test')
  expect(region.bounds!.x + region.bounds!.w).toBeGreaterThan(950)
  const doubled = locateNameRegions([box('Zuname', 1020, 1040)], { width: 2400, height: 3200 }, pattern)
  expect(Math.abs(doubled[0]!.bounds!.w - region.bounds!.w * 2)).toBeLessThanOrEqual(1)
})

test('tall portrait scans retain name, number and birth surname positions', () => {
  const words = [
    box('Name-', 171, 714), box('Schmidt', 250, 714), box('Kurt', 410, 714),
    box('Wohnung:', 582, 714), box('Geborene:', 342, 746),
    box('Nr.', 171, 804), { ...box('9050798', 237, 804), width: 82, conf: 96 }, box('Aufn.', 420, 804),
  ]
  for (const height of [1850, 1920]) {
    const portrait = { width: 1200, height }
    const evidence = frameOcrEvidence(words, portrait)
    expect(evidence.names).toMatchObject([{ position: 1, text: 'Schmidt Kurt' }])
    expect(evidence.numbers).toMatchObject([{ position: 1, digits: '9050798' }])
    expect(locateSurnameRegions('geborene', words, portrait, /^Geborene:/, 3)[0]?.position).toBe(1)
  }
  for (const height of [2000, 1200]) {
    const unsupported = { width: 1200, height }
    const evidence = frameOcrEvidence(words, unsupported)
    expect(evidence.names).toEqual([])
    expect(evidence.numbers).toEqual([])
    expect(locateSurnameRegions('geborene', words, unsupported, /^Geborene:/, 3)).toEqual([])
  }
})

test('a single-column card can place a damaged name above its exit and re-entry lines', () => {
  const find = (...words: ReturnType<typeof box>[]) => locateNameRegions(words, size, pattern)
  const row = [box('wum', 350, 578), box('Schneider', 415, 578), box('Anna', 627, 578)]
  const exit = box('Ausgetr.', 348, 742)
  const reentry = box('Wiedereingetr.', 352, 776)
  const birth = box('G.D.', 351, 616)
  const [region] = find(...row, birth, exit, reentry)
  expect(region?.position).toBe(1)
  expect(region?.bounds?.x).toBeLessThan(415)
  expect(region!.bounds!.x + region!.bounds!.w).toBeGreaterThan(672)
  expect(region!.bounds!.y + region!.bounds!.h).toBeGreaterThan(626)
  expect(region!.bounds!.y + region!.bounds!.h).toBeLessThan(birth.top + birth.height)
  expect(region?.fieldOcr).toBeUndefined()
  expect(find(...row, birth, exit)).toEqual([])
  expect(find(...row, birth, reentry)).toEqual([])
  const number = box('405959', 429, 680)
  const date = box('1.5.37', 583, 680)
  expect(find(...row, birth, reentry, number, date)[0]?.position).toBe(1)
  expect(find(...row, birth, reentry, number, { ...date, top: 684 })).toEqual([])
  expect(find(...row, birth, reentry, number)).toEqual([])
  expect(find(...row, birth, { ...exit, left: 250 }, reentry)).toEqual([])
  expect(find(...row, birth, exit, { ...reentry, top: 842 })).toEqual([])
  expect(find(...row, exit, reentry)).toEqual([])
  expect(find(row[0]!, birth, exit, reentry)).toEqual([])
  expect(find(...row, birth, exit, reentry, box('Name:', 210, 203)).map(r => r.label.top)).toEqual([203])
})

test('off-center short forms need two aligned addresses and an isolated column', () => {
  const label = box('Wn', 448, 560)
  const pair = [box('Bauer', 513, 560), { ...box('Anna', 744, 560), width: 71 }]
  const rows = [1, 2, 3, 4, 5, 8, 10].map((slot, index) =>
    box(['G', 'St', 'M', 'Ausfig', 'Wiedereingetr,', 'Wohnung', 'Wohnung'][index]!, 432, 560 + slot * 48))
  const words = [label, ...pair, ...rows]
  const [region] = locateNameRegions(words, size, nameHeading)
  expect(region?.position).toBe(1)
  const bounds = region!.bounds!
  expect(bounds.x).toBeLessThan(pair[0]!.left)
  const row = handwritingRow(pair, bounds, size)
  expect(row.x + row.w).toBeGreaterThan(815)
  expect(frameOcrEvidence(words.toReversed(), size).names[0]?.text).toBeNull()
  for (const missing of rows)
    expect(locateNameRegions(words.filter(w => w !== missing), size, nameHeading)).toEqual([])
  expect(locateNameRegions([...words, box('Stand', 153, 603)], size, nameHeading)).toEqual([])
  expect(locateNameRegions([label, pair[0]!, ...rows], size, nameHeading)).toEqual([])
  expect(locateNameRegions([...words.slice(0, -1), box('Wohnung', 432, 990)], size, nameHeading)).toEqual([])
  const left = words.map(w => ({ ...w, left: w.left - 156 }))
  const tall = words.map(w => w.top === label.top ? { ...w, height: 50 } : w)
  const full = locateNameRegions(tall, size, nameHeading)[0]!.bounds!
  expect(full.y + full.h).toBeGreaterThan(622)
  expect(full.y + full.h).toBeLessThan(640)
  left.at(-1)!.text = 'MWohnung'
  expect(locateNameRegions(left, size, nameHeading)[0]?.position).toBe(1)
  expect(locateNameRegions(left.slice(0, -1), size, nameHeading)).toEqual([])
})

test('a shifted single-column form needs the entire sequence of printed headings', () => {
  for (const long of [true, false]) {
    const offset = (slot: number) => 610 + slot * 48
    const label = box('Name:', 847, offset(0))
    const pair = [box('Meier', 934, 610), box('Anna', 1148, 610)]
    const birth = box(long ? 'G.D' : '6.D', 850, offset(1))
    const address = box('Wohnung:', 853, offset(long ? 3 : 8))
    const exit = box('Ausgetr.', 844, offset(long ? 8 : 4))
    const reentry = box(long ? 'Wiedereingetreten' : 'Wiedereingetr.', 848, offset(long ? 9 : 5))
    const find = (...others: typeof birth[]) => locateNameRegions([label, ...pair, reentry, ...others], size, nameHeading)
    const [region] = find(birth, address, exit)
    expect(region?.position).toBe(1)
    expect(region?.fieldOcr).toBeUndefined()
    const field = region!.bounds!
    expect(field.x + field.w).toBe(size.width)
    const clear = frameOcrEvidence([label, pair[0]!, box('Anna', 1090, 610), reentry, birth, address, exit], size)
    expect(clear.names).toHaveLength(1)
    expect(clear.names[0]!.atFilmEdge).toBeUndefined()
    expect(field.x).toBeLessThan(pair[0]!.left)
    const row = handwritingRow(pair, field, size)
    expect(row.x + row.w).toBe(size.width)
    expect(row.x).toBeLessThan(pair[0]!.left)
    expect(find(address, exit)).toEqual([])
    expect(find(birth, exit)).toEqual([])
    expect(find(birth, address)).toEqual([])
    expect(find(birth, address, exit, box('Stand', 220, 710))).toEqual([])
    expect(find(birth, { ...address, top: offset(6) }, exit)).toEqual([])
  }
})

test('a long form below the usual band needs its district and membership headings', () => {
  const line = [box('xne', 320, 700), box('Maria', 422, 700), box('Bauer', 577, 700)]
  const district = box('Gau:', 320, 1008)
  const membership = box('Mitgl.-Nr.', 320, 1059)
  const exit = box('Ausgetreten', 319, 1115)
  const again = box('Wiedereingetreten', 318, 1160)
  const find = (...more: typeof district[]) => locateNameRegions([...line, exit, again, ...more], size, nameHeading)
  expect(find(district, membership)[0]?.position).toBe(1)
  expect(find(district)).toEqual([])
  expect(find(membership)).toEqual([])
  expect(find(district, { ...membership, top: 1006 })).toEqual([])
  expect(find(box('Stand', 320, 806))).toEqual([])
})

test('uses the printed row spacing on enlarged single-column forms', () => {
  const line = [box('dam', 317, 601), box('Schulze', 423, 601), box('Anna', 672, 601)]
  const stand = box('Stand', 315, 709)
  const exit = box('aussen', 315, 1017)
  const reentry = box('Wiedereingetreten', 317, 1069)
  const read = (...other: typeof stand[]) => locateNameRegions([...line, ...other], size, nameHeading)
  const [region] = read(stand, exit, reentry)
  expect(region?.position).toBe(1)
  expect(region?.fieldOcr).toBeUndefined()
  expect(region!.bounds!.x + region!.bounds!.w).toBeGreaterThan(745)
  expect(region!.bounds!.y + region!.bounds!.h).toBeLessThan(stand.top)
  expect(region!.bounds!.y + region!.bounds!.h).toBeGreaterThan(line[0]!.top + 58)
  expect(read(stand, reentry)).toEqual([])
  expect(read(exit, reentry)).toEqual([])
  expect(read(stand, { ...exit, left: 451 }, reentry)).toEqual([])
  expect(read(stand, exit, { ...reentry, top: 1130 })).toEqual([])
})

test('two later addresses recover an unlabelled short form using the measured row pitch', () => {
  const pair = [box('Bauer', 388, 640), box('Anna', 605, 640)]
  const stand = box('Stan', 292, 736)
  const exit = box('Yusgetr.', 294, 839)
  const again = box('Wiedereingetr.', 293, 880)
  const address = box('Wohnung', 295, 1024)
  const last = box('Wohnung:', 296, 1120)
  const find = (...more: typeof stand[]) => locateNameRegions([...pair, exit, again, ...more], size, nameHeading)
  const [region] = find(stand, address, last)
  expect(region?.position).toBe(1)
  expect(region?.fieldOcr).toBeUndefined()
  expect(region?.bounds?.x).toBeLessThan(388)
  expect(region?.bounds?.y).toBeLessThan(640)
  expect(region!.bounds!.y + region!.bounds!.h).toBeGreaterThan(665)
  expect(find(stand, address, address)).toEqual([])
  expect(find(address, last)).toEqual([])
  expect(find(stand, address, { ...last, left: 355 })).toEqual([])
  expect(find(stand, address, { ...last, top: 1159 })).toEqual([])
  expect(find(stand, address, last, box('Meier', 383, 644), box('Josef', 656, 644))).toEqual([])
})

test('short forms can have two or three rows between address headings', () => {
  const line = [box('zum', 356, 595), box('Schmidt', 456, 595), box('Otto', 685, 595)]
  const rows = [box('GD', 355, 640), box('St', 354, 677), box('Nr', 355, 721), box('Ausgetr.', 350, 777)]
  const reentry = box('Wieereingetr.', 348, 828)
  const address = box('Wohnung', 340, 1061)
  const find = (...more: typeof address[]) => locateNameRegions([...line, ...rows, ...more], size, nameHeading)
  const earlier = box('MWobhnung.', 344, 969)
  expect(find(reentry, earlier, address)[0]?.position).toBe(1)
  expect(find(reentry, address)).toEqual([])
  expect(find(reentry, earlier, earlier)).toEqual([])
  expect(find(reentry, earlier, { ...address, left: 415 })).toEqual([])
  expect(find({ ...reentry, text: 'Wiedereingetr.' }, address)[0]?.position).toBe(1)
  expect(find({ ...reentry, text: 'Wiedereingetr.' }, { ...address, top: 1014 })).toEqual([])
})

test('a damaged short re-entry label needs the surrounding rows and a later address', () => {
  const pair = [box('sm', 322, 671), box('Schmidt', 425, 671), box('Paul', 609, 671)]
  const rows = [box('ers', 325, 715), box('oun', 322, 760), box('ite', 325, 806), box('w', 321, 850)]
  const reentry = box('Wiedereindetr.', 325, 910)
  const address = box('Wohnung', 326, 1060)
  const find = (...other: typeof address[]) => locateNameRegions([...pair, ...other], size, nameHeading)
  expect(find(...rows, reentry, address)[0]?.position).toBe(1)
  expect(find(...rows, reentry)).toEqual([])
  expect(find(...rows, { ...reentry, text: 'Wieder' }, address)).toEqual([])
  const damaged = { ...reentry, text: 'Miedereingete' }
  const last = box('Wohnung', 322, 1150)
  expect(find(...rows, damaged, address, last)[0]?.position).toBe(1)
  expect(find(...rows, damaged, address)).toEqual([])
  expect(find(...rows, damaged, last)).toEqual([])
  expect(find(...rows, reentry, { ...address, top: 970 })).toEqual([])
  expect(find(rows[0]!, rows[0]!, ...rows.slice(2), reentry, address)).toEqual([])
})

test('single-column name checks retain replacements and require distinct lines', () => {
  const labels = [box('Stand', 365, 665), box('Ausgetr.', 363, 740), box('MWiedereingetr', 367, 773)]
  const pair = [box('Name', 367, 580), box('Schneider', 435, 580), box('Emil', 612, 580)]
  const find = (...words: ReturnType<typeof box>[]) => locateNameRegions(words, size, pattern)
  expect(find(...pair, ...labels)[0]?.fieldOcr).toBe('Schneider Emil')
  const [corrected] = find(...pair, ...labels, box('Meyer', 455, 549))
  expect(corrected?.fieldOcr).toBeUndefined()
  expect(corrected?.bounds?.y).toBeLessThan(549)
  const later = [box('Wohnung', 366, 895), box('Wohnung', 364, 973)]
  expect(find(...pair, labels[0]!, labels[2]!, ...later)[0]?.position).toBe(1)
  expect(find(...pair, labels[0]!, labels[2]!, later[0]!, later[0]!)).toEqual([])
})

test('paired Fraktur status lines locate a fused heading without inventing text', () => {
  const removed = box('Belöfcht‘', 192, 756)
  const excluded = box('Ausfebluß*', 190, 780)
  const find = (...words: typeof removed[]) => locateNameRegions(words, size, pattern)
  expect(find(removed)).toEqual([])
  expect(find(excluded)).toEqual([])
  expect(find(removed, { ...excluded, left: 255 })).toEqual([])
  const [region] = find(removed, excluded)
  expect(region?.position).toBe(1)
  expect(region?.bounds?.y).toBeLessThan(564)
  expect(region?.fieldOcr).toBeUndefined()
})

test('an aligned birth and number column beats an embedded name fragment', () => {
  const label = box('Namsı', 203, 569)
  const fragment = box('ZaM', 315, 553)
  const birth = box('Geb-Darum:', 202, 620)
  const number = box('Mitgt-Nre', 201, 645)
  const words = [fragment, label, birth, number]
  for (const order of [words, words.toReversed()]) {
    const [region] = locateNameRegions(order, size, nameHeading)
    expect(region?.label).toEqual(label)
    expect(region?.bounds?.x).toBeLessThan(245)
    expect(region?.fieldOcr).toBeUndefined()
  }
  expect(locateNameRegions([label, birth], size, nameHeading)).toEqual([])
  expect(locateNameRegions([label, number], size, nameHeading)).toEqual([])
  expect(locateNameRegions([label, birth, { ...number, left: 245 }], size, nameHeading)).toEqual([])
})

test('overlapping ascenders and a fused address stay visible on the original field', () => {
  const name = box('Name:', 181, 610)
  const family = box('Bauer', 255, 590)
  const above = box('B4R', 261, 574)
  const [tall] = locateNameRegions([name, family, above, box('Karl', 396, 590)], size, pattern)
  expect(tall!.bounds!.y).toBeLessThan(574)
  const merged = { ...box('ann.Wohnung-', 555, 610), width: 116 }
  const [fused] = locateNameRegions([name, box('Bauer', 255, 610), merged], size, pattern)
  expect(fused!.bounds!.x + fused!.bounds!.w).toBeGreaterThan(600)
  expect(fused?.fieldOcr).not.toContain('Wohnung')
  const address = box('Wohnung:', 594, 710)
  const [repeated] = locateNameRegions([name, box('Bauer', 255, 610), merged, address, { ...address, top: 816 }], size, pattern)
  const edge = repeated!.bounds!.x + repeated!.bounds!.w
  expect(edge).toBeGreaterThan(594)
  expect(edge).toBeLessThan(614)
  const [duplicate] = locateNameRegions([name, box('Bauer', 255, 610), merged, address, address], size, pattern)
  expect(duplicate?.bounds).toEqual(fused?.bounds)
})

test('a damaged surname needs support from the printed application rows', () => {
  const label = box('wm', 144, 660)
  const damaged = box('Z0000', 238, 660)
  const given = box('Maria', 390, 660)
  const entry = box('Aufrahme', 143, 805)
  const number = box('6345247', 218, 760)
  const repeat = box('Wiederaufn.', 144, 827)
  const request = box('Beantragt', 201, 827)
  const address = box('Wohnung', 600, 665)
  const find = (...words: typeof label[]) => locateNameRegions([repeat, given, address, ...words], size, nameHeading)
  expect(find(label, damaged, entry, request)[0]?.position).toBe(1)
  expect(find(label, { ...damaged, text: '10000' }, entry, request)).toEqual([])
  expect(find(label, damaged, { ...entry, text: 'Other' }, request)).toEqual([])
  expect(find(label, damaged, entry, number)).toEqual([])
  const merged = { ...label, text: 'nmeier', width: 138 }
  const [region] = find(merged, number, entry, request)
  expect(region?.position).toBe(1)
  expect(region?.bounds?.x).toBeLessThan(label.left)
  expect(region?.fieldOcr).toBeUndefined()
  expect(find(merged, entry, request)).toEqual([])
  expect(find(merged, number, entry)).toEqual([])
})

test('independently segmented address lines can confirm a reapplication form', () => {
  const header = box('wm', 143, 670)
  const words = [header, box('Bauer', 210, 670), box('Otto', 430, 670)]
  const admission = [box('A.', 144, 801), box('Wiederaufn.', 145, 835), box('beantragt', 204, 835)]
  const find = (...extra: typeof header[]) => locateNameRegions([...words, ...admission, ...extra], size, nameHeading)
  const direct = box('Mohnung:', 598, 681)
  const later = [box('Wohnung:', 596, 795), box('Wohnung', 598, 916)]
  expect(find(direct)).toMatchObject([{ position: 1 }])
  expect(find(...later)[0]?.position).toBe(1)
  expect(find(...later)[0]?.fieldOcr).toBeUndefined()
  expect(find({ ...direct, text: 'Ortsgr.' })).toEqual([])
  expect(find({ ...direct, top: 706 })).toEqual([])
  expect(find(later[0]!, later[0]!)).toEqual([])
  expect(find(later[0]!, { ...later[1]!, left: 716 })).toEqual([])
  const joined = [header, { ...box('BauerOtto', 212, 670), width: 195 }]
  expect(locateNameRegions([...joined, ...admission, ...later], size, nameHeading)[0]?.position).toBe(1)
  expect(locateNameRegions([...joined, ...admission], size, nameHeading)).toEqual([])
})

test('the reapplication and number rows can confirm a damaged centered name', () => {
  const label = box('wm', 152, 650)
  const pair = [box('Meier', 221, 650), box('Maria', 442, 650)]
  const address = box('wm', 596, 650)
  const number = box('6234518,', 227, 747)
  const entry = box('Aune', 150, 788)
  const repeat = box('Miederaufn.', 151, 817)
  const request = box('beantragt', 210, 817)
  const find = (...words: typeof label[]) => locateNameRegions(words, size, nameHeading)
  const line = [label, ...pair, address]
  for (const evidence of [[number, repeat], [repeat, request], [number, { ...repeat, text: 'Wiederauſ.' }]]) {
    const [region] = find(...line, entry, ...evidence)
    expect(region?.position).toBe(1)
    expect(region?.fieldOcr).toBeUndefined()
    expect(region?.bounds?.x).toBeLessThan(221)
    expect(region!.bounds!.x + region!.bounds!.w).toBeLessThan(address.left)
    expect(region!.bounds!.y + region!.bounds!.h).toBeGreaterThan(675)
  }
  const tall = line.map(w => ({ ...w, height: 55 }))
  const field = find(...tall, entry, number, repeat)[0]!.bounds!
  expect(field.y + field.h).toBeGreaterThan(717)
  expect(handwritingRow([...tall, entry, number, repeat], field, size).y).toBeLessThan(650)
  expect(find(...line, ...tall.map(w => ({ ...w, top: 657 })), entry, number, repeat)).toEqual([])
  expect(find(...line, repeat, number)).toEqual([])
  expect(find(...line, entry, repeat)).toEqual([])
  expect(find(...line, entry, { ...number, left: 404 }, repeat)).toEqual([])
  expect(find(...line, entry, repeat, { ...request, top: 849 })).toEqual([])
  expect(find(...line, entry, request, { ...repeat, text: 'Wieder' })).toEqual([])
  expect(find(label, pair[0]!, address, entry, number, repeat)).toEqual([])
  expect(find(...line, entry, number, repeat, box('Name:', 216, 185))).toMatchObject([{ label: { top: 185 } }])
})

test('a raised typed pair can straddle the gap between card positions', () => {
  const find = (top: number, heading: number, includeAddress = true, includeGiven = true) => {
    const words = [box('Name:', 150, heading), box('Bauer', 224, top)]
    if (includeGiven)
      words.push(box('Josef', 387, top))
    if (includeAddress)
      words.push(box('Wohnung:', 588, top))
    return locateNameRegions(words, size, nameHeading)
  }
  expect(find(714, 730)).toMatchObject([{ position: 1, fieldOcr: 'Bauer Josef' }])
  const [lower] = find(731, 757)
  expect(lower?.position).toBe(2)
  expect(lower?.fieldOcr).toBe('Bauer Josef')
  expect(lower?.bounds?.y).toBeLessThan(731)
  expect(find(731, 742)).toEqual([])
  expect(find(731, 757, false)).toEqual([])
  expect(find(731, 757, true, false)).toEqual([])
  expect(find(719, 750)).toEqual([])
})

test('a low centered heading needs repeated addresses and an empty upper frame', () => {
  const heading = box('Name-', 131, 728)
  const pair = [box('Meyer', 201, 728), box('Franz', 415, 728)]
  const direct = box('Wohnung:', 589, 730)
  const later = [box('Wohnung:', 591, 974), box('Wohnung:', 592, 1098)]
  const find = (...more: typeof heading[]) => locateNameRegions([heading, ...pair, ...more], size, nameHeading)
  expect(find(...later)[0]?.position).toBe(1)
  expect(find(direct)).toEqual([])
  expect(find(direct, later[0]!)).toEqual([])
  expect(find(...later, box('Mitglied', 210, 194))).toEqual([])
  expect(locateNameRegions([{ ...heading, top: 745, height: 36 }, ...pair, ...later], size, nameHeading)).toEqual([])
  const joined = [box('Name:Meier', 130, 728), pair[1]!, ...later]
  const [region] = locateNameRegions(joined, size, nameHeading)
  expect(region?.position).toBe(1)
  expect(region?.fieldOcr).toBeUndefined()
})

test('paired address lines confirm a clipped heading above an intact pair', () => {
  const words = [box('Bauer', 235, 682), box('Kurt', 434, 682)]
  const a = box('Meohnung:', 582, 942)
  const b = box('Wohnung:', 583, 1065)
  const find = (...extra: typeof a[]) => locateNameRegions([...words, ...extra], size, nameHeading)
  expect(find(box('gam', 125, 694), a, b)[0]?.position).toBe(1)
  expect(find(box('gam', 125, 694), a)).toEqual([])
  expect(find(box('Name“', 101, 682), box('Wohnung:', 558, 688))[0]?.position).toBe(1)
  expect(find(box('Name“', 101, 682))).toEqual([])
})

test('a wide centered card uses its address column to locate a damaged name label', () => {
  const at = (label: string, y = 640) => box(label, 104, y)
  const pair = [box('Schneider', 185, 640), box('Robert', 481, 640)]
  const address = box('Wohnung:', 560, 646)
  const find = (...words: typeof address[]) => locateNameRegions(words, size, pattern)
  for (const label of [at('Name-'), at('stame-'), at('Namet', 660)]) {
    const [region] = find(label, ...pair, address)
    expect(region?.position).toBe(1)
    expect(region?.bounds?.x).toBeLessThan(185)
    expect(region!.bounds!.x + region!.bounds!.w).toBeGreaterThan(526)
    expect(region!.bounds!.x + region!.bounds!.w).toBeLessThan(560)
    expect(region?.bounds?.y).toBeLessThan(635)
    expect(region?.fieldOcr).toBe('Schneider Robert')
  }
  expect(find(at('Namet'), ...pair)).toEqual([])
  expect(find(at('Namet'), address)).toEqual([])
  expect(find(at('Namet'), ...pair, box('Wohnung:', 560, 714))).toEqual([])
  expect(find(at('Namet'), ...pair, box('Wohnung:', 490, 640))).toEqual([])
  expect(find(at('Namet'), ...pair, address, box('Wohnung:', 563, 520))).toEqual([])
  expect(find(at('Namet'), box('1234567', 230, 640), address)).toEqual([])
  expect(find(at('Namet'), ...pair, address, box('Name:', 210, 203)).map(r => r.label.top)).toEqual([203])
})

test('repeated address rows can corroborate a missing first address label', () => {
  const later = [box('Wohnung:', 589, 775), box('Wohnung:', 590, 901)]
  const row = [box('Dame:', 132, 650), box('Bauer', 218, 650), box('Erich', 398, 650)]
  const find = (...words: typeof row) => locateNameRegions(words, size, pattern)
  expect(find(...row, ...later)[0]?.fieldOcr).toBe('Bauer Erich')
  expect(find(...row, later[0]!)).toEqual([])
  expect(find(...row, later[0]!, later[0]!)).toEqual([])
  expect(find(...row, later[0]!, box('Wohnung:', 640, 905))).toEqual([])
  expect(find(...later)).toEqual([])
  expect(find(box('Dame:', 132, 650), box('Karl', 210, 650), ...later)).toEqual([])
  expect(find(box('Frau:', 132, 650), ...row.slice(1), ...later)).toEqual([])
  const corrected = find(...row, ...later, box('Ersatz', 110, 623))[0]
  expect(corrected?.bounds?.x).toBeLessThan(110)
  expect(corrected?.bounds?.y).toBeLessThan(623)
  expect(corrected?.fieldOcr).toBeUndefined()
  const fused = [box('Näme-Bauer', 132, 650), box('Erich', 398, 650)]
  const [region] = find(...fused, ...later)
  expect(region?.position).toBe(1)
  expect(region?.fieldOcr).toBeUndefined()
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

test('printed status headings locate missing names on both cards without supplying OCR evidence for promotion', () => {
  const headings = [
    box('Austritt:', 225, 365), box('Gelöscht', 226, 387),
    box('Ausgetreten', 200, 1030), box('Wiedereingetr.', 200, 1064),
  ]
  const words = [...headings, box('One', 360, 200), box('Two', 740, 850)]
  const regions = locateNameRegions(words, size, pattern)
  expect(regions.map(r => r.position)).toEqual([1, 2])
  expect(regions[0]!.bounds!.x).toBeLessThan(360)
  expect(regions[1]!.bounds!.x).toBeGreaterThan(470)
  for (const [i, region] of regions.entries()) {
    expect(region.fieldOcr).toBeUndefined()
    const y = i ? 850 : 200
    expect(region.bounds!.y).toBeLessThan(y)
    expect(region.bounds!.y + region.bounds!.h).toBeGreaterThan(y + 25)
  }
  expect(locateNameRegions([headings[0]!], size, pattern)).toEqual([])
  expect(locateNameRegions([headings[0]!, box('Gelöscht', 226, 420)], size, pattern)).toEqual([])
  const center = locateNameRegions([box('Austritt:', 212, 675), box('Example', 335, 510)], size, pattern)
  expect(center.map(r => r.position)).toEqual([1])
  expect(center[0]!.fieldOcr).toBeUndefined()
})

test('a fused or damaged printed label still locates a name and direct evidence wins', () => {
  const damaged = [box('NameBeispiel', 228, 200), box('Nane:', 225, 835)]
  expect(locateNameRegions(damaged, size, pattern).map(r => r.position)).toEqual([1, 2])
  const exact = box('Name:', 230, 198)
  const found = locateNameRegions([...damaged, exact, box('Aufgehoben', 225, 441), box('Austritt', 225, 365)], size, pattern)
  expect(found[0]!.label).toBe(exact)
  expect(locateNameRegions([box('Namensänderung', 225, 203)], size, pattern)).toEqual([])
})

test('typed name headings can end in a quote or a damaged colon', () => {
  for (const label of ['Name“', 'Name*', 'Name‘', 'ame-:']) {
    const row = [box(label, 220, 200), box('Becker', 331, 200), box('Anna', 456, 200), box('Geb.-Datum:', 220, 254)]
    const [field] = locateNameRegions(row, size, pattern)
    expect(field?.label.text).toBe(label)
    expect(field?.fieldOcr).toBe('Becker Anna')
  }
})

test('a damaged Name initial requires the matching address heading across the divider', () => {
  for (const label of ['NRame:', 'Rame-', 'stame:,', 'tame:']) {
    const line = [box(label, 235, 850), box('Klein', 320, 850), box('Jan', 430, 850)]
    const address = box('Mohnung:', 627, 845)
    expect(locateNameRegions(line, size, pattern)).toEqual([])
    expect(locateNameRegions([...line, { ...address, top: 957 }], size, pattern)).toEqual([])
    expect(locateNameRegions([...line, { ...address, left: 515 }], size, pattern)).toEqual([])
    const [region] = locateNameRegions([...line, address], size, pattern)
    expect(region?.position).toBe(2)
    expect(region?.fieldOcr).toBe('Klein Jan')
  }
})

test('a surname joined to the label survives with its original spelling', () => {
  for (const label of ['Name:Groß', 'Mame:.Groß', 'Name-Groß', 'NameGroß']) {
    const row = [box('Erna', 510, 191), { ...box(label, 215, 191), width: 160 }]
    expect(locateNameRegions(row, size, pattern)[0]?.fieldOcr).toBe('Groß Erna')
  }
  for (const label of ['Name:1234', 'Name:TTTT', 'Name*', 'Name:']) {
    const row = [box(label, 215, 191), box('Kurt', 505, 191)]
    expect(locateNameRegions(row, size, pattern)[0]?.fieldOcr).toBe('Kurt')
  }
  const corrected = [box('Name:Groß', 215, 191), box('Klein', 250, 145), box('Erna', 510, 191)]
  expect(locateNameRegions(corrected, size, pattern)[0]?.fieldOcr).toBeUndefined()
})

test('typed names above the label stay separate from the occupation and maiden name', () => {
  const field = [box('Name:', 220, 200), box('Schmidt', 320, 178), box('Clara', 450, 178), box('v.', 520, 182)]
  const below = [box('Kauffrau', 258, 211), box('Geborene:', 392, 211), box('Meier', 510, 211)]
  for (const words of [[...field, ...below], [...below, ...field].reverse()]) {
    const [region] = locateNameRegions(words, size, pattern)
    expect(region?.fieldOcr).toBe('Schmidt Clara v.')
    expect(region?.bounds).toEqual(locateNameRegions(field, size, pattern)[0]?.bounds)
  }
})

test('one high word cannot displace a lower given name or a sloping handwritten line', () => {
  const typed = [box('Name:', 220, 200), box('Hahn', 325, 181), box('Elise', 476, 201)]
  const script = [box('Zuname', 500, 200), box('Dr.', 570, 181), box('Kurt', 680, 181), box('Klein', 790, 204)]
  expect(locateNameRegions(typed, size, pattern)[0]?.fieldOcr).toBe('Hahn Elise')
  expect(locateNameRegions([...typed, box('Hahn', 327, 181)], size, pattern)[0]?.fieldOcr).toContain('Elise')
  expect(locateNameRegions(script, size, pattern)[0]?.fieldOcr).toBe('Dr. Kurt Klein')
})

test('the image includes late name strokes before the address without adding them to page evidence', () => {
  const heading = box('Name:', 160, 640)
  const row = [heading, box('Becker', 252, 640), box('Hans', 445, 640)]
  const address = box('Wohnung:', 615, 640)
  const region = (word: ReturnType<typeof box>) => locateNameRegions([...row, word, address], size, pattern)[0]!
  const edge = (word: ReturnType<typeof box>) => {
    const bounds = region(word).bounds!
    return bounds.x + bounds.w
  }
  const suffix = box('Paul', 535, 640)
  expect(edge(suffix)).toBeGreaterThan(580)
  expect(edge(suffix)).toBeLessThan(615)
  expect(region(suffix).fieldOcr).toBe('Becker Hans')
  expect(edge({ ...suffix, left: 505, width: 90 })).toBeGreaterThan(595)
  expect(edge({ ...suffix, top: 688 })).toBeLessThan(580)
  expect(edge({ ...suffix, text: 'Wohnung' })).toBeLessThan(580)
  expect(edge({ ...suffix, text: '12345' })).toBeLessThan(580)
  expect(edge({ ...suffix, width: 150 })).toBeLessThan(580)
  address.text = 'Berlin'
  expect(edge(suffix)).toBeLessThan(580)
  row.push(box('Ortsgr:', 615, 676))
  expect(edge(suffix)).toBeGreaterThan(580)
})

test('a narrow heading cannot trim a long given name at the address divider', () => {
  const row = [box('Name:', 220, 200), box('Allard', 320, 200), box('Philipp', 570, 200), box('Wohnung:', 629, 200)]
  const region = locateNameRegions(row, size, pattern)[0]!
  expect(region.bounds!.x + region.bounds!.w).toBeGreaterThanOrEqual(615)
  expect(region.fieldOcr).toBe('Allard Philipp')
  const centered = locateNameRegions([box('Geb-Dat:', 216, 543), box('Margarete', 460, 493), box('MBohnung:', 590, 493)], size, pattern)[0]!
  expect(centered.bounds!.y + centered.bounds!.h).toBeGreaterThan(518)
  expect(centered.fieldOcr).toBe('Margarete')
})

test('a correction over Zuname belongs in the image without mixing the struck name into OCR evidence', () => {
  const row = [box('Zuname', 538, 888), box('Mexander', 485, 851), box('Andreas', 665, 871)]
  const region = locateNameRegions(row, size, pattern)[0]!
  expect(region.bounds!.x).toBeLessThan(485)
  expect(region.bounds!.y).toBeLessThan(845)
  expect(region.fieldOcr).toBeUndefined()
})

test('handwritten forms keep the name row above Wohnung when Zuname is damaged', () => {
  const row = [box('Milede', 193, 178), box('orumd', 446, 178), box('Zmme=', 511, 178), box('Wohnung', 599, 242)]
  const region = locateNameRegions(row, size, pattern)[0]!
  expect(region.bounds!.x).toBeGreaterThan(480)
  expect(region.bounds!.y).toBeLessThan(165)
  expect(region.fieldOcr).toBeUndefined()
  const paired = [box('Ausgetreien', 204, 360), box('Wiedereingetr', 205, 394), box('Wohnung', 607, 229)]
  expect(locateNameRegions(paired, size, pattern)[0]!.bounds!.x).toBeGreaterThan(480)
})

test('a matching address column corroborates a lone status heading on handwritten cards', () => {
  const entry = box('Fingetreten', 245, 346)
  const reentry = box('Wiedereingett', 212, 1070)
  const top = box('Wohnung', 643, 280)
  const bottom = box('Wohnung', 607, 914)
  const regions = locateNameRegions([bottom, entry, reentry, top], size, pattern)
  expect(regions.map(r => r.position)).toEqual([1, 2])
  for (const [i, y] of [200, 852].entries()) {
    const { bounds, fieldOcr } = regions[i]!
    expect(fieldOcr).toBeUndefined()
    expect(bounds!.y).toBeLessThan(y - 22)
    expect(bounds!.y + bounds!.h).toBeGreaterThan(y + 26)
    expect(bounds!.y + bounds!.h).toBeLessThan(i === 0 ? top.top : bottom.top)
  }
  expect(locateNameRegions([entry, reentry, { ...top, left: 565 }, { ...bottom, top: 1008 }], size, pattern)).toEqual([])
  expect(locateNameRegions([entry, box('Example', 632, 206)], size, pattern)).toEqual([])
})

test('misread status headings locate the name instead of a lower address row', () => {
  const damaged = [box('MHustritt:', 275, 383), box('Mufgehoben“', 275, 456), box('Example', 350, 207)]
  const result = locateNameRegions([...damaged, box('ZUMEbvom', 585, 616)], size, /^z[uvwa]n?a?m/i)
  expect(result).toHaveLength(1)
  expect(result[0]!.bounds!.x).toBeLessThan(350)
  expect(result[0]!.bounds!.y).toBeLessThan(200)
  expect(result[0]!.fieldOcr).toBeUndefined()
  expect(locateNameRegions([box('game‘“', 209, 194), box('Test', 310, 194)], size, pattern)[0]!.fieldOcr).toBe('Test')
})

test('side-by-side entry headings locate the compact form above the dates', () => {
  for (const y of [205, 545, 850]) {
    const row = [box('123456', 315, y), box('Example', 680, y), box('Eingetreten', 185, y + 79),
      box(y === 205 ? 'wicdereingetr.' : 'wiedereingetr.', 418, y + 79), box('Ausgetreten', 185, y + 117)]
    const region = locateNameRegions(row, size, pattern)[0]!
    expect(region.position).toBe(y === 850 ? 2 : 1)
    expect(region.fieldOcr).toBeUndefined()
    expect(region.bounds!.x).toBeGreaterThan(455)
    expect(region.bounds!.y).toBeLessThan(y)
    expect(region.bounds!.y + region.bounds!.h).toBeGreaterThan(y + 25)
    expect(region.bounds!.y + region.bounds!.h).toBeLessThan(y + 79)
  }
})

test('a damaged entry heading beside re-entry still identifies the compact lower card', () => {
  const entry = box('Fingetreten', 392, 1763)
  const reentry = box('wiedereingetr,', 855, 1763)
  const frame = { width: 2336, height: 3008 }
  const regions = locateNameRegions([entry, reentry, box('Ausgetretenam', 395, 1833),
    box('Wohnung', 1308, 1826)], frame, pattern)
  expect(regions).toHaveLength(1)
  const region = regions[0]!
  expect(region.position).toBe(2)
  expect(region.fieldOcr).toBeUndefined()
  expect(region.bounds!.y).toBeLessThan(1609)
  expect(region.bounds!.y + region.bounds!.h).toBeGreaterThan(1680)
  expect(region.bounds!.y + region.bounds!.h).toBeLessThan(entry.top)
  expect(locateNameRegions([entry, { ...reentry, top: 1890 }], frame, pattern)).toEqual([])
})

test('a compact exit heading needs the offset re-entry and a stamp on the name row', () => {
  const exit = box('Ausgetreten', 193, 642)
  const reentry = box('wiederdngren', 422, 587)
  const stamp = box('B9588323', 308, 522)
  const [region] = locateNameRegions([exit, reentry, stamp], size, pattern)
  expect(region?.position).toBe(1)
  expect(region?.fieldOcr).toBeUndefined()
  expect(region!.bounds!.x).toBeGreaterThan(490)
  expect(region!.bounds!.y).toBeLessThan(stamp.top)
  expect(region!.bounds!.y + region!.bounds!.h).toBeGreaterThan(stamp.top + stamp.height)
  expect(region!.bounds!.y + region!.bounds!.h).toBeLessThan(reentry.top)
  expect(locateNameRegions([exit, reentry], size, pattern)).toEqual([])
  expect(locateNameRegions([exit, stamp], size, pattern)).toEqual([])
  expect(locateNameRegions([exit, { ...reentry, left: 193 }, stamp], size, pattern)).toEqual([])
  expect(locateNameRegions([exit, reentry, { ...stamp, top: 458 }], size, pattern)).toEqual([])
})

test('a compact form with illegible re-entry requires a number and aligned exclusion row', () => {
  const entry = box('Bingeteionam', 228, 288)
  const stamp = box('maw325499', 264, 212)
  const exclusion = box('Ausgeschlossen', 229, 371)
  const [region] = locateNameRegions([exclusion, stamp, entry], size, pattern)
  expect(region?.position).toBe(1)
  expect(region?.fieldOcr).toBeUndefined()
  expect(region!.bounds!.x).toBeGreaterThan(500)
  expect(region!.bounds!.y).toBeLessThan(stamp.top)
  expect(region!.bounds!.y + region!.bounds!.h).toBeLessThan(entry.top)
  expect(locateNameRegions([entry, stamp], size, pattern)).toEqual([])
  expect(locateNameRegions([entry, exclusion], size, pattern)).toEqual([])
  expect(locateNameRegions([entry, { ...exclusion, left: 275 }, stamp], size, pattern)).toEqual([])
  expect(locateNameRegions([entry, exclusion, { ...stamp, top: 860 }], size, pattern)).toEqual([])
  const bottom = [box('Kingetzoten', 228, 940), box('169997', 361, 852), box('Ausgeschlossenam', 228, 1020)]
  expect(locateNameRegions(bottom, size, pattern)[0]?.position).toBe(2)
})

test('a misread admission heading beside the number cannot replace the typed name', () => {
  const row = [box('4580978', 280, 538), box('zum}t', 410, 538),
    box('Mustritt:', 208, 629), box('Aufgehoben:', 208, 702)]
  const region = locateNameRegions(row, size, /^z[uvwa]n?a?m/i)[0]!
  expect(region.bounds!.x).toBeLessThan(260)
  expect(region.bounds!.y).toBeLessThan(440)
  expect(region.bounds!.y + region.bounds!.h).toBeLessThan(530)
  expect(region.fieldOcr).toBeUndefined()
})

test('corrected surnames above typed and handwritten labels stay visible only to the reader', () => {
  const typed = [box('NameExample', 233, 867), box('Change', 320, 819), box('Grete', 490, 846)] as const
  const wide = [box('Zuname', 520, 192), box('Change', 465, 171), box('Name', 603, 171)] as const
  for (const [label, correction, given] of [typed, wide]) {
    const region = locateNameRegions([label, correction, given], size, pattern)[0]!
    expect(region.bounds!.x).toBeLessThan(correction.left)
    expect(region.bounds!.y).toBeLessThan(correction.top)
    expect(region.fieldOcr).toBeUndefined()
  }
  const printed = [box('Name', 235, 867), box('Example', 319, 847), box('Grete', 440, 847)]
  expect(locateNameRegions(printed, size, pattern)[0]!.fieldOcr).toBe('Example Grete')
})

test('uncertain handwriting above Vor- und stays visible even without a recognized replacement', () => {
  const number = { ...box('1234567', 345, 816), width: 102 }
  const prefix = [box('Vor-', 475, 816), box('und', 509, 816)]
  const given = box('Example', 635, 812)
  const label = box('Zuname', 542, 816)
  const locate = (row: ReturnType<typeof box>[]) =>
    locateNameRegions([number, given, ...row], size, /^zun?a?m/i)[0]!
  const merged = { ...box('Nr-Vor-', 322, 816), width: 177 }
  const fragments = { ...box('3A', 286, 772), width: 330 }
  for (const row of [
    [...prefix, box('Zuamen-', 542, 816)],
    [merged, prefix[1]!, label, fragments],
  ]) {
    const region = locate(row)
    expect(region.bounds!.x).toBeGreaterThan(number.left + number.width)
    expect(region.bounds!.x).toBeLessThan(prefix[0]!.left)
    expect(region.bounds!.y).toBeLessThan(fragments.top)
    expect(region.fieldOcr).toBeUndefined()
  }
  const ordinary = locate([...prefix, label, { ...fragments, width: 135 }])
  expect(ordinary.bounds!.x).toBeGreaterThan(label.left)
  expect(ordinary.fieldOcr).toBe('Example')
})

test('a correction can start left of a merged heading and overlap its first letter', () => {
  const prefix = box('Vor-und', 493, 170)
  const label = box('Zuname', 565, 170)
  const given = box('Anna', 785, 170)
  const over = { ...box('Berger', 470, 141), height: 34, width: 94 }
  const locate = (extra: typeof over) => locateNameRegions([prefix, label, given, extra], size, pattern)[0]!
  const corrected = locate(over)
  expect(corrected.bounds!.x).toBeLessThanOrEqual(over.left - size.width * 0.015)
  expect(corrected.bounds!.y).toBeLessThan(over.top)
  expect(corrected.fieldOcr).toBeUndefined()
  for (const separate of [{ ...over, left: 370 }, { ...over, height: 20 }, { ...over, text: '123456' }]) {
    const ordinary = locate(separate)
    expect(ordinary.bounds!.x).toBeGreaterThan(label.left)
    expect(ordinary.fieldOcr).toBe('Anna')
  }
})

test('keeps the start of a replacement surname spanning a projected Zuname heading', () => {
  const anchor = box('Wiedereingetr.', 234, 1080)
  const name = box('Schmidt', 702, 864)
  const replacement = { ...box('Hoffmann', 431, 829), width: 121 }
  const read = (word: typeof replacement) => locateNameRegions([anchor, name, word], size, pattern)[0]!
  const region = read(replacement)
  expect(region.bounds!.x).toBeLessThan(replacement.left)
  expect(region.bounds!.y).toBeLessThan(replacement.top)
  expect(region.fieldOcr).toBeUndefined()
  for (const noise of [
    { ...replacement, text: '782315' }, { ...replacement, width: 82 },
    { ...replacement, top: 777 }, { ...replacement, top: 864 },
  ]) {
    const ordinary = read(noise)
    expect(ordinary.bounds!.x).toBeGreaterThan(replacement.left)
    expect(ordinary.bounds!.x + ordinary.bounds!.w).toBeCloseTo(region.bounds!.x + region.bounds!.w, -1)
  }
})

test('a short fragment above a projected heading can start a replacement surname', () => {
  const row = [box('Wiedereingetr.', 236, 384), box('Surname', 627, 163), box('km)', 491, 147)]
  const region = locateNameRegions(row, size, pattern)[0]!
  expect(region.bounds!.x).toBeLessThan(490)
  expect(region.bounds!.x + region.bounds!.w).toBeGreaterThan(1010)
  expect(region.fieldOcr).toBeUndefined()
  const ordinary = locateNameRegions([row[0]!, row[1]!, box('und', 491, 163)], size, pattern)[0]!
  expect(ordinary.bounds!.x).toBeGreaterThan(540)
})

test('pairs damaged Ausschluss and Aufgehoben headings below a missing name label', () => {
  const exclusion = box('Musfhluß*', 247, 1062)
  const revoked = box('Aufgeboben', 245, 1086)
  const locate = (...row: ReturnType<typeof box>[]) => locateNameRegions(row, size, nameHeading)
  const [lower] = locate(exclusion, revoked)
  expect(lower?.position).toBe(2)
  expect(lower?.bounds!.y).toBeLessThan(846)
  expect(lower!.bounds!.y + lower!.bounds!.h).toBeGreaterThan(870)
  expect(lower?.fieldOcr).toBeUndefined()
  expect(locate(revoked, box('Meyer', 336, 846))).toHaveLength(0)
  expect(locate(exclusion, { ...revoked, top: 1140 })).toHaveLength(0)
  expect(locate(exclusion, { ...revoked, left: 295 })).toHaveLength(0)
})

test('a damaged label below a membership number cannot displace the inferred name', () => {
  const fragment = box('nane', 227, 926)
  const number = box('4918568', 272, 890)
  const status = [box('Mustritt', 216, 986), box('Mufgehoben', 215, 1059)]
  const [region] = locateNameRegions([fragment, number, ...status, box('Example', 400, 808)], size, pattern)
  expect(region!.position).toBe(2)
  expect(region!.bounds!.y).toBeLessThan(808)
  expect(region!.bounds!.y + region!.bounds!.h).toBeLessThan(number.top)
  expect(region!.fieldOcr).toBeUndefined()
  expect(locateNameRegions([fragment, number], size, pattern)).toEqual([])
  expect(locateNameRegions([fragment, box('4918568', 272, 192)], size, pattern)).toHaveLength(1)
})

test('a damaged name fragment on the birth date line cannot displace the name above it', () => {
  const fragment = box('ZAM', 299, 286)
  const birth = box('eb-Datm', 228, 287)
  const headings = [box('Mustritt:', 221, 397), box('Mufgehoben:', 220, 469)]
  const surname = box('Example', 306, 230)
  const label = /^z[uvwa]n?a?m/i
  const [region] = locateNameRegions([fragment, birth, ...headings, surname], size, label)
  expect(region!.bounds!.x).toBeLessThan(surname.left)
  expect(region!.bounds!.y).toBeLessThan(surname.top)
  expect(region!.bounds!.y + region!.bounds!.h).toBeLessThan(birth.top)
  expect(region!.fieldOcr).toBeUndefined()
  expect(locateNameRegions([birth, fragment], size, label)).toEqual([])
  const real = box('nane', 226, 231)
  expect(locateNameRegions([birth, real, surname], size, pattern)[0]?.fieldOcr).toBe('Example')
})

test('tall handwriting at the end of a name can dip below Zuname', () => {
  const label = box('Zuame', 547, 830)
  const name = { ...box('Fendel', 883, 835), height: 51 }
  const nextLine = box('Wohnung', 672, 898)
  const [region] = locateNameRegions([label, name, nextLine], size, /^zuame$/i)
  const bottom = region!.bounds!.y + region!.bounds!.h
  expect(bottom).toBeGreaterThan(name.top + name.height)
  expect(bottom).toBeLessThan(nextLine.top)
  expect(region!.fieldOcr).toBe(name.text)
  const outside = { ...name, left: 1090 }
  const base = locateNameRegions([label], size, /^zuame$/i)
  expect(locateNameRegions([label, outside, nextLine], size, /^zuame$/i)).toEqual(base)
})

test('paired status headings with damaged initials locate the corrected name on a lower card', () => {
  const status = [box('Qustritt', 220, 989), box('Uufgehoben:', 218, 1062)]
  const corrected = box('Example', 270, 794)
  const row = [...status, corrected, box('Original', 487, 824), box('6083540', 289, 909)]
  const [region] = locateNameRegions(row, size, pattern)
  expect(region?.position).toBe(2)
  expect(region!.fieldOcr).toBeUndefined()
  expect(region!.bounds!.y).toBeLessThan(corrected.top)
  expect(region!.bounds!.y + region!.bounds!.h).toBeGreaterThan(849)
  expect(region!.bounds!.y + region!.bounds!.h).toBeLessThan(909)
  expect(locateNameRegions([status[0]!, box('Original', 487, 824)], size, pattern)).toEqual([])
  expect(locateNameRegions([status[0]!, box('Uufgehoben:', 218, 1100)], size, pattern)).toEqual([])
})

test('Fraktur status labels locate typed cards even when the rule touches the first letter', () => {
  const upper = [box('-Austritt:.', 220, 351), box('-Gelöſcht:.', 220, 374)]
  const lower = [box('Belöfht*?', 222, 1040), box('-Ausſchluß*“', 220, 1069)]
  const rows = locateNameRegions([...lower, ...upper], size, pattern)
  expect(rows.map(r => r.position)).toEqual([1, 2])
  for (const [i, y] of [186, 853].entries()) {
    const { bounds, fieldOcr } = rows[i]!
    expect(bounds!.y).toBeLessThan(y!)
    expect(bounds!.y + bounds!.h).toBeGreaterThan(y! + 24)
    expect(fieldOcr).toBeUndefined()
  }
  expect(locateNameRegions([lower[0]!, box('Example', 352, 853)], size, pattern)).toEqual([])
})

test('a damaged Ausschluß needs a second heading at the right spacing', () => {
  const status = box('Musfhluß', 209, 380)
  const next = box('AMufgehoben*', 210, 404)
  const line = box('Example', 330, 164)
  expect(locateNameRegions([status, line], size, pattern)).toEqual([])
  expect(locateNameRegions([status, { ...next, top: 442 }], size, pattern)).toEqual([])
  const rows = locateNameRegions([status, next, line], size, pattern)
  expect(rows[0]?.position).toBe(1)
  expect(rows[0]?.fieldOcr).toBeUndefined()
})

test('damaged exit headings rely on the first address or a second aligned heading', () => {
  for (const label of ['Ausgetieten:', 'Ausgeticten']) {
    const exit = box(label, 240, 400)
    const name = box('Example', 640, 218)
    expect(locateNameRegions([exit, name], size, pattern)).toEqual([])
    const [region] = locateNameRegions([exit, box('Wohnung:', 636, 288)], size, pattern)
    expect(region?.position).toBe(1)
    expect(region!.bounds!.x).toBeGreaterThan(500)
    expect(region!.fieldOcr).toBeUndefined()
    expect(locateNameRegions([exit, box('Wohnung:', 636, 390)], size, pattern)).toEqual([])
  }
  for (const label of ['Yusfhluß:', 'Musfhlußt.']) {
    const status = box(label, 230, 1076)
    expect(locateNameRegions([status, box('Example', 335, 860)], size, pattern)).toEqual([])
    const rows = locateNameRegions([status, box('Uufgehoben:', 231, 1100)], size, pattern)
    expect(rows[0]?.position).toBe(2)
    expect(rows[0]?.fieldOcr).toBeUndefined()
  }
})

test('paired damaged headings recover both layouts on a mixed frame', () => {
  const frame = { width: 2336, height: 3008 }
  const upper = [box('MNustritt”', 414, 720), box('Aufgehoben”', 415, 859)]
  const lower = [box('Ausgetreten', 411, 1958), box('Wicdereingetr', 410, 2025)]
  const lines = [box('Example', 556, 373), box('Example', 1161, 1573)]
  const regions = locateNameRegions([...lower, ...lines, ...upper], frame, pattern)
  expect(regions.map(r => r.position)).toEqual([1, 2])
  for (const [i, { bounds, fieldOcr }] of regions.entries()) {
    expect(fieldOcr).toBeUndefined()
    expect(bounds!.x).toBeLessThan(lines[i]!.left)
    expect(bounds!.y).toBeLessThan(lines[i]!.top)
    expect(bounds!.y + bounds!.h).toBeGreaterThan(lines[i]!.top + 80)
  }
  // The lower line rises above the printed heading. Keep the extra
  // space for corrections while excluding the membership number.
  const bottom = regions[1]!.bounds!
  expect(bottom.x).toBeGreaterThan(800)
  expect(bottom.x + bottom.w).toBeGreaterThan(1870)
  expect(locateNameRegions([upper[0]!, box('Example', 556, 410)], frame, pattern)).toEqual([])
  expect(locateNameRegions([lower[1]!, box('Example', 1161, 1618)], frame, pattern)).toEqual([])
  expect(locateNameRegions([lower[0]!, box('Wicdereingetr', 410, 2125)], frame, pattern)).toEqual([])
})

test('whole-page OCR locates grouped number fields without joining cards or dates', () => {
  const label = box('Nr.:', 220, 300)
  const group = (text: string, left: number, width: number) => ({ ...box(text, left, 300), width, conf: 96 })
  const top = [label, group('9', 290, 10), group('590', 315, 31), group('857.', 360, 40), box('Aufn.', 435, 300)]
  const bottom = [
    box('Mitgl.-Nr.:', 235, 930), { ...box('6.818.963', 310, 930), conf: 92, width: 90 },
    box('Aufnahme:1.5.37', 417, 930),
  ]
  const birth = group('1744425', 304, 78)
  const words = [...bottom, ...top.toReversed(), { ...birth, top: 257 }, group('1441939', 500, 72)]
  expect(frameOcrEvidence(words, size).numbers).toEqual([
    { position: 1, digits: '9590857', confidence: 96, bounds: { x: 290, y: 300, w: 110, h: 25 } },
    { position: 2, digits: '6818963', confidence: 92, bounds: { x: 310, y: 930, w: 90, h: 25 } },
  ])
  expect(frameOcrEvidence(bottom, size).numbers[0]?.position).toBe(2)
  expect(frameOcrEvidence(top.slice(0, -1), size).numbers).toEqual([])
  expect(frameOcrEvidence([...top, box('Hinweis', 200, 400), box('siehe', 250, 400), box('unter', 300, 400)], size).numbers).toEqual([])
  expect(frameOcrEvidence(top, { width: 1600, height: 1200 }).numbers).toEqual([])
})

test('spaced thousands beside a damaged admission heading require the complete printed form and close-ups', () => {
  const form = { width: 2283, height: 3024 }
  const name = box('Name:', 416, 1531)
  const application = [box('Aufnahme', 416, 1764), box('beantragt', 527, 1764), box('am:', 632, 1764)]
  const token = (text: string, left: number, width: number, conf = 99) => ({ ...box(text, left, 1693), width, height: 73, conf })
  const nr = token('Mitgl-Nr.:', 419, 138, 95)
  const first = token('8', 578, 9)
  const middle = token('602', 617, 43)
  const last = token('954', 690, 52)
  const words = [name, nr, first, middle, last, token('.Aufnz', 785, 99, 76), ...application]
  const read = (input: typeof words) => frameOcrEvidence(input, form, { readNumbers: true }).numbers
  expect(read(words.toReversed())).toEqual([{
    position: 2, digits: '8602954', confidence: 99, requiresCheck: true, bounds: { x: 578, y: 1693, w: 164, h: 73 },
  }])
  expect(read(words.with(5, token('Aufaot', 785, 99, 76)))).toEqual(read(words))
  expect(frameOcrEvidence(words, form).numbers).toEqual([])
  for (const word of words)
    expect(read(words.filter(w => w !== word))).toEqual([])
  expect(read(words.with(1, { ...nr, text: 'Nr.' }))).toEqual([])
  expect(read(words.with(2, { ...first, left: 554 }))).toEqual([])
  expect(read(words.with(3, { ...middle, conf: 88 }))).toEqual([])
  expect(read(words.with(4, { ...last, left: 654 }))).toEqual([])
  expect(read(words.with(5, token('Aufaot', 785, 99, 62)))).toEqual([])
  expect(read(words.with(6, box('Aufnahme', 516, 1764)))).toEqual([])
  expect(read([...words, box('Hinweis', 200, 400), box('siehe', 250, 400), box('unter', 300, 400)])).toEqual([])
})

test('typewritten thousands may lose one space between two printed headings', () => {
  const label = box('Nr-', 205, 300)
  const admission = box('Aufn', 405, 300)
  const first = { ...box('9243', 275, 300), conf: 100, width: 53 }
  const last = { ...box('434', 344, 300), conf: 100, width: 31 }
  const read = (...words: typeof label[]) => frameOcrEvidence(words, size).numbers
  expect(read(last, label, admission, first)).toEqual([{
    position: 1, digits: '9243434', confidence: 100, bounds: { x: 275, y: 300, w: 100, h: 25 },
  }])
  expect(read(label, { ...first, text: '9', width: 10 }, { ...last, text: '243434', left: 301, width: 74 }, admission)[0]?.digits).toBe('9243434')
  const dotted = { ...first, text: '5.519112', width: 100 }
  expect(read(label, dotted, admission)[0]?.digits).toBe('5519112')
  expect(read(label, { ...dotted, text: '5.51.9112' }, admission)).toEqual([])
  expect(read(label, { ...dotted, text: '55.19112' }, admission)).toEqual([])
  expect(read(label, { ...dotted, text: '5..519112' }, admission)).toEqual([])
  expect(read(label, { ...first, text: '92' }, { ...last, text: '43434' }, admission)).toEqual([])
  expect(read(label, { ...first, text: '9.2434' }, last, admission)).toEqual([])
  expect(read(label, { ...first, conf: 89 }, last, admission)).toEqual([])
  expect(read(label, first, { ...last, left: 360 }, admission)).toEqual([])
  expect(read(label, first, { ...last, top: 301 }, admission)).toEqual([])
  expect(read(label, { ...first, text: 'Nr.9243' }, last, admission)).toEqual([])
  expect(read(box('Name:', 220, 200), first, last, admission)).toEqual([])
  expect(read(label, first, last)).toEqual([])
})

test('a printed rule can bridge one thousands gap inside a labelled number', () => {
  const read = (text: string, heading = 'Nr*') => frameOcrEvidence([
    box('Name:', 222, 220), box(heading, 225, 300),
    { ...box(text, 278, 300), width: 94, conf: 93 }, box('Aufn.', 407, 300),
  ], size).numbers
  expect(read('7.719-496')[0]?.digits).toBe('7719496')
  expect(read('7-719.496')[0]?.digits).toBe('7719496')
  expect(read('7.719-496', 'N')).toEqual([])
  for (const invalid of ['7-719-496', '77.19-496', '7719-496', '7.719--496', '7.719-1946'])
    expect(read(invalid)).toEqual([])
})

test('damaged number labels need independent layout evidence on the same card', () => {
  const value = { ...box('7213198', 314, 300), width: 79, conf: 96 }
  const row = [box('N', 224, 300), value, box('Aufn.', 450, 300)]
  const name = box('Name:', 224, 220)
  expect(frameOcrEvidence(row, size).numbers).toEqual([])
  expect(frameOcrEvidence([box('Name:', 224, 865), ...row], size).numbers).toEqual([])
  expect(frameOcrEvidence([name, ...row], size).numbers[0]?.digits).toBe('7213198')
  const center = [name, ...row].map(w => ({ ...w, top: w.top + 320 }))
  expect(frameOcrEvidence(center, size).numbers[0]?.position).toBe(1)
})

test('number evidence withholds broken groups, uncertain digits and competing rows', () => {
  const field = (value: string, conf = 96) => [
    box('Nr.', 230, 305), { ...box(value, 307, 305), width: 84, conf }, box('Aufn.', 418, 305),
  ]
  for (const invalid of ['7.2.1938', '103.7.40', '9.527..774', '10500001', '0293847', '65I8217', '777777', '1941'])
    expect(frameOcrEvidence(field(invalid), size).numbers).toEqual([])
  expect(frameOcrEvidence(field('1234567', 61), size).numbers).toEqual([])
  const row = field('10500000')
  expect(frameOcrEvidence(row, size).numbers[0]?.digits).toBe('10500000')
  expect(frameOcrEvidence([...row, ...field('5829330').map(w => ({ ...w, top: 340 }))], size).numbers).toEqual([])
  expect(frameOcrEvidence([...row, box('1', 255, 305)], size).numbers).toEqual([])
})

test('whole-page numbers survive detached punctuation and fused headings', () => {
  const value = { ...box('6373632', 335, 300), width: 78, conf: 94 }
  const label = box('Mitgl-Nr', 222, 300)
  const end = box('Aufnahme:', 430, 300)
  const spaced = [label, box(':', 272, 300), value, end]
  const fused = { ...value, text: 'Mitgl-Nr*6373632', left: 222, width: 191 }
  expect(frameOcrEvidence(spaced, size).numbers[0]?.digits).toBe('6373632')
  expect(frameOcrEvidence([label, value, { ...end, text: 'Aufsahme:1.5.37' }], size).numbers[0]?.digits).toBe('6373632')
  const split = [label, { ...value, text: '637', width: 40 }, { ...value, text: '632', left: 360, width: 35 }, end]
  expect(frameOcrEvidence(split, size).numbers).toEqual([])
  expect(frameOcrEvidence([fused, end], size).numbers[0]).toMatchObject({
    digits: '6373632', bounds: { x: 222, y: 300, w: 191 },
  })
  expect(frameOcrEvidence([{ ...fused, text: 'Mitgl-Nr*16.3.1941' }, end], size).numbers).toEqual([])
  expect(frameOcrEvidence([label, value, { ...value, left: 370 }, end], size).numbers).toEqual([])
})

test('a weak admission label cannot locate a number without a clear number heading', () => {
  const name = box('Name:', 222, 220)
  const fragment = box('Nt', 224, 300)
  const value = { ...box('4601372', 315, 300), width: 91, conf: 99 }
  const weak = { ...box('Aufn-', 435, 300), conf: 75 }
  expect(frameOcrEvidence([name, fragment, value, weak], size).numbers).toEqual([])
  expect(frameOcrEvidence([name, box('Nr.', 223, 300), value, weak], size).numbers[0]?.digits).toBe(value.text)
  for (const heading of ['Mufn:', 'Afn-']) {
    const other = { ...weak, text: heading, conf: 92 }
    expect(frameOcrEvidence([name, fragment, value, other], size).numbers[0]?.digits).toBe(value.text)
  }
})

test('compact typewritten numbers need aligned columns when both labels are damaged', () => {
  const name = box('Name:', 222, 220)
  const fragment = { ...box('Re', 224, 300), width: 21, conf: 57 }
  const number = { ...box('7242873', 294, 300), width: 70, conf: 98 }
  const end = { ...box('Aufn-', 410, 300), conf: 78 }
  const read = (...words: ReturnType<typeof box>[]) => frameOcrEvidence(words, size).numbers
  for (const label of [end, { ...end, text: 'atufn149429.', conf: 52 }]) {
    expect(read(name, fragment, number, label)).toEqual([{
      position: 1, digits: number.text, confidence: 98, bounds: { x: 294, y: 300, w: 70, h: 25 },
    }])
    expect(read(fragment, number, label)).toEqual([])
    expect(read(name, number, label)).toEqual([])
    expect(read(name, { ...fragment, left: 145 }, number, label)).toEqual([])
    expect(read(name, { ...fragment, text: 'Geb.' }, number, label)).toEqual([])
    expect(read(name, fragment, { ...number, width: 91 }, label)).toEqual([])
    expect(read(name, fragment, { ...number, conf: 96 }, label)).toEqual([])
    expect(read(name, fragment, { ...number, text: '24.2873' }, label)).toEqual([])
    expect(read(name, fragment, number, box('0', 366, 300), label)).toEqual([])
    expect(read(name, fragment, number, { ...label, text: 'Ort:' })).toEqual([])
  }
})

test('joined membership labels need an aligned application row and a unique card', () => {
  const merged = { ...box('MitglNr27654321', 221, 324), width: 140 }
  const admission = { ...box('"Aufnahme:', 395, 324), width: 76 }
  const application = [box('Aufnahme', 220, 354), box('beantragt', 282, 354), box('am:', 340, 354)]
  const words = [box('Name:', 220, 230), merged, admission, ...application]
  const read = (row: typeof words) => joinedNumberChecks(frameOcrEvidence(row, size))
  expect(frameOcrEvidence(words, size).numbers).toEqual([])
  expect(read(words.toReversed())).toEqual([{
    position: 1, joinedLabel: merged.text, digits: '7654321', confidence: 84, requiresCheck: true,
    bounds: { x: 221, y: 324, w: 140, h: 25 },
  }])
  for (const skip of words)
    expect(read(words.filter(w => w !== skip))).toEqual([])
  for (const text of ['GebNr27654321', 'MitglNr10234567', 'MitglNr2765432', 'MitglNr2O654321', 'MitglNr21111111'])
    expect(read(words.map(w => w === merged ? { ...w, text } : w))).toEqual([])
  expect(read([...words, box('5', 366, 324)])).toEqual([])
  expect(read([...words, box('Hinweis', 138, 444), box('siehe', 210, 444), box('unter', 281, 444)])).toEqual([])
  expect(read([...words, { ...merged, top: 330 }, { ...admission, top: 330 }])).toEqual([])
})

test('a damaged thousands separator needs both printed headings and a single aligned typed field', () => {
  const paper = { width: 2294, height: 3035 }
  const name = { ...box('Name:', 504, 411), width: 82, height: 45, conf: 99 }
  const member = { ...box('Mitgl-Nr:', 503, 561), width: 141, height: 67, conf: 80 }
  const number = { ...member, text: '8+229.242', left: 706, width: 167, conf: 78 }
  const end = { ...member, text: 'Aufn:', left: 904, width: 73, conf: 84 }
  const words = [name, member, number, end]
  const read = (row: typeof words) => frameOcrEvidence(row, paper, { readNumbers: true }).numbers
  expect(frameOcrEvidence(words, paper).numbers).toEqual([])
  expect(read(words.toReversed())).toEqual([{
    position: 1, digits: '8229242', confidence: 78, requiresCheck: true, groupedWord: number.text,
    bounds: { x: 706, y: 561, w: 167, h: 67 },
  }])
  expect(read([name, member, { ...number, text: '8.229+242' }, end])).toHaveLength(1)
  for (const skip of words)
    expect(read(words.filter(w => w !== skip))).toEqual([])
  for (const text of ['8+229+242', '8+229.24', '8+22.9242', '8+229.24O', '8+229242', '0+229.242', '1+111.111'])
    expect(read([name, member, { ...number, text }, end])).toEqual([])
  for (const change of [{ conf: 65 }, { width: 45 }, { top: 564 }, { left: 598 }])
    expect(read([name, member, { ...number, ...change }, end])).toEqual([])
  for (const change of [{ text: 'Geb-Datum' }, { left: 411 }, { conf: 65 }])
    expect(read([name, { ...member, ...change }, number, end])).toEqual([])
  for (const change of [{ text: 'Ort:' }, { left: 869 }, { conf: 65 }])
    expect(read([name, member, number, { ...end, ...change }])).toEqual([])
  expect(read([...words, { ...number, text: '1', left: 666, width: 18 }])).toEqual([])
  expect(read([...words, { ...number, top: 565 }])).toEqual([])
  expect(read([...words, box('Hinweis', 138, 444), box('siehe', 210, 444), box('unter', 281, 444)])).toEqual([])
})

test('only focused checks use a narrow typed number between damaged labels', () => {
  const paper = { width: 2288, height: 2992 }
  const name = box('Name:', 482, 338)
  const birth = box('Geb,-Datum:', 481, 486)
  const place = box('Geb-Ort‘', 826, 486)
  const stub = box('Mitgtenez', 484, 503)
  const number = { ...box('6436945', 653, 503), width: 123, conf: 81 }
  const end = box('Autaz', 882, 503)
  const words = [name, birth, place, stub, number, end]
  const fields = (row: typeof words) => frameOcrEvidence(row, paper, { readNumbers: true }).numbers
  expect(frameOcrEvidence(words, paper).numbers).toEqual([])
  expect(fields(words.toReversed())).toEqual([{
    position: 1, digits: '6436945', confidence: 81, requiresCheck: true,
    bounds: { x: 653, y: 503, w: 123, h: 25 },
  }])
  for (const omit of words)
    expect(fields(words.filter(w => w !== omit))).toEqual([])
  expect(fields(words.map(w => w === stub ? { ...stub, text: 'Geb.' } : w))).toEqual([])
  expect(fields(words.map(w => w === end ? { ...end, text: 'Ort:' } : w))).toEqual([])
  for (const change of [{ conf: 64 }, { text: '643694' }, { text: '643694S' }, { width: 155 }, { left: 510 }])
    expect(fields(words.map(w => w === number ? { ...number, ...change } : w))).toEqual([])
  for (const extra of [box('8', 597, 503), box('3', 800, 503), box('9', 630, 504)])
    expect(fields([...words, extra])).toEqual([])
  expect(fields([...words, ...[stub, number, end].map(w => ({ ...w, top: 519 }))])).toEqual([])
  expect(fields([...words, box('Hinweis', 200, 410), box('siehe', 252, 410), box('unter', 310, 410)])).toEqual([])
})

test('a dotted number between damaged type and Aufn needs a birth heading above it', () => {
  const name = box('Name:', 518, 403)
  const birth = box('Geb-Datum:', 516, 494)
  const stub = box('xı:', 518, 543)
  const number = { ...box('6.614.085', 627, 543), width: 180 }
  const end = box('Aufn-', 894, 543)
  const paper = { width: 2347, height: 3040 }
  const words = [name, birth, stub, number, end]
  const read = (row: typeof words) => frameOcrEvidence(row, paper, { readNumbers: true }).numbers
  expect(frameOcrEvidence(words, paper).numbers).toEqual([])
  expect(read(words.toReversed())).toEqual([{
    position: 1, digits: '6614085', confidence: 84, requiresCheck: true,
    bounds: { x: 627, y: 543, w: 180, h: 25 },
  }])
  // The birth heading can also locate the card when Name has faded.
  expect(read(words.slice(1))).toEqual(read(words))
  for (const omit of [birth, stub, number, end])
    expect(read(words.filter(w => w !== omit))).toEqual([])
  for (const text of ['6.61.085', '6.6I4.085', '6.0614.85', '6.11.1938', '6614085'])
    expect(read(words.map(w => w === number ? { ...number, text } : w))).toEqual([])
  for (const change of [{ left: 750 }, { top: 410 }, { conf: 52 }])
    expect(read(words.map(w => w === birth ? { ...birth, ...change } : w))).toEqual([])
  for (const change of [{ text: 'am:' }, { text: 'Ort' }, { conf: 53 }])
    expect(read(words.map(w => w === end ? { ...end, ...change } : w))).toEqual([])
  expect(read([...words, box('3', 818, 542)])).toEqual([])
  expect(read(words.map(w => w === stub ? { ...stub, text: 'Geb.' } : w))).toEqual([])
})

test('a wider typed number needs a complete application row below it', () => {
  const name = box('Name:', 487, 345)
  const stub = box('ge:', 487, 518)
  const value = { ...box('7743129', 581, 518), width: 183, conf: 98 }
  const end = box('gfm.', 862, 518)
  const below = [box('Aufnahme', 481, 569), box('beantragt', 569, 569), box('am:', 660, 569)]
  const read = (...row: typeof below) => frameOcrEvidence([name, stub, value, end, ...row], { width: 2406, height: 3046 }, { readNumbers: true }).numbers
  expect(read(...below)[0]).toMatchObject({ position: 1, digits: value.text, requiresCheck: true })
  expect(read(...below.slice(1))).toEqual([])
  expect(read(...below.map(w => ({ ...w, top: 670 })))).toEqual([])
  expect(read(...below.map(w => ({ ...w, left: w.left + 200 })))).toEqual([])
  expect(read(...below, box('6', 555, 518))).toEqual([])
})

test('a damaged admission heading beside a wide number needs another printed label', () => {
  const name = box('Name:', 485, 854)
  const stub = box('xe-', 488, 999)
  const number = { ...box('9225493', 593, 999), width: 198, conf: 100 }
  const end = { ...box('aum-', 841, 999), conf: 91 }
  const application = [box('Aufnahme', 478, 1067), box('beantragt', 569, 1067)]
  const paper = { width: 2310, height: 2982 }
  const read = (...row: typeof application) => frameOcrEvidence([name, ...row], paper, { readNumbers: true }).numbers
  const nr = { ...stub, text: 'Nr-' }
  expect(read(stub, number, end, ...application)[0]).toMatchObject({ digits: number.text, requiresCheck: true })
  expect(read(nr, number, { ...end, text: 'um-' })[0]?.digits).toBe(number.text)
  expect(read(stub, number, end)).toEqual([])
  expect(read(stub, number, end, application[0]!)).toEqual([])
  expect(read(nr, { ...number, conf: 92 }, end)).toEqual([])
  expect(read(nr, number, { ...end, conf: 48 })).toEqual([])
  expect(read(nr, number, { ...end, text: 'am:' })).toEqual([])
  expect(read(stub, number, end, ...application.map(w => ({ ...w, top: w.top + 60 })))).toEqual([])
  expect(frameOcrEvidence([name, nr, number, end], paper).numbers).toEqual([])
})

test('early serials can precede a joined Vor-und heading and a dotted rule', () => {
  const prefix = [box('Mitglieds', 194, 175), box('Nr.', 260, 175),
    { ...box('3263402', 320, 175), width: 100, conf: 97 }]
  const heading = (first: string, last: string, left = 508) => [
    { ...box(first, 438, 175), width: 58 }, box(last, left, 175),
  ]
  const read = (words: typeof prefix) => frameOcrEvidence(words, size).numbers.map(n => n.digits)
  const joined = heading('Vor-und', 'Zuname.')
  expect(read([...prefix, ...joined].toReversed())).toEqual(['3263402'])
  expect(read([...prefix, ...heading('Vorund', 'Zuname,')])).toEqual(['3263402'])
  expect(read([...prefix, box('Vor-', 438, 175), box('und', 490, 175), box('Zuname_', 541, 175)])).toEqual(['3263402'])
  expect(read([...prefix, box('Zu-', 438, 175), box('und', 490, 175), box('Vorname__', 525, 175)])).toEqual(['3263402'])
  expect(read([...prefix, ...heading('Vor-und', 'Vorname')])).toEqual([])
  expect(read([...prefix, ...heading('Vor-und', 'Zuname.Z')])).toEqual([])
  expect(read([...prefix, ...heading('Vor-und', 'Zuname', 600)])).toEqual([])
  expect(read([...prefix, ...heading('Vor-und', 'Zuname', 462)])).toEqual([])
  expect(read([...prefix, ...joined.map(w => ({ ...w, top: 176 }))])).toEqual([])
  expect(read([...prefix.map(w => ({ ...w, conf: 96 })), ...joined])).toEqual([])
})

test('a six-digit serial can occupy less of the heading when centered between clear labels', () => {
  const paper = { width: 2374, height: 3040 }
  const label = { ...box('Mitglieds', 477, 1509), width: 118, conf: 98 }
  const nr = { ...box('Nr.', 616, 1509), width: 54 }
  const number = { ...box('764149', 729, 1509), width: 163, conf: 96 }
  const first = { ...box('Vor-', 947, 1509), width: 55, conf: 98 }
  const and = { ...box('und', 1022, 1509), width: 38, conf: 100 }
  const last = { ...box('Zuname.', 1081, 1509), width: 97, conf: 94 }
  const read = (value = number, head = first, end = last) =>
    frameOcrEvidence([end, and, head, value, nr, label], paper).numbers
  expect(read()).toEqual([{ position: 2, digits: '764149', confidence: 96, bounds: { x: 729, y: 1509, w: 163, h: 25 } }])
  for (const change of [{ left: 706 }, { left: 753 }, { width: 124 }, { conf: 89 }, { text: '76414' }, { text: '7641492' }])
    expect(read({ ...number, ...change })).toEqual([])
  expect(read(number, { ...first, conf: 57 })).toEqual([])
  expect(read(number, first, { ...last, text: 'Zuname.X' })).toEqual([])
})

test('older cards put the serial before the name on the same heading line', () => {
  const header = (digits: string, top: number) => [
    box('Mitglieds', 194, top), box('Nr.', 260, top),
    { ...box(digits, 320, top), width: 100, conf: 97 },
    box('Vor-', 438, top), box('und', 490, top), box('Zuname:', 541, top),
  ]
  const top = header('2313930', 175)
  const lower = header('3125305', 801)
  const read = (words: ReturnType<typeof box>[]) => frameOcrEvidence(words, size).numbers
  expect(read([...lower, ...top.toReversed()])).toEqual([
    { position: 1, digits: '2313930', confidence: 97, bounds: { x: 320, y: 175, w: 100, h: 25 } },
    { position: 2, digits: '3125305', confidence: 97, bounds: { x: 320, y: 801, w: 100, h: 25 } },
  ])
  expect(read(header('310456', 490))[0]?.position).toBe(1)
  expect(read(top.map(w => ({ ...w, conf: 92 })))).toEqual([])
  expect(read(top.map(w => ({ ...w, width: 45 })))).toEqual([])
  expect(read(lower.slice(1))).toEqual([])
  expect(read(top.slice(0, -1))).toEqual([])
  expect(read([...top.slice(0, 4), ...lower.slice(4)])).toEqual([])
  expect(read(header('1.2.1940', 161))).toEqual([])
  expect(read(header('?313930', 161))).toEqual([])
  expect(read([...top, ...header('310456', 490)])).toEqual([])
  expect(read([...top, box('Hinweis', 200, 410), box('siehe', 252, 410), box('unter', 310, 410)])).toEqual([])
})

test('a typed label fused to a surname can sit below the address baseline', () => {
  const address = box('Mohnung:', 597, 161)
  const merged = { ...box('same:Becker', 206, 174), width: 164 }
  const given = box('Karl', 468, 174)
  const [name] = locateNameRegions([address, merged, given], size, nameHeading)
  expect(name!.bounds!.y + name!.bounds!.h).toBeGreaterThan(given.top + given.height)
  expect(name!.bounds!.x).toBeLessThan(merged.left + 50)
  expect(name!.fieldOcr).toBeUndefined()
  expect(locateNameRegions([merged, given], size, nameHeading)).toEqual([])
})

test('a faint correction can overlap a fused Vor und heading', () => {
  const prefix = box('yorund', 465, 852)
  const label = box('Zuname,', 531, 852)
  const overlap = box('UUIC', 480, 844)
  const [name] = locateNameRegions([prefix, label, overlap], size, nameHeading)
  expect(name!.bounds!.x).toBeLessThan(prefix.left)
  expect(name!.bounds!.y).toBeLessThan(790)
  expect(name!.fieldOcr).toBeUndefined()
  expect(locateNameRegions([prefix, label], size, nameHeading)[0]!.bounds!.x).toBeGreaterThan(label.left)
})

test('a damaged name fragment inside the surname respects the typed heading column', () => {
  const fragment = box('NAM', 295, 826)
  const anchors = [box('Mustritt:', 218, 1014), box('Ausshluß', 217, 1064)]
  const [name] = locateNameRegions([fragment, ...anchors], size, nameHeading)
  expect(name!.bounds!.x).toBeLessThan(255)
  expect(name!.bounds!.x + name!.bounds!.w).toBeLessThan(630)
  expect(name!.fieldOcr).toBeUndefined()
  expect(locateNameRegions([fragment, anchors[0]!], size, nameHeading)[0]!.label).toEqual(fragment)
})

test('a damaged Zuname next to the printed prefix resolves a compact card', () => {
  const headings = [box('Eingetreten', 240, 946), box('Ausgetreten', 244, 982)]
  const row = [{ ...box('45084G_vor', 431, 874), width: 72 }, box('und', 520, 874), box('Zmamg', 556, 874)]
  const [name] = locateNameRegions([...headings, ...row], size, nameHeading)
  expect(name!.bounds!.y + name!.bounds!.h).toBeGreaterThan(890)
  expect(name!.bounds!.y + name!.bounds!.h).toBeLessThan(945)
  expect(name!.fieldOcr).toBeUndefined()
  expect(locateNameRegions(row.slice(1), size, nameHeading)).toEqual([])
})

test('a stamp merged with the end of Vor can anchor a damaged name heading', () => {
  const stamp = { ...box('842855yo-', 382, 230), width: 120 }
  const prefix = box('und', 515, 230)
  const heading = box('Zume', 550, 230)
  const find = (...words: typeof stamp[]) => frameOcrEvidence([...words, heading], size)
  expect(find(stamp, prefix).names).toMatchObject([{ position: 1, text: null }])
  expect(find(stamp, prefix).numbers).toEqual([])
  expect(find(stamp).names).toEqual([])
  expect(find({ ...stamp, text: '842855' }, prefix).names).toEqual([])
  expect(find({ ...stamp, top: 180 }, prefix).names).toEqual([])
  expect(find({ ...stamp, width: 46 }, prefix).names).toEqual([])
})

test('damaged and fused Zuname headings need a related prefix and a nearby stamp', () => {
  for (const fused of [true, false]) {
    const stamp = box('B28900', 336, fused ? 180 : 210)
    const prefix = box(fused ? 'Vor' : 'und', 480, 210)
    const heading = box(fused ? 'undiZunane' : 'Zumame', 518, 210)
    const [name] = locateNameRegions([stamp, prefix, heading], size, nameHeading)
    expect(name?.position).toBe(1)
    expect(name?.fieldOcr).toBeUndefined()
    expect(name!.bounds!.x).toBeGreaterThan(530)
    expect(name!.bounds!.x).toBeLessThan(590)
    expect(name!.bounds!.y + name!.bounds!.h).toBeGreaterThan(235)
    expect(locateNameRegions([prefix, heading], size, nameHeading)).toEqual([])
    expect(locateNameRegions([stamp, heading], size, nameHeading)).toEqual([])
    expect(locateNameRegions([{ ...stamp, top: 310 }, prefix, heading], size, nameHeading)).toEqual([])
    expect(locateNameRegions([stamp, { ...prefix, left: 355 }, heading], size, nameHeading)).toEqual([])
  }
})

test('compares row height at pixel precision on fractional page dimensions', () => {
  const field = { x: 205, y: 200, w: 380, h: 94 }
  const words = [box('Sommer', 269, 212), box('Gustav', 444, 212)].map(word => ({ ...word, height: 40 }))
  expect(typedNameRow(words, field, { width: 1200, height: 1595 })?.text).toBe('Sommer Gustav')
  expect(typedNameRow(words, field, { width: 1200, height: 1578 })).toBeUndefined()
})

test('locates the first aligned typewritten row above an occupation without losing the right edge', () => {
  const field = { x: 205, y: 200, w: 380, h: 94 }
  const surname = box('Schmidt', 269, 212)
  const given = box('Gustav', 444, 212)
  const occupation = box('Schneidermstr.', 432, 242)
  const words = [occupation, given, box('Name:', 202, 230), surname]
  const original = structuredClone(words)
  expect(typedNameRow(words, field, size)).toEqual({ bounds: { x: 250, y: 204, w: 335, h: 41 }, text: 'Schmidt Gustav' })
  expect(words).toEqual(original)
  expect(field).toEqual({ x: 205, y: 200, w: 380, h: 94 })
})

test('a single given name must be isolated from the surname and any suffix', () => {
  const bounds = { x: 205, y: 200, w: 380, h: 94 }
  const surname = box('Bauer', 265, 226)
  const given = { ...box('Peter', 340, 226), conf: 96 }
  const read = (word = given, ...extra: typeof given[]) =>
    typedGivenBounds([surname, word, ...extra], { bounds, text: 'Bauer Peter' }, size)
  expect(read()).toEqual({ x: 326, y: 200, w: 73, h: 94 })
  expect(read(given, { ...box('Wohnung:', 575, 234), width: 68 })).toEqual(read())
  expect(read(given, box('II', 570, 226))).toBeUndefined()
  expect(read({ ...given, conf: 89 })).toBeUndefined()
  expect(read({ ...given, left: 320 })).toBeUndefined()
  expect(read({ ...given, left: 535 })).toBeUndefined()
  expect(read({ ...given, top: 218 })).toBeUndefined()
  expect(read({ ...given, text: 'Paul' })).toBeUndefined()
  expect(read(given, box('II', 408, 226))).toBeUndefined()
  expect(read(given, box('J.', 318, 226))).toBeUndefined()
})

test('a short typewritten pair needs a clear gap and a matching heading on its baseline', () => {
  const field = { x: 205, y: 200, w: 380, h: 94 }
  const heading = box('Name:', 190, 232)
  const family = { ...box('Böhm', 264, 232), width: 35 }
  const given = box('Peter', 317, 232)
  const read = (...words: typeof heading[]) => typedNameRow([family, given, ...words], field, size)
  expect(read(heading)).toEqual({ text: 'Böhm Peter', bounds: { x: 245, y: 224, w: 136, h: 41 } })
  expect(read()).toBeUndefined()
  expect(read({ ...heading, top: 240 })).toBeUndefined()
  expect(read(heading, box('II', 389, 232))?.text).toBe('Böhm Peter II')
  expect(read(heading, box('I', 389, 232))).toBeUndefined()
  expect(typedNameRow([heading, { ...family, width: 50 }, given], field, size)).toBeUndefined()
})

test('rejects misaligned words, single names, handwriting fields and unrelated columns', () => {
  const field = { x: 205, y: 200, w: 380, h: 94 }
  const surname = box('Schmidt', 269, 212)
  const given = box('Gustav', 444, 212)
  for (const other of [
    box('Schneider', 444, 246), box('Wohnung:', 444, 212), box('Karl', 311, 212),
    box('Anna', 586, 212), { ...given, height: 50 }, { ...given, height: 23 },
  ])
    expect(typedNameRow([surname, other], field, size)).toBeUndefined()
  expect(typedNameRow([surname], field, size)).toBeUndefined()
  const wide = { x: 501, y: 200, w: 472, h: 94 }
  expect(typedNameRow([box('Schmidt', 565, 212), box('Gustav', 712, 212)], wide, size)).toBeUndefined()
  expect(typedNameRow([box('Schmidt', 269, 272), box('Gustav', 444, 272)], field, size)).toBeUndefined()
})

test('the Zu- und Vorname heading can end in a rule beside the serial', () => {
  const row = [
    box('Mitglieds', 228, 204), box('Nr', 305, 204),
    { ...box('1234567.', 358, 204), width: 95, conf: 98 },
    { ...box('Zu-', 468, 204), width: 23 }, { ...box('und', 502, 204), width: 21 },
    box('Vorname-', 535, 204), box('Beispiel', 618, 209), box('Heinz', 769, 209),
  ]
  const read = (words: typeof row) => frameOcrEvidence(words, size)
  const fields = read(row.toReversed())
  expect(fields.names[0]?.text).toBe('Beispiel Heinz')
  expect(fields.numbers[0]?.digits).toBe('1234567')
  expect(read(row.filter(w => w.text !== 'und')).names).toEqual([])
  expect(read(row.map(w => w.text === 'Zu-' ? { ...w, top: 219 } : w)).names).toEqual([])
  expect(read(row.map(w => w.text === 'Zu-' ? { ...w, text: 'Vor-' } : w)).numbers).toEqual([])
  expect(read(row.map(w => w.text === '1234567.' ? { ...w, text: '123.4567' } : w)).numbers).toEqual([])
})

test('damaged compact entry columns need an aligned exclusion row without a stamp', () => {
  const entry = box('Kingetreten', 228, 264)
  const again = box('wicdercingetr,am', 458, 264)
  const exclusion = box('Ausgeschlossen', 229, 338)
  const read = (...words: ReturnType<typeof box>[]) => locateNameRegions(words, size, nameHeading)
  const regions = read(entry, again, exclusion)
  expect(regions).toHaveLength(1)
  const region = regions[0]!
  expect(region.position).toBe(1)
  expect(region.fieldOcr).toBeUndefined()
  expect(region.bounds!.y).toBeLessThan(150)
  expect(region.bounds!.y + region.bounds!.h).toBeLessThan(entry.top)
  expect(read(entry, again)).toEqual([])
  expect(read(entry, exclusion)).toEqual([])
  expect(read(entry, { ...again, left: 252 }, exclusion)).toEqual([])
  expect(read(entry, { ...again, top: 296 }, exclusion)).toEqual([])
  expect(read(entry, again, { ...exclusion, left: 296 })).toEqual([])
})

test('a dropped letter in the exit row needs another aligned wide heading', () => {
  const exit = box('Augeticten', 251, 387)
  const again = box('Wicdereingetr', 250, 421)
  const read = (...words: ReturnType<typeof box>[]) => locateNameRegions(words, size, nameHeading)
  const fields = read(exit, again, box('Fragment', 630, 182))
  expect(fields).toHaveLength(1)
  expect(fields[0]!.bounds!.y).toBeLessThan(160)
  expect(fields[0]!.bounds!.x).toBeLessThan(630)
  expect(fields[0]!.fieldOcr).toBeUndefined()
  expect(read(exit, box('Fragment', 630, 202))).toEqual([])
  expect(read(exit, { ...again, top: 478 })).toEqual([])
})

test('a tall field can reach a lower typed pair only on the printed Name line', () => {
  const field = { x: 231, y: 108, w: 362, h: 108 }
  const heading = box('Name-', 217, 178)
  const row = [box('Becker', 299, 178), box('Kurt', 410, 178)]
  const read = (...words: ReturnType<typeof box>[]) => typedNameRow([...row, ...words], field, size)
  expect(read(heading)?.text).toBe('Becker Kurt')
  expect(read()).toBeUndefined()
  expect(read({ ...heading, text: 'Beruf:' })).toBeUndefined()
  expect(read({ ...heading, top: 152 })).toBeUndefined()
  expect(read({ ...heading, left: 108 })).toBeUndefined()
})

test('a high name pair keeps the handwriting reader above the occupation', () => {
  const field = { x: 145, y: 631, w: 375, h: 94 }
  const pair = [box('Meier', 231, 645), box('Wilhelm', 387, 645)]
  const job = box('Schlosser', 324, 675)
  const bounds = handwritingRow([...pair, job], field, size)
  expect(bounds.y).toBeLessThan(645)
  expect(bounds.y + bounds.h).toBeGreaterThanOrEqual(670)
  expect(bounds.y + bounds.h).toBeLessThan(691)
  const original = handwritingRow([], field, size)
  expect(handwritingRow(pair, field, size)).toEqual(original)
  expect(handwritingRow([...pair, { ...job, left: 141 }], field, size)).toEqual(bounds)
  expect(handwritingRow([pair[0]!, box('Wxlhelm', 387, 645), job], field, size)).toEqual(original)
  expect(handwritingRow([pair[0]!, box('Wilhelm', 387, 646), job], field, size)).toEqual(original)
  expect(handwritingRow([pair[0]!, job], field, size)).toEqual(original)
  expect(handwritingRow([...pair, { ...job, left: 620 }], field, size)).toEqual(original)
  expect(handwritingRow([...pair, { ...job, top: 653 }], field, size)).toEqual(original)
  const address = box('Wohnung', 509, 652)
  const aligned = handwritingRow([...pair, job, address], field, size)
  expect(aligned.x + aligned.w).toBeLessThan(509)
  expect(aligned.x + aligned.w).toBeGreaterThan(432)
  const damaged = { ...address, text: 'wanz' }
  expect(handwritingRow([...pair, job, damaged], field, size)).toEqual(bounds)
  expect(handwritingRow([...pair, job, damaged, box('Ortsgr.', 508, 681)], field, size)).toEqual(aligned)
})

test('handwriting follows the heading and keeps room for descenders at any dpi', () => {
  const field = { x: 450, y: 97, w: 395, h: 112 }
  const label = { ...box('Zuname:', 426, 150), width: 50 }
  const frame = { width: 1000, height: 2000 }
  const bounds = handwritingRow([box('Vorname:', 450, 912), label], field, frame)
  expect(bounds).toEqual({ x: 474, y: 118, w: 336, h: 94 })
  expect(handwritingRow([], field, frame)).toEqual({ x: 464, y: 117, w: 346, h: 94 })
  expect(handwritingRow([{ ...label, left: 852, top: 300, width: 100 }],
    { x: 900, y: 194, w: 790, h: 224 }, { width: 2000, height: 4000 }))
    .toEqual({ x: 947, y: 236, w: 673, h: 188 })
  expect(handwritingRow([], { x: 210, y: 120, w: 302, h: 86 }, frame))
    .toEqual({ x: 236, y: 126, w: 265, h: 94 })
})

test('a tall aligned pair can start above the handwriting window', () => {
  const field = { x: 451, y: 97, w: 395, h: 112 }
  const frame = { width: 1000, height: 2000 }
  const heading = box('Zuname:', 426, 150)
  const first = { ...box('Adolph', 511, 110), width: 82, height: 66 }
  const second = { ...box('Albert', 665, 110), width: 72, height: 66 }
  const read = (...words: typeof heading[]) => handwritingRow([heading, ...words], field, frame)
  const plain = read()
  const pair = read(second, first)
  expect(pair.y).toBeLessThan(first.top)
  expect(pair.y).toBeGreaterThanOrEqual(field.y)
  expect(pair.y + pair.h).toBe(plain.y + plain.h)
  expect(read(first)).toEqual(plain)
  expect(read(first, { ...second, top: 112 })).toEqual(plain)
  expect(read(first, { ...second, height: 40 })).toEqual(plain)
  expect(read(first, second, box('Jr', 610, 110))).toEqual(plain)
  expect(read(first, second, box('%,', 610, 110))).toEqual(plain)
  expect(read({ ...first, top: 70 }, { ...second, top: 70 })).toEqual(plain)
  expect(read(first, { ...second, left: 813 })).toEqual(plain)
})

test('a birth date resembling Name cannot displace a reversed wide heading', () => {
  const row = [box('zu.', 456, 864), box('und', 488, 864), box('Vomame-', 520, 864)]
  const date = [box('Geboren', 227, 928), { ...box('ZAMA/', 302, 928), conf: 99 }, box('08', 407, 928)]
  const [upper, lower] = frameOcrEvidence([box('Name:', 230, 187), ...date, ...row], size).names
  expect(upper?.position).toBe(1)
  expect(lower?.position).toBe(2)
  expect(lower!.bounds.x).toBeGreaterThan(520)
  expect(lower!.bounds.y + lower!.bounds.h).toBeLessThan(date[0]!.top)
  expect(frameOcrEvidence(date, size).names).toEqual([])
  expect(frameOcrEvidence(row.slice(1), size).names).toEqual([])
})

test('a left-shifted short form needs a birth row at the measured pitch', () => {
  const fixed = [box('Bauer', 350, 640), box('Anna', 484, 640), box('Stand', 262, 736),
    box('Ausgetr.', 258, 837), box('MWiedereingetr', 257, 880)]
  const birth = box('6.D', 261, 689)
  const first = box('Wohnung', 260, 1024)
  const last = box('MWohnung.', 259, 1120)
  const find = (...more: typeof birth[]) => locateNameRegions([...fixed, ...more], size, nameHeading)
  const [region] = find(birth, first, last)
  expect(region?.bounds?.x).toBeLessThan(350)
  expect(region?.bounds?.y).toBeLessThan(640)
  expect(region?.fieldOcr).toBeUndefined()
  expect(find(first, last)).toEqual([])
  expect(find({ ...birth, top: 710 }, first, last)).toEqual([])
  expect(find(birth, first)).toEqual([])
})

test('two monthly reports distinguish a damaged address label from a second card', () => {
  const fragment = box('zvmnm', 608, 763)
  const line = [box('zne', 145, 563), box('Bauer', 229, 563), box('Anna', 442, 563), box('www', 612, 563)]
  const entry = box('aenne', 146, 696)
  const repeat = box('Wiederaufn.', 145, 729)
  const request = box('beontrogt', 210, 729)
  const report = box('Monatomeidg.', 608, 896)
  const next = box('Menatemeldg', 611, 1020)
  const anchors = [entry, repeat, request, report, next]
  const find = (...more: typeof entry[]) => locateNameRegions([...line, fragment, ...more], size, nameHeading)
  const [region] = find(...anchors)
  expect(region?.position).toBe(1)
  expect(region?.label).toBe(line[0]!)
  expect(find(...anchors, box('Gelöſcht?', 148, 789))).toEqual([region!])
  expect(region?.fieldOcr).toBeUndefined()
  const bounds = region!.bounds!
  expect(bounds.x).toBeLessThan(229)
  expect(bounds.x + bounds.w).toBeLessThan(612)
  expect(bounds.x + bounds.w).toBeGreaterThan(487)
  for (const missing of anchors)
    expect(find(...anchors.filter(w => w !== missing))[0]?.position).toBe(2)
  expect(find(entry, repeat, request, report, { ...next, top: 960 })[0]?.position).toBe(2)
  expect(find(entry, repeat, request, report, { ...next, left: 654 })[0]?.position).toBe(2)
  const clear = [box('Zuname', 608, 763), ...line, ...anchors]
  expect(locateNameRegions(clear, size, nameHeading)[0]?.position).toBe(2)
})

test('two reports in the address column can corroborate a damaged reapplication heading', () => {
  const line = [box('zune', 126, 660), box('Meyer', 226, 660), box('Berta', 430, 660), box('Wom', 596, 660)]
  const again = box('Wiederouft', 126, 824)
  const stamp = box('6178320', 201, 760)
  const report = box('Monatemeldg.', 597, 870)
  const next = box('Monatsmeldg.', 598, 993)
  const find = (...more: typeof stamp[]) => locateNameRegions([...line, again, ...more], size, nameHeading)
  const [region] = find(stamp, report, next)
  expect(region?.bounds?.x).toBeLessThan(226)
  expect(region?.bounds?.y).toBeLessThan(660)
  expect(region!.bounds!.x + region!.bounds!.w).toBeLessThan(596)
  expect(region?.fieldOcr).toBeUndefined()
  expect(find(stamp, report)).toEqual([])
  expect(find(report, next)).toEqual([])
  expect(find(stamp, report, { ...next, left: 690 })).toEqual([])
  expect(find(stamp, report, { ...next, top: 1026 })).toEqual([])
})

test('an enlarged card needs four aligned headings and an address or a stamped membership line', () => {
  const lost = box('wum', 330, 672)
  const birth = box('G.D.', 330, 720)
  const stand = box('un', 330, 768)
  const address = box('Wohnung:', 329, 816)
  const short = [box('Mitgt.', 331, 816), box('518392', 430, 816), box('Feb.', 590, 816), box('1932', 650, 816)]
  const again = box('Wiedereingetr.', 328, 912)
  const line = [box('Sme', 329, 672), box('Winter', 438, 672), box('Johann', 587, 672)]
  const find = (...more: typeof birth[]) => locateNameRegions([stand, ...more], size, nameHeading)
  for (const region of [find(...line, birth, address)[0], find(lost, box('e', 330, 720), ...short, again)[0]]) {
    expect(region?.position).toBe(1)
    expect(region?.fieldOcr).toBeUndefined()
    expect(region?.bounds?.x).toBeLessThan(438)
    expect(region?.bounds?.y).toBeLessThan(663)
    expect(region!.bounds!.y + region!.bounds!.h).toBeGreaterThan(723)
    expect(region!.bounds!.y + region!.bounds!.h).toBeLessThan(736)
  }
  const field = find(...line, birth, address)[0]!.bounds!
  const hand = handwritingRow([...line, birth, stand, address], field, size)
  expect(hand.y).toBeLessThan(672)
  expect(hand.y + hand.h).toBeLessThan(field.y + field.h)
  expect(find(...line, birth)).toEqual([])
  expect(find(...line, { ...birth, top: 735 }, address)).toEqual([])
  expect(find(...line.slice(0, 2), birth, address)).toEqual([])
  expect(find(...line, birth, { ...address, left: 620 })).toEqual([])
  expect(find(lost, birth, ...short)).toEqual([])
  expect(find(lost, birth, ...short.slice(0, 3), again)).toEqual([])
  expect(find(lost, birth, ...short, { ...again, top: 954 })).toEqual([])
  expect(find(lost, ...line, birth, ...short, again)).toEqual([])
})

test('repeated address rows leave room for the end of a projected name', () => {
  const name = box('Becker', 240, 640)
  const last = box('HA', 521, 640)
  const exit = box('Austritt', 142, 805)
  const first = box('Wohnung', 606, 764)
  const second = box('Mohnung', 605, 888)
  const region = (...other: typeof exit[]) => locateNameRegions([exit, name, last, ...other], size, nameHeading)[0]!
  const edge = (...other: typeof exit[]) => {
    const field = region(...other).bounds!
    return field.x + field.w
  }
  expect(edge(first, second)).toBeGreaterThan(564)
  expect(edge(first, second)).toBeLessThan(606)
  expect(region(first, second).fieldOcr).toBeUndefined()
  expect(edge(first)).toBeLessThanOrEqual(564)
  expect(edge(first, { ...second, left: 650 })).toBeLessThanOrEqual(564)
  expect(edge(first, { ...second, top: 770 })).toBeLessThanOrEqual(564)
})

test('a trailing particle is visible when a confirmed address starts beyond the name', () => {
  const row = [box('Name:', 132, 640), box('Becker', 222, 640), box('Hans', 387, 640), box('von', 500, 640)]
  const region = (title: string) => locateNameRegions([...row, box(title, 593, 640)], size, pattern)[0]!
  expect(region('Wohnung:').fieldOcr).toBe('Becker Hans')
  const bounds = region('Wohnung:').bounds!
  expect(bounds.x + bounds.w).toBeGreaterThan(545)
  expect(bounds.x + bounds.w).toBeLessThan(593)
  expect(region('Berlin').bounds!.w).toBeLessThan(bounds.w)
})

test('a damaged initial on a fused form label needs a separate given name on its row', () => {
  const label = { ...box('%ameHuber', 150, 630), width: 155 }
  const find = (...more: typeof label[]) => locateNameRegions([label, ...more], size, nameHeading)
  const given = box('Karl', 347, 630)
  expect(find(given)[0]?.fieldOcr).toBe('Huber Karl')
  expect(find()).toEqual([])
  expect(find({ ...given, top: 682 })).toEqual([])
  expect(find({ ...given, text: 'Ort' })).toEqual([])
})

test('one left-aligned card can put its name in the lower band and its address below', () => {
  const exit = box('Ausgetreten:', 194, 1112)
  const reentry = box('Wiedereingetreten:', 194, 1152)
  const row = [box('Name:', 189, 768), box('Otto', 278, 768), box('Bauer', 399, 768)]
  const column = [box('Geb.', 190, 808), box('Stand:', 191, 848), box('Wohnung:', 192, 888), box('Gau:', 194, 1022)]
  const find = (...more: typeof exit[]) => locateNameRegions([...row, ...more], size, nameHeading)
  const [region] = find(...column, exit, reentry)
  expect(region?.position).toBe(1)
  expect(region?.bounds?.x).toBeLessThan(278)
  expect(region?.bounds?.y).toBeLessThan(768)
  expect(region!.bounds!.y + region!.bounds!.h).toBeGreaterThan(793)
  expect(region?.fieldOcr).toBeUndefined()
  for (const context of [[exit, reentry], [...column, reentry], [...column, exit],
    [...column, exit, reentry, box('Name:', 180, 210)], [...column, exit, reentry, box('Wohnung', 820, 768)],
    [...column, exit, reentry, { ...reentry, top: 1160 }], [...column, exit, { ...reentry, left: 412 }]]) {
    expect(find(...context).at(-1)?.position).toBe(2)
  }
})

test('a damaged first heading needs a matching grid above the exit and re-entry rows', () => {
  const label = box('dane', 178, 674)
  const form = [box('Peters', 270, 674), box('Albert', 410, 674), box('Geb.', 181, 722),
    box('Stand', 186, 770), box('Wohnung', 186, 818), box('Gau', 188, 986),
    box('Ausgetreten', 188, 1102), box('Wiedereingetreten', 189, 1150)]
  const find = (heading: typeof label, ...rest: typeof label[]) => locateNameRegions([heading, ...rest], size, nameHeading)
  const [region] = find(label, ...form)
  expect(region?.position).toBe(1)
  expect(region?.bounds?.x).toBeLessThan(270)
  expect(region?.bounds?.y).toBeLessThan(674)
  expect(region!.bounds!.y + region!.bounds!.h).toBeLessThan(722)
  expect(region?.fieldOcr).toBeUndefined()
  const correction = box('Meyer', 440, 649)
  const [corrected] = find(label, correction, ...form)
  expect(corrected!.bounds!.y).toBeLessThan(649)
  const [stamped] = find(label, { ...correction, text: 'berichtigt' }, ...form)
  expect(stamped!.bounds!.y).toBe(region!.bounds!.y)
  expect(find({ ...label, left: 70 }, ...form).some(r => r.position === 1)).toBe(false)
  expect(find(label, ...form.slice(0, 2), ...form.slice(-3)).some(r => r.position === 1)).toBe(false)
})

test('compact cards start with a name above membership and re-entry', () => {
  const label = box('Rame:', 230, 660)
  const row = [box('Meyer', 320, 660), box('Otto', 494, 660)]
  const reentry = box('Wiedereingetreten:', 228, 780)
  const membership = box('Mitgl-Nr.', 229, 719)
  const find = (...context: typeof label[]) => locateNameRegions([label, ...row, ...context], size, nameHeading)
  for (const evidence of [[membership], [box('aie', 228, 719), box('513642', 325, 719)],
    [box('uwne', 231, 719), box('O.6.', 233, 1065), box('Mitgl-Karte', 236, 1170)]]) {
    const [region] = find(reentry, ...evidence)
    expect(region?.position).toBe(1)
    expect(region?.bounds?.x).toBeLessThan(320)
    expect(region?.bounds?.y).toBeLessThan(660)
    expect(region!.bounds!.y + region!.bounds!.h).toBeGreaterThan(685)
    expect(region!.bounds!.y + region!.bounds!.h).toBeLessThan(719)
    expect(region?.fieldOcr).toBeUndefined()
  }
  expect(find(reentry)).toEqual([])
  expect(find(reentry, box('Wohnung', 228, 719))).toEqual([])
  expect(find(reentry, { ...membership, left: 324 })).toEqual([])
  expect(find(reentry, membership, { ...label, top: 657 }, box('Hans', 320, 657))).toEqual([])
  expect(find(reentry, membership, box('Wohnung', 825, 752))).toEqual([])
})

test('damaged centered names can use a split baseline or a word crossing the address rule', () => {
  const split = [box('Nüme:', 140, 670), box('Bauer', 212, 659), box('xsm', 312, 659)]
  const direct = box('Wohnung', 596, 686)
  const find = (...row: typeof split) => locateNameRegions(row, size, nameHeading)
  expect(find(...split, direct)[0]?.position).toBe(1)
  expect(find(...split)).toEqual([])
  const label = { ...box('Nane:Bauer', 140, 670), width: 175, height: 48 }
  const crossing = { ...box('Johann', 421, 670), width: 228 }
  const later = [box('Wohnung', 596, 820), box('Wohnung', 596, 936)]
  const [region] = find(label, crossing, ...later)
  expect(region?.position).toBe(1)
  expect(region!.bounds!.x + region!.bounds!.w).toBeLessThan(596)
  expect(region?.fieldOcr).toBeUndefined()
  expect(find(label, crossing, later[0]!)).toEqual([])
  expect(find(label, ...later)).toEqual([])
})

test('a single OCR box spanning both names requires corroborating application headings', () => {
  const entry = box('Aufnahme', 143, 801)
  const repeat = box('Wiederaufn.', 145, 835)
  const request = box('beantragt', 204, 835)
  const later = [box('Wohnung:', 596, 795), box('Wohnung', 598, 916)]
  const fused = { ...box('yneıBauerOtto|', 143, 670), width: 410 }
  const joined = [box('Nami-', 143, 670), { ...box('Bau2erOtto', 212, 670), width: 165 }]
  const find = (...row: typeof later) => locateNameRegions([...row, repeat, ...later], size, nameHeading)
  for (const row of [[fused], joined]) {
    const [region] = find(...row, entry, request)
    expect(region?.position).toBe(1)
    expect(region?.fieldOcr).toBeUndefined()
    expect(find(...row, entry)).toEqual([])
    expect(find(...row, { ...entry, text: 'Other' }, request)).toEqual([])
  }
  expect(find(fused, entry, box('beantragtam:', 223, 835))[0]?.position).toBe(1)
  expect(find({ ...fused, text: 'Wohnanschrift' }, entry, request)).toEqual([])
  expect(find({ ...fused, width: 180 }, entry, request)).toEqual([])
})

test('a printed Kartei berichtigt notice above Name stays out of the name reading', () => {
  const label = box('Name:', 234, 668)
  const row = [label, box('Karl', 330, 668), box('Meyer', 430, 668)]
  const stamp = [box('„Kartei', 224, 612), box('berichtigt:', 302, 612)]
  const find = (...more: typeof row) => locateNameRegions([...row, ...more], size, nameHeading)[0]!
  const plain = find()
  for (const header of [stamp, [stamp[0]!, box('berivugt:.', 302, 612)], [box('Karteiberichtigt', 231, 616)], [box('Kartciberichtigt:', 234, 616)], stamp.map(w => ({ ...w, top: 639 }))]) {
    const region = find(...header)
    expect(region.fieldOcr).toBe('Karl Meyer')
    expect(region.bounds!.y).toBeGreaterThan(630)
    expect(region.bounds!.y).toBeLessThan(661)
    expect(region.bounds!.y + region.bounds!.h).toBe(plain.bounds!.y + plain.bounds!.h)
  }
  const medium = { ...label, height: 34 }
  const full = locateNameRegions([medium, ...row.slice(1), ...stamp], size, nameHeading)[0]!
  expect(handwritingRow([medium, ...row.slice(1), ...stamp], full.bounds!, size).y).toBe(handwritingRow(row, plain.bounds!, size).y)
  for (const extra of [[box('Kartei', 240, 612)], [stamp[1]!], [...stamp, box('Maier', 338, 620)]]) {
    const region = find(...extra)
    expect(region.fieldOcr).toBeUndefined()
    expect(region.bounds!.y).toBeLessThan(612)
  }
})

test('long names on single cards need room beyond the standard right margin', () => {
  const label = box('Name:', 220, 677)
  const joined = { ...box('KarlBaumann', 308, 672), width: 310 }
  const again = box('Wiedereingetreten', 223, 1130)
  const find = (...more: typeof label[]) => locateNameRegions([label, ...more], size, nameHeading)[0]!.bounds!
  const plain = find(joined)
  const full = find(joined, again)
  expect(full.x + full.w).toBeGreaterThan(628)
  expect(find(joined, { ...again, left: 310 })).toEqual(plain)
  expect(find({ ...joined, text: 'Wohnanschrift' }, again)).toEqual(plain)
  const row = [box('Bauer', 303, 646), { ...box('Matthias', 540, 646), width: 84 }]
  const later = [box('Wohnung', 670, 773), box('Wohnung', 670, 894)]
  const raised = find(...row, ...later)
  expect(raised.x + raised.w).toBeGreaterThan(633)
  expect(raised.x + raised.w).toBeLessThan(670)
  expect(raised.y).toBeLessThan(642)
  expect(find(...row, later[0]!)).toEqual(find(...row))
})

test('letter spacing follows the typewriter pitch and the close-up spelling', () => {
  const field = { x: 200, y: 596, w: 425, h: 88 }
  const given = { ...box('Karl', 235, 625), width: 48, conf: 97 }
  const family = { ...box('Bauer', 325, 625), width: 108, conf: 99 }
  const line = (text: string, ...words: typeof given[]) => printedNameSpacing(words, size, field, text)
  expect(line('Karl Bauer', given, family)).toBe('Karl B a u e r')
  expect(line('Bauer Karl', family, { ...given, left: 488 })).toBe('B a u e r Karl')
  const joined = { ...given, width: 168, text: 'KarlBauer', conf: 99 }
  expect(line('Karl Bauer', joined)).toBe('Karl B a u e r')
  expect(line('Karl Bauer', { ...joined, width: 120 })).toBeUndefined()
  expect(line('Karl Bauer', given, { ...family, width: 60 })).toBeUndefined()
  expect(line('Karl Bauer', given, { ...family, top: 651 })).toBeUndefined()
  expect(line('Karl Bauer', given, { ...family, conf: 54 })).toBeUndefined()
  expect(line('Karl Bader', given, family)).toBeUndefined()
  expect(line('Karl Bauer', given, family, box('Dr.', 480, 625))).toBeUndefined()
  expect(line('Karl Bauer', given, family, box('Dr.', 480, 760))).toBe('Karl B a u e r')
  expect(line('Karl Bauer', given, { ...family, text: 'Bauer,' })).toBeUndefined()
  expect(line('Karl Bauer,', given, family)).toBeUndefined()
  expect(line('Karl Bauer', given, { ...family, left: 550 })).toBeUndefined()
})

test('typewriter spacing can span multiple OCR boxes or follow two given names', () => {
  const field = { x: 200, y: 596, w: 425, h: 88 }
  const word = (text: string, left: number, width: number) => ({ ...box(text, left, 625), width, conf: 98 })
  const given = word('Anna', 235, 48)
  const last = word('Meyer', 425, 108)
  const line = (text: string, ...words: typeof given[]) => printedNameSpacing(words, size, field, text)
  const two = 'Anna Maria Meyer'
  const middle = word('Maria', 315, 60)
  expect(line(two, given, middle, last)).toBe('Anna Maria M e y e r')
  expect(line(two, given, { ...middle, text: 'Marie' }, last)).toBeUndefined()
  expect(line(two, given, middle, { ...last, text: 'Meier' })).toBeUndefined()
  expect(line(two, given, { ...middle, text: 'Marias', conf: 82 }, last)).toBe('Anna Maria M e y e r')
  expect(line(two, given, { ...middle, text: 'Anna', conf: 82 }, last)).toBeUndefined()
  const parts = [word('M', 315, 10), word('e', 347, 10), word('yer', 379, 74)]
  expect(line('Anna M e yer', given, ...parts)).toBe('Anna M e y e r')
  expect(line('Anna M e xer', given, ...parts)).toBeUndefined()
  expect(line('Anna M e yer', given, ...parts.slice(0, 2), word('yer', 413, 74))).toBeUndefined()
  expect(line('Anna M e yer', given, ...parts, word('F', 510, 10))).toBeUndefined()
})

test('a portrait card near the middle can split the last heading across two boxes', () => {
  const first = box('Name', 370, 709)
  const above = [first, box('Frieda', 448, 709), box('Müller', 566, 709),
    box('Geb', 371, 750), box('Stand', 373, 789), box('Wohnung', 374, 829),
    box('Gau:', 377, 966), box('Ausgetreten', 379, 1056)]
  const again = box('Wiedereingetreten', 380, 1096)
  const parts = [box('Wieder‘', 380, 1096), box('eingetreten', 442, 1096)]
  const find = (...more: typeof first[]) => locateNameRegions([...above, ...more], size, nameHeading)
  for (const end of [[again], parts, [{ ...again, text: 'iedereingetreten' }], [{ ...again, text: 'Wiedersingetreten' }]]) {
    const [region] = find(...end)
    expect(region?.position).toBe(1)
    expect(region?.bounds?.x).toBeLessThan(448)
    expect(region!.bounds!.x + region!.bounds!.w).toBeGreaterThan(611)
    expect(region?.fieldOcr).toBeUndefined()
  }
  expect(find(parts[0]!)).toEqual([])
  expect(find(parts[0]!, { ...parts[1]!, top: 1136 })).toEqual([])
  expect(find(parts[0]!, { ...parts[1]!, left: 580 })).toEqual([])
  expect(find(again, box('Wohnung', 902, 708))).toEqual([])
  expect(find({ ...again, left: 485 })).toEqual([])
})

test('a damaged exit row needs the upper grid, district and membership headings', () => {
  const name = box('NameA', 302, 676)
  const birth = box('Geb.', 301, 718)
  const work = box('Stand', 300, 760)
  const home = box('Wohnung', 298, 802)
  const district = box('Gau:', 296, 932)
  const number = box('Mitgl-Nr.', 295, 980)
  const form = [birth, work, home, district, number]
  const find = (...more: typeof name[]) => locateNameRegions([name, box('dam', 390, 676), box('Heinz', 512, 676), ...more], size, nameHeading)
  const [region] = find(...form)
  expect(region?.position).toBe(1)
  expect(region?.bounds?.x).toBeLessThan(370)
  expect(region?.fieldOcr).toBeUndefined()
  for (const omitted of form)
    expect(find(...form.filter(w => w !== omitted))).toEqual([])
  expect(find(...form, box('Adresse', 840, 739))).toEqual([])
  expect(find(...form, box('Notiz', 200, 224))).toEqual([])
})

test('a compact name row can be confirmed by a damaged membership label and re-entry', () => {
  const again = box('Wiedereingetreten-', 387, 742)
  const label = box('Name-', 392, 642)
  const membership = box('MiglNr', 391, 690)
  const find = (...words: typeof again[]) => locateNameRegions([...words, again], size, nameHeading)
  const pair = [box('Bauer', 471, 642), box('Otto', 627, 642)]
  expect(find(label, membership, ...pair)[0]?.position).toBe(1)
  expect(find(label, membership)).toEqual([])
  expect(find(label, { ...membership, text: 'Ort' }, ...pair)).toEqual([])
  const merged = { ...box('nmeBauer', 388, 642), width: 160 }
  const damaged = box('irrt', 388, 692)
  const digits = box('428516', 481, 692)
  expect(find(merged, damaged, digits, pair[1]!)[0]?.position).toBe(1)
  expect(find(merged, damaged, digits)).toEqual([])
  expect(find(merged, damaged, pair[1]!)).toEqual([])
  const broad = { ...merged, text: 'tmSchneider', width: 268 }
  const broken = { ...damaged, text: 'miate' }
  const entry = box('inger', 619, 692)
  const date = box('231.37', 703, 692)
  const given = box('Karl', 716, 642)
  expect(find(broad, given, broken, entry, date)[0]?.position).toBe(1)
  expect(find(broad, given, broken, date)).toEqual([])
  expect(find(broad, given, broken, entry)).toEqual([])
  expect(find({ ...broad, width: 80 }, given, broken, entry, date)).toEqual([])
})

test('a local district row can confirm a portrait when both membership labels are lost', () => {
  const row = [box('sam', 398, 658), box('Kurt', 480, 658), box('Schulz', 585, 658)]
  const upper = [box('Geb', 399, 697), box('Stand', 401, 737), box('Wohnung', 405, 777)]
  const district = box('0.6', 407, 856)
  const exit = box('Musgetreten', 410, 1015)
  const again = box('Kiedereingetroten', 411, 1054)
  const find = (...more: typeof row) => locateNameRegions([...row, ...more], size, nameHeading)
  expect(find(...upper, district, exit, again)[0]?.position).toBe(1)
  expect(find(...upper, exit, again)).toEqual([])
  expect(find(...upper.slice(1), district, exit, again)).toEqual([])
  expect(find(...upper, { ...district, top: 934 }, exit, again)).toEqual([])
})

test('a raised pair over the first heading needs a district and the rest of the grid', () => {
  const letter = box('N', 284, 706)
  const pair = [box('Schulz', 364, 683), box('Paul', 494, 683)]
  const column = [box('Gn', 287, 724), box('Stand', 287, 764), box('Wohnung', 290, 805),
    box('Ausgetreten', 294, 1046), box('Wieder', 295, 1087), box('eingetreten', 357, 1087)]
  const district = box('Gauleitung', 294, 949)
  const find = (...more: typeof pair) => locateNameRegions([...column, letter, ...more], size, nameHeading)
  const [region] = find(...pair, district)
  expect(region?.position).toBe(1)
  expect(region!.bounds!.y).toBeLessThan(683)
  expect(region!.bounds!.y + region!.bounds!.h).toBeGreaterThan(708)
  expect(find(pair[0]!, district)).toEqual([])
  expect(find(...pair)).toEqual([])
})

test('cancellation and reinstatement rows can confirm the two-column application form', () => {
  const top = [box('was', 165, 660), box('Meyer', 232, 660), { ...box('Hans|Woh', 425, 660), width: 230 }]
  const number = box('5732416', 228, 761)
  const below = [box('xr', 165, 761), box('gest', 165, 794), box('undeutlich', 165, 829)]
  const strike = [box('Gestrichen', 165, 978), box('wegen:', 241, 978), box('Zurückgenommen', 167, 1046)]
  const addresses = [box('Wohnung', 596, 919), box('Wohnung:', 603, 1046), box('Wohnung', 605, 1165)]
  const find = (...more: typeof top) => locateNameRegions([...top, ...below, ...more], size, nameHeading)
  const [region] = find(number, ...strike, ...addresses)
  expect(region?.position).toBe(1)
  expect(region?.fieldOcr).toBeUndefined()
  expect(region!.bounds!.x + region!.bounds!.w).toBeLessThan(603)
  expect(find(number, ...strike, addresses[0]!)).toEqual([])
  expect(find(number, ...strike.slice(1), ...addresses)).toEqual([])
  expect(find(...strike, ...addresses)).toEqual([])
})

test('a tall cursive line can bridge a missing heading below the correction stamp', () => {
  const stamp = [box('Kartei', 218, 570), box('berichtigt:', 297, 570)]
  const hand = { ...box('Mrarten', 457, 612), width: 180, height: 100 }
  const grid = [box('eus', 260, 704), box('za', 246, 757), box('56', 257, 859), box('eu', 256, 917)]
  const exit = box('Yusgetreten', 264, 1040)
  const again = box('Wiedereingetreten', 270, 1087)
  const find = (...more: typeof grid) => locateNameRegions([...grid, again, ...more], size, nameHeading)
  const [region] = find(...stamp, hand, exit)
  expect(region?.position).toBe(1)
  expect(region!.bounds!.y).toBeLessThanOrEqual(hand.top)
  expect(region!.bounds!.y + region!.bounds!.h).toBeLessThanOrEqual(grid[0]!.top)
  expect(find(...stamp, hand)).toEqual([])
  expect(find(hand, exit)).toEqual([])
  expect(find(...stamp, { ...hand, height: 28 }, exit)).toEqual([])
})

test('overlapping cursive needs aligned district and membership evidence without a stamp', () => {
  const row = [box('ws', 289, 650), { ...box('Adachrti', 535, 578), height: 82 }]
  const grid = [box('Sas', 294, 698), box('w', 301, 752), box('os', 298, 845),
    box('an:', 306, 918), box('we', 298, 941), box('Ausgetrefent', 298, 1024), box('Miedereingetrefen', 304, 1072)]
  const district = box('Oberbayern', 354, 918)
  const number = box('LE99463', 393, 941)
  const find = (...more: typeof grid) => locateNameRegions([...grid, ...row, ...more], size, nameHeading)
  const [region] = find(district, number)
  expect(region?.position).toBe(1)
  expect(region!.bounds!.y).toBeLessThanOrEqual(row[1]!.top)
  expect(find(number)).toEqual([])
  expect(find(district)).toEqual([])
})

test('a portrait grid protects the final strokes even with a shifted re-entry heading', () => {
  const label = box('Name', 302, 650)
  const long = { ...box('Baumann', 415, 650), width: 295 }
  const birth = box('Geb:', 339, 698)
  const exit = box('Ausgetreten', 342, 1019)
  const again = [box('Wieder', 345, 1056), box('eingetreten', 405, 1056)]
  const find = (...words: typeof again) => locateNameRegions(words, size, nameHeading)[0]!.bounds!
  const plain = find(label, long)
  const full = find(label, long, birth, exit, ...again)
  expect(full.x + full.w).toBeGreaterThan(long.left + long.width)
  expect(find(label, long, birth, ...again)).toEqual(plain)
  const fused = { ...label, text: 'namerhler,', height: 52, width: 185 }
  const tall = find(fused, box('Meyer', 532, 650), { ...birth, left: 302, top: 714 },
    box('Wiedereingetreten', 304, 1118))
  expect(tall.y + tall.h).toBeGreaterThan(702)
})

test('an overlapped name sits above the date even if one heading letter remains', () => {
  const initial = { ...box('W', 306, 641), height: 63 }
  const words = [initial, { ...box('ar', 470, 641), height: 63 }, { ...box('Cpeet', 536, 641), height: 63 },
    box('W22Mdto', 319, 691), box('sua', 312, 755), box('wornung', 312, 816),
    box('Gau:', 319, 977), box('Ausgetreten', 320, 1103), box('Wiedereingetreten', 321, 1154)]
  expect(locateNameRegions(words, size, nameHeading)[0]?.label).toEqual(initial)
})

test('a damaged name above birth and beside the address beats a surname heading', () => {
  const label = box('nameı', 173, 646)
  const words = [label, box('Mra', 269, 646), box('Meier', 439, 646), box('wrneng', 622, 646),
    box('Game', 302, 682), box('Verehlichte', 301, 714), box('Geb-Datım:', 172, 718),
    box('Wohnung:', 623, 784), box('Wohnung:', 625, 904)]
  const [region] = locateNameRegions(words, size, nameHeading)
  expect(region?.label).toEqual(label)
  expect(region!.bounds!.x + region!.bounds!.w).toBeLessThan(622)
  expect(locateNameRegions(words.slice(0, 6), size, nameHeading)[0]?.label.text).toBe('Game')
})

test('on the short withdrawal form the name crosses the two columns above admission', () => {
  const falseName = box('ZAM', 412, 658)
  const column = [box('Autgen.', 290, 658), box('ausgeschieden', 292, 696),
    box('Wiederule_', 293, 722), box('Wohnung', 296, 792), box('Wohnung', 300, 883)]
  const row = [box('vandYp', 287, 584), box('VelBansın', 378, 584), box('Zrunrtät', 550, 574)]
  const find = (...more: typeof row) => locateNameRegions([falseName, ...row, ...more], size, nameHeading)[0]!
  const { bounds } = find(...column)
  expect(bounds!.y).toBeLessThan(565)
  expect(bounds!.y + bounds!.h).toBeLessThan(635)
  expect(bounds!.x + bounds!.w).toBeGreaterThan(695)
  expect(find(...column.slice(0, 4)).label).toEqual(falseName)
})

test('the close-up can merge two high-confidence portrait words or pick up the printed label', () => {
  const field = { x: 385, y: 612, w: 432, h: 75 }
  const given = { ...box('Karl', 430, 637), width: 48, conf: 98 }
  const family = { ...box('Bauer', 526, 637), width: 108, conf: 99 }
  const check = (text: string, first = given, last = family, bounds = field) =>
    printedNameSpacing([first, last], size, bounds, text)
  for (const text of ['Karl Bauer', 'karl Bauer', 'KarLBauer', 'me) Karl Bauer'])
    expect(check(text)).toBe('Karl B a u e r')
  expect(check('Karl Bauer', { ...given, left: 413, text: '...Karl', width: 65 })).toBe('Karl B a u e r')
  expect(check('Karl Bauer', { ...given, text: '‚Karl' })).toBe('Karl B a u e r')
  expect(check('Karl-Bauer')).toBeUndefined()
  expect(check('Karl Bader')).toBeUndefined()
  expect(check('Anne Karl Bauer')).toBeUndefined()
  expect(check('Karl Bauer', given, family, { ...field, y: 98 })).toBeUndefined()
  expect(check('Karl Bauer', given, family, { ...field, w: 498 })).toBeUndefined()
  expect(check('KarLBauer', { ...given, conf: 91 })).toBeUndefined()
  expect(check('Karl Bauer', { ...given, text: 'K.Karl' })).toBeUndefined()
})

test('a focused reading can confirm split type or a printing rule inside a merged pair', () => {
  const field = { x: 200, y: 596, w: 425, h: 92 }
  const word = (text: string, left: number, width: number) => ({ ...box(text, left, 625), width, conf: 98 })
  const given = word('Karl', 235, 48)
  const part = word('Bau', 325, 60)
  const end = word('er', 397, 36)
  const check = (...words: typeof given[]) => printedNameSpacing(words, size, field, 'Karl Bauer')
  expect(check(given, part, end)).toBe('Karl B a u e r')
  expect(check(given, part, { ...end, left: 430 })).toBeUndefined()
  expect(check(given, part, { ...end, text: 'Er' })).toBeUndefined()
  expect(check(word('Karl..Ba.uer', 235, 168))).toBe('Karl B a u e r')
  expect(check(word('Karl-Bauer', 235, 168))).toBeUndefined()
  const family = word('Bauer', 235, 108)
  const short = { ...word('Ida', 450, 34), conf: 82 }
  const heading = box('Geborene', 366, 658)
  const read = (...words: typeof given[]) => printedNameSpacing(words, size, field, 'Bauer Ida', 96)
  expect(read(family, short, heading)).toBe('B a u e r Ida')
  expect(read(family, short, { ...heading, text: 'Marie' })).toBeUndefined()
  expect(printedNameSpacing([family, short], size, field, 'Bauer Ida', 86)).toBeUndefined()
})

test('a tight reading of spaced type must corroborate the two printed words', () => {
  const field = { x: 200, y: 596, w: 425, h: 88 }
  const given = { ...box('‚Karl', 235, 625), width: 60, conf: 97 }
  const family = { ...box('Bauer', 325, 625), width: 108, conf: 99 }
  const retry = (...words: typeof given[]) => typewriterRetry(words, size, field)
  const row = retry(given, family)!
  expect(row.bounds.x).toBeLessThan(235)
  expect(row.bounds.w).toBeLessThan(field.w)
  expect(row.matchesRaw('Karl Bauer', '‚Karl Bauer')).toBe(true)
  expect(row.matchesRaw('Karl Bauer', '‚Karl Bauer,')).toBe(false)
  expect(row.matchesRaw('Karl Bauer', '„Karl Bauer')).toBe(false)
  expect(row.confirm('Karl Bauer')).toBe('Karl B a u e r')
  expect(row.confirm('Karl Bader', 'Karl Bader')).toBeUndefined()
  expect(row.confirm('Carl Bauer', 'Carl Bauer')).toBeUndefined()
  expect(row.confirm('Karl Bauer,')).toBeUndefined()
  expect(retry(given, { ...family, width: 60 })).toBeUndefined()
  expect(retry(given, family, box('Dr.', 480, 625))).toBeUndefined()
  expect(retry(given, { ...family, top: 650 })).toBeUndefined()
  const uncertain = retry({ ...given, text: 'Kärl', width: 48 }, family)!
  expect(uncertain.confirm('Karl Bauer')).toBeUndefined()
  expect(uncertain.confirm('Karl Bauer', 'Karl Bauer')).toBe('Karl B a u e r')
  const damaged = retry(given, { ...family, text: 'Baue®' })!
  expect(damaged.confirm('Karl Bauer')).toBeUndefined()
  expect(damaged.confirm('Karl Bauer', 'Karl Bauer')).toBe('Karl B a u e r')
})

test('a fused Vor und Zuname aligns with the member number and entry grid', () => {
  const label = { ...box('Vor-undZmane', 443, 472), width: 117 }
  const stamp = box('194968', 265, 472)
  const member = box('Migieds', 191, 472)
  const exit = box('Ausgetreien', 191, 588)
  const other = box('Ausgeschlwn', 192, 625)
  const name = box('Huber', 598, 472)
  const find = (...words: typeof label[]) => locateNameRegions([label, name, ...words], size, nameHeading)
  const [result] = find(stamp, member, exit, other)
  expect(result?.position).toBe(1)
  expect(result!.bounds!.x).toBeGreaterThan(label.left)
  expect(result!.bounds!.x).toBeLessThan(name.left)
  expect(result?.fieldOcr).toBeUndefined()
  expect(find(member, exit, other)).toEqual([])
  expect(find(stamp, member, exit)).toEqual([])
  expect(find(stamp, { ...member, top: 430 }, exit, other)).toEqual([])
})

test('a partial Vor and damaged und Zuname require the matching birth row', () => {
  const label = { ...box('undZuane', 519, 192), width: 78 }
  const prefix = { ...box('or', 489, 192), width: 21 }
  const number = box('71.6044', 340, 192)
  const birth = box('Geboren', 226, 252)
  const pair = [box('Name', 243, 842), box('Hansen', 341, 842), box('Karl', 483, 842)]
  const find = (...words: typeof pair) => locateNameRegions([label, ...words, ...pair], size, nameHeading)
  const [upper, lower] = find(prefix, number, birth)
  expect(upper?.position).toBe(1)
  expect(upper?.fieldOcr).toBeUndefined()
  expect(lower?.position).toBe(2)
  expect(find(number, birth).map(v => v.position)).toEqual([2])
  expect(find(prefix, birth).map(v => v.position)).toEqual([2])
  expect(find(prefix, number).map(v => v.position)).toEqual([2])
})

test('three cancellation labels confirm a missing two-column heading', () => {
  for (const [top, position] of [[154, 1], [882, 2]] as const) {
    const strike = box(position === 1 ? 'Geſtrihen' : 'Geftrichen', 212, top + 274)
    const why = box('wegen:', 267, strike.top)
    const withdrawn = box(position === 1 ? 'Burüdgenommen' : 'Zurüdgenemmen', 210, strike.top + 71)
    const name = box('Bruno', 389, top)
    const find = (...words: typeof name[]) => locateNameRegions([strike, name, ...words], size, nameHeading)
    const [result] = find(why, withdrawn)
    expect(result?.position).toBe(position)
    expect(result!.bounds!.y).toBeLessThan(top)
    expect(result!.bounds!.y + result!.bounds!.h).toBeGreaterThan(top + name.height)
    expect(result?.fieldOcr).toBeUndefined()
    expect(find(why)).toEqual([])
    expect(find(withdrawn)).toEqual([])
    expect(find(why, { ...withdrawn, top: strike.top + 120 })).toEqual([])
    expect(find({ ...why, left: 326 }, withdrawn)).toEqual([])
  }
})

test('digit noise inside a spaced surname needs two matching spellings and measured pitch', () => {
  const field = { x: 200, y: 596, w: 360, h: 70 }
  const family = { ...box('B4u1er', 246, 625), width: 90, conf: 76 }
  const given = { ...box('Josef', 365, 625), width: 50, conf: 98 }
  const name = 'Bauer Josef'
  const read = (first = family, second = given, text = name, context = name, confidence = 95, ...others: typeof family[]) =>
    printedNameSpacing([first, second, ...others], size, field, text, confidence, context)
  expect(read()).toBe('B a u e r Josef')
  expect(read({ ...family, text: 'B4Bauer' })).toBe('B a u e r Josef')
  expect(read({ ...family, text: 'Bader' })).toBeUndefined()
  expect(read({ ...family, text: 'K4u1er' })).toBeUndefined()
  expect(read({ ...family, text: 'B4u1er,' })).toBeUndefined()
  expect(read({ ...family, width: 50 })).toBeUndefined()
  expect(read(family, { ...given, text: 'Josep' })).toBeUndefined()
  expect(read(family, { ...given, top: 645 })).toBeUndefined()
  expect(read(family, given, 'Bader Josef')).toBeUndefined()
  expect(read(family, given, name, 'Bader Josef')).toBeUndefined()
  expect(read(family, given, name, name, 83)).toBeUndefined()
  expect(read(family, given, name, name, 95, box('Dr.', 435, 625))).toBeUndefined()
})

test('page marks in a given name preserve all letters and require a second reading', () => {
  const field = { x: 200, y: 596, w: 360, h: 70 }
  const family = { ...box('Meyer', 247, 620), width: 92, conf: 99 }
  const given = { ...box('F*ritz', 367, 620), width: 50, conf: 88 }
  const check = (second = given, text = 'Meyer F*ritz', context = 'Meyer Fritz', ...extra: typeof given[]) =>
    printedNameSpacing([family, second, ...extra], size, field, text, 93, context)
  expect(check()).toBe('M e y e r Fritz')
  expect(check({ ...given, text: '—Fritz', width: 71 }, 'Meyer Fritz')).toBe('M e y e r Fritz')
  expect(check(given, 'Meyer Franz')).toBeUndefined()
  expect(check(given, 'Meyer F*ritz', 'Meyer Franz')).toBeUndefined()
  expect(check({ ...given, text: 'F-ritz' }, 'Meyer F-ritz')).toBeUndefined()
  expect(check({ ...given, text: 'Fritz.' }, 'Meyer Fritz.')).toBeUndefined()
  expect(check({ ...given, width: 81 })).toBeUndefined()
  expect(check(given, 'Meyer F*ritz', 'Meyer Fritz', box('Dr.', 448, 620))).toBeUndefined()
})

test('a comma can join a final spaced character to the given name', () => {
  const field = { x: 200, y: 596, w: 405, h: 76 }
  const first = { ...box('Mey', 271, 613), width: 50, conf: 98 }
  const next = { ...box('e', 331, 613), width: 7, conf: 94 }
  const last = { ...box('r,Gerhard', 351, 613), width: 90, conf: 97 }
  const check = (end = last, text = 'Me y e r,Gerhard') =>
    printedNameSpacing([first, next, end], size, field, text, 92)
  expect(check()).toBe('M e y e r,Gerhard')
  expect(check(last, 'Me y e r Gerhard')).toBeUndefined()
  expect(check(last, 'Me y e r,Gerhart')).toBeUndefined()
  expect(check({ ...last, left: 364 })).toBeUndefined()
  expect(check({ ...last, top: 643 })).toBeUndefined()
  expect(check({ ...last, conf: 56 })).toBeUndefined()
})

test('digit-heavy surname retries need two literal reads and the given word from the page', () => {
  const field = { x: 200, y: 596, w: 365, h: 78 }
  const first = { ...box('64012', 258, 625), width: 90, height: 33, conf: 61 }
  const second = { ...box('Erna', 373, 625), width: 40, height: 33, conf: 94 }
  const retry = (a = first, b = second) => typewriterRetry([a, b], size, field)
  const row = retry()!
  expect(row?.confirm('Bauer Erna', 'Bauer Erna')).toBe('B a u e r Erna')
  expect(row.confirm('Bauer Erna')).toBeUndefined()
  expect(row.confirm('Bauer Erna', 'Bader Erna')).toBeUndefined()
  expect(row.confirm('Bauer Else', 'Bauer Else')).toBeUndefined()
  expect(row.confirm('Bauern Erna', 'Bauern Erna')).toBeUndefined()
  expect(row.matchesRaw('Bauer Erna', 'Bauer Erna,')).toBe(false)
  expect(retry({ ...first, text: 'Bader' })).toBeUndefined()
  expect(retry({ ...first, width: 53 })).toBeUndefined()
  expect(retry(first, { ...second, conf: 72 })).toBeUndefined()
  expect(retry(first, { ...second, top: 667 })).toBeUndefined()
})

test('a damaged centered heading needs a pair and a measured address column', () => {
  const label = box('gtame-', 121, 642)
  const surname = box('Arendt', 218, 642)
  const given = box('Hermann', 419, 642)
  const address = box('Wohnuna-', 588, 638)
  const find = (...words: typeof label[]) => locateNameRegions([surname, given, ...words], size, nameHeading)
  const [region] = find(label, address)
  expect(region?.position).toBe(1)
  expect(region?.fieldOcr).toBe('Arendt Hermann')
  expect(find(label)).toEqual([])
  expect(find(label, { ...address, left: 531 })).toEqual([])
  expect(locateNameRegions([label, surname, address], size, nameHeading)).toEqual([])
})

test('a drifting outer address column must have repeated rows on the same slope', () => {
  const label = box('Mame*“', 104, 682)
  const names = [box('Klein', 190, 682), box('Gustav', 354, 682)]
  const address = box('Wohrung:', 581, 661)
  const later = [box('Wohnung', 585, 792), box('MWohnung:', 589, 915), box('Wohnung:', 591, 1039)]
  const find = (...words: typeof label[]) => locateNameRegions([label, ...names, ...words], size, nameHeading)
  const [result] = find(address, ...later)
  expect(result?.position).toBe(1)
  expect(result?.fieldOcr).toBe('Klein Gustav')
  expect(result!.bounds!.x + result!.bounds!.w).toBeLessThanOrEqual(address.left)
  expect(find(...later)).toEqual([])
  expect(find(address, later[0]!)).toEqual([])
  expect(find(address, ...later.map(w => ({ ...w, left: w.left + 35 })))).toEqual([])
})

test('aligned right edges identify the address grid when a rule joins a later label', () => {
  const heading = box('gteme', 115, 650)
  const surname = { ...box('Schneider', 213, 650), width: 123, conf: 95 }
  const first = { ...box('Fritz,', 363, 650), width: 65, conf: 96 }
  const column = [
    { ...box('aefnng', 573, 650), width: 71 },
    { ...box('aebmunge', 573, 780), width: 76 },
    { ...box('(Wohnung:', 535, 900), width: 111 },
    { ...box('Wohnung:', 572, 1030), width: 76, conf: 98 },
  ]
  const words = [heading, { ...box('*', 166, 650), conf: 22 }, surname, first, ...column]
  const read = (row: typeof words) => frameOcrEvidence(row, size).names
  const [field] = read(words.toReversed())
  expect(field?.text).toBe('Schneider Fritz,')
  expect(field!.bounds.x).toBeGreaterThan(heading.left + heading.width)
  expect(field!.bounds.x).toBeLessThan(213)
  expect(field!.bounds.x + field!.bounds.w).toBeGreaterThan(428)
  expect(field!.bounds.x + field!.bounds.w).toBeLessThan(535)
  for (const word of words.filter(w => w.text !== '*'))
    expect(read(words.filter(w => w !== word))).toEqual([])
  for (const change of [{ width: 83 }, { top: 934 }, { text: '(Ortsgr:' }])
    expect(read(words.map(w => w === column[2] ? { ...w, ...change } : w))).toEqual([])
  for (const text of ['J.', 'Frau', 'II', '1', '*'])
    expect(read([...words, box(text, 474, 650)])).toEqual([])
  expect(read([...words, box('Dr.', 474, 646)])).toEqual([])
  expect(read([{ ...surname, conf: 60 }, ...words.filter(w => w !== surname)])).toEqual([])
})

test('a drifting grid of later addresses anchors a name outside the usual centered column', () => {
  const label = { ...box('Name-', 77, 610), conf: 98 }
  const pair = [box('Weber', 156, 610), box('Hanna', 365, 610)]
  const addresses = [box('Wohnung-', 535, 751), box('Wohnung:', 531, 877), box('Wohnung-', 527, 1002)]
  const words = [label, ...pair, ...addresses]
  const find = (row: typeof words) => frameOcrEvidence(row, size).names
  const [field] = find(words.toReversed())
  expect(field?.text).toBe('Weber Hanna')
  expect(field!.bounds.x).toBeLessThan(156)
  expect(field!.bounds.x + field!.bounds.w).toBeGreaterThan(410)
  expect(field!.bounds.x + field!.bounds.w).toBeLessThan(535)
  for (const word of words)
    expect(find(words.filter(w => w !== word))).toEqual([])
  for (const change of [{ left: 550 }, { top: 852 }, { text: 'Beruf' }])
    expect(find(words.map(w => w === addresses[1] ? { ...w, ...change } : w))).toEqual([])
  expect(find([...words, box('Wohnung:', 536, 334)])).toEqual([])
  expect(find([{ ...label, text: 'Name®' }, ...pair, ...addresses])).toEqual([])
  expect(find([{ ...label, text: 'Name®' }, ...pair, box('Wohnung:', 539, 610), ...addresses])[0]?.text).toBe('Weber Hanna')
  expect(find([{ ...label, text: 'Geb.' }, ...pair, ...addresses])).toEqual([])

  const wide = addresses.map(w => ({ ...w, left: w.left + 54 }))
  const damaged = box('geme', 98, 610)
  const upper = box('Wohnung:', 592, 619)
  expect(find([damaged, ...pair, upper, ...wide])[0]?.text).toBe('Weber Hanna')
  const faint = { ...wide[0]!, text: 'Wohnun?' }
  expect(find([damaged, ...pair, upper, faint, ...wide.slice(1)])[0]?.text).toBe('Weber Hanna')
  expect(find([damaged, ...pair, upper, faint, { ...wide[1]!, text: 'Wohnun?' }, wide[2]!])).toEqual([])
  expect(find([damaged, ...pair, ...wide])).toEqual([])
  expect(find([damaged, ...pair, { ...upper, left: 578 }, ...wide])).toEqual([])
})

test('left-shifted Name requires repeated addresses even with a legible pair', () => {
  const first = box('Bauer', 184, 621)
  const next = box('Josef', 345, 621)
  const label = box('Name:', 82, 621)
  const a = box('Wohnung:', 547, 760)
  const b = box('Wohnung:', 548, 886)
  const read = (...words: typeof label[]) => locateNameRegions([first, next, ...words], size, nameHeading)
  expect(read(label, a, b)[0]?.fieldOcr).toBe('Bauer Josef')
  expect(read(label, { ...a, top: label.top })).toEqual([])
  expect(read({ ...label, text: 'Mame' }, a, b)).toEqual([])
  const upper = { ...label, text: 'Name-', left: 104 }
  const repeat = box('Wohmung:', 570, 760)
  expect(read(upper, repeat, box('Wohnung:', 566, 1131))[0]?.position).toBe(1)
  expect(read(upper, repeat)).toEqual([])
})

test('the district row predicts horizontal drift on a skewed single portrait card', () => {
  const entry = box('Wiedereingetreten', 255, 1061)
  const district = box('Gau:', 265, 909)
  const exit = box('Ausgetreten', 256, 1021)
  const top = [box('Nne', 283, 587), box('Bauer', 396, 587), box('Anna', 518, 587)]
  const mid = [box('06', 288, 641), box('St', 277, 693), box('Wohnung', 277, 749)]
  const find = (...words: typeof top) => locateNameRegions([...words, exit, entry], size, nameHeading)
  const [region] = find(...top, ...mid, district)
  expect(region?.position).toBe(1)
  expect(region?.bounds?.y).toBeLessThan(587)
  const hand = [{ ...top[0]!, text: 'nnBauer', width: 165, height: 56 }, { ...top[2]!, height: 56 }]
  const words = [...hand, ...mid, district, exit, entry]
  const [tall] = locateNameRegions(words, size, nameHeading)
  const line = handwritingRow(words, tall!.bounds!, size)
  expect(line.x).toBe(tall!.bounds!.x)
  expect(line.y).toBeLessThan(587)
  expect(line.y + line.h).toBeGreaterThan(643)
  expect(find(...top, ...mid).map(r => r.position)).toEqual([2])
  expect(find(...top, ...mid, { ...district, left: 225 }).map(r => r.position)).toEqual([2])
  expect(find(...top, ...mid, district, box('Müller', 343, 205)).map(r => r.position)).toEqual([2])
})

test('damaged portrait headings need the aligned occupation, address and membership grid', () => {
  const name = box('Nime', 260, 611)
  const typed = [box('Heinrich', 361, 611), box('Albert', 490, 611)]
  const occupation = box('Stand-', 248, 702)
  const address = box('Wohnung,', 245, 746)
  const stamp = box('Mitgl.Nr2021111', 223, 971)
  const find = (...words: typeof typed) => locateNameRegions([name, ...typed, ...words], size, nameHeading)
  const [region] = find(occupation, address, stamp)
  expect(region?.position).toBe(1)
  expect(region?.fieldOcr).toBeUndefined()
  expect(find(address, stamp)).toEqual([])
  expect(find(occupation, address)).toEqual([])
  expect(find(occupation, { ...address, left: 300 }, stamp)).toEqual([])
  expect(find(occupation, address, { ...stamp, top: 916 })).toEqual([])
})

test('damaged short cards keep the name above exit when the lower addresses agree', () => {
  const again = box('Miedereingett', 267, 922)
  const exit = box('usgetr', 276, 880)
  const entry = [box('Mitgl', 261, 820), box('Eingetr.', 468, 820)]
  const name = [{ ...box('meHuber', 268, 672), width: 177 }, box('Otto', 510, 672)]
  const addresses = [box('Wehnung', 274, 1072), box('Wehnung', 276, 1170)]
  const find = (...words: typeof name) => locateNameRegions([again, ...words], size, nameHeading)
  const [region] = find(exit, ...entry, ...name, ...addresses)
  expect(region?.position).toBe(1)
  expect(region?.bounds?.y).toBeLessThan(672)
  expect(region?.fieldOcr).toBeUndefined()
  expect(handwritingRow([again, exit, ...entry, ...name, ...addresses], region!.bounds!, size)).toEqual(region!.bounds!)
  expect(find(exit, ...name, ...addresses)).toEqual([])
  expect(find(exit, ...entry, ...name, addresses[0]!)).toEqual([])
  expect(find(exit, ...entry, ...name, addresses[0]!, { ...addresses[1]!, top: 1110 })).toEqual([])
  expect(find(exit, ...entry, name[0]!, ...addresses)).toEqual([])
  expect(find(...entry, ...name, ...addresses)).toEqual([])
  const heading = [box('Bame', 269, 698), box('Klein', 340, 698), box('Anna', 540, 698)]
  expect(find(exit, ...heading, ...addresses)[0]?.position).toBe(1)
})

test('a raised name with a leading print mark follows the address grid below the heading', () => {
  const label = box('ame:', 190, 590)
  const row = [box('Bauer', 327, 562), { ...box('.Heinrich', 480, 562), width: 123, conf: 93 }]
  const grid = [box('Mohnungr', 642, 590), box('Wohnng', 644, 958), box('Mohnung:', 645, 1080)]
  const find = (...extra: typeof label[]) => locateNameRegions([label, ...row, ...extra], size, nameHeading)[0]!.bounds!
  const bounds = find(...grid)
  expect(bounds.x + bounds.w).toBeGreaterThan(603)
  expect(bounds.x + bounds.w).toBeLessThan(642)
  expect(bounds.y).toBeLessThan(562)
  expect(find(...grid.slice(0, 2)).w).toBeLessThan(bounds.w)
})

test('a mark fused to Name can shift its left edge away from the portrait column', () => {
  const label = box('-Name:', 190, 662)
  const row = [box('Hermann', 378, 662), { ...box('Bergmann', 504, 662), width: 115, conf: 92 }]
  const grid = [box('Geb.', 233, 714), box('Stand', 234, 761), box('Wiedereingetreten', 245, 1128)]
  const find = (...extra: typeof label[]) => locateNameRegions([label, ...row, ...extra], size, nameHeading)[0]!.bounds!
  const bounds = find(...grid)
  expect(bounds.x + bounds.w).toBeGreaterThan(627)
  expect(find(...grid.slice(0, 2)).w).toBeLessThan(bounds.w)
  expect(find(grid[0]!, grid[2]!).w).toBeLessThan(bounds.w)
})

test('a printed rule and final comma require the same letters in the close-up', () => {
  const field = { x: 200, y: 596, w: 425, h: 90 }
  const given = { ...box('Karl', 255, 625), width: 48, conf: 98 }
  const last = { ...box('Bauer,', 329, 625), width: 120, conf: 99 }
  const read = (raw: string, family = last, first = given, confidence = 96) =>
    printedNameSpacing([first, family], size, field, 'Karl Bauer', confidence, 'Karl Bauer', raw)
  expect(read('me:  Karl Bauer,')).toBe('Karl B a u e r ,')
  expect(read('me:  Dr. Karl Bauer,')).toBeUndefined()
  expect(read('me:  Karl Bauer')).toBeUndefined()
  expect(read('me: . Karl Bauer,')).toBe('Karl B a u e r ,')
  expect(read('. Karl Bauer,')).toBe('Karl B a u e r ,')
  expect(read('Karl Bauer')).toBeUndefined()
  expect(read('Dr. Karl Bauer,')).toBeUndefined()
  expect(read('Karl Bader,')).toBeUndefined()
  expect(read('Karl Bauer,', { ...last, width: 108 })).toBeUndefined()
  expect(read('Karl Bauer,', last, given, 80)).toBeUndefined()
  const marked = { ...given, text: '.Karl', width: 60 }
  const word = { ...last, text: 'Bauer', width: 108 }
  expect(read('Dr. Karl Bauer', word, marked)).toBeUndefined()
  expect(read('Karl Bauer', word, marked, 90)).toBe('Karl B a u e r')
  expect(read('Karl Bauer', word, { ...marked, conf: 66 })).toBeUndefined()
  expect(read('Karl Bauer', word, marked, 75)).toBeUndefined()
})

test('a raised hyphenated name ends before the repeated address column', () => {
  const frame = { width: 1926, height: 2640 }
  const grid = [box('Gelöscht', 224, 1314), box('Ausschluß', 225, 1353), box('Berger', 342, 943)]
  const row = [{ ...box('Peter', 676, 907), width: 66 }, { ...box('-', 767, 907), width: 10 },
    { ...box('Friedr', 807, 907), width: 87 }, box('smu', 939, 907), box('Wahnwnge', 949, 1136)]
  const find = (...words: typeof row) => locateNameRegions([...grid, ...words], frame, nameHeading)[0]!
  const edge = (...words: typeof row) => {
    const b = find(...words).bounds!
    return b.x + b.w
  }
  expect(edge(...row)).toBeGreaterThan(900)
  expect(edge(...row)).toBeLessThan(939)
  expect(find(...row).fieldOcr).toBeUndefined()
  const original = edge()
  for (const omit of row)
    expect(edge(...row.filter(w => w !== omit))).toBe(original)
  expect(edge(...row.slice(0, 4), box('Wohnung', 1004, 1136))).toBe(original)
  expect(edge(...row.slice(0, 4), box('Wohnung', 949, 1370))).toBe(original)
  expect(edge(...row.slice(0, 3), box('smu', 897, 907), row[4]!)).toBe(original)
  expect(edge(row[0]!, { ...row[1]!, top: 942 }, ...row.slice(2))).toBe(original)
})

test('the centered cancellation grid locates damaged and merged name rows', () => {
  const label = box('sme', 134, 680)
  const row = [label, box('Berger', 220, 680), box('Emil', 365, 680)]
  const address = box('Wohnung:', 580, 670)
  const strike = box('Geftriden', 135, 976)
  const reason = box('wegen‘', 199, 976)
  const withdrawn = box('Zurüdgenommen', 136, 1050)
  const find = (...words: typeof label[]) => locateNameRegions(words, size, nameHeading)
  const grid = [address, strike, reason, withdrawn]
  const result = find(...row, ...grid)
  expect(result).toHaveLength(1)
  expect(result[0]!.position).toBe(1)
  expect(result[0]!.fieldOcr).toBeUndefined()
  const area = result[0]!.bounds!
  expect(area.y).toBeLessThan(680)
  expect(area.y + area.h).toBeGreaterThan(705)
  expect(area.x + area.w).toBeLessThan(580)
  expect(area.x + area.w).toBeGreaterThan(550)
  for (const omit of grid)
    expect(find(...row, ...grid.filter(w => w !== omit))).toEqual([])
  const fused = { ...label, text: 'NammBertKael', width: 360 }
  expect(find(fused, ...grid)).toHaveLength(1)
  expect(find({ ...fused, width: 120 }, ...grid)).toEqual([])
  expect(find(...row, ...grid.slice(0, 3), { ...withdrawn, left: 245 })).toEqual([])
  expect(find(...row, address, strike, { ...reason, left: 275 }, withdrawn)).toEqual([])
})

test('only a repeated address column can displace a weak second-card heading', () => {
  const lower = box('zWMMW', 596, 860)
  const center = [box('sme', 145, 655), box('Bauer', 220, 655), box('Karl', 400, 655),
    box('Ort', 600, 644), box('Geftriden', 149, 954), box('wegen:', 212, 954), box('Zurückgenommen', 151, 1026)]
  const addresses = [box('Wohnung', 592, 778), box('Wohnung', 593, 900), box('Wohnung', 594, 1023)]
  const find = (heading: typeof lower, ...extra: typeof lower[]) =>
    locateNameRegions([heading, ...center, ...extra], size, nameHeading).map(r => r.position)
  expect(find(lower)).toEqual([2])
  expect(find(lower, ...addresses)).toEqual([1])
  expect(find(lower, ...addresses, box('Ausschluß', 146, 871), box('Aufgehoben', 146, 895))).toEqual([1])
  expect(find({ ...lower, text: 'Zuname:' }, ...addresses)).toEqual([2])
  expect(find({ ...lower, left: 530 }, ...addresses)).toEqual([2])
})

test('tall cursive pairs need a complete portrait grid below the name', () => {
  const pair = [{ ...box('Bauer', 376, 650), height: 53 }, { ...box('Emil', 542, 650), height: 53 }]
  const long = [box('Geb.', 310, 707), box('Stand', 310, 758), box('Gau', 310, 966), box('Ausgetreten', 310, 1065), box('MWiedereingetreten:', 310, 1114)]
  const short = [box('as', 310, 695), box('eu', 310, 739), box('mm456789', 310, 783), box('usget!', 310, 863),
    box('MWiedereingett', 310, 898), box('MWohnung', 310, 1130)]
  const find = (...words: typeof pair[number][]) => locateNameRegions(words, size, nameHeading)
  for (const grid of [long, short]) {
    const result = find(...pair, ...grid)
    expect(result).toHaveLength(1)
    const bounds = result[0]!.bounds!
    expect(bounds.x).toBeLessThan(376)
    expect(bounds.y).toBeLessThan(650)
    expect(bounds.y + bounds.h).toBeGreaterThan(703)
    expect(result[0]!.position).toBe(1)
    expect(find(pair[0]!, ...grid)).toEqual([])
    expect(find(...pair, ...grid.slice(1))).toEqual([])
    expect(find(...pair, ...grid.slice(0, -1))).toEqual([])
  }
})

test('a separate comma follows the same double pitch as a split surname', () => {
  const field = { x: 200, y: 590, w: 420, h: 100 }
  const word = (text: string, left: number, width: number) => ({ ...box(text, left, 618), width, conf: 97 })
  const start = word('Baue', 260, 83)
  const last = word('r', 356, 9)
  const comma = word(',', 380, 6)
  const given = word('Karl', 404, 48)
  const raw = 'Baue r , Karl'
  const read = (line: string, ...words: typeof start[]) =>
    printedNameSpacing(words, size, field, 'Baue r Karl', 98, 'Baue r Karl', line)
  expect(read(raw, start, last, comma, given, box('Beruf', 237, 656))).toBe('B a u e r , Karl')
  expect(read(raw, start, last, given)).toBeUndefined()
  expect(read(raw, start, last, { ...comma, left: 368 }, given)).toBeUndefined()
  expect(read(raw, start, last, comma, { ...given, left: 429 })).toBeUndefined()
  expect(read('Baue r Karl', start, last, comma, given)).toBeUndefined()
  expect(read(raw, start, last, comma, given, word('Dr', 488, 24))).toBeUndefined()
})

test('a split final letter can cling to the following given name', () => {
  const field = { x: 200, y: 590, w: 420, h: 100 }
  const family = { ...box('Bauer', 259, 618), width: 108, conf: 97 }
  const given = { ...box('Karl', 430, 618), width: 48, conf: 97 }
  const occupation = box('Bauer', 430, 653)
  const check = (text: string, first = family, second = given, context = 'Bauer Karl', confidence = 94) =>
    printedNameSpacing([first, second, occupation], size, field, text, confidence, context, text)
  for (const text of ['Baue r Karl', 'Baue rKarl'])
    expect(check(text)).toBe('B a u e r Karl')
  expect(check('Baue rKarl', { ...family, width: 61 })).toBeUndefined()
  expect(check('Baue rKarl', family, given, 'Bauer Carl')).toBeUndefined()
  expect(check('Baue rKarl', family, { ...given, top: 642 })).toBeUndefined()
  expect(check('Baue rKarl', family, given, 'Bauer Karl', 81)).toBeUndefined()
  expect(check('Baue nKarl')).toBeUndefined()
  expect(check('Bauer Karl', family, { ...given, text: 'Karl,' }, 'Bauer Karl', 97)).toBe('B a u e r Karl')
  expect(check('Bauer Karl,', family, { ...given, text: 'Karl,' }, 'Bauer Karl', 97)).toBeUndefined()
})

test('a given name joined to Wohnung needs the address column below it', () => {
  const field = { x: 156, y: 650, w: 406, h: 78 }
  const family = { ...box('Bauer', 220, 679), width: 108, conf: 98 }
  const merged = { ...box('KarlWohnung', 411, 679), width: 248, conf: 97 }
  const rows = [box('Wohnung', 588, 801), box('Wohnung:', 590, 925)]
  const check = (...words: typeof family[]) =>
    printedNameSpacing(words, size, field, 'Bauer Karl', 94, 'Bauer Karl', 'me: Bauer Karl')
  expect(check(family, merged, ...rows)).toBe('B a u e r Karl')
  expect(check(family, merged, rows[0]!)).toBeUndefined()
  expect(check(family, { ...merged, text: 'CarlWohnung' }, ...rows)).toBeUndefined()
  expect(check(family, { ...merged, width: 131 }, ...rows)).toBeUndefined()
  expect(check({ ...family, width: 60 }, merged, ...rows)).toBeUndefined()
})

test('a tilted portrait can use the transfer footer to verify the heading column', () => {
  const label = box('Name', 335, 685)
  const column = [box('Gib', 333, 720), box('Stand', 330, 765), box('Wohnung', 326, 805),
    box('Mitgl-Nr.', 313, 964), box('Ausgetreten', 307, 1013), box('Wiedereingetreten', 305, 1050)]
  const footer = [box('Weitere', 362, 1095), box('Überweisungen', 420, 1095), box('umseitig!', 532, 1095)]
  const pair = [box('Otto', 406, 685), box('Maier', 496, 685)]
  const find = (...words: typeof column) => locateNameRegions([label, ...pair, ...words], size, nameHeading)
  const [field] = find(...column, ...footer)
  expect(field?.position).toBe(1)
  expect(field!.bounds!.y).toBeLessThan(685)
  expect(field!.bounds!.y + field!.bounds!.h).toBeGreaterThan(710)
  for (const missed of [column[1], column[4], footer[1], footer[2]])
    expect(find(...[...column, ...footer].filter(w => w !== missed)).some(r => r.position === 1)).toBe(false)
  expect(find(...column, ...footer, box('Wohnung', 900, 680)).some(r => r.position === 1)).toBe(false)
  const stacked = find(...column, ...footer, box('Name', 180, 214))
  expect(stacked.map(r => r.position)).toEqual([1, 2])
  expect(stacked[0]!.bounds!.y).toBeLessThan(214)
})

test('a noisy re-entry initial needs a complete portrait grid and transfer line', () => {
  const head = [box('Name', 372, 711), box('Marie', 437, 711), box('Wolf', 528, 711)]
  const column = [box('Geb.', 372, 748), box('Stand', 370, 793), box('Wohnung', 371, 829),
    box('Sau', 372, 951), box('Ausgetreten', 370, 1032), box('Niedereingetreten', 372, 1071)]
  const footer = [box('Weitere', 465, 1112), box('Überweisungen', 515, 1112), box('umseitig', 604, 1112)]
  const find = (...words: typeof head) => locateNameRegions([...head, ...column, ...words], size, nameHeading)
  expect(find(...footer)[0]?.position).toBe(1)
  expect(find(...footer.slice(0, 2))).toEqual([])
  expect(find(...footer.slice(0, 2), box('umseitig', 610, 1159))).toEqual([])
})

test('a damaged portrait label needs both district and member rows on the slope', () => {
  const name = box('vine', 305, 642)
  const pair = [box('Otto', 388, 642), box('Graf', 485, 642)]
  const column = [box('os', 303, 690), box('Stand', 299, 744), box('Wohnen', 301, 789),
    box('Ausgetreten', 281, 1029), box('Wiedereingetreten', 278, 1064)]
  const district = box('Gau:', 293, 930)
  const member = box('MwNIE', 287, 971)
  const footer = [box('Überweisungen', 420, 1119), box('umseitig', 515, 1119)]
  const find = (...more: typeof column) => locateNameRegions([name, ...column, ...footer, ...more], size, nameHeading)
  for (const left of [303, 304]) {
    column[0]!.left = left
    const [field] = find(...pair, district, member)
    expect(field?.position).toBe(1)
    expect(field?.label).toBe(name)
  }
  column[0]!.left = 303
  for (const missed of [pair[1], district, member])
    expect(find(...[...pair, district, member].filter(w => w !== missed)).some(r => r.position === 1)).toBe(false)
})

test('a high typed pair above a damaged name heading stays clear of the date below', () => {
  const pair = [box('Heinz', 372, 660), box('Weiss', 484, 660)]
  const grid = [box('Geb', 318, 714), box('Stand', 318, 767), box('Wohnung', 319, 789),
    box('Gau', 320, 917), box('Mitgl', 320, 950), box('Ausgetreten', 322, 1005), box('Wiedereingetreten', 323, 1043)]
  const find = (heading: string, y: number, ...more: typeof pair) =>
    locateNameRegions([box(heading, 310, y), ...more, ...grid], size, nameHeading)
  for (const [heading, y] of [['Nae', 689], ['Namet', 697]] as const) {
    const [field] = find(heading, y, ...pair)
    expect(field?.position).toBe(1)
    expect(field!.bounds!.y).toBeLessThan(660)
    expect(field!.bounds!.y + field!.bounds!.h).toBeLessThan(714)
  }
  expect(find('Nae', 689, pair[0]!)).toEqual([])
  expect(find('Nae', 689, pair[0]!, box('Weiss', 484, 640))).toEqual([])
})

test('a right-shifted name can use the re-entry row to measure portrait spacing', () => {
  const heading = [box('Name-:', 335, 642), box('OttoWeber', 425, 642)]
  const rest = [box('Geb:', 335, 683), box('Stand:', 336, 745), box('Wohnung', 343, 770),
    box("'Gau:", 342, 925), box('Mitgl-Nr.', 347, 971), box('Wiedereingetreten', 352, 1069)]
  const find = (...more: typeof rest) => locateNameRegions([...heading, ...more], size, nameHeading)
  const [field] = find(...rest)
  expect(field?.position).toBe(1)
  expect(field!.bounds!.y + field!.bounds!.h).toBe(683)
  for (const missed of rest)
    expect(find(...rest.filter(w => w !== missed)).some(w => w.position === 1)).toBe(false)
})

test('the short service form has two address columns below a shared name row', () => {
  const head = [box('vame', 285, 637), box('Meyer', 346, 637), box('Anton', 541, 632)]
  const grid = [box('ausgeschieden', 283, 742), box('Wiederaufg', 282, 768),
    box('Wohnung', 285, 914), box('Wohnung', 486, 912), box('Zur', 285, 1080),
    box('Wehrmacht.', 320, 1080), box('Dienstzeit', 286, 1109)]
  const find = (...words: typeof grid) => locateNameRegions(words, size, nameHeading)
  const [field] = find(...head, ...grid)
  expect(field?.position).toBe(1)
  expect(field!.bounds!.x + field!.bounds!.w).toBeGreaterThan(586)
  for (const missed of [...head, ...grid])
    expect(find(...[...head, ...grid].filter(w => w !== missed))).toEqual([])
  expect(find(...head, ...grid, box('Meyer', 830, 637))).toEqual([])
})

test('a tilted correction stamp confirms a cursive pair above the birth row', () => {
  const top = [box('Kartei', 241, 612), box('berichigt', 303, 612),
    { ...box('Anna', 323, 648), height: 46 }, { ...box('Meyer', 440, 648), height: 46 }]
  const column = [box('W', 264, 683), box('Wohug', 270, 826),
    box('Ausgetreten', 290, 1066), box('Wiedereingetreten', 296, 1109)]
  const find = (...words: typeof top) => locateNameRegions(words, size, nameHeading).filter(w => w.position === 1)
  const [field] = find(...top, ...column)
  expect(field?.bounds?.y).toBeLessThan(648)
  expect(field!.bounds!.y + field!.bounds!.h).toBeGreaterThan(694)
  for (const missed of [...top, ...column])
    expect(find(...[...top, ...column].filter(w => w !== missed))).toEqual([])
})

test('a narrow application form needs matching cancellation and address rows', () => {
  const top = [box('yame', 162, 606), { ...box('MeyerWilhelm', 228, 606), width: 260 }, box('undeutlich', 574, 606)]
  const grid = [box('Wiederaufn.', 163, 760), box('Geſtrihen', 166, 898), box('wegen', 225, 898),
    box('Burüdgenommen', 166, 965), box('Mohnung', 577, 965), box('Monatsmeldg.', 574, 920)]
  const find = (...words: typeof top) => locateNameRegions(words, size, nameHeading)
  const [field] = find(...top, ...grid)
  expect(field?.position).toBe(1)
  expect(field!.bounds!.x + field!.bounds!.w).toBeLessThan(574)
  expect(field!.fieldOcr).toBeUndefined()
  for (const missed of [...top, ...grid])
    expect(find(...[...top, ...grid].filter(w => w !== missed))).toEqual([])
})

test('a complete cancellation column locates a damaged name even when the address is lost', () => {
  const line = [box('sme', 102, 628), box('Anna', 205, 629), box('Klein', 345, 629)]
  const grid = [box('Austritt', 98, 814), box('Gelöscht:', 98, 844), box('Ausſchluß', 99, 870),
    box('Geſtrihen', 99, 928), box('wegen:', 177, 928), box('Zurüdgenommen', 100, 1006)]
  const find = (...words: typeof line) => locateNameRegions(words, size, nameHeading)
  const [region] = find(...line, ...grid)
  expect(region?.position).toBe(1)
  expect(region?.fieldOcr).toBeUndefined()
  const area = handwritingRow([...line, ...grid], region!.bounds!, size)
  expect(area.x).toBeLessThan(205)
  expect(area.x + area.w).toBeGreaterThan(390)
  expect(area.y).toBeLessThan(629)
  expect(area.y + area.h).toBeGreaterThan(654)
  for (const omitted of grid)
    expect(find(...line, ...grid.filter(w => w !== omitted))).toEqual([])
  expect(find(...grid)).toEqual([])
  expect(find(...line, ...grid.map(w => w.text === 'wegen:' ? { ...w, top: w.top + 28 } : w))).toEqual([])
})

test('a damaged short portrait needs the address grid and both numeric rows above it', () => {
  const row = [box('sme', 311, 647), box('Klein', 391, 647), box('Anna', 601, 647)]
  const grid = [box('1.3.12', 314, 685), box('mm91237', 313, 765), box('143437', 600, 765),
    box('Wohnung', 312, 1018), box('O-G/', 315, 1059), box('Gau', 528, 1059), box('SIohnung', 310, 1112)]
  const words = [...row, ...grid]
  const find = (items: typeof words) => frameOcrEvidence(items, size).names
  const names = find(words.toReversed())
  expect(names).toHaveLength(1)
  const field = names[0]!
  expect(field.position).toBe(1)
  expect(field.text).toBeNull()
  for (const area of [field.bounds, handwritingRow(words, field.bounds, size)]) {
    expect(area.x).toBeLessThan(391)
    expect(area.x + area.w).toBeGreaterThan(646)
    expect(area.y).toBeLessThan(647)
    expect(area.y + area.h).toBeGreaterThan(672)
    expect(area.y + area.h).toBeLessThanOrEqual(693)
  }
  for (const missing of words)
    expect(find(words.filter(w => w !== missing))).toEqual([])
  expect(find([...words, box('Ort', 925, 794)])).toEqual([])
  expect(find([...words, box('Anna', 420, 546)])).toEqual([])
  expect(find([...words, box('12.9.', 312, 694)])).toEqual([])
  expect(find(words.map(w => w.text === 'Gau' ? { ...w, top: 1072 } : w))).toEqual([])
  expect(find(words.map(w => w.text === 'SIohnung' ? { ...w, top: 1145 } : w))).toEqual([])
})

test('a short single portrait has repeated addresses below the exit pair and names on the left', () => {
  const pair = [box('Anna', 307, 602), box('Klein', 534, 602)]
  const grid = [box('Ausgetr.', 223, 823), box('Wiedereingetr.', 222, 862),
    box('Wohnung', 221, 1010), box('Wohnung', 220, 1106), box('O.Gr.', 220, 1147)]
  const find = (...words: typeof pair) => locateNameRegions(words, size, nameHeading)
  const onLeft = (...words: typeof pair) => find(...words).some(r => r.position === 1 && r.bounds!.x < 290)
  const [field] = find(...pair, ...grid, box('zunm', 220, 906))
  expect(field?.position).toBe(1)
  const area = handwritingRow([...pair, ...grid], field!.bounds!, size)
  expect(area.x).toBeLessThan(307)
  expect(area.x + area.w).toBeGreaterThan(579)
  expect(area.y).toBeLessThan(602)
  expect(area.y + area.h).toBeGreaterThan(627)
  for (const omitted of [...pair, ...grid])
    expect(onLeft(...[...pair, ...grid].filter(w => w !== omitted))).toBe(false)
  const damaged = grid.map(w => w === grid[1] ? { ...w, text: 'Wiedereingefr' } : w)
  expect(onLeft(...pair, ...damaged)).toBe(true)
  const tall = pair.map(w => ({ ...w, top: 614, height: 49 }))
  const full = find(...tall, ...damaged)[0]!.bounds!
  expect(full.y + full.h).toBeGreaterThan(675)
  expect(full.y + full.h).toBeLessThan(691)
  expect(onLeft(...pair, ...damaged.filter(w => w !== grid[2]))).toBe(false)
  expect(onLeft(...pair, ...grid, box('Ort', 960, 717))).toBe(false)
  expect(onLeft(...pair, ...grid, box('Name', 310, 235))).toBe(false)
})

test('a low single card needs the transfer footer and the complete column before changing its position', () => {
  const row = [box('Name', 203, 778), box('Anna', 269, 778), box('Meyer', 372, 778)]
  const column = [box('Geb.', 203, 818), box('Stand', 200, 869), box('Wohnung', 201, 904), box('Gau', 204, 1040),
    box('Mitgl.Nr', 203, 1061), box('Ausgetreten', 205, 1118), box('Biebereingetreten', 203, 1173)]
  const footer = [box('Weitere', 310, 1218), box('Überweiſungen', 369, 1218), box('umſeitig!', 472, 1218)]
  const find = (...words: typeof row) => locateNameRegions([...row, ...words], size, nameHeading)
  const [result] = find(...column, ...footer)
  expect(result?.position).toBe(1)
  expect(result?.bounds!.y).toBeLessThan(778)
  expect(result?.bounds!.x).toBeLessThan(269)
  for (const omitted of [...column, ...footer])
    expect(find(...[...column, ...footer].filter(w => w !== omitted))[0]?.position).toBe(2)
  expect(find(...column, ...footer, box('Name', 216, 182)).map(w => w.position)).toEqual([1, 2])
})

test('short spaced family names need a matching close-up and measured typewriter pitch', () => {
  const field = { x: 200, y: 596, w: 390, h: 76 }
  const first = { ...box('Agnes', 260, 625), width: 62, conf: 96 }
  const last = { ...box('Alt', 350, 625), width: 54, conf: 85 }
  const read = (word = last, raw = 'Agnes Alt', confidence = 98) =>
    printedNameSpacing([first, word], size, field, 'Agnes Alt', confidence, 'Agnes Als', raw)
  expect(read()).toBe('Agnes A l t')
  expect(read({ ...last, width: 37 })).toBeUndefined()
  expect(read({ ...last, text: 'Als' })).toBeUndefined()
  expect(read(last, 'Dr. Agnes Alt')).toBeUndefined()
  expect(read(last, 'Agnes Alt,')).toBeUndefined()
  expect(read(last, 'Agnes Alt', 70)).toBeUndefined()
})

test('a rule after a spaced comma cannot license extra words or a different spelling', () => {
  const field = { x: 200, y: 596, w: 390, h: 76 }
  const first = { ...box('Otto', 260, 625), width: 56, conf: 92 }
  const last = { ...box('Alter,', 350, 625), width: 129, conf: 99 }
  const read = (raw: string, word = last) =>
    printedNameSpacing([first, word], size, field, 'Otto Alter', 91, 'Otto Walter', raw)
  expect(read('me: Otto Alter, _')).toBe('Otto A l t e r ,')
  expect(read('me: Otto Alter, Dr.')).toBeUndefined()
  expect(read('me: Otto Alter _')).toBeUndefined()
  expect(read('me: Otto Alter, _', { ...last, width: 68 })).toBeUndefined()
  expect(read('me: Otto Alter, _', { ...last, text: 'Walter,' })).toBeUndefined()
})

test('repeated address headings protect the end of a long name and a trailing particle', () => {
  const heading = box('Name:', 120, 634)
  const family = box('Meier', 210, 634)
  const given = { ...box('Eberhard', 466, 634), width: 106 }
  const addresses = [box('Wohnung', 591, 777), box('Wohnung', 590, 900)]
  const find = (...words: typeof addresses) => locateNameRegions([heading, family, ...words], size, nameHeading)[0]!.bounds!
  const end = (...words: typeof addresses) => {
    const area = find(...words)
    return area.x + area.w
  }
  expect(end(given, ...addresses)).toBeGreaterThan(572)
  expect(end(given, ...addresses)).toBeLessThan(591)
  expect(end(given, addresses[0]!)).toBeLessThan(572)
  expect(end(given, addresses[0]!, box('Wohnung', 585, 794))).toBeLessThan(572)
  const suffix = { ...box('v.', 528, 634), width: 20 }
  expect(end(box('Otto', 451, 634), suffix, ...addresses)).toBeGreaterThan(550)
  expect(end(box('Otto', 451, 634), { ...suffix, text: '3.' }, ...addresses)).toBeLessThan(550)
})

test('repeated addresses preserve a name touching the rule without suggesting a partial reading', () => {
  const label = box('Name-', 120, 634)
  const family = box('Meier', 210, 634)
  const addresses = [box('Wohnung', 582, 761), box('Wahnung', 581, 884), box('Wohnung', 580, 1008)]
  const rows = [
    [label, family, { ...box('—Rudolf', 449, 634), width: 118 }],
    [label, family, box('Franz', 420, 634), { ...box('Erich,', 522, 634), width: 78 }],
    [box('Name-Meier', 120, 634), box('Johan', 411, 634), { ...box('MichaeWohnmg', 494, 634), width: 132 }],
  ]
  for (const [index, row] of rows.entries()) {
    const read = (...more: typeof addresses) => locateNameRegions([...row, ...more], size, nameHeading)[0]!
    const region = read(...addresses)
    const end = region.bounds!.x + region.bounds!.w
    expect(end).toBeGreaterThan([567, 600, 582][index]!)
    expect(end).toBeLessThan(index === 0 ? 582 : 618)
    expect(region.fieldOcr).toBeUndefined()
    const short = read(...addresses.slice(0, index === 0 ? 1 : 2)).bounds!
    expect(short.x + short.w).toBeLessThan(566)
    if (index > 0) {
      const duplicate = read(addresses[0]!, addresses[1]!, addresses[1]!).bounds!
      expect(duplicate.x + duplicate.w).toBeLessThan(566)
    }
  }
})

test('a sloping single portrait can carry spaced type to the right edge of the card', () => {
  const head = [box('Name', 232, 714), box('Otto', 297, 714), { ...box('K1e1n', 409, 714), width: 261, height: 40 }]
  const grid = [box('Geb', 229, 758), box('Wohnung', 224, 852), box('Ausgetreten', 208, 1080),
    box('Wiedereingetreten', 204, 1117)]
  const find = (...words: typeof head) => locateNameRegions([...head, ...words], size, nameHeading)[0]!.bounds!
  const field = find(...grid)
  expect(field.x + field.w).toBeGreaterThan(670)
  expect(field.y + field.h).toBeGreaterThan(754)
  for (const missed of grid) {
    const short = find(...grid.filter(w => w !== missed))
    expect(short.x + short.w).toBeLessThan(670)
  }
})

test('late cursive on a cancellation card retains the lower strokes of both names', () => {
  const row = [box('sme', 133, 634), box('Franz', 214, 634), box('Anton', 430, 634)]
  const grid = [box('Aufnahme', 132, 762), box('Wiederaufn.', 132, 790), box('Austritt', 132, 818),
    box('Gelöscht', 132, 847), box('Ausschluß', 132, 876), box('Aufgehoben', 132, 903),
    box('Gestrichen', 132, 932), box('wegen', 203, 932), box('Zurückgenommen', 132, 1009),
    box('Wohnung', 599, 885), box('Wohnung', 596, 1011)]
  const read = (height: number) => {
    const words = [...row.map(w => ({ ...w, height })), ...grid]
    const bounds = locateNameRegions(words, size, nameHeading)[0]!.bounds!
    return bounds.y + bounds.h
  }
  expect(read(42)).toBeGreaterThan(686)
  expect(read(42)).toBeLessThan(696)
  expect(read(90)).toEqual(read(25))
  expect(read(56)).toBeLessThanOrEqual(read(25) + 32)
})

test('a shifted projection needs the cancellation grid and two aligned address rows', () => {
  const row = [box('wnne', 211, 634), box('Klein', 354, 634), box('Anna', 575, 634)]
  const column = [box('Austritt', 225, 827), box('Gelöscht', 225, 855), box('Ausschluß', 225, 886),
    box('Aufgehoben', 224, 912), box('Gestrichen', 224, 945), box('wegen', 292, 945), box('Zurückgenommen', 224, 1022)]
  const addresses = [box('Wohnung', 690, 899), box('Wahnung', 693, 1022)]
  const find = (...words: typeof row) => locateNameRegions([...row, ...column, ...words], size, nameHeading)[0]!
  const field = find(...addresses)
  const area = handwritingRow([...row, ...column, ...addresses], field.bounds!, size)
  expect(area.y).toBeLessThan(634)
  expect(area.x + area.w).toBeGreaterThan(660)
  expect(area.x + area.w).toBeLessThan(690)
  expect(field.fieldOcr).toBeUndefined()
  expect(find(addresses[0]!)?.bounds).not.toEqual(field.bounds)
})

test('the close-up must resolve double-pitch type without losing the title or comma', () => {
  const field = { x: 200, y: 600, w: 374, h: 80 }
  const read = (given: string, surname: string, text: string, raw: string, surnameWidth: number, score = 98) => {
    const first = { ...box(given, 234, 632), width: given.length * 12, conf: 97 }
    const last = { ...box(surname, 379, 632), width: surnameWidth, conf: score }
    return printedNameSpacing([first, last], size, field, text, 93, text, raw)
  }
  expect(read('Anna', 'A1lt,', 'Anna Alt', 'me: Anna Alt,', 72, 87)).toBe('Anna A l t ,')
  expect(read('Anna', 'A1lt,', 'Anna Alt', 'me: Anna Alt', 72, 87)).toBeUndefined()
  expect(read('Anna', 'A1lt,', 'Anna Alt', 'me: Anna Alt,', 48, 87)).toBeUndefined()
  expect(read('Anna', 'A1lt,', 'Anna Alt', 'me: Anna Alt,', 72, 99)).toBeUndefined()
  expect(read('Dr.Ursula', 'Bauer', 'Dr. Ursula Bauer', 'me Dr.Ursula Bauer', 108)).toBe('Dr.Ursula B a u e r')
  expect(read('Dr.Ursula', 'Bauer', 'Dr. Ursula Bauer', 'Dr. Ursula Bauer', 108)).toBeUndefined()
  expect(read('Dr.Ursula', 'Bauer', 'Dr. Ursula Bauer', 'Dr.Ursula Bauer', 60)).toBeUndefined()
  expect(read('Ludwig', 'Bauer', 'Iudwig Bauer', 'ame: Iudwig Bauer', 108)).toBe('Ludwig B a u e r')
  expect(read('Ludwig', 'Bauer', 'Iudwig Bader', 'ame: Iudwig Bader', 108)).toBeUndefined()
  expect(read('Ludwig', 'Bauer', 'Iudwig Bauer', 'ame: Iudwig Bauer', 60)).toBeUndefined()
})

test('a high or damaged withdrawal grid needs four supporting headings and a name line', () => {
  const line = [box('sme', 137, 606), box('Klein', 250, 606), box('Anna', 422, 606)]
  const column = [box('Aufnahme', 140, 739), box('Miederaufn,', 132, 767), box('Gelöſch', 129, 817),
    box('Aufgehoben', 129, 873), box('Seftrihen', 127, 904), box('wegen:', 193, 904)]
  const find = (offset: number, restored: string, ...words: typeof line) =>
    locateNameRegions([...words, box(restored, 126, 981)].map(w => ({ ...w, top: w.top - offset })), size, nameHeading)
  for (const [offset, restored] of [[0, 'Zurüdgenommer'], [58, 'Zurückgenommen']] as const) {
    const [field] = find(offset, restored, ...line, ...column)
    expect(field?.position).toBe(1)
    expect(field?.fieldOcr).toBeUndefined()
    expect(field!.bounds!.y).toBeLessThan(606 - offset)
    expect(field!.bounds!.y + field!.bounds!.h).toBeGreaterThan(631 - offset)
    for (const omitted of column)
      expect(find(offset, restored, ...line, ...column.filter(w => w !== omitted))).toEqual([])
    expect(find(offset, restored, ...column)).toEqual([])
  }
})

test('repeated addresses bound a raised name above the birth date on a tilted form', () => {
  const words = [box('„Namer', 107, 561), box('Klein', 179, 545), box('Anna', 366, 545), box('Geb.-Datum', 117, 601),
    box('Wiederaufn,', 121, 711), box('Austritt', 122, 740), box('Gelöscht', 124, 763), box('Aufgehoben', 127, 818),
    box('Gestrichen', 128, 846), box('wegen', 209, 846), box('Zurückgenommen', 133, 922),
    box('Wohnung:', 571, 664), box('Wohnung:', 577, 786)]
  const [region] = locateNameRegions(words, size, nameHeading)
  const bounds = region!.bounds!
  expect(bounds.x + bounds.w).toBeLessThan(565)
  expect(bounds.y + bounds.h).toBeLessThan(601)
  expect(bounds.y + bounds.h).toBeGreaterThan(570)
})

test('an enlarged short portrait keeps the high strokes of a close surname above birth details', () => {
  const pair = [box('sum', 307, 551), box('Schmidt', 367, 551), box('Karl', 601, 551)].map(w => ({ ...w, height: 41 }))
  const words = [...pair, box('Geb', 310, 596), box('Stand', 307, 641), box('Mitgl', 310, 681), box('Ausgefr', 304, 754),
    box('MWiedereingetr.', 304, 794), box('Wohnung', 304, 940), box('Wohnung', 302, 1035)]
  const [region] = locateNameRegions(words, size, nameHeading)
  const row = handwritingRow(words, region!.bounds!, size)
  expect(row.x).toBeLessThan(347)
  expect(row.y).toBeLessThan(540)
  expect(row.y + row.h).toBeLessThan(608)
})

test('a projected field can include the occupation below a tall three-part name line', () => {
  const field = { x: 140, y: 571, w: 415, h: 122 }
  const line = [box('stame:', 124, 602), box('Meier', 256, 602), box('Hermann', 404, 602)].map(w => ({ ...w, height: 45 }))
  const below = [box('Beruf:', 279, 645), box('Bäcker', 422, 645), box('Geb.', 126, 669)]
  const read = (...words: typeof line) => handwritingRow([...words, ...below], field, size)
  const row = read(...line)
  expect(row.y).toBeLessThan(602)
  expect(row.y + row.h).toBeGreaterThan(647)
  expect(row.y + row.h).toBeLessThan(665)
  expect(row.x).toBeLessThan(256)
  expect(row.x + row.w).toBeGreaterThan(449)
  for (const word of line)
    expect(read(...line.filter(w => w !== word))).toEqual(read())
  expect(read(line[0]!, line[1]!, { ...line[2]!, top: 633 })).toEqual(read())
  expect(read(...line.map(w => ({ ...w, top: 575 })))).toEqual(read())
})

test('a broken name line needs a repeated address column before following a single surviving word', () => {
  const field = { x: 140, y: 551, w: 372, h: 122 }
  const first = { ...box('Weber', 222, 573), height: 57 }
  const heading = { ...box('zane', 125, 573), height: 57 }
  const below = box('Geburt', 128, 645)
  const grid = [box('Wohnung', 590, 708), box('Wohnung', 595, 830)]
  const read = (...words: typeof grid) => handwritingRow([heading, first, ...words], field, size)
  const row = read(below, ...grid)
  expect(row.y).toBeLessThan(573)
  expect(row.y + row.h).toBeLessThan(645)
  expect(row.x + row.w).toBeGreaterThan(550)
  expect(row.x + row.w).toBeLessThan(590)
  expect(read(below, grid[0]!)).toEqual(read())
  expect(read(...grid)).toEqual(read())
  expect(read(below, grid[0]!, { ...grid[1]!, left: 620 })).toEqual(read())
})

test('lowercase type at the gutter needs a matching address on the name line and two more below', () => {
  const head = box('Name-', 120, 634)
  const family = box('Meyer', 210, 634)
  const last = { ...box('walter', 470, 634), width: 75 }
  const address = box('Wöohnung', 582, 634)
  const later = [box('Wohnung', 584, 761), box('Wohnung', 586, 885)]
  const end = (...words: typeof later) => {
    const area = locateNameRegions([head, family, last, ...words], size, nameHeading)[0]!.bounds!
    return area.x + area.w
  }
  expect(end(address, ...later)).toBeGreaterThan(558)
  expect(end(address, ...later)).toBeLessThan(582)
  expect(end(...later)).toBeLessThan(558)
  expect(end(address, later[0]!)).toBeLessThan(558)
  expect(end({ ...address, top: 659 }, ...later)).toBeLessThan(558)
})

test('a wide merged heading below the surname can hide the entire final word', () => {
  const heading = { ...box('Namerbeiter', 133, 624), width: 324 }
  const first = { ...box('K', 134, 589), width: 7, height: 48 }
  const surname = { ...box('Schulze', 228, 589), width: 150, height: 48 }
  const addresses = [box('Wohnung', 610, 962), box('Wohnung', 617, 1080)]
  const read = (...rows: typeof addresses) => {
    const words = [heading, first, surname, ...rows]
    const field = locateNameRegions(words, size, nameHeading)[0]!.bounds!
    const line = handwritingRow(words, field, size)
    return { field, line }
  }
  const { field, line } = read(...addresses)
  expect(field.x + field.w).toBeGreaterThan(566)
  expect(line.x + line.w).toBeGreaterThan(566)
  expect(line.x + line.w).toBeLessThan(610)
  expect(line.y).toBeLessThan(589)
  expect(read(addresses[0]!).field.w).toBeLessThan(field.w)
})

test('a raised fragment and given name can sit just above a merged occupation line', () => {
  const field = { x: 149, y: 608, w: 372, h: 94 }
  const pair = [box('er', 269, 611), box('Paul', 358, 611)]
  const lower = [{ ...box('Namer777', 138, 630), width: 145 }, box('Lagerist', 382, 630)]
  const read = (...words: typeof pair) => handwritingRow(words, field, size)
  const row = read(...pair, ...lower)
  expect(row.x).toBeLessThan(215)
  expect(row.y).toBeLessThan(604)
  expect(row.y + row.h).toBeGreaterThan(636)
  expect(row.y + row.h).toBeLessThan(655)
  for (const word of [...pair, ...lower])
    expect(read(...[...pair, ...lower].filter(w => w !== word))).toEqual(read())
})

test('a surviving colon needs two later address labels to identify a cursive row', () => {
  const field = { x: 170, y: 605, w: 372, h: 94 }
  const pair = [box(':', 216, 617), box('Abc', 264, 617), box('Kp', 440, 617)].map(w => ({ ...w, height: 45 }))
  const later = [box('Wohnung', 610, 758), box('Wohnung', 610, 880)]
  const read = (...words: typeof later) => handwritingRow([...pair, box('Beruf', 320, 650), ...words], field, size)
  expect(read(...later).y).toBeLessThan(617)
  expect(read(later[0]!)).toEqual(read())
})

test('a damaged heading near the left film edge needs the adjacent address and two later rows', () => {
  const label = box('Mame:', 80, 598)
  const line = [label, box('Weber', 163, 598), box('Hans', 326, 598)]
  const addresses = [box('Wohnung:', 552, 593), box('Mohnung', 553, 857), box('Wohnung:', 552, 983)]
  const find = (...words: typeof addresses) => locateNameRegions(words, size, nameHeading)
  const [field] = find(...line, ...addresses)
  expect(field?.position).toBe(1)
  expect(field!.bounds!.x).toBeLessThan(163)
  expect(field!.bounds!.x + field!.bounds!.w).toBeLessThan(552)
  for (const omitted of [...line, ...addresses])
    expect(find(...[...line, ...addresses].filter(w => w !== omitted))).toEqual([])
})

test('birth and membership labels confirm an offset application grid with faded addresses', () => {
  const line = [box('Trame', 194, 568), box('Weber', 290, 568), box('Charlotte', 440, 568)].map(w => ({ ...w, height: 55 }))
  const grid = [box('GebeDam', 200, 645), box('Mitgl.', 199, 674), box('Aufnahme', 199, 709),
    box('Gelöscht:23', 196, 798), box('Aussehluße.TMRvom', 196, 827), box('Gestrichen', 194, 885), box('wegen:', 266, 885),
    box('Zurückgenommen', 196, 968)]
  const find = (...words: typeof line) => locateNameRegions(words, size, nameHeading)
  const [field] = find(...line, ...grid)
  expect(field?.position).toBe(1)
  expect(field!.bounds!.y).toBeLessThan(568)
  expect(field!.bounds!.y + field!.bounds!.h).toBeGreaterThan(623)
  expect(field!.bounds!.y + field!.bounds!.h).toBeLessThan(645)
  for (const missed of grid)
    expect(find(...line, ...grid.filter(w => w !== missed))).toEqual([])
})

test('a missing vowel in the cancellation reason needs five independent row labels', () => {
  const line = [box('stome', 112, 600), box('Klein', 193, 600), box('Elise', 459, 600)]
  const labels = [box('Wiederaufn.', 112, 773), box('Mustritt', 114, 797), box('Selöfcht', 112, 824),
    box('Ausſchtuß', 112, 854), box('Mufgehoben', 112, 880)]
  const grid = [box('Geſtrihen', 112, 912), box('wegn', 184, 912), box('Zurüdgenommen', 114, 989)]
  const find = (...words: typeof line) => locateNameRegions([...line, ...grid, ...words], size, nameHeading)
  expect(find(...labels)[0]?.position).toBe(1)
  for (const missed of labels)
    expect(find(...labels.filter(w => w !== missed))).toEqual([])
})

test('a single portrait locates the stamped number between district and entry rows', () => {
  const group = box('Ortsgruppe:', 260, 880)
  const district = box('Gau:', 260, 929)
  const member = box('Mitgl.-No.', 262, 970)
  const value = { ...box('35218', 390, 970), width: 87 }
  const entry = box('Eingetreten:', 260, 1010)
  const exit = box('Ausgetreten:', 260, 1070)
  const words = [group, district, member, value, entry, exit]
  const read = (row: typeof words) => frameOcrEvidence(row, size, { readNumbers: true }).numbers
  expect(frameOcrEvidence(words, size).numbers).toEqual([])
  expect(read(words.toReversed())).toEqual([{
    position: 1, digits: '35218', confidence: value.conf, requiresCheck: true, portraitEntry: entry,
    bounds: { x: 390, y: 970, w: 87, h: 25 },
  }])
  for (const omitted of words)
    expect(read(words.filter(w => w !== omitted))).toEqual([])
  for (const change of [{ left: 287 }, { text: '35.218' }, { text: '33333' }, { text: '1.5.37' }, { top: 982 }, { conf: 49 }, { width: 31 }])
    expect(read(words.map(w => w === value ? { ...w, ...change } : w))).toEqual([])
  for (const extra of [box('1', 490, 970), box('Beruf:', 872, 650), { ...entry, left: 261 }])
    expect(read([...words, extra])).toEqual([])
  expect(read(words.map(w => w === group ? { ...w, top: 781 } : w))).toEqual([])
  expect(read(words.map(w => w === exit ? { ...w, top: 1262 } : w))).toEqual([])
})

test('a portrait without birth details needs the local group and membership grid', () => {
  const line = [box('dm', 309, 569), box('Sauer', 402, 569), box('Hans', 565, 569)]
  const grid = [box('Stand', 310, 642), box('Wevnng', 309, 698), box('Ortsgruppe:', 305, 809),
    box('Gm-', 309, 874), box('Miide', 307, 932), box('14325', 471, 932), box('Eingewen:', 304, 985),
    box('uusgetreten?', 302, 1061)]
  const words = [...line, ...grid]
  const find = (...more: typeof line) => frameOcrEvidence(more, size).names
  const [region] = find(...words.toReversed())
  expect(region?.position).toBe(1)
  expect(region?.text).toBeNull()
  expect(region!.bounds.x).toBeLessThan(402)
  expect(region!.bounds.x + region!.bounds.w).toBeGreaterThan(610)
  expect(region!.bounds.y + region!.bounds.h).toBeLessThan(642)
  const tall = find(...line.map(w => ({ ...w, height: 51 })), ...grid)[0]!.bounds
  expect(tall.y + tall.h).toBeGreaterThan(642)
  expect(tall.y + tall.h).toBeLessThan(658)
  for (const missed of words)
    expect(find(...words.filter(w => w !== missed))).toEqual([])
  expect(find(...words, box('Beruf', 101, 714))).toEqual([])
  expect(find(...words.map(w => w.text === '14325' ? { ...w, top: 967 } : w))).toEqual([])
  expect(find(...words.map(w => w.text === 'Stand' ? { ...w, top: 689 } : w))).toEqual([])
})

test('a clipped portrait with damaged headings needs a stamp and both address rows', () => {
  const line = [box('vn', 842, 542), box('Bauer', 917, 542), { ...box('Fri', 1131, 542), width: 64 }]
  const form = [box('en', 852, 637), box('z02998', 852, 674), box('1088', 1115, 674),
    box('usgetr', 857, 757), box('Wiedereingetr.', 848, 797), box('Wohnung', 852, 944),
    box('OG', 852, 984), box('GOau', 1075, 984), box('Wobnung', 857, 1041)]
  const words = [...line, ...form]
  const find = (...more: typeof words) => frameOcrEvidence(more, size).names
  const [field] = find(...words)
  expect(field?.position).toBe(1)
  expect(field?.text).toBeNull()
  expect(field?.atFilmEdge).toBe(true)
  expect(field!.bounds.x + field!.bounds.w).toBe(size.width)
  for (const missing of words)
    expect(find(...words.filter(w => w !== missing))).toEqual([])
  expect(find(...words, box('Beruf', 420, 606))).toEqual([])
  expect(find(...words.map(w => w.text === 'Fri' ? { ...w, left: 1080 } : w))).toEqual([])
  expect(find(...words.map(w => w.text === 'Wobnung' ? { ...w, top: 994 } : w))).toEqual([])
})

test('a short portrait cut by the film edge needs the membership row and a visible fragment', () => {
  const line = [box('u.', 886, 556), box('Meier', 974, 556), { ...box('3', 1180, 556), width: 10 }]
  const form = [box('s', 881, 605), box('Stand', 880, 680), box('Mitgl.-Mr.', 878, 711), box('Eingetr.', 1086, 711),
    box('Ausgetr,', 879, 780), box('MWiedereingetr.', 879, 821), box('Wohnung', 882, 973)]
  const find = (...words: typeof form) => frameOcrEvidence(words, size).names
  const [field] = find(...line, ...form)
  expect(field?.position).toBe(1)
  expect(field!.text).toBeNull()
  expect(field!.atFilmEdge).toBe(true)
  expect(field!.bounds.x + field!.bounds.w).toBe(size.width)
  expect(field!.bounds.x).toBeLessThan(974)
  for (const missed of [...form, ...line])
    expect(find(...[...form, ...line].filter(w => w !== missed))).toEqual([])
  expect(find(...line, ...form, box('Beruf', 430, 620))).toEqual([])
})

test('tall cursive above a damaged heading keeps both names clear of the birth row', () => {
  const field = { x: 149, y: 594, w: 444, h: 121 }
  const pair = [box('Schrer', 233, 610), box('Jer', 461, 610)].map(w => ({ ...w, height: 48 }))
  const lower = [box('Nams:', 137, 647), box('CSS', 270, 647)]
  const read = (...words: typeof lower) => handwritingRow(words, field, size)
  const row = read(...pair, ...lower)
  expect(row.y).toBeLessThan(610)
  expect(row.y + row.h).toBeGreaterThan(658)
  expect(row.y + row.h).toBeLessThan(680)
  for (const missed of [...pair, ...lower])
    expect(read(...[...pair, ...lower].filter(w => w !== missed))).toEqual(read())
  expect(read(...pair, box('Namex', 137, 647), lower[1]!)).toEqual(read())
})

test('a residence card keeps Nr. with the grouped number for both close-ups', () => {
  const row = [
    box('Name:', 334, 680), box('Anna', 416, 680), box('Sommer', 510, 680),
    box('geb.', 342, 720), box('16,5.11', 409, 720), box('Ort:', 514, 720),
    box('Beruf:', 341, 760), box('Wohnort:', 340, 800), box('55331', 550, 920),
    box('Mitgl.seit', 340, 1000), box('1.4.33', 470, 1000), box('Nr.', 568, 1000),
    { ...box('1', 630, 1000), width: 4, conf: 73 },
    { ...box('699', 652, 1000), width: 34, conf: 98 },
    { ...box('705', 701, 1000), width: 34, conf: 98 },
  ]
  const read = (words: typeof row) => frameOcrEvidence(words, size, { readNumbers: true }).numbers
  expect(frameOcrEvidence(row, size).numbers).toEqual([])
  expect(read(row.toReversed())).toEqual([{
    position: 1, digits: '1699705', requiresCheck: true, includesNr: true, confidence: 73,
    bounds: { x: 568, y: 1000, w: 167, h: 25 },
  }])
  for (const word of row.filter(w => w.top === 1000 || w.text === 'Wohnort:'))
    expect(read(row.filter(w => w !== word))).toEqual([])
  for (const text of ['I', '0', '11', '1.', '1?'])
    expect(read(row.map(w => w.text === '1' ? { ...w, text } : w))).toEqual([])
  for (const change of [{ left: 680 }, { top: 1001 }, { conf: 80 }, { text: '70' }])
    expect(read(row.map(w => w.text === '705' ? { ...w, ...change } : w))).toEqual([])
  expect(read([...row, box('2', 749, 1000)])).toEqual([])
  expect(read(row.map(w => w.text === '1.4.33' ? { ...w, text: '31.2.33' } : w))).toEqual([])

  // A reduced scan can close the e in Name. Require the whole
  // membership line before accepting that heading on this form.
  const reduced = row.map(w => w.text === 'Name:' ? { ...w, text: 'Namo:', conf: 96 } : w)
  expect(frameOcrEvidence(reduced, size).names).toEqual(frameOcrEvidence(row, size).names)
  expect(read(reduced)).toEqual(read(row))
  expect(locateNameRegions(reduced, size, pattern)).toEqual([])
  expect(nameHeading.test('Namo:')).toBeFalse()
  for (const word of reduced.filter(w => w.top === 1000 || ['geb.', 'Beruf:', 'Wohnort:'].includes(w.text)))
    expect(frameOcrEvidence(reduced.filter(w => w !== word), size).names).toEqual([])
  for (const change of [{ text: 'Namo' }, { conf: 60 }])
    expect(frameOcrEvidence([{ ...reduced[0]!, ...change }, ...reduced.slice(1)], size).names).toEqual([])
})

test('locates the name above aligned birth, occupation and residence lines on a centered card', () => {
  const heading = box('‘Name:', 334, 680)
  const words = [
    heading, box('Appe', 416, 680), box('1,', 510, 680), box('Maria', 565, 680),
    box('göb.', 342, 720), box('Ort:', 514, 720),
    box('Beruf:', 341, 760), box('Wohnort:', 340, 800),
    box('55331', 550, 920), box('Mitgl.seit', 340, 1000), box('Nr.', 568, 1000),
  ]
  const read = (row: typeof words) => frameOcrEvidence(row, size)
  const { names, numbers } = read(words.toReversed())
  expect(names).toHaveLength(1)
  expect(names[0]).toMatchObject({ text: 'Appe 1, Maria', position: 1 })
  const { x, y, w, h } = names[0]!.bounds
  expect(x).toBeLessThan(416)
  expect(x + w).toBeGreaterThan(610)
  expect(y).toBeLessThan(680)
  expect(y + h).toBeGreaterThan(705)
  expect(y + h).toBeLessThanOrEqual(720)
  expect(numbers).toEqual([])
  for (const missing of ['‘Name:', 'göb.', 'Beruf:', 'Wohnort:', 'Mitgl.seit', 'Nr.'])
    expect(read(words.filter(w => w.text !== missing)).names).toEqual([])
  expect(read(words.map(w => w.text === 'Beruf:' ? { ...w, left: 600 } : w)).names).toEqual([])
  expect(read(words.map(w => w.text === 'Wohnort:' ? { ...w, top: 856 } : w)).names).toEqual([])
  expect(read(words.map(w => w.text === 'Nr.' ? { ...w, top: 920 } : w)).names).toEqual([])
})

test('a short portrait can place a cursive given name at the far end of the rule', () => {
  const head = { ...box('Name..Meyer', 270, 630), width: 140, height: 30 }
  const tail = { ...box('Jo', 640, 630), width: 34, height: 30 }
  const grid = [box('Ausgetr.', 267, 825), box('MWiedereingetr.', 265, 864)]
  const find = (...words: typeof grid) => locateNameRegions([head, ...words], size, nameHeading)[0]!
  const baseline = find(tail)
  const region = find(...grid, tail)
  const area = region.bounds!
  expect(area.x + area.w).toBeGreaterThan(684)
  expect(area.x + area.w).toBeLessThan(722)
  expect(area.y + area.h).toBeGreaterThan(686)
  expect(area.y + area.h).toBeLessThan(696)
  expect(region.fieldOcr).toEqual(baseline.fieldOcr)
  for (const missing of grid)
    expect(find(tail, ...grid.filter(w => w !== missing))).toEqual(baseline)
  for (const change of [{ top: 690 }, { left: 702 }, { text: 'Wohnung' }, { text: '23' }]) {
    const other = { ...tail, ...change }
    expect(find(...grid, other)).toEqual(find(other))
  }
  expect(find(...grid, tail, box('Wohnung:', 704, 630))).toEqual(find(tail, box('Wohnung:', 704, 630)))
  expect(find(grid[0]!, { ...grid[1]!, left: 283 }, tail)).toEqual(baseline)
})

test('overlapping cursive rows on a short portrait need a measured address column', () => {
  const row = (text: string, x: number, y: number, width: number) => ({ ...box(text, x, y), width, height: 54 })
  const head = [row('s', 275, 610, 16), row('Wlad', 343, 610, 95), row('7)', 565, 610, 80)]
  const grid = [row('12', 344, 660, 90), row('Berg', 576, 660, 86), box('Arb', 287, 710), box('Wohnung-', 289, 1018)]
  const find = (items: typeof grid) => frameOcrEvidence(items, size).names
  for (const anchors of [
    [box('MWiedereingeit', 281, 874), box('O.G', 296, 1162)],
    [box('Wohnung', 292, 1116), box('123456', 373, 756)],
  ]) {
    const words = [...head, ...grid, ...anchors]
    const names = find(words.toReversed())
    expect(names).toHaveLength(1)
    const field = names[0]!
    expect(field.position).toBe(1)
    expect(field.text).toBeNull()
    for (const area of [field.bounds, handwritingRow(words, field.bounds, size)]) {
      expect(area.x).toBeLessThan(343)
      expect(area.x + area.w).toBeGreaterThan(678)
      expect(area.y).toBeLessThan(610)
      expect(area.y + area.h).toBeGreaterThan(677)
      expect(area.y + area.h).toBeLessThan(690)
    }
    for (const missing of words)
      expect(find(words.filter(w => w !== missing))).toEqual([])
    for (const extra of [box('Geb', 774, 654), box('Name', 200, 190), row('Also', 470, 610, 65)])
      expect(find([...words, extra])).toEqual(find([extra]))
    expect(find(words.map(w => w.text === 'Berg' ? { ...w, top: 690 } : w))).toEqual([])
  }
})

test('a compact cancellation card needs both columns to recover a damaged heading', () => {
  const row = [box('Rame-', 220, 477), box('Meier', 293, 477), box('Else', 468, 477)]
  const grid = [box('Geſtrihen', 206, 742), box('wegen', 264, 742), box('Burüdgenommen', 203, 812),
    box('Monatsmeldg.', 586, 790), box('Wohnung-', 587, 833)]
  const find = (items: typeof row) => frameOcrEvidence(items, size).names
  const names = find([...grid, ...row].toReversed())
  expect(names).toHaveLength(1)
  const field = names[0]!
  expect(field.position).toBe(1)
  expect(field.text).toBeNull()
  expect(field.bounds.x).toBeLessThan(255)
  expect(field.bounds.x + field.bounds.w).toBeGreaterThan(540)
  expect(field.bounds.x + field.bounds.w).toBeLessThan(586)
  expect(field.bounds.y).toBeLessThan(465)
  expect(field.bounds.y + field.bounds.h).toBeGreaterThan(520)
  for (const missing of [...row, ...grid])
    expect(find([...row, ...grid].filter(w => w !== missing))).toEqual([])
  for (const change of [{ left: 657 }, { top: 887 }, { text: 'Anschrift' }])
    expect(find([...row, ...grid.slice(0, -1), { ...grid[4]!, ...change }])).toEqual([])
  expect(find([...row, ...grid, box('Name:', 200, 150)]).map(r => r.bounds.y)).toEqual([120])
})

test('a faint fused pair near the edge needs the address beside it and two more below', () => {
  const name = box('Name', 117, 641)
  const merged = { ...box('eRTER', 269, 641), width: 221, conf: 32 }
  const first = box('Wohnungs', 585, 641)
  const next = box('Wahnung:', 584, 767)
  const last = box('Wohnung:', 582, 894)
  const find = (...words: typeof name[]) => frameOcrEvidence([name, ...words], size).names[0]!
  const baseline = find(merged)
  const result = find(last, merged, next, first)
  expect(result.text).toBeNull()
  expect(result.bounds.x + result.bounds.w).toBeGreaterThan(530)
  expect(result.bounds.x + result.bounds.w).toBeLessThan(585)
  expect(result.bounds.y).toBeLessThan(603)
  for (const omit of [first, next, last])
    expect(find(merged, ...[first, next, last].filter(w => w !== omit))).toEqual(baseline)
  for (const change of [{ top: 940 }, { left: 690 }, { text: 'Ortsgruppe' }])
    expect(find(merged, first, next, { ...last, ...change })).toEqual(baseline)
  for (const change of [{ width: 161 }, { text: 'Klein', conf: 95 }]) {
    const single = { ...merged, ...change }
    expect(find(single, first, next, last)).toEqual(find(single))
  }
})

test('an aligned stamp with a trailing comma is only a request for close-ups', () => {
  const words = [
    box('Name:', 250, 370), box('Beispiel', 330, 370), box('Anna', 470, 370),
    box('Nr.', 250, 444), { ...box('7123456,', 313, 444), width: 96, conf: 87 }, box('un-', 445, 444),
    box('Auſrahme', 248, 471), box('beantragt', 305, 471), box('am', 360, 471), box('17,5140', 410, 471),
  ]
  const checks = (input: typeof words) => frameOcrEvidence(input, size, { readNumbers: true }).numbers
  expect(frameOcrEvidence(words, size).numbers).toEqual([])
  expect(checks(words)).toMatchObject([{ digits: '7123456', requiresCheck: true, punctuatedWord: '7123456,' }])
  const damaged = words.map(w => w.text === 'Nr.' ? { ...w, text: '%:' } : w)
  expect(checks(damaged.toReversed())).toEqual(checks(words))
  for (const change of [{ conf: 79 }, { text: '1111111,' }, { text: '0123456,' }, { text: '712345,' }])
    expect(checks(damaged.map(w => w.text === '7123456,' ? { ...w, ...change } : w))).toEqual([])
  for (const label of ['Geb.', 'Ort', '7', '?'])
    expect(checks(damaged.map(w => w.text === 'un-' ? { ...w, text: label } : w))).toEqual([])
  expect(checks(damaged.slice(0, -1))).toEqual([])
  expect(checks(words.slice(0, 6))).toEqual([])
  expect(checks([...words, box('7', 410, 444)])).toEqual([])
  expect(checks(words.map(w => w.text === '7123456,' ? { ...w, text: '7123,456' } : w))).toEqual([])
  expect(checks(words.map(w => w.text === 'Auſrahme' ? { ...w, text: 'Wohnung' } : w))).toEqual([])
})

test('a wide stamp between broken labels needs both neighboring form rows for close-ups', () => {
  const name = box('Name:', 365, 850)
  const birth = [box('Geb.', 360, 956), box('Datum:', 414, 956)]
  const stub = box('xr.', 360, 990)
  const stamp = { ...box('7654321', 492, 990), width: 192, conf: 93 }
  const admission = box('Au-', 735, 990)
  const request = [box('Aufnahne', 360, 1060), box('beantragt', 480, 1060), box('am:', 590, 1060)]
  const words = [name, ...birth, stub, stamp, admission, ...request]
  const paper = { width: 2000, height: 2800 }
  const read = (items: typeof words) => frameOcrEvidence(items, paper, { readNumbers: true }).numbers
  expect(read(words.toReversed())).toEqual([{
    position: 1, digits: stamp.text, confidence: stamp.conf, requiresCheck: true,
    bounds: { x: stamp.left, y: stamp.top, w: stamp.width, h: stamp.height },
  }])
  expect(frameOcrEvidence(words, paper).numbers).toEqual([])
  for (const omitted of words)
    expect(read(words.filter(w => w !== omitted))).toEqual([])
  for (const changed of [{ conf: 89 }, { text: '1111111' }, { text: '123456' }, { width: 270 }])
    expect(read(words.map(w => w === stamp ? { ...w, ...changed } : w))).toEqual([])
  expect(read([...words, box('3', 690, 990)])).toEqual([])
  expect(read([...words, box('?', 514, 992)])).toEqual([])
  expect(read(words.map(w => w === admission ? { ...w, text: 'Ort:' } : w))).toEqual([])
  expect(read(words.map(w => w === admission ? { ...w, text: '"Au-' } : w))).toEqual(read(words))
  expect(read(words.map(w => w === birth[0] ? { ...w, conf: 50 } : w))).toEqual([])
  expect(read(words.map(w => w === request[1] ? { ...w, text: 'ausgestellt' } : w))).toEqual([])
  expect(read(words.map(w => w === request[2] ? { ...w, left: 780 } : w))).toEqual([])
  expect(read(words.map(w => request.includes(w) ? { ...w, top: w.top + 150 } : w))).toEqual([])
  expect(read(words.map(w => birth.includes(w) ? { ...w, left: w.left + 800 } : w))).toEqual([])
})
