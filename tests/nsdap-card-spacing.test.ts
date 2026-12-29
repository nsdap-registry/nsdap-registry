import { expect, test } from 'bun:test'
import { hasPrintedHook, measureCommaSpacing, measureNameSpacing, measureStripBands, measureStripSpacing } from '../app/Lib/nsdap-card-spacing'

const entries = [9, 11].map(page => ({ page, surname: 'Bauer' }))
function profile(start: number, count = 5, pitch = 40) {
  const ink = new Uint32Array(660).fill(100)
  for (let i = 0; i < count; i++)
    ink.fill(1000, start + i * pitch - 8, start + i * pitch + 8)
  return ink
}
function read(text: string, ink: Uint32Array, whole: string | null = null, rawText = text, votes = entries) {
  const line = { text: rawText, rawText, confidence: 98 }
  return measureNameSpacing(text, line, whole, 10, votes, 2000, () => ink)
}

test('measure the spacing of a complete surname in either order', () => {
  const first = profile(110)
  first.fill(1200, 345, 425)
  const last = profile(290)
  last.fill(1200, 105, 185)
  expect(read('Bauer Anna', first)?.text).toBe('B a u e r Anna')
  expect(read('Bau e r Anna', first)?.text).toBe('B a u e r Anna')
  expect(read('Anna Bauer', last)?.text).toBe('Anna B a u e r')
  expect(read('Bauer Anna', last)).toBeUndefined()
  expect(read('Anna Bauer', first)).toBeUndefined()
  expect(read('B a u e r Anna', first)).toBeUndefined()
})

test('retain a literal J at both scales when restoring surname spacing', () => {
  const ink = profile(110)
  ink.fill(1000, 345, 425)
  const check = (whole = 'w.Bauer Jlse', rawText = '‚BauerJlse', text = 'Bauer Jlse', confidence = 90) =>
    measureNameSpacing('Bauer Ilse', { text, rawText, confidence }, whole, 10, entries, 2000, () => ink)?.text
  expect(check()).toBe('B a u e r Jlse')
  expect(check('Bauer Jlse', 'Bauer Jlse')).toBe('B a u e r Jlse')
  for (const whole of ['Bauer Ilse', 'Bauer Jlsa', 'Bauer Jlse Marie', 'von Bauer Jlse', 'F.Bauer Jlse', 'Brauer Jlse'])
    expect(check(whole)).not.toBe('B a u e r Jlse')
  expect(check(undefined, 'BauerIlse')).toBe('B a u e r Ilse')
  expect(check(undefined, 'Bauer Jlse,')).toBeUndefined()
  expect(check(undefined, undefined, 'Bauer Ilse')).toBe('B a u e r Ilse')
  expect(check(undefined, undefined, undefined, 80)).toBe('B a u e r Ilse')
  ink.fill(100, 142, 158)
  expect(check()).toBeUndefined()
})

test('reject a missing glyph, an extra glyph, ordinary type and a continuous rule', () => {
  expect(read('Bauer Anna', profile(110))).toBeUndefined()
  for (const ink of [profile(110, 4), profile(110, 6), profile(110, 5, 20), new Uint32Array(660).fill(500)]) {
    ink.fill(1200, 375, 455)
    expect(read('Bauer Anna', ink)).toBeUndefined()
  }
})

test('preserve punctuation, titles and competing longer spellings', () => {
  const ink = profile(110)
  ink.fill(1200, 345, 425)
  for (const text of ['Bauer, Anna', 'Bauer Dr. Anna', 'Bauer Anna Marie', 'Bauer A.', 'Bauer-Anna'])
    expect(read(text, ink)).toBeUndefined()
  expect(read('Bauer Anna', ink, 'Bauer, Anna')).toBeUndefined()
  expect(read('Bauer Anna', ink, null, 'Bauer Anna,')).toBeUndefined()
  expect(read('Bauer Anna', ink, null, 'Bauern Anna')).toBeUndefined()
})

