import { expect, test } from 'bun:test'
import { finalNameComma, printedCross } from '../app/Lib/nsdap-card-marks'

const field = { x: 400, y: 280, w: 660, h: 132 }
const size = { width: 2300, height: 3000 }
const words = [
  { left: 535, top: 320, width: 100, height: 62, conf: 96, text: 'Bauer' },
  { left: 720, top: 320, width: 100, height: 62, conf: 84, text: 'Ottoe' },
]
const line = { text: 'Bauer Otto', confidence: 90 }

function read(kind: string, page = 'Bauer Ottoe', focused = line, suggestion = 'Bauer Otto', boxes = words) {
  return printedCross(boxes, field, size, page, focused, suggestion, ({ width, height }) => {
    const ink = new Uint32Array(width * height)
    const fill = (x: number, y: number, w: number, h: number) => {
      for (let row = y; row < y + h; row++)
        ink.fill(65, row * width + x, row * width + x + w)
    }
    if (kind !== 'dash')
      fill(6, 12, 4, 15)
    if (kind !== 'stem')
      fill(3, kind === 'tee' ? 12 : 18, 12, 3)
    if (kind === 'letter')
      fill(9, 24, 6, 3)
    if (kind === 'touching')
      fill(0, 18, 4, 2)
    if (kind === 'colon')
      ink.fill(0, 17 * width, 22 * width)
    for (let x = 0; x < width - 2; x += 6)
      fill(x, 34, 3, 2)
    return ink
  })
}

test('require an isolated cross matching the typewriter pitch above the dotted rule', () => {
  const seen = read('cross')
  expect(seen?.text).toBe('Bauer Otto+')
  expect(seen?.bounds).toEqual({ x: 808, y: 332, w: 12, h: 15 })
  expect(read('cross', 'Bauer Ottoe', { ...line, text: 'Bauer Ottoe' })?.text).toBe('Bauer Otto+')
  for (const mark of ['dash', 'tee', 'stem', 'letter', 'touching', 'colon'])
    expect(read(mark)).toBeUndefined()
})

test('verify a literal plus when the tilted line ends in an extra e', () => {
  const family = { ...words[0]!, top: 340 }
  const word = { ...words[1]!, top: 320, text: 'Otto+', conf: 95 }
  const scan = (kind = 'cross', box = word, text = 'Bauer Ottoe', confidence = 94) =>
    read(kind, 'Bauer Otto+', { text, confidence }, 'Bauer Otto', [family, box])
  expect(scan()?.text).toBe('Bauer Otto+')
  expect(scan('letter')).toBeUndefined()
  expect(scan('stem')).toBeUndefined()
  expect(scan('cross', { ...word, top: 295 })).toBeUndefined()
  expect(scan('cross', { ...word, conf: 65 })).toBeUndefined()
  expect(scan('cross', word, 'Bauer Otter')).toBeUndefined()
  expect(scan('cross', word, 'Bauer Ottoe', 75)).toBeUndefined()
})

test('follow the lower part of a cross in a separate word box above the rule', () => {
  const boxes = [
    { left: 341, top: 1088, width: 170, height: 66, conf: 92, text: 'Arzberger' },
    { left: 746, top: 1068, width: 130, height: 63, conf: 93, text: 'Helmut+' },
  ]
  const check = (items = boxes) => printedCross(items, { x: 251, y: 1035, w: 669, h: 120 },
    { width: 1979, height: 2784 }, 'Arzberger Helmut+', { text: 'Arzberger Helmute', confidence: 94 },
    'Arzberger Helmut', ({ x, y, width, height }) => {
      const ink = new Uint32Array(width * height)
      for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) {
          const dx = x + col - 870
          const dy = y + row - 1106
          if ((Math.abs(dx) <= 1 && Math.abs(dy) <= 8) || (Math.abs(dx) <= 7 && Math.abs(dy) <= 1))
            ink[row * width + col] = 80
        }
      }
      return ink
    })
  expect(check()).toEqual({ text: 'Arzberger Helmut+', bounds: { x: 863, y: 1098, w: 15, h: 17 } })
  expect(check([...boxes, { ...boxes[1]!, left: 884, width: 20, text: 'H.' }])).toBeUndefined()
  expect(check([boxes[0]!, { ...boxes[1]!, height: 38 }])).toBeUndefined()
})

test('skip a different family, conflicting given names, extra words and uneven type', () => {
  expect(read('cross', 'Baier Ottoe')).toBeUndefined()
  expect(read('cross', 'Bauer Ottoe', { ...line, text: 'Bauer Olaf' })).toBeUndefined()
  expect(read('cross', 'Bauer Ottoe', line, 'Bauer Otis')).toBeUndefined()
  expect(read('cross', 'Bauer Ottoe', line, 'Bauer Otto Emil')).toBeUndefined()
  expect(read('cross', 'Bauer Ottoe', line, 'Bauer Otto', [words[0]!, { ...words[1]!, top: 315 }])).toBeUndefined()
  expect(read('cross', 'Bauer Ottoe', line, 'Bauer Otto', [words[0]!, { ...words[1]!, width: 80 }])).toBeUndefined()
})

test('keep an agreed surname comma when the roll combines two literal spellings', () => {
  const field = { x: 160, y: 1000, w: 570, h: 120 }
  const boxes = [
    { text: 'Schneider,', left: 255, top: 1050, width: 184, height: 60, conf: 84 },
    { text: 'Gorhard', left: 479, top: 1050, width: 126, height: 60, conf: 87 },
  ]
  const row = { text: 'Schneidex, Gerhard', rawText: 'Schneidex, Gerhard ', confidence: 91 }
  const read = (items = boxes, close = row, suggestion = 'Schneider Gerhard') =>
    finalNameComma(items, field, items.map(w => w.text).join(' '), close, suggestion)
  expect(read()).toBe('Schneider, Gerhard')
  const title = { ...boxes[0]!, text: 'Dr.', left: 174, width: 60 }
  expect(finalNameComma([title, ...boxes], field, 'Schneider, Gorhard', row, 'Schneider Gerhard')).toBeUndefined()
  expect(read(boxes, row, 'Schneider Gerhart')).toBeUndefined()
  expect(read(boxes, row, 'Schneiter Gerhard')).toBeUndefined()
  expect(read(boxes, row, 'Schneider, Gerhard')).toBeUndefined()
  for (const text of ['Schneidex Gerhard', 'Schneidex. Gerhard', 'Schneidex, Gerhard II', 'Schreiber, Gerhard'])
    expect(read(boxes, { ...row, text, rawText: text })).toBeUndefined()
  expect(read(boxes, { ...row, rawText: 'Schneidex Gerhard' })).toBeUndefined()
  expect(read(boxes, { ...row, confidence: 78 })).toBeUndefined()
  for (const change of [{ text: 'Schneider' }, { text: 'Schneider.' }, { left: 120 }, { top: 1051 }, { conf: 77 }])
    expect(read([{ ...boxes[0]!, ...change }, boxes[1]!])).toBeUndefined()
})

test('retain a trailing comma when the page and raw close-up both show it', () => {
  const focused = { ...line, rawText: 'Bauer Otto,', confidence: 97 }
  const given = { ...words[1]!, text: 'Otto,', conf: 95 }
  const check = (page: string, row = focused, proposed = line.text, boxes = [given]) =>
    finalNameComma(boxes, field, page, row, proposed)
  expect(check('Otto,')).toBe('Bauer Otto,')
  expect(check('Bauer Otto,')).toBe('Bauer Otto,')
  expect(check('Otto')).toBeUndefined()
  expect(check('Otto,', { ...focused, rawText: 'Bauer Otto' })).toBeUndefined()
  expect(check('Otto,', focused, 'Bauer Odo')).toBeUndefined()
  expect(check('Otto,', focused, line.text, [{ ...given, top: 450 }])).toBeUndefined()
  expect(check('Otto,', focused, line.text, [{ ...given, conf: 40 }])).toBeUndefined()
  expect(check('Meier Otto,')).toBeUndefined()
  expect(check('Bauer, Otto,')).toBeUndefined()
})

test('use a descending tail to distinguish commas from guide dots in noisy fields', () => {
  const boxes = [
    { left: 500, top: 310, width: 140, height: 44, text: 'Arntzen', conf: 99 },
    { left: 710, top: 310, width: 140, height: 44, text: 'Arnold.,.', conf: 97 },
  ]
  const check = (shape = 'hook', text = 'ıme: ‚Arntzen ‚Arnold, ', items = boxes, page = 'Name® Arntzen Arnold.,.') =>
    finalNameComma(items, field, page, { text: 'Arntzen Arnold', rawText: text, confidence: 94 },
      'Arntzen Arnold', ({ width, height }) => {
        const ink = new Uint32Array(width * height)
        const fill = (y: number, x: number, w: number) => ink.fill(60, y * width + x, y * width + x + w)
        for (let y = 30; y < 35; y++) fill(y, 6, 5)
        if (shape !== 'dot') {
          for (let y = 35; y < 38; y++) fill(y, 9, 2)
          for (let y = 38; y < 40; y++) fill(y, shape === 'hook' ? 7 : 9, 2)
        }
        return ink
      })
  expect(check()).toBe('Arntzen Arnold,')
  expect(check('dot')).toBeUndefined()
  expect(check('straight')).toBeUndefined()
  expect(check('hook', 'Meier Arnold,')).toBeUndefined()
  expect(check('hook', 'Arntzen Arnold,', boxes, 'Meier Arntzen Arnold.,.')).toBeUndefined()
  expect(check('hook', 'Arntzen Arnold')).toBeUndefined()
  expect(check('hook', 'Arntzen Arnold,', [{ ...boxes[0]!, top: 360 }, boxes[1]!])).toBeUndefined()
})

test('distinguish a printed cross after the surname from the dotted rule', () => {
  const check = (symbol = '«', kind = 'cross', proposed = 'Bauer Otto', family = 'Bauer', given = 'Otto') => {
    const boxes = [
      { ...words[0]!, text: family + symbol, width: 120 },
      { ...words[1]!, text: given + '-', width: 80 },
    ]
    return printedCross(boxes, field, size, boxes.map(word => word.text).join(' '),
      { text: family + symbol + ' ' + given, confidence: 88 }, proposed, ({ width, height }) => {
        const ink = new Uint32Array(width * height)
        const fill = (x: number, y: number, w: number, h: number) => {
          for (let row = y; row < y + h; row++)
            ink.fill(75, row * width + x, row * width + x + w)
        }
        if (kind !== 'dash')
          fill(10, 27, 4, 16)
        if (kind !== 'stem')
          fill(6, kind === 'tee' ? 27 : 34, 12, 3)
        if (kind === 'joined')
          fill(16, 31, 2, 3)
        for (const x of [2, 10, 18])
          fill(x, 29, 3, 2)
        return ink
      })
  }
  expect(check()?.text).toBe('Bauer+ Otto')
  expect(check('«', 'joined')?.text).toBe('Bauer+ Otto')
  expect(check('+')?.text).toBe('Bauer+ Otto')
  for (const kind of ['dash', 'tee', 'stem'])
    expect(check('«', kind)).toBeUndefined()
  expect(check('s')).toBeUndefined()
  expect(check('«', 'cross', 'Bayer Otto')).toBeUndefined()
  expect(check('«', 'cross', 'Bauer Odo')).toBeUndefined()
})