test('keep a printed surname and comma when the page and tight row agree', () => {
  const ink = profile(110)
  ink.fill(620, 305, 315)
  ink.fill(1200, 350, 430)
  const line = (text: string, rawText = text, confidence = 96) => ({ text, rawText, confidence })
  const check = (whole = 'Bauer, artha', wide = line('Bauer, artho', 'Bauer, artho |'), tight = line(whole), suggestion = 'Baur artho') =>
    measureCommaSpacing(suggestion, wide, whole, { text: whole, line: tight }, 2000, () => ink)?.text
  expect(check()).toBe('B a u e r , artha')
  expect(check('Bauer, Anna', line('Bauer, Anna'), undefined, 'Bauer Anna')).toBe('B a u e r , Anna')
  expect(check('Bauer, Martha', line('Bauer, Martho'), undefined, 'Bauer Martho')).toBeUndefined()
  for (const wide of [line('Bauer artho'), line('Baur, artho'), line('Bauer, arth'), line('Bauer, artha', 'Bauer, artha Jr.'), line('Bauer, artha', undefined, 89)])
    expect(check(undefined, wide)).toBeUndefined()
  for (const tight of [line('Bauer, artho'), line('Bauer, artha', 'Bauer artha'), line('Bauer, artha', undefined, 89)])
    expect(check(undefined, undefined, tight)).toBeUndefined()
  for (const suggestion of ['Bauer Dr. artha', 'Bauer Martha', 'Bauer artha Marie'])
    expect(check(undefined, undefined, undefined, suggestion)).toBeUndefined()
  ink.fill(100, 305, 315)
  expect(check()).toBeUndefined()
})

test('require different supporting pages or literal agreement with the page', () => {
  const ink = profile(110)
  ink.fill(1200, 345, 425)
  const repeated = [9, 9, 10].map(page => ({ page, surname: 'Bauer' }))
  expect(read('Bauer Anna', ink, null, 'Bauer Anna', repeated)).toBeUndefined()
  expect(read('Bauer Anna', ink, 'Bauer Anna', 'Bauer Anna', [])?.text).toBe('B a u e r Anna')
  expect(read('Bauer Anna', ink, 'Bauer Anna', 'Bauea Anna', [])).toBeUndefined()
})

test('dark paper needs distinct ink peaks before assigning spaces', () => {
  const ink = profile(110, 7)
  ink.fill(1200, 430, 510)
  const gray = ink.map(x => x + 4000)
  const line = { text: 'Schmidt Anna', rawText: 'Schmidt Anna', confidence: 97 }
  const check = (strong: Uint32Array) => measureNameSpacing(line.text, line, line.text, 10, [], 2000,
    cutoff => cutoff === 155 ? strong : gray)
  expect(check(ink)?.text).toBe('S c h m i d t Anna')
  expect(check(ink)?.cutoff).toBe(155)
  expect(check(ink.map(x => x + 1500))).toBeUndefined()
  expect(check(ink.fill(100, 220, 240))).toBeUndefined()
})

test('a single confused digit still needs a literal close-up and the entire pair', () => {
  const ink = profile(110, 7)
  ink.fill(1200, 430, 510)
  const text = 'Schmidt Anna'
  expect(read(text, ink, 'S c h m 1 dt._Anna', text, [])?.text).toBe('S c h m i d t Anna')
  for (const whole of ['Schm1dt Else', 'Schm1d7 Anna', 'Schm1dt, Anna', 'Schm1dt', 'Schm1d Anna', 'Schmied Anna'])
    expect(read(text, ink, whole, text, [])).toBeUndefined()
  expect(read(text, ink, 'Schm1dt Anna', 'Schmitt Anna', [])).toBeUndefined()
})

test('a printed J needs a left hook, a top bar and no lower right serif', () => {
  const top = new Uint32Array(42)
  const bottom = new Uint32Array(42)
  top.fill(180, 16, 25)
  top.fill(420, 18, 21)
  bottom.fill(580, 18, 21)
  bottom.fill(300, 9, 14)
  expect(hasPrintedHook(20, top, bottom)).toBe(true)
  expect(hasPrintedHook(20, top, bottom.slice().fill(300, 22, 26))).toBe(false)
  expect(hasPrintedHook(20, top.slice().fill(0, 21), bottom)).toBe(false)
  expect(hasPrintedHook(20, top, bottom.slice().fill(0, 9, 14))).toBe(false)
  expect(hasPrintedHook(20, top.slice().fill(300, 9, 14), bottom)).toBe(false)
  expect(hasPrintedHook(20, top, new Uint32Array(42))).toBe(false)
  expect(hasPrintedHook(20, top.slice(0, 20), bottom.slice(0, 20))).toBe(false)
})

test('a verified split can recover one faint interior letter next to a dense heading', () => {
  const votes = [7, 8, 9, 11, 12, 14].map(page => ({ page, surname: 'Schneider' }))
  const line = { text: 'SchneiEr Frant', rawText: 'SchneiEr Frant', confidence: 96 }
  const ink = profile(92, 9)
  ink.fill(1400, 0, 60)
  ink.fill(280, 244, 260)
  ink.fill(1100, 490, 580)
  const check = (profile: Uint32Array, selected = true) =>
    measureNameSpacing('Schneider Franz', line, 'Schneicer Frant', 10, votes, 2000, () => profile, selected)
  expect(check(ink)?.text).toBe('S c h n e i d e r Franz')
  expect(check(ink, false)).toBeUndefined()
  expect(check(ink.slice().fill(100, 244, 260))).toBeUndefined()
  expect(check(ink.slice().fill(280, 324, 340))).toBeUndefined()
  expect(check(ink.slice().fill(100, 0, 43))).toBeUndefined()
  expect(check(ink.slice().fill(900, 444, 460))).toBeUndefined()
})

test('recover visible letter spacing when page OCR skips the leading letters', () => {
  const ink = profile(110, 6)
  ink.fill(1200, 390, 490)
  const check = (page: string, row = 'Albert Hrans') => read('Albert Franz', ink, page, row, [])
  expect(check('bert Frans')?.text).toBe('A l b e r t Franz')
  expect(check('lbert Franz', 'Albert Franz')?.text).toBe('A l b e r t Franz')
  expect(check('bert Franken')).toBeUndefined()
  expect(check('bert Franz', 'Aldert Franz')).toBeUndefined()
  expect(check('bert Franz', 'Albert Horst')).toBeUndefined()
  expect(check('dert Franz')).toBeUndefined()
  expect(check('ert Franz')).toBeUndefined()
  expect(check('bert Franz,')).toBeUndefined()
  expect(check('bert Franz', 'Albert Franz Karl')).toBeUndefined()
  ink.fill(100, 140, 160)
  expect(check('bert Frans')).toBeUndefined()
})

test('check the ink before accepting a compact surname from a stored strip', () => {
  const ink = profile(110)
  ink.fill(1200, 345, 425)
  expect(measureStripSpacing('Bauer Anna', ink)?.text).toBe('B a u e r Anna')
  for (const other of [profile(110, 4), profile(110, 6), profile(110, 5, 20), new Uint32Array(660).fill(500)]) {
    other.fill(1200, 345, 425)
    expect(measureStripSpacing('Bauer Anna', other)).toBeUndefined()
  }
  expect(measureStripSpacing('Bauer Anna', profile(110))).toBeUndefined()
  for (const text of ['Bauer', 'Bauer, Anna', 'Bauer Dr. Anna', 'B a u e r Anna', 'Bauer-Anna'])
    expect(measureStripSpacing(text, ink)).toBeUndefined()
})

test('a faint capital needs a regular surname run and a separate word at half pitch', () => {
  const ink = profile(110, 6).fill(220, 102, 118).fill(900, 390, 490)
  const check = (pixels: Uint32Array) => measureStripSpacing('Albert Erika', pixels, 'A')
  expect(check(ink)?.text).toBe('A l b e r t Erika')
  expect(check(ink.slice().fill(100, 102, 118))).toBeUndefined()
  expect(check(ink.slice().fill(220, 182, 198))).toBeUndefined()
  expect(check(ink.slice().fill(100, 390, 430))).toBeUndefined()
  expect(check(ink.slice().fill(900, 342, 358))).toBeUndefined()
  expect(check(ink.slice().fill(400, 124, 136))).toBeUndefined()
  expect(measureStripSpacing('Alber Erika', ink, 'A')).toBeUndefined()
  expect(read('Albert Erika', ink, 'Albert Erika')).toBeUndefined()
})

test('require a complete ordinary word beside a three-letter spaced surname', () => {
  const ink = profile(110, 3)
  const full = ink.slice().fill(1200, 345, 465)
  expect(measureStripSpacing('Abe Günter', full, 'A')?.text).toBe('A b e Günter')
  expect(read('Abe Günter', full, 'Abe Günter')?.text).toBe('A b e Günter')
  const two = ink.slice().fill(1200, 345, 425).fill(1200, 445, 525)
  expect(measureStripSpacing('Abe Hans Karl', two, 'A')?.text).toBe('A b e Hans Karl')
  expect(measureStripSpacing('Abe Hans Karl', two.fill(1200, 425, 445), 'A')).toBeUndefined()
  const votes = [9, 11].map(page => ({ page, surname: 'Abe' }))
  expect(read('Abe Günter', full, null, 'Abe Günter', votes)).toBeUndefined()
  expect(read('Abe Günter', full, 'Abe Hans')).toBeUndefined()
  expect(read('Abe Günter', full, 'Abe Günter', 'Abe Hans')).toBeUndefined()
  const last = profile(380, 3).fill(1200, 105, 225)
  expect(measureStripSpacing('Günter Abe', last, 'A')?.text).toBe('Günter A b e')
  // Loops with connecting strokes, a longer run, and fragments on
  // the other side of the name field can all produce three peaks.
  for (const other of [
    full.slice().fill(360, 118, 142).fill(360, 158, 182),
    profile(110, 4).fill(1200, 345, 465),
    ink.slice().fill(1200, 345, 390).fill(1200, 440, 475),
    ink,
  ])
    expect(measureStripSpacing('Abe Günter', other, 'A')).toBeUndefined()
})

test('use the roll initial to check a surname typed after a given name', () => {
  const ink = profile(300)
  ink.fill(1200, 105, 185)
  expect(measureStripSpacing('Anna Bauer', ink, 'B')?.text).toBe('Anna B a u e r')
  expect(measureStripSpacing('Anna Bauer', ink, 'A')).toBeUndefined()
  expect(measureStripSpacing('Anna Bauer', ink)).toBeUndefined()
  expect(measureStripSpacing('Anna Öster', ink, 'O')?.text).toBe('Anna Ö s t e r')
  expect(measureStripSpacing('Anna Bauer', ink, 'G')).toBeUndefined()
  expect(measureStripSpacing('Anna Bauer', profile(300), 'B')).toBeUndefined()
  // A surname buried in the first word can also look like a short run.
  const first = profile(110, 4)
  first.fill(1200, 300, 420)
  expect(measureStripSpacing('Anna Bauer', first, 'B')).toBeUndefined()
  expect(measureStripSpacing('Anna Bauer', first, 'A')?.text).toBe('A n n a Bauer')
})

test('recover a displaced line only with stable spacing inside the name area', () => {
  const width = 660
  const height = 320
  const pixels = new Uint32Array(width * height)
  function draw(top: number, rows: number, count = 5) {
    pixels.fill(0)
    const line = profile(110, count)
    line.fill(1200, 375, 455)
    for (let y = top; y < top + rows; y++)
      pixels.set(line.map(value => value / 10), y * width)
  }
  function readBand(text: string) {
    return measureStripBands(text, { width, height }, pixels, width)
  }
  draw(192, 22)
  expect(readBand('Bauer Anna')?.text).toBe('B a u e r Anna')
  expect(readBand('Bauer, Anna')).toBeUndefined()
  draw(192, 1)
  expect(readBand('Bauer Anna')).toBeUndefined()
  draw(266, 32)
  expect(readBand('Bauer Anna')).toBeUndefined()
  draw(145, 24, 6)
  expect(readBand('Bauer Anna')).toBeUndefined()
  expect(readBand('Bauers Anna')?.text).toBe('B a u e r s Anna')
})

test('recognize ordinary type starting one full pitch after the spaced word', () => {
  const ink = profile(110, 6)
  for (const center of [350, 370, 390, 410])
    ink.fill(900, center - 8, center + 8)
  expect(measureStripSpacing('Bauers Anna', ink)?.text).toBe('B a u e r s Anna')
  expect(measureStripSpacing('Bauer Anna', ink)).toBeUndefined()
  ink.fill(100, 362, 378)
  expect(measureStripSpacing('Bauers Anna', ink)).toBeUndefined()
})

test('do not turn connected handwriting into spaced type from a slice of the pen strokes', () => {
  const width = 660
  const height = 320
  const pixels = new Uint32Array(width * height)
  const line = profile(110, 6).map(v => v / 10)
  line.fill(120, 400, 480)
  for (let y = 126; y < 142; y++)
    pixels.set(line, y * width)
  // The loops line up like type near the top. Their connecting strokes
  // fill the apparent gaps immediately below that narrow band.
  for (let y = 142; y < 157; y++) {
    for (let x = 130; x < 310; x += 40)
      pixels.fill(160, y * width + x - 8, y * width + x + 8)
  }
  expect(measureStripBands('Bauers Anna', { width, height }, pixels, width)).toBeUndefined()
})

test('measure the name column independently of an address on wide strips', () => {
  const width = 960
  const height = 200
  const bands = width / 4
  const pixels = new Uint32Array(height * bands)
  function draw(left: number, right: number, top: number, bottom: number) {
    for (let y = top; y < bottom; y++)
      pixels.fill(380, y * bands + left / 4, y * bands + right / 4)
  }
  function read() {
    return measureStripBands('Bauer Anna', { width, height }, pixels, bands)
  }
  for (let x = 104; x < 300; x += 40)
    draw(x, x + 16, 95, 125)
  draw(760, 864, 95, 125)
  draw(660, 664, 45, 180)
  expect(read()).toBeUndefined()
  draw(360, 448, 95, 125)
  expect(read()?.text).toBe('B a u e r Anna')
  // A single upright stroke or a broad smear is not a column boundary.
  pixels.fill(0)
  for (let x = 104; x < 280; x += 36)
    draw(x, x + 16, 95, 125)
  draw(360, 448, 95, 125)
  draw(660, 664, 95, 125)
  expect(read()).toBeUndefined()
  draw(632, 700, 45, 180)
  expect(read()).toBeUndefined()
})

test('a name offset from the left stays in range when its last letters overlap the divider', () => {
  const width = 848
  const height = 136
  const pixels = new Uint32Array(width * height)
  const ink = new Uint32Array(width)
  ink.set(profile(204, 8))
  ink.fill(900, 532, 672)
  for (let y = 0; y < height; y++)
    pixels.fill(130, y * width + 660, y * width + 664)
  expect(measureStripBands('Albrecht Heinrich', { width, height }, pixels, width, 'A', ink)?.text).toBe('A l b r e c h t Heinrich')
})

test('retain an explicit comma in its own typewriter cell after a spaced surname', () => {
  const ink = profile(110, 5)
  ink.fill(1200, 350, 430)
  expect(measureStripSpacing('Bauer, Anna', ink)).toBeUndefined()
  expect(measureStripSpacing('Bauer, Anna', ink.slice().fill(620, 285, 295))).toBeUndefined()
  ink.fill(620, 305, 315)
  expect(measureStripSpacing('Bauer, Anna', ink)?.text).toBe('B a u e r , Anna')
  expect(measureStripSpacing('Bauer,Anna', ink)).toBeUndefined()
  expect(measureStripSpacing('Bauer, Anna', ink, 'A')).toBeUndefined()
  expect(measureStripSpacing('Bauer, Anna', ink.slice().fill(100, 350, 430))).toBeUndefined()
  ink.fill(1000, 302, 318)
  expect(measureStripSpacing('Bauer, Anna', ink)).toBeUndefined()
})

test('check spacing across both given names and preserve their order', () => {
  const ink = profile(110)
  ink.fill(1000, 345, 425)
  ink.fill(1000, 445, 525)
  expect(measureStripSpacing('Bauer Hans Karl', ink, 'B')?.text).toBe('B a u e r Hans Karl')
  expect(measureStripSpacing('Bauer Hans Karl', ink, 'H')).toBeUndefined()
  expect(measureStripSpacing('Bauer Hans K.', ink, 'B')).toBeUndefined()
  expect(measureStripSpacing('Bauer Hans Karl Max', ink, 'B')).toBeUndefined()
  const last = profile(365)
  last.fill(1000, 80, 160)
  last.fill(1000, 180, 260)
  expect(measureStripSpacing('Hans Karl Bauer', last, 'B')?.text).toBe('Hans Karl B a u e r')
  expect(measureStripSpacing('Hans, Karl Bauer', last, 'B')).toBeUndefined()
  expect(measureStripSpacing('Hans Karl Bauer', last, 'H')).toBeUndefined()
})
