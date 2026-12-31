import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { OcrModel, segmentBytes, segmentFile } from 'zig-ocr'
import {
  availableLanguages,
  clearResidentOcrModels,
  decide,
  extractBatchWithOcrBytes,
  findRenderer,
  frakturLanguage,
  ocrLanguages,
  ocrModelDir,
  parseTesseractTsv,
  parseTesseractWords,
  recognizeBatchPageWordsBytes,
  recognizePageWordsBytes,
  renderConsecutivePages,
  renderFieldBytes,
  renderOcrFrame,
  renderPageBytes,
  resolveLanguageModelPath,
  REVIEW_THRESHOLD,
} from '../app/Lib/nsdap-ocr'
import { splitPagePngs } from '../app/Lib/nsdap-page-pngs'
import { FrameRenders } from '../app/Lib/nsdap-frame-renders'
import { alignedPrintPair, checkNameEnding, checkTrailingLetters, compareHandwritingRows, compareNumberReadings, confirmedGroupedNumber, confirmedLabelPair, confirmedPrintWords, confirmsProjectedPair, confirmsTypedStrokes, confirmsTypedSurname, confirmsUnfilteredGiven, contextOnlyAgreement, corroboratedGivenCheck, damagedPrintPair, handwritingSurnameCheck, hasLiteralFrameName, hasSplitFrameSurname, headingSuggestion, numberCheckBounds, preferTypedRow, printedPageInitial, projectedPairCheck, raisedPrintPair, readFrameNames, readFrameNumbers, readOriginalFrame, splitFinalLetterCheck, stampedNamePair, supportedFrameName, supportedFrameTitle, supportedGivenEnding, supportedHandwritingName, supportedRollName, typedGivenCheck, typedLiteralCheck, typedPairCheck, typedStrokeCheck, typedSurnameCheck, typedUmlautCheck, unfilteredGivenCheck } from '../app/Lib/nsdap-card-frame'
import { buildFamilyLexicon, readBatchWithRollContext } from '../app/Lib/nsdap-htr'
import { evaluateTranscriptions } from '../app/Lib/nsdap-htr-eval'
import {
  preprocessCropBytes,
  preprocessCropImage,
  readPngDimensions,
  readPngDimensionsFromBytes,
} from '../app/Lib/nsdap-htr-preprocess'

describe('zig-ocr integration in nsdap-ocr', () => {
  const modelPath = join(ocrModelDir(), 'deu.safetensors')
  const cropsDir = join(import.meta.dir, '..', 'public', 'htr', 'crops')
  const withGermanModel = test.skipIf(!existsSync(modelPath))

  test('discovers German and Fraktur models from NSDAP_OCR_MODEL_DIR without Tesseract', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsdap-ocr-models-'))
    writeFileSync(join(dir, 'deu.traineddata'), 'placeholder-deu')
    writeFileSync(join(dir, 'deu_latf.safetensors'), 'placeholder-latf')

    const prevDir = process.env.NSDAP_OCR_MODEL_DIR
    const prevTess = process.env.TESSDATA_PREFIX
    try {
      process.env.NSDAP_OCR_MODEL_DIR = dir
      delete process.env.TESSDATA_PREFIX

      const langs = await availableLanguages()
      expect(langs).toEqual(['deu', 'deu_latf'])
      expect(frakturLanguage(langs)).toBe('deu_latf')
      expect(ocrLanguages(langs)).toBe('deu+deu_latf')
      expect(resolveLanguageModelPath('deu')).toBe(join(dir, 'deu.traineddata'))
      expect(resolveLanguageModelPath('deu_latf')).toBe(join(dir, 'deu_latf.safetensors'))
    }
    finally {
      if (prevDir === undefined) delete process.env.NSDAP_OCR_MODEL_DIR
      else process.env.NSDAP_OCR_MODEL_DIR = prevDir
      if (prevTess === undefined) delete process.env.TESSDATA_PREFIX
      else process.env.TESSDATA_PREFIX = prevTess
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('decides review status cleanly across zig-ocr and pdftext drivers', () => {
    expect(decide([null, null])).toEqual({ result: null, status: 'ok' })

    const low = decide([{ driver: 'zig-ocr', text: 'Zimmer Heinrich', confidence: REVIEW_THRESHOLD - 1, script: 'deu' }])
    expect(low.status).toBe('needs_review')
    expect(low.result?.driver).toBe('zig-ocr')

    const high = decide([
      { driver: 'zig-ocr', text: 'Zimmer Heinrich', confidence: 92, script: 'deu+deu_latf' },
      { driver: 'pdftext', text: 'Zimmer Heinrich', confidence: 100, script: null },
    ])
    expect(high.status).toBe('ok')
    expect(high.result?.driver).toBe('pdftext')
  })

  test('parses 12-column TSV word rows cleanly', () => {
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      '5\t1\t1\t1\t1\t1\t90\t10\t200\t40\t98\tName:',
      '5\t1\t1\t1\t1\t2\t310\t10\t240\t40\t94\tZimmer',
    ].join('\n')
    const words = parseTesseractWords(tsv)
    expect(words).toHaveLength(2)
    expect(words[0]).toEqual({ text: 'Name:', conf: 98, left: 90, top: 10, width: 200, height: 40 })
    expect(parseTesseractTsv(tsv)).toEqual({ text: 'Name: Zimmer', confidence: 96 })
  })

  test('preserves Dr, honorifics and strips Woh/punctuation debris in cleanHtrNameReading', async () => {
    const { cleanHtrNameReading } = await import('../app/Lib/nsdap-htr')
    expect(cleanHtrNameReading('Dr, Helmut Zimmer')).toBe('Dr, Helmut Zimmer')
    expect(cleanHtrNameReading('=& Zimmer Henriette ‘—')).toBe('Zimmer Henriette')
    expect(cleanHtrNameReading('Zimmer Erhard 2—— Woh')).toBe('Zimmer Erhard')
    expect(cleanHtrNameReading('Adler Adler Vera')).toBe('Adler Vera')
    expect(cleanHtrNameReading('Abbing Vorame: Elisabeth')).toBe('Abbing Elisabeth')
  })

  test('preprocesses a real NSDAP archival crop in-process via zig-ocr FFI', async () => {
    const sample = join(cropsDir, '1-p1028-name.png')
    const outDir = mkdtempSync(join(tmpdir(), 'nsdap-ocr-strip-'))
    const dst = join(outDir, 'clean.png')
    try {
      const res = await preprocessCropImage(sample, dst, { targetHeight: 120 })
      expect(res.ok).toBe(true)
      expect(res.quality ?? 0).toBeGreaterThanOrEqual(80)
      const dims = await readPngDimensions(dst)
      expect(dims).not.toBeNull()
      expect(dims!.height).toBeLessThanOrEqual(120)
      expect(dims!.width).toBeGreaterThan(200)

      // Exercise native segmentation + zero-disk in-memory strip preprocessing (v0.6.0)
      const segFromFile = segmentFile(dst, { mode: 'line' })
      const segFromBytes = segmentBytes(new Uint8Array(readFileSync(dst)), { mode: 'line' })
      expect(segFromFile.width).toBe(dims!.width)
      expect(segFromFile.height).toBe(dims!.height)
      expect(segFromFile.lines).toEqual(segFromBytes.lines)

      const rawBytes = new Uint8Array(readFileSync(sample))
      const inMemPrep = preprocessCropBytes(rawBytes, { targetHeight: 120 })
      expect(inMemPrep.ok).toBe(true)
      expect(inMemPrep.png).toBeInstanceOf(Uint8Array)
      const inMemDims = readPngDimensionsFromBytes(inMemPrep.png!)
      expect(inMemDims).toEqual(dims)
    }
    finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  withGermanModel('recognizes multiple in-memory PNG crops in parallel via recognizeBatchPageWordsBytes & extractBatchWithOcrBytes', async () => {
    const samples = ['1-p1028-name.png', '1-p1054-name.png', '1-p1158-name.png']
      .map(f => join(cropsDir, f))
    const cleanedPngs = samples
      .map(p => preprocessCropBytes(new Uint8Array(readFileSync(p)), { targetHeight: 120 }).png)
      .filter((b): b is Uint8Array => Boolean(b))

    expect(cleanedPngs).toHaveLength(samples.length)
    const wordBatch = await recognizeBatchPageWordsBytes(cleanedPngs, 'deu', '7')
    expect(wordBatch).toHaveLength(cleanedPngs.length)
    for (const item of wordBatch) {
      expect(item.error).toBe('')
      expect(item.words.length).toBeGreaterThanOrEqual(1)
      expect(item.confidence).toBeGreaterThanOrEqual(70)
    }

    const extractBatch = await extractBatchWithOcrBytes(cleanedPngs, 'deu')
    expect(extractBatch).toHaveLength(cleanedPngs.length)
    for (const item of extractBatch) {
      expect(item?.driver).toBe('zig-ocr')
      expect((item?.text ?? '').length).toBeGreaterThan(3)
    }
  })

  test('builds a resident frequency-weighted family OcrLexicon and handles missing models cleanly on in-memory bytes', async () => {
    const lex = buildFamilyLexicon([
      'Zimmer Heinrich',
      'Zimmer, Erhard',
      'Müller Elisabeth',
      'Arend Hermann',
    ])
    try {
      expect(lex.handle).not.toBe(0n)
    }
    finally {
      lex.close()
    }

    const emptyDir = mkdtempSync(join(tmpdir(), 'nsdap-ocr-empty-'))
    const prevDir = process.env.NSDAP_OCR_MODEL_DIR
    const prevTess = process.env.TESSDATA_PREFIX
    try {
      process.env.NSDAP_OCR_MODEL_DIR = emptyDir
      delete process.env.TESSDATA_PREFIX
      clearResidentOcrModels()

      const res = await recognizePageWordsBytes(new Uint8Array([0x89, 0x50, 0x4E, 0x47]), 'deu', '4')
      expect(res.words).toEqual([])
      expect(res.error).toContain('no zig-ocr language models found')
    }
    finally {
      if (prevDir === undefined) delete process.env.NSDAP_OCR_MODEL_DIR
      else process.env.NSDAP_OCR_MODEL_DIR = prevDir
      if (prevTess === undefined) delete process.env.TESSDATA_PREFIX
      else process.env.TESSDATA_PREFIX = prevTess
      rmSync(emptyDir, { recursive: true, force: true })
    }
  })

  describe('printed name strips', () => {
    const groundTruth = new Map<string, string>([
      ['1-p1028-name.png', 'Zimmer Heinrich'], ['1-p1054-name.png', 'Zimmer Heinz'],
      ['1-p1080-name.png', 'Dr, Helmut Zimmer'], ['1-p1106-name.png', 'Zimmer Henriette'],
      ['1-p1158-name.png', 'Zimmer Hermann'], ['1-p1262-name.png', 'Zimmer Hubert'],
      ['1-p1288-name.png', 'Zimmer Ilse'], ['1-p1314-name.png', 'Zimmer Jakob'],
      ['1-p1366-name.png', 'Zimmer Johann'], ['1-p1379-name.png', 'Zimmer Johann'],
      ['1-p1392-name.png', 'Zimmer Johann'], ['1-p1405-name.png', 'Zimmer Johann'],
      ['1-p1457-name.png', 'Zimmer Johann'], ['1-p300-name.png', 'Zimmer Erhard'],
      ['1-p346-name.png', 'Zimmer Erich'], ['1-p352-name.png', 'Zimmer Erich'],
      ['1-p438-name.png', 'Zimmer Eugen'], ['1-p456-name.png', 'Zimmer Ewald'],
      ['1-p482-name.png', 'Zimmer Franz'], ['1-p484-name.png', 'Zimmer Franz'],
      ['1-p534-name.png', 'Zimmer Franziska'], ['1-p553-name.png', 'Zimmer Friedrich'],
      ['1-p560-name.png', 'Zimmer Friedrich'], ['1-p586-name.png', 'Zimmer Friedrich'],
      ['1-p625-name.png', 'Zimmer Fritz'], ['1-p638-name.png', 'Zimmer Fritz'],
      ['1-p651-name.png', 'Zimmer Fritz'], ['1-p664-name.png', 'Zimmer Georg'],
      ['1-p690-name.png', 'Zimmer Georg'], ['1-p794-name.png', 'Zimmer Gregor'],
      ['1-p820-name.png', 'Zimmer Günther'], ['1-p846-name.png', 'Zimmer Gustav'],
      ['1-p898-name.png', 'Zimmer Hans'], ['1-p924-name.png', 'Zimmer Hans'],
      ['1-p950-name.png', 'Zimmer Hedwig'], ['1-p976-name.png', 'Zimmer Heinrich'],
    ])
    const fixtureFiles = [...groundTruth.keys()]

    test('includes every labeled strip', () => {
      expect(fixtureFiles).toHaveLength(36)
      for (const name of fixtureFiles)
        expect(existsSync(join(cropsDir, name)), name).toBe(true)
    })

    withGermanModel('matches all 36 names using roll context', async () => {
      const items = fixtureFiles.map(f => ({ id: f, path: join(cropsDir, f), field: 'name' }))
      const options = { model: modelPath, beamWidth: 5 }
      const batch = await readBatchWithRollContext(items, options)
      const serial = await readBatchWithRollContext(items, { ...options, threads: 1 })
      expect(serial.map(r => [r.id, r.text, r.confidence])).toEqual(batch.map(r => [r.id, r.text, r.confidence]))

      expect(batch.map(r => r.id)).toEqual(fixtureFiles)
      const evalPairs = batch.map(res => ({
        cropKey: String(res.id),
        expected: groundTruth.get(String(res.id))!,
        predicted: res.text,
      }))
      expect(evalPairs.filter(pair => pair.predicted !== pair.expected)).toEqual([])
      const summary = evaluateTranscriptions(evalPairs)
      expect(summary.total).toBe(36)
      expect(summary.exactMatches).toBe(36)
      expect(summary.cer).toBe(0)
      expect(summary.wer).toBe(0)
    }, 15_000)
  })
})

test('original page rendering rejects invalid dpi before opening a roll', async () => {
  for (const dpi of [0, -1, 0.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    await expect(readOriginalFrame('absent.pdf', 1, null, dpi)).rejects.toThrow('Expected a positive integer dpi')
})

function writePdf(pdf: string, objects: string[]) {
  let body = '%PDF-1.4\n'
  const offsets = objects.map((value, i) => {
    const offset = body.length
    body += `${i + 1} 0 obj\n${value}\nendobj\n`
    return String(offset).padStart(10, '0') + ' 00000 n \n'
  })
  writeFileSync(pdf, body + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.join('')
    + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`)
}

const renderer = await findRenderer()
test('renderer never spans checkpoints, repeated pages or oversized groups', async () => {
  for (const pages of [[1], [1, 3], [5, 5], [3, 2], [0, 1], [1, 2, 3, 4, 5]])
    expect(await renderConsecutivePages('absent.pdf', pages, 250)).toBeNull()
})

test('rejects a partial, corrupt, missing or extra PNG before assigning pages', () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const pair = Buffer.concat([png, png])
  const offset = Buffer.concat([Buffer.from('prefix'), pair]).subarray(6)
  expect(splitPagePngs(offset, 2)?.map(page => page.length)).toEqual([png.length, png.length])
  expect(splitPagePngs(pair, 1)).toBeNull()
  expect(splitPagePngs(pair, 3)).toBeNull()
  for (let end = 0; end < pair.length; end++)
    expect(splitPagePngs(pair.subarray(0, end), 2)).toBeNull()
  for (const index of [0, 8, 13, 26, 44, png.length, pair.length - 1]) {
    const corrupt = Buffer.from(pair)
    corrupt[index] = corrupt[index]! ^ 1
    expect(splitPagePngs(corrupt, 2)).toBeNull()
  }
})

test.skipIf(renderer?.kind !== 'pdftoppm')('raw OCR preserves RGB overlays and page rotation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nsdap-raster-'))
  const pdf = join(dir, 'pages.pdf')
  try {
    const drawing = '1 0 0 rg 0 0 20 10 re f 0 0 1 rg 5 0 10 10 re f\n'
    writePdf(pdf, [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 20 10] /Rotate 90 /Resources << >> /Contents 4 0 R >>',
      `<< /Length ${drawing.length} >>\nstream\n${drawing}endstream`,
    ])
    const rgb = await renderOcrFrame(pdf, 1, 72)
    const header = 'P6\n10 20\n255\n'
    expect(Buffer.from(rgb.subarray(0, header.length)).toString()).toBe(header)
    expect(rgb.length).toBe(header.length + 600)
    for (const row of [2, 10, 18]) {
      const offset = header.length + row * 30
      expect([...rgb.subarray(offset, offset + 3)]).toEqual(row === 10 ? [0, 0, 255] : [255, 0, 0])
    }
    await expect(renderOcrFrame(pdf, 2, 72)).rejects.toThrow()
    expect(readdirSync(dir)).toEqual(['pages.pdf'])
  }
  finally {
    if (existsSync(pdf))
      unlinkSync(pdf)
    rmdirSync(dir)
  }
})

test.skipIf(renderer?.kind !== 'pdftoppm')('render ahead binds each image to its PDF, page and resolution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nsdap-ahead-'))
  const pdf = join(dir, 'pages.pdf')
  try {
    const contents = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>',
      ...[72, 144, 216].map(height => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 ${height}] /Resources << >> >>`),
    ]
    writePdf(pdf, contents)
    const visits: number[] = []
    function* selected() {
      for (const page of [1, 3, 4]) {
        visits.push(page)
        yield page
      }
    }
    await using queue = new FrameRenders(pdf, 100, selected())
    const first = await readOriginalFrame(pdf, 1, null, 100, { queue })
    expect(first.bytes).toEqual(await renderPageBytes(pdf, 1, 100))
    expect(visits).toEqual([1, 3])
    await expect(queue.take(pdf, 2, 100)).rejects.toThrow()
    await expect(queue.take(pdf, 3, 101)).rejects.toThrow()
    await expect(queue.take(pdf + '.other', 3, 100)).rejects.toThrow()
    const last = await readOriginalFrame(pdf, 3, null, 100, { queue })
    expect(last).toEqual(await readOriginalFrame(pdf, 3, null, 100))
    await expect(readOriginalFrame(pdf, 4, null, 100, { queue })).rejects.toThrow()
    await using changed = new FrameRenders(pdf, 100, [1, 2])
    await changed.take(pdf, 1, 100)
    writePdf(pdf, [...contents, '<< >>'])
    await expect(changed.take(pdf, 2, 100)).rejects.toThrow('Changed PDF')
  }
  finally {
    if (existsSync(pdf))
      unlinkSync(pdf)
    rmdirSync(dir)
  }
})

test.skipIf(renderer?.kind !== 'pdftoppm')('renders exactly the requested pages in original order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nsdap-range-'))
  const pdf = join(dir, 'pages.pdf')
  try {
    writePdf(pdf, [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>',
      ...[72, 144, 216].map(height => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 ${height}] /Resources << >> >>`),
    ])
    const pages = await renderConsecutivePages(pdf, [2, 3], 100)
    expect(pages?.map(page => readPngDimensionsFromBytes(page))).toEqual([{ width: 100, height: 200 }, { width: 100, height: 300 }])
    for (const page of [2, 3])
      expect(pages?.[page - 2]).toEqual(await renderPageBytes(pdf, page, 100))
    expect(await renderConsecutivePages(pdf, [3, 4], 100)).toBeNull()
    expect(readdirSync(dir)).toEqual(['pages.pdf'])
  }
  finally {
    if (existsSync(pdf))
      unlinkSync(pdf)
    rmdirSync(dir)
  }
})

test.skipIf(!renderer || renderer.kind === 'gs')('original page rendering keeps the full frame at the requested resolution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nsdap-frame-'))
  try {
    // A one-inch by two-inch page gives exact pixel dimensions at each dpi.
    const pdf = join(dir, 'page.pdf')
    const objects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 144] /Resources << >> >>',
    ]
    writePdf(pdf, objects)
    for (const dpi of [undefined, 300, 400]) {
      const frame = await readOriginalFrame(pdf, 1, null, dpi)
      const width = dpi ?? 200
      expect(readPngDimensionsFromBytes(frame.bytes)).toEqual({ width, height: width * 2 })
      expect(frame.dpi).toBe(width)
      expect(frame.pngSha256).toBe(Bun.SHA256.hash(frame.bytes, 'hex'))
      expect(frame.renderer?.kind).toBe(renderer!.kind)
      expect(frame.renderer?.version).toMatch(/^\d+\.\d+/)
      expect(frame.renderer).not.toHaveProperty('path')
      expect(frame.ocr).toBeUndefined()
    }
    if (renderer?.kind === 'pdftoppm') {
      const bounds = { x: 20, y: 100, w: 150, h: 50 }
      const line = await renderFieldBytes(pdf, 1, bounds, 200)
      expect(line && readPngDimensionsFromBytes(line)).toEqual({ width: 450, height: 150 })
      expect(bounds).toEqual({ x: 20, y: 100, w: 150, h: 50 })
    }
    expect(readdirSync(dir)).toEqual(['page.pdf'])
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recognizes an internal sharp s misread as a capital B only with full page support', () => {
  expect(supportedFrameName('Weißmann Anni', 'WeiBmann Anni')).toBe('Weißmann Anni')
  expect(supportedFrameName('Maße Karl', 'MaBe Karl')).toBe('Maße Karl')
  for (const text of ['Weibmann Anni', 'WeiBmann Anna', 'WeiBmann Anni Marie', 'WeiBman Anni', 'Weißmann Anni'])
    expect(supportedFrameName('Weißmann Anni', text)).toBeNull()
  expect(supportedFrameName('WeiBmann Anni', 'Weißmann Anni')).toBeNull()
  expect(supportedFrameName('Weißmann Annx', 'WeiBmann Annx')).toBeNull()
})

test('checks an attached form fragment against both complete words on the page', () => {
  expect(supportedFrameName('Berger Doris', 'ımc: Berger. Doris')).toBe('Berger Doris')
  expect(supportedFrameName('Berger Doris', 'me- Berger Doris')).toBe('Berger Doris')
  for (const text of ['Dr. Berger Doris', 'von Berger Doris', 'ımc: Berger, Doris', 'ımc: Berger Dora', 'ımc: Berger Doris Else'])
    expect(supportedFrameName('Berger Doris', text)).toBeNull()
  expect(supportedFrameName('Berger Dxris', 'ımc: Berger Dxris')).toBeNull()
})

test('requires the full focused spelling before disregarding a final comma on a typed row', () => {
  const read = (printed: string, focused: string) => preferTypedRow('Ade Gabricle', printed,
    { text: focused, rawText: focused, confidence: 90, dpi: 600 }, 'Ade Gabriele')
  expect(read('Ade Gabriele,', 'Ade Gabriele')).toBe(true)
  expect(read('Ade Gabriele,', 'Ade Gabricle')).toBe(false)
  expect(read('Ade Gabricle,', 'Ade Gabriele')).toBe(false)
  expect(read('Ade, Gabriele', 'Ade Gabriele')).toBe(false)
})

test('checks duplicate surname initials before using the whole-page given name', () => {
  expect(supportedFrameName('AÄckermann Marie', 'Ackermann Karie')).toBe('Ackermann Marie')
  expect(supportedFrameName('SSchmidt Marie', 'Schmidt Karie')).toBe('Schmidt Marie')
  for (const printed of ['ASchmidt Marie', 'Schmidtt Marie', 'SSchmidt Maren', 'SSchmidt Marie Anna'])
    expect(supportedFrameName(printed, 'Schmidt Karie')).toBeNull()
  expect(supportedFrameName('SSchmidt Marie', 'Schmidt Maria')).toBeNull()
  expect(supportedFrameName('SSchmidt Marie', 'Schmitt Karie')).toBeNull()
  expect(supportedFrameName('SSchmidt Marie', 'Schmidt Kario')).toBeNull()
  expect(supportedFrameName('AAß Marie', 'Aß Karie')).toBeNull()
})

test('matches a stray digit before the surname against an intact focused spelling', () => {
  expect(supportedFrameName('4Schulze Albert', 'Schulze lbert')).toBe('Schulze Albert')
  for (const whole of ['Schulze Albert', '4Schulz Albert', '4Schulze Alberx', '4Schulze Albert Hans', 'ASchulze Albert'])
    expect(supportedFrameName(whole, 'Schulze lbert')).toBeNull()
  for (const line of ['Schulze Robert', 'Schulze lbert Hans', 'Schulze bert', 'Schulz lbert'])
    expect(supportedFrameName('4Schulze Albert', line)).toBeNull()
})

test('keeps the full second given name when both scales show its ending', () => {
  const read = (line: string, guess = 'Schmidt Wilhelm Helmuth') =>
    supportedRollName('Schmitt Wilhelm Helmuth', line, guess, 15, [])
  const line = 'Schmict Wilhelz Helmuth'
  expect(read(line, 'Schmidt Wilhelm Helmut')).toBe('Schmidt Wilhelm Helmuth')
  expect(read('Schmict Wilhelz Helmut', 'Schmidt Wilhelm Helmut')).toBeNull()
  expect(read(line, 'Schmidt Wilhelm Herbert')).toBeNull()
  expect(read(line, 'Schmidt Wilhelm Helmut Karl')).toBeNull()
  expect(read(line, 'Schwarz Wilhelm Helmut')).toBeNull()
  expect(read('Schmict Wilhelz Helmuth Dr.', 'Schmidt Wilhelm Helmut')).toBeNull()
  expect(read('Schmict Wilfred Helmuth', 'Schmidt Wilhelm Helmut')).toBeNull()
})

test('recovers the whole-page given name only with matching family and letter evidence', () => {
  expect(supportedFrameName('Meyer Elise', 'Meyer. Elise')).toBeNull()
  expect(supportedFrameName('Meyer Elise', 'Meyer. Else')).toBeNull()
  expect(supportedFrameName('Meyer Elise', 'Meyer, Elise')).toBeNull()
  expect(supportedFrameName('Meyer Elise', 'Meyer. Elise Anna')).toBeNull()
  expect(supportedFrameName('Meyer Zmil', 'Meyer. Zmil')).toBeNull()
  expect(supportedFrameName('Becker Berthold', 'Becker Derthald')).toBe('Becker Berthold')
  expect(supportedFrameName('FISCHER Wolfgang', 'FISCHER wolfgang')).toBe('FISCHER Wolfgang')
  expect(supportedFrameName('Meyer Heini', 'Meyer zeini')).toBe('Meyer Heini')
  expect(supportedFrameName('Meyer Heini', 'Meyer Heinz')).toBeNull()
  expect(supportedFrameName('Meyer Heini', 'Mayer zeini')).toBeNull()
  expect(supportedFrameName('Meyer Heini', 'Meyer Uuwel')).toBeNull()
  expect(supportedFrameName('Meyer Heini', 'Meyer Heini Karl')).toBeNull()
  expect(supportedFrameName('Meyer Heini', 'Meyer Heini')).toBeNull()
  expect(supportedFrameName('Meyer Zmil', 'Meyer emil')).toBeNull()
  expect(supportedFrameName(null, 'Meyer emil')).toBeNull()
})

test('keeps a trailing printed title when both readings show the given name and title', () => {
  const line = 'Becker Else Frau'
  expect(supportedFrameTitle('Necker Else Frau', line, 'Becker Else Franz')).toBe(line)
  expect(supportedFrameTitle('Becker Else Frau', line, 'Becker Else Franz')).toBe(line)
  expect(supportedFrameTitle('Becker Else', line, 'Becker Else Franz')).toBeNull()
  expect(supportedFrameTitle('Becker Elise Frau', line, 'Becker Else Franz')).toBeNull()
  expect(supportedFrameTitle('Becker Else Frau', line, 'Becker Elise Franz')).toBeNull()
  expect(supportedFrameTitle('Becker Else Frau', line, 'Bäcker Else Franz')).toBeNull()
  expect(supportedFrameTitle('Becker Else Franz', 'Becker Else Franz', 'Becker Else Frau')).toBeNull()
  expect(supportedFrameTitle('Becker Gxyz Frau', 'Becker Gxyz Frau', 'Becker Gxyz Franz')).toBeNull()
})

test('keeps the shared given name when only the surname case needs the decoder', () => {
  const read = (page: string, line: string, guess = 'Meyer Julian') => supportedRollName(page, line, guess, 10, [])
  expect(read('M3yer Julius', 'MEyer Julius')).toBe('Meyer Julius')
  expect(read('M3yer Julius', 'MEyer Julias')).toBeNull()
  expect(read('M3yer Julius', 'MEier Julius')).toBeNull()
  expect(read('Meier Julius', 'MEyer Julius')).toBeNull()
  expect(read('M3yer Julius', 'MEyer Julius', 'Meyer Julian Paul')).toBeNull()
  expect(read('M3yer Julias', 'MEyer Julias')).toBeNull()
})

test('a sharp s can split into a capital and a surviving sharp s', () => {
  expect(supportedFrameName('Weißner Paul', 'WeiBßner Paul')).toBe('Weißner Paul')
  expect(supportedFrameName('Weißner Paul', 'WeiSner Paul')).toBe('Weißner Paul')
  expect(supportedFrameName('Weißner Paul', 'Weisner Paul')).toBeNull()
  expect(supportedFrameName('Weißner Paul', 'WeiBßner Karl')).toBeNull()
  expect(supportedFrameName('Weißner Paul', 'WeiBßner Paul II')).toBeNull()
})

test('retains a full given name read twice when the decoder changes its spelling', () => {
  const read = (whole: string, line: string, guess: string) => supportedRollName(whole, line, guess, 10, [])
  expect(read('Berger Friedl', 'Berger Friedl.', 'Berger Frieda')).toBe('Berger Friedl')
  expect(read('Berger Günter', '“erger Günter', 'Berger Günther')).toBe('Berger Günter')
  expect(read('Berger Apke', 'Berger Apke', 'Berger Abke')).toBe('Berger Apke')
  expect(read('Bergor Salomon .', 'Bergor Salomon', 'Berger Werner')).toBeNull()
  expect(read('Berger Günter', 'Berger Günther', 'Berger Günther')).toBeNull()
  expect(read('Berger Günter', 'Bergen Günter', 'Berger Günther')).toBeNull()
  expect(read('Berger Günter', '“erger Günter', 'Bergen Günther')).toBeNull()
  expect(read('Berger Friedl', 'Berger Friedl.', 'Becker Frieda')).toBeNull()
  expect(read('Berger Friedl', 'Berger Friedl.', 'Berger Frieda Anna')).toBeNull()
  expect(read('Berger Friedl', 'Berger, Friedl', 'Berger Frieda')).toBeNull()
  expect(read('Berger Gxntxr', 'Berger Gxntxr', 'Berger Günther')).toBeNull()
})

test('preserves a shared given name when strong local evidence repairs both surname readings', () => {
  const pages = [2, 4, 5, 6, 11, 14].map(page => ({ page, surname: 'Rosenbach' }))
  const read = (page: string, line: string, suggestion = 'Rosenbach Irma', entries = pages) =>
    supportedRollName(page, line, suggestion, 10, entries)
  expect(read('Rosendack Irene', 'öosendsch Irene')).toBe('Rosenbach Irene')
  expect(read('Rosendack Irene', 'öosendsch Irene', 'Rosenbach Irma', pages.slice(1))).toBeNull()
  expect(read('Rosendack Irene', 'öosendsch Irene', 'Rosenbach Irma', [...pages, { page: 5, surname: 'Rosendack' }])).toBeNull()
  expect(read('Rosendack Irene', 'öosendsch Irene', 'Rosenbach Irma', pages.map(v => ({ ...v, page: v.page + 10 })))).toBeNull()
  expect(read('Rosendack Irene', 'öosendsch Irene', 'Rosenbach Irma Eva')).toBeNull()
  expect(read('Rosendack Irene', 'öosendsch Irene', 'Rosenberg Irma')).toBeNull()
  for (const line of ['öosendsch Ilse', 'öosendsch Irene Eva', 'öosendsch Gxxxx', 'Wiesental Irene'])
    expect(read('Rosendack Irene', line)).toBeNull()
  expect(read('Rosendack Gxxxx', 'öosendsch Gxxxx')).toBeNull()
})

test('uses a printed given name when a digit replaced its capital in the focused line', () => {
  const read = (whole: string, line: string, candidate = 'Bauer Katharina') => supportedRollName(whole, line, candidate, 10, [])
  expect(read('Bauer Marianne,', 'Baues 4arianne')).toBe('Bauer Marianne')
  expect(read('Bauer Marianne', 'Bauer 4arianne')).toBe('Bauer Marianne')
  for (const line of ['Bauer 4arianne Anna', 'Bauer 4arienne', 'Bauer Karianne', 'Sauer 4arianne', 'Borst 4arianne'])
    expect(read('Bauer Marianne', line)).toBeNull()
  expect(read('Bauer Marianne', 'Bauer 4arianne', 'Mauer Katharina')).toBeNull()
  expect(read('Bauer Marianne', 'Bauer 4arianne', 'Bauer Katharina Marie')).toBeNull()
  expect(read('Bauer Marianne', 'Bauer 4arianne', 'Bauer Dr.')).toBeNull()
  expect(read('Bauer Marianne', 'Baue, 4arianne')).toBeNull()
  expect(read('Bauer Karl', 'Bauer 4arl')).toBeNull()
  expect(read('Bauer Farianne', 'Bauer 4arianne')).toBeNull()
})

test('retains a clipped surname when the roll supplies two corroborated given names', () => {
  const read = (whole: string, line: string, candidate = 'Schmitt Hermann Paul') => supportedRollName(whole, line, candidate, 10, [])
  expect(read('chmidt Hermann Paul', 'Schmidt Hermann Poul')).toBe('Schmidt Hermann Paul')
  expect(read('chmidt Hermann Paul', 'Schmidt Hermann Karl')).toBeNull()
  expect(read('chmidt Hermann Marie', 'Schmidt Hermann Maria', 'Schmitt Hermann Marie')).toBeNull()
  expect(read('chmidt Hermann Paul', 'Schmidt Hermann Poul', 'Schmidt Hermann Paula')).toBeNull()
  expect(read('chmidt Hermann Paul', 'Schmidt Hermann Poul', 'Becker Hermann Paul')).toBeNull()
  expect(read('chmidt Hermann Paul', 'Schmitt Hermann Poul')).toBeNull()
  expect(read('chmidt Hermann Paul', 'Schmidt Hermann Poul', 'Schmidt Hermann Paul Dr.')).toBeNull()
})

test('restores a capital from the full card only when both line readings agree on the letters', () => {
  const read = (whole: string, line: string, guess: string) => supportedRollName(whole, line, guess, 10, [])
  expect(read('Meier Paul', 'Meier paul', 'Meier paul')).toBe('Meier Paul')
  expect(read('„er Paul', 'Meler paul', 'Meier paul')).toBe('Meier Paul')
  expect(read('Meier PauL', 'Meier paul', 'Meier paul')).toBeNull()
  expect(read('Meier Zmil', 'Meier zmil', 'Meier zmil')).toBeNull()
  expect(read('Meier Karl', 'Meier paul', 'Meier paul')).toBeNull()
  expect(read('Meier Paul', 'Meier Raul', 'Meier paul')).toBeNull()
  expect(read('Meier Paul', 'Meier paul', 'Meier Karl')).toBeNull()
  expect(read('Meier Paul Franz', 'Meier paul', 'Meier paul')).toBeNull()
  expect(read('Meier Paul', 'Meier paul', 'Meier paul Otto')).toBeNull()
})

test('checks the printed given name again after a corroborated surname correction', () => {
  const anchors = [11, 12, 14, 23, 24, 25].map(page => ({ page, surname: 'Schneider' }))
  const read = (whole: string, line: string, guess: string, entries = anchors) =>
    supportedRollName(whole, line, guess, 20, entries)
  expect(read('Schmeider Thea', 'Schmeiter Ihea', 'Schneider Ilse')).toBe('Schneider Thea')
  expect(read('Schmeider Thea', 'Schmeiter Ihea', 'Schneider Ilse', [])).toBeNull()
  expect(read('Schmeider Thea', 'Schmeiter Ihea', 'Schneider Ilse', [...anchors, { page: 13, surname: 'Schmeider' }])).toBeNull()
  expect(read('Schmeider Thea', 'Schmeiter Ihea', 'Schneider Ilse', anchors.map(a => ({ ...a, page: a.page + 20 })))).toBeNull()
  expect(read('Schmeider Thea', 'Schmeiter Ihea Karl', 'Schneider Ilse')).toBeNull()
  expect(read('Schmeider Thea', 'Schmeiter Ihea', 'Schneider Ilse Karl')).toBeNull()
  expect(read('Schmeider Hans', 'Schmeiter Hanns', 'Schneider Heinz')).toBeNull()
  expect(read('Schmeider Emil', 'Schmeiter Erna', 'Schneider Erika')).toBeNull()
  expect(read('Schmeider Karl', 'Schmeiter Carl', 'Schneider Kurt')).toBeNull()
  expect(read('Schmeider Thea', 'Schreiber Ihea', 'Schneider Ilse')).toBeNull()
})

test('rejects an extra name expanded from a damaged surname ending', () => {
  const anchors = [3, 6, 9, 21, 22, 23].map(page => ({ page, surname: 'Hoffmann' }))
  const line = 'Hoff;ann Peter'
  const guess = 'Hoffmann Anna Peter'
  const read = (text: string, full = text, candidate = guess, pages = anchors) =>
    supportedRollName(full, text, candidate, 15, pages)
  expect(read(line)).toBe('Hoffmann Peter')
  expect(read('Hofr_ann Peter')).toBe('Hoffmann Peter')
  expect(read('Hoff Ann Peter')).toBeNull()
  expect(read('Hoff-Ann Peter')).toBeNull()
  expect(read('Hoff;Ann Peter')).toBeNull()
  expect(read(line, 'Hoffmann Anna Peter')).toBeNull()
  expect(read(line, line, 'Hoffmann Anna Paul')).toBeNull()
  expect(read(line, line, 'Hoffmann Anne Marie Peter')).toBeNull()
  expect(read(line, line, 'Hoffmann Eva Peter')).toBeNull()
  expect(read(line, line, guess, anchors.slice(2))).toBeNull()
  expect(read('Hoff;ert Peter')).toBeNull()
})

test('a lost stroke needs an unambiguous spelling on both sides of the page', () => {
  const anchors = [11, 15, 18, 21, 25, 29].map(page => ({ page, surname: 'Bergmann' }))
  const read = (whole: string, line: string, entries = anchors) =>
    supportedRollName(whole, line, 'Berg Maria Heinz', 20, entries)
  expect(read('Berımann Heinz', 'Ber mann Heinz')).toBe('Bergmann Heinz')
  expect(read('Berımann Heinz', 'Ber mann Heinz', anchors.slice(1))).toBeNull()
  expect(read('Berımann Heinz', 'Ber mann Heinz', [...anchors, { page: 15, surname: 'Bertmann' }])).toBeNull()
  expect(read('Berımann Heinz', 'Ber mann Heinz', anchors.map(a => ({ ...a, page: a.page + 20 })))).toBeNull()
  expect(read('Berimann Heinz', 'Ber mann Heinz')).toBeNull()
  expect(read('Berımann Heinz', 'Ber mann Heini')).toBeNull()
  expect(read('Berımann Heinz', 'Ber man Heinz')).toBeNull()
  expect(read('Berımann Heinz', 'Ber mann Heinz Otto')).toBeNull()
})

test('checks a duplicated final stroke on a dotted rule against other cards', () => {
  const anchors = [11, 15, 18, 21, 25, 29].map(page => ({ page, surname: 'Ostheim' }))
  const read = (whole: string, entries = anchors) =>
    supportedRollName(whole, 'Ostheinm Heinz', 'Ostheinm Heinz', 20, entries)
  expect(read('Ostheinm. Heinz')).toBe('Ostheim Heinz')
  expect(read('Ostheinm. Heinz', [...anchors, { page: 13, surname: 'Ostheinm' }])).toBeNull()
  expect(read('Ostheinm. Heinz', [...anchors, { page: 13, surname: 'Osthein' }])).toBeNull()
  expect(read('Ostheinm. Heinz', anchors.slice(1))).toBeNull()
  expect(read('Ostheinm. Heini')).toBeNull()
  expect(read('Osthein. Heinz')).toBeNull()
  expect(read('Ostheinm. Heinz Karl')).toBeNull()
})

test('checks a split final m against the full name and competing printed surnames', () => {
  const anchors = [11, 15, 24, 28, 31, 33].map(page => ({ page, surname: 'Böhm' }))
  expect(supportedRollName('Böhm Karl', 'Böhn Karl', 'Böhn Karl', 20, anchors)).toBe('Böhm Karl')
  expect(supportedRollName('Böhm - Karl', 'Böhnm Karl', 'Böhnm Karl', 20, anchors)).toBe('Böhm Karl')
  expect(supportedRollName('Böhm-Karl', 'Böhnm Karl', 'Böhnm Karl', 20, anchors)).toBeNull()
  expect(supportedRollName('Böhm - Anna Karl', 'Böhnm Karl', 'Böhnm Karl', 20, anchors)).toBeNull()
  expect(supportedRollName('Böhm Karl', 'Böhnm Karl', 'Böhnm Karl', 20, anchors)).toBe('Böhm Karl')
  expect(supportedRollName('Böhm Else', 'Böhn Elise', 'Böhn Elise', 20, anchors)).toBeNull()
  expect(supportedRollName('Böhm Karl', 'Böhmn Karl', 'Böhmn Karl', 20, anchors)).toBeNull()
  expect(supportedRollName('Böhm Karl', 'Böhn Karl', 'Böhn Karl', 20, [...anchors, { page: 14, surname: 'Böhn' }])).toBeNull()
  expect(supportedRollName('Böhm Karl', 'Böhn Karl', 'Böhn Karl', 20, anchors.slice(0, 4))).toBeNull()
  expect(supportedRollName('Böhn Karl', 'Böhn Karl', 'Böhn Karl', 20, anchors)).toBeNull()
  expect(supportedRollName(null, 'Böhn Karl', 'Böhn Karl', 20, anchors)).toBeNull()
})

test('repairs separated surname letters only with independent pages on both sides', () => {
  const anchors = [11, 15, 24, 28].map(page => ({ page, surname: 'Koch' }))
  const read = (text: string, candidate: string, whole: string | null = null, pages = anchors) =>
    supportedRollName(whole, text, candidate, 20, pages)
  expect(read('Koch. Elise', 'Koch Else', 'Koch Elise')).toBe('Koch Elise')
  expect(read('Koch. Elise', 'Koch Else', 'Koch Elise', [])).toBeNull()
  expect(read('Koch. Elise', 'Koch Else', 'Koch Else')).toBeNull()
  expect(read('Koch, Elise', 'Koch Else', 'Koch Elise')).toBeNull()
  expect(read('Kuch. Anton', 'Koch Anton', 'Kuch Anton')).toBeNull()
  expect(read('K..o..c.h Otto', 'K..o..c.h Otto')).toBe('Koch Otto')
  expect(read('K.O.C.H Otto', 'K.O.C.H Otto')).toBeNull()
  expect(read('K.och Otto', 'K.och Otto')).toBeNull()
  expect(read('K och Jos@f', 'K Koch Josef')).toBe('Koch Josef')
  expect(read('K och Jos@f', 'K Koch Jonas')).toBeNull()
  expect(read('K och J@sef', 'K Koch Josef')).toBeNull()
  expect(read('Ko Ch Eduard', 'Koch Ch Eduard', 'Köch Eduard')).toBe('Koch Eduard')
  expect(read('Ko Ch Eduard', 'Koch Ch Eduard', 'Köch Edmund')).toBeNull()
  expect(read('Ko Ch Eduard', 'Koch Karl Eduard', 'Köch Eduard')).toBeNull()
  expect(read('Ko Ch Eduard', 'Koch Ch Eduard', 'Köch Eduard', [])).toBeNull()
  expect(read('Ko ch August', 'Ko ch August')).toBe('Koch August')
  expect(read('K- o ch Anton', 'K- o ch Anton')).toBe('Koch Anton')
  expect(read('Ko Ch Ausust', 'Koch Ch August')).toBe('Koch August')
  expect(read('Ko Ch Ausust', 'Koch Ch August', 'K0CH August')).toBe('Koch August')
  expect(read('Ko Ch Ausust', 'Koch Ch August', 'Kohl August')).toBeNull()
  expect(read('Ko Ch Ausust', 'Koch Ch August', 'K0CH Anton')).toBeNull()
  expect(read('Ko ch Paul', 'Ko ch Paul', null, [...anchors, { page: 11, surname: 'Kohl' }])).toBeNull()
  expect(read('K0c4 August', 'K0c4 August', 'Koch August')).toBe('Koch August')
  expect(read('K0c4 August', 'K0c4 August')).toBeNull()
  expect(read('h Hanns', 'h Hans', 'Koch Hanns')).toBe('Koch Hanns')
  expect(read('H Hanns', 'H Hans', 'Koch Hanns')).toBeNull()
  expect(read('b Hanns', 'b Hans', 'Koch Hanns')).toBeNull()
  expect(read('ch Hans', 'ch Hans', 'Koch Hanns')).toBeNull()
  expect(read('Koch Hanns', 'Koch Hans')).toBeNull()
  expect(read('K0c4 August', 'K0c4 August', 'Koch Anton')).toBeNull()
  expect(read('Ko ch Elise', 'Ko ch Else')).toBe('Koch Elise')
  expect(read('Ko ch Karl Otto', 'Ko ch Otto')).toBeNull()
  expect(read('K. och Karl', 'K. och Karl')).toBeNull()
  expect(read('Ko ch Anna', 'Ko ch Anna', 'Koch Anne')).toBeNull()
  expect(read('Ko ch Urxx', 'Koch Hans')).toBeNull()
  expect(read('Kohl Paul', 'Kohl Paul', 'Koch Paul')).toBeNull()
  expect(read('Ko ch Paul', 'Ko ch Paul', null, [...anchors.slice(0, 3), anchors[0]!, { page: 20, surname: 'Koch' }])).toBeNull()
  expect(read('Ko ch Paul', 'Ko ch Paul', null, anchors.map(a => ({ ...a, page: a.page + 10 })))).toBeNull()
  expect(read('Ko ch Paul', 'Ko ch Paul', null, [...anchors, ...[16, 22].map(page => ({ page, surname: 'Kohl' }))])).toBeNull()
})

test('preserves a visible gap inside a long surname corroborated across the roll', () => {
  const entries = [4, 6, 8, 12, 14, 16].map(page => ({ page, surname: 'Steinberger' }))
  const text = 'Stein berger Josef'
  const line = { text, rawText: 'Stein berger  Josef ', confidence: 94, dpi: 600 }
  expect(hasSplitFrameSurname(line, 10, entries)).toBe(true)
  expect(hasSplitFrameSurname({ ...line, confidence: 89 }, 10, entries)).toBe(false)
  expect(hasSplitFrameSurname({ ...line, rawText: text + ' H.' }, 10, entries)).toBe(false)
  expect(hasSplitFrameSurname({ ...line, rawText: text + ' a' }, 10, entries)).toBe(false)
  for (const other of ['Stein Berger Josef', 'Stein berger Zmil', 'Stein berge Josef', 'Stein berger Josef Paul', 'Ste inberger Josef']) {
    expect(hasSplitFrameSurname({ ...line, text: other, rawText: other }, 10, entries)).toBe(false)
  }
  const fewer = entries.slice(1)
  expect(hasSplitFrameSurname(line, 10, [...fewer, entries[1]!, { page: 10, surname: 'Steinberger' }])).toBe(false)
  expect(hasSplitFrameSurname(line, 10, [...entries, { page: 4, surname: 'Stein' }])).toBe(false)
  expect(hasSplitFrameSurname(line, 2, entries)).toBe(false)
})

test('keeps less common given names as literal readings without completing fragments', () => {
  for (const given of ['Bernhardt', 'Erichheinz', 'Justin', 'Korbinian', 'Lisa', 'Mariedl', 'Vollrad', 'Wulff']) {
    const text = 'Schulze ' + given
    const line = { text, rawText: text, confidence: 97, dpi: 600 }
    expect(hasLiteralFrameName(text, line)).toBe(true)
    expect(hasLiteralFrameName(text.slice(0, -1), line)).toBe(false)
    expect(hasLiteralFrameName(text, { ...line, rawText: text + ' II' })).toBe(false)
  }
})

test('preserves historical spellings under a trailing rule dot', () => {
  for (const given of ['Abram', 'Antoine', 'Athanasius', 'Bärbl', 'Fridolin', 'Rösel', 'Toni', 'Wenzl']) {
    const text = 'Schulze ' + given
    const line = { text, rawText: text, confidence: 98, dpi: 600 }
    expect(hasLiteralFrameName(text + '.', line)).toBe(true)
    expect(hasLiteralFrameName(text + ' H.', line)).toBe(false)
    expect(hasLiteralFrameName(text + '.', { ...line, rawText: text.slice(0, -1) })).toBe(false)
  }
})

test('keeps a complete focused name when only the page rule differs', () => {
  const line = { text: 'Schulze Johann', rawText: 'ıme: Schulze Johann ', confidence: 92, dpi: 600 }
  for (const whole of ['Schulze Johann,', '.. Schulze —Johann', 'Schulze —Johann']) {
    expect(hasLiteralFrameName(whole, line)).toBe(true)
    expect(hasLiteralFrameName(whole, { ...line, confidence: 89 })).toBe(false)
    expect(hasLiteralFrameName(whole, { ...line, rawText: 'Schulze Johannes' })).toBe(false)
  }
  for (const whole of ['Schulze, Johann', 'Schulze Johann, Karl', '.. Schulz —Johann', 'Schulze -Johann', 'A. Schulze —Johann'])
    expect(hasLiteralFrameName(whole, line)).toBe(false)
})

test('uses the page for case and Roman numerals only with the same name on the line', () => {
  expect(supportedFrameName('Abele Hans', 'abele Hans')).toBe('Abele Hans')
  expect(supportedFrameName('Schmidt II August', 'Schmidt IL August')).toBe('Schmidt II August')
  expect(supportedFrameName('Schmidt III August', 'Schmidt IIL August')).toBe('Schmidt III August')
  for (const other of ['abele Heinz', 'adele Hans', 'abele Hans Otto', 'aBele Hans'])
    expect(supportedFrameName('Abele Hans', other)).toBeNull()
  for (const other of ['Schmidt IV August', 'Schmidt IL Gustav', 'Schmid IL August', 'Schmidt I. August', 'Schmidt IL August Jr'])
    expect(supportedFrameName('Schmidt II August', other)).toBeNull()
  expect(supportedFrameName('Schmidt II Zmil', 'Schmidt IL Zmil')).toBeNull()
})

test('combines a long surname confirmed twice with a given name confirmed twice', () => {
  const choose = (initial: string, printed: string, rawText = ' Abbrederis  Hermine,', confidence = 88) =>
    preferTypedRow(initial, printed, { text: 'Abbrederis Hermine', rawText, confidence, dpi: 600 }, 'Abbrederis Hermine')
  expect(choose('Abbrederis Hexmine', 'Abbredoxis Hermine')).toBe(true)
  expect(choose('Abbrederis Hexmine', 'Abbredoxis Hermina')).toBe(false)
  expect(choose('Abbrederis Hexmine', 'Abbredoxis Hermine', 'Abbredoris Hermine')).toBe(false)
  expect(choose('Abbrederis Hexmine', 'Abbredoxis Hermine', 'Abbrederis Hermine', 70)).toBe(false)
  expect(choose('Abbrederis Hexmine', 'Abbrexxxs Hermine')).toBe(false)
  expect(choose('Abbrederis Hexmine', 'Obbredoris Hermine')).toBe(false)
  expect(choose('Abbrederis Hexmine Marie', 'Abbredoxis Hermine')).toBe(false)
})

test('holds a shared surname when the page and line confirm the proposed given name', () => {
  const read = (page: string, line: string, suggestion: string) => supportedRollName(page, line, suggestion, 15, [])
  expect(read('Abelt . Eduarä', 'Abelt Kduard', 'Abel Eduard')).toBe('Abelt Eduard')
  expect(read('Aben qElfriede', 'Aben Elfriede', 'Aber Elfriede')).toBe('Aben Elfriede')
  expect(read('Abelt . Eduarä', 'Abels Kduard', 'Abel Eduard')).toBeNull()
  expect(read('Abelt Eduarä', 'Abelt Eduarü', 'Abel Eduard')).toBeNull()
  expect(read('Abelt Eduard', 'Abelt Edmund', 'Abel Eduard')).toBeNull()
  expect(read('Abelt Eduarä', 'Abelt Kduard', 'Abel Eduard Karl')).toBeNull()
  expect(read('Abelt . Eduarä', 'Abelt Kduard', 'Abel Emma')).toBeNull()
  expect(read('Aben qElfriede', 'Aben Elfriede', 'Aber Elfrida')).toBeNull()
  expect(read('Aben Q.Elfriede', 'Aben Elfriede', 'Aber Elfriede')).toBeNull()
})

test('holds a literal spelling after the close-up loses only the surname initial', () => {
  const read = (line: string) => supportedRollName('Abel Rösel', line, 'Abel Rosa', 10, [])
  expect(read('bel Rösel')).toBe('Abel Rösel')
  for (const other of ['el Rösel', 'Bel Rösel', 'bel Rösl', 'bel Rösel Anna', 'ble Rösel'])
    expect(read(other)).toBeNull()
})

test('restores case on a roll suggestion from complementary letter evidence', () => {
  const read = (page: string, line: string) => supportedRollName(page, line, 'Abel walter', 10, [])
  expect(read('Abel Welter .', 'Abel falter')).toBe('Abel Walter')
  expect(read('Abel welter .', 'Abel falter')).toBeNull()
  expect(read('Abel Welter .', 'Abel felter')).toBeNull()
  expect(read('Abel Welter .', 'Abel falter Hans')).toBeNull()
  expect(read('Adel Welter .', 'Abel falter')).toBeNull()
})

test('only accepts a doubled initial when the focused line preserves the full spelling', () => {
  const line = { text: 'Abert Wenzel', rawText: 'Abert Wenzel ', dpi: 600, confidence: 98 }
  expect(hasLiteralFrameName('Abert wWenzel', line)).toBe(true)
  for (const other of ['Abert WWenzel', 'Abert w Wenzel', 'Abert vWenzel', 'Abert wWenzl', 'Abert wWenzel Paul', 'Albert wWenzel'])
    expect(hasLiteralFrameName(other, line)).toBe(false)
  expect(hasLiteralFrameName('Abert wWenzel', { ...line, rawText: 'Abert Wenzl' })).toBe(false)
  expect(hasLiteralFrameName('Abert wWenzel', { ...line, confidence: 89 })).toBe(false)
  expect(hasLiteralFrameName('Abert wWezel', { ...line, text: 'Abert Wezel', rawText: 'Abert Wezel' })).toBe(false)
})

test('prefers a literal name supported by both scales of the same card', () => {
  const line = { text: 'Schulze Karl', rawText: 'Schulze  Karl |', dpi: 600, confidence: 92 }
  expect(hasLiteralFrameName('Schulze Karl', line)).toBe(true)
  expect(hasLiteralFrameName('Name:\\chulze Karl', line)).toBe(true)
  expect(hasLiteralFrameName('Frau chulze Karl', line)).toBe(false)
  expect(hasLiteralFrameName('chulze Karl', { ...line, confidence: 90 })).toBe(true)
  expect(hasLiteralFrameName('chulze Karl', { ...line, confidence: 80 })).toBe(false)
  expect(hasLiteralFrameName('eyer Karl', { ...line, text: 'Meyer Karl', rawText: 'Meyer Karl' })).toBe(false)
  expect(hasLiteralFrameName('Schulze Alex', { ...line, text: 'Schulze Alex', rawText: 'Schulze Alex !', confidence: 90 })).toBe(true)
  expect(hasLiteralFrameName('Bchulze Karl', line)).toBe(false)
  expect(hasLiteralFrameName('Schulze Ernst', line)).toBe(false)
  expect(hasLiteralFrameName(null, line)).toBe(false)
  expect(hasLiteralFrameName(line.text, { ...line, rawText: 'Schulke Karl' })).toBe(false)
  expect(hasLiteralFrameName(line.text, { ...line, confidence: 85 })).toBe(false)
  const typo = 'Schulze Zmil'
  expect(hasLiteralFrameName(typo, { ...line, text: typo, rawText: typo })).toBe(false)
})

test('number checks exclude adjacent rows only across clear space at both edges', () => {
  const box = { x: 619, y: 604, w: 131, h: 62 }
  const padded = { x: 603, y: 588, w: 163, h: 94 }
  const rows = new Uint32Array(94)
  const area = () => numberCheckBounds(box, (region, cutoff) => {
    expect(region).toEqual({ x: 603, y: 588, width: 163, height: 94 })
    expect(cutoff).toBe(160)
    return rows
  })
  rows.fill(7000, 32, 61)
  expect(area()).toEqual(padded)
  rows.fill(9400, 0, 3)
  const isolated = { ...padded, y: box.y, h: box.h }
  expect(area()).toEqual(isolated)
  rows[77] = 1800
  expect(area()).toEqual(padded)
  rows.fill(0, 0, 3)
  rows[77] = 0
  rows.fill(14400, 85, 91)
  expect(area()).toEqual(isolated)
  rows[16] = 800
  expect(area()).toEqual(padded)
  expect(numberCheckBounds(box, () => new Uint32Array(2))).toEqual(padded)
})

test('close-ups that include Nr. must repeat the label and complete number', () => {
  const check = (rawText: string) => compareNumberReadings('1699705',
    { rawText: 'Nr, 1 699 705', confidence: 90 }, { rawText, confidence: 91 }, true)
  expect(check('Nr. 1 699 705').comparison).toBe('agree')
  expect(check('Nr. 1 699 705').readings[0]).toMatchObject({ rawText: 'Nr, 1 699 705', digits: '1699705' })
  expect(check('Nr. 1 699 706').comparison).toBe('conflict')
  for (const text of ['1 699 705', 'Nr. ı 699 705', 'Nr.1699705', 'Nr. 1 69 705', 'Ort. 1 699 705'])
    expect(check(text).comparison).toBe('inconclusive')
  const label = { rawText: 'Nr. 1 699 705', confidence: 99 }
  expect(compareNumberReadings('1699705', label, label).comparison).toBe('inconclusive')
})

test('a damaged page separator requires two complete matching dotted close-ups', () => {
  const first = { rawText: '8.129.141', confidence: 96 }
  const confirm = (second = first, page = '8229242') => confirmedGroupedNumber(compareNumberReadings(page, first, second))
  expect(confirm()).toEqual('8129141')
  expect(confirm(first, '8129141')).toEqual('8129141')
  expect(compareNumberReadings('8229242', first, first).comparison).toBe('conflict')
  for (const rawText of ['8129141', '8 129 141', '8.129.142', '8.129.14', '8+129.141', '8.129.141.'])
    expect(confirm({ ...first, rawText })).toBeNull()
  expect(confirm({ ...first, confidence: 89 })).toBeNull()
  expect(confirmedGroupedNumber(compareNumberReadings('8129141', { ...first, rejectedSliver: true }, first))).toBeNull()
  expect(confirmedGroupedNumber(compareNumberReadings('8129141', { ...first, rawText: '8129141' }, first))).toBeNull()
})

test('joined membership labels must recur with punctuation in both close-ups', () => {
  const first = { rawText: 'Mitgl-Nr.7654321-', confidence: 93 }
  const check = (rawText: string, confidence = 95) => compareNumberReadings('7654321', first, { rawText, confidence }, 'member')
  expect(check('Mitgl-Nr.:7654321-').comparison).toBe('agree')
  expect(check('Mitgl.-Nr.:7654329').comparison).toBe('conflict')
  expect(check('Mitgl.-Nr.:7654321', 89).comparison).toBe('inconclusive')
  for (const text of ['7654321', 'Nr. 7654321', 'MitglNr7654321', 'Mitgl-Nr.7654321-5', 'Mitgl-Nr.76S4321'])
    expect(check(text).comparison).toBe('inconclusive')
  expect(compareNumberReadings('7654321', first, first).comparison).toBe('inconclusive')
})

test('number checks preserve disagreement across both close-ups', () => {
  const read = (text: string, confidence = 98) => ({ rawText: text, confidence })
  const compare = (a: string, b: string, confidence = 98) =>
    compareNumberReadings('5916572', read(a), read(b, confidence))
  expect(compare('5.916.572', '5 916 572.').comparison).toBe('agree')
  expect(compare('5 916 .572', '5 .916. 572').comparison).toBe('agree')
  expect(compare('5 916 .573', '5916572').comparison).toBe('conflict')
  for (const bad of ['5. .916.572', '5 91 6.572', '5 .91.6572', '5 .916 ..572', '5 916 572 .'])
    expect(compare(bad, '5916572').comparison).toBe('inconclusive')
  const difference = compare('5516572', '5516572')
  expect(difference.comparison).toBe('conflict')
  expect(difference.readings.map(r => r.digits)).toEqual(['5516572', '5516572'])
  expect(compare('5916572', '5516572').comparison).toBe('conflict')
  expect(compare('5916572', '5916572', 89).comparison).toBe('inconclusive')
  for (const invalid of ['5 91 65 72', '5916572 X', '59I6572', '5916', '05916572', '59165720', '1111111', '5.9.16.572']) {
    const result = compare(invalid, '5916572')
    expect(result.comparison).toBe('inconclusive')
    expect(result.readings[0]!.digits).toBeNull()
    expect(result.readings[0]!.rawText).toBe(invalid)
  }
})

test('trailing dots from the printed rule cannot mask a different first digit', () => {
  const first = { rawText: '#601372-', confidence: 91 }
  const compare = (rawText: string, confidence = 92) => compareNumberReadings('4601372', first, { rawText, confidence })
  const conflict = compare('7601372..')
  expect(conflict.comparison).toBe('conflict')
  expect(conflict.readings[1]).toMatchObject({ digits: '7601372', rawText: '7601372..', confidence: 92 })
  expect(compare('4601372...').comparison).toBe('inconclusive')
  expect(compare('7601372..', 89).readings[1]?.digits).toBeNull()
  for (const raw of ['..7601372', '7601..372', '760137..', '7.60.1372..', '7601372..8', '760I372..'])
    expect(compare(raw).readings[1]?.digits).toBeNull()
})

test.skipIf(renderer?.kind !== 'pdftoppm' || !resolveLanguageModelPath('deu'))('number checks read the original PDF without changing page evidence or saving strips', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nsdap-numbers-'))
  try {
    const pdf = join(dir, 'numbers.pdf')
    const text = 'BT /F 12 Tf 100 650 Td (Nr.) Tj 45 0 Td (5916572) Tj 65 0 Td (Aufn.) Tj ET'
    writePdf(pdf, [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    ])
    const original = await readOriginalFrame(pdf, 1, 'deu', 200)
    const checked = await readOriginalFrame(pdf, 1, 'deu', 200, { readNumbers: true })
    expect(original.ocr?.numbers).toHaveLength(1)
    expect(original.ocr?.numbers[0]).not.toHaveProperty('check')
    const { check, ...page } = checked.ocr!.numbers[0]!
    expect(page).toEqual(original.ocr?.numbers[0])
    expect(check?.readings.map(r => r.dpi)).toEqual([300, 600])
    expect(check?.readings.map(r => r.pngSha256)).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/), expect.stringMatching(/^[a-f0-9]{64}$/)])
    expect(check!.readings[0]!.pngSha256).not.toBe(check!.readings[1]!.pngSha256)
    expect(check?.readings.map(r => r.digits)).toEqual(['5916572', '5916572'])
    // Neither a plain digit sequence nor a disagreeing one establishes
    // a damaged label or both printed separators.
    const windows = [
      { ...page, joinedLabel: 'MitglNr25916572', requiresCheck: true as const },
      { ...page, groupedWord: '5+916.572', requiresCheck: true as const },
      { ...page, groupedWord: '5+916.577', requiresCheck: true as const, digits: '5916577' },
      { ...page, readmissionHeading: 'Wiederaufn.', requiresCheck: true as const },
    ]
    const result = await readFrameNumbers(pdf, 1, 200, windows, original.bytes)
    expect(result.numbers).toEqual([])
    expect(result.unresolvedNumbers.map(n => n.check.comparison)).toEqual(['inconclusive', 'agree', 'conflict', 'agree'])
    for (const [index, { check: rejected, ...window }] of result.unresolvedNumbers.entries()) {
      expect(window).toEqual(windows[index])
      expect(rejected.readings.map(r => r.pngSha256)).toEqual(check?.readings.map(r => r.pngSha256))
    }
    expect(readdirSync(dir)).toEqual(['numbers.pdf'])
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)

test('a heading suggestion needs two comparable readings and independent pages on both sides', () => {
  const entries = [70, 90, 99, 101, 105, 125].map(page => ({ page, surname: 'Adler' }))
  const low = { rawText: 'Adher', confidence: 96, dpi: 300 }
  const high = { ...low, dpi: 600 }
  expect(headingSuggestion(low, high, 'Adler', 100, entries)).toBe('Adler')
  expect(headingSuggestion(low, high, 'Adler', 100, [...entries, { page: 100, surname: 'Adher' }])).toBe('Adler')
  for (const other of [
    entries.slice(1), entries.map((e, i) => ({ ...e, page: 105 + i })),
    entries.map(e => ({ ...e, page: 99 })), [...entries.slice(1), { page: 100, surname: 'Adler' }],
    [...entries, { page: 105, surname: 'Adlar' }], [...entries, { page: 111, surname: 'Adher' }],
  ])
    expect(headingSuggestion(low, high, 'Adler', 100, other)).toBeUndefined()
  for (const patch of [
    { dpi: 300 }, { rawText: 'Adler Emil' }, { rawText: 'Adbar' }, { rawText: 'Alder' },
    { rawText: 'Abler.' }, { rawText: 'Edler' }, { confidence: 77 },
  ])
    expect(headingSuggestion(low, { ...high, ...patch }, 'Adler', 100, entries)).toBeUndefined()
  const cleaned = { rawText: 'Adlar', confidence: 92 }
  expect(headingSuggestion({ ...low, cleaned }, { ...high, cleaned }, 'Adler', 100, entries)).toBeUndefined()
  const same = { rawText: 'Adher', confidence: 95 }
  expect(headingSuggestion({ ...low, cleaned: same }, { ...high, cleaned: same }, 'Adler', 100, entries)).toBe('Adler')
  expect(headingSuggestion(low, high, 'Adlar', 100, entries)).toBeUndefined()
})

test('preserve the stronger handwriting reading and keep both sets of evidence', () => {
  const initialBounds = { x: 800, y: 100, w: 620, h: 95 }
  const bounds = { ...initialBounds, h: 125 }
  const check = { bounds, initialBounds, first: 193, last: 200, bands: 7 }
  const read = (text: string, contextText: string) => ({
    bounds, line: { text, rawText: text, confidence: 90, dpi: 600 }, contextText,
  })
  const initial = { ...read('Adolph Hrinrich', 'Adolph Heinrich'), bounds: initialBounds }
  const aligned = read('Adolph Gainerih', 'Adolph Gainerih')
  const kept = compareHandwritingRows(initial, aligned, check)
  expect(kept.contextText).toBe('Adolph Heinrich')
  expect(kept.bounds).toBe(initialBounds)
  expect(kept.dividerCheck.alternate).toBe(aligned)
  expect(kept.dividerCheck.selected).toBe(false)
  const improved = read('Adolph Heinrich', 'Adolph Heinrich')
  const selected = compareHandwritingRows(initial, improved, check)
  expect(selected.bounds).toBe(bounds)
  expect(selected.dividerCheck.selected).toBe(true)
  expect(selected.dividerCheck.alternate).toBe(initial)
  expect(compareHandwritingRows(initial, { ...aligned, line: null }, check).dividerCheck.selected).toBe(false)
  expect(compareHandwritingRows({ ...initial, line: null }, aligned, check).dividerCheck.selected).toBe(true)
})

test('two raw readings protect a shared ending against distant dictionary guesses', () => {
  const bounds = { x: 80, y: 45, w: 320, h: 55 }
  const line = (rawText: string, confidence = 95) => ({ text: rawText, rawText, confidence, dpi: 600 })
  const pair = {
    position: 1 as const, bounds, text: null,
    line: line('Sommer einulf'), contextText: 'Sommer einulf',
    handwriting: { bounds, line: line('Sommer Feinulf'), contextText: 'S o m m e r Helmut' },
  }
  const result = checkNameEnding(pair)
  expect(result.contextText).toBeNull()
  expect(result.handwriting?.contextText).toBeNull()
  expect(result.endingCheck).toEqual({ suffix: 'einulf', initialPrint: 'Sommer einulf', initialHandwriting: 'S o m m e r Helmut' })
  expect(result.handwriting?.line).toEqual(pair.handwriting.line)
  expect(pair.handwriting.contextText).toBe('S o m m e r Helmut')
  const close = { ...pair, line: line('Sommer Teendert'), contextText: 'Sommer Leendert',
    handwriting: { bounds, line: line('Sommer Beendert'), contextText: 'Sommer Leendert' } }
  expect(checkNameEnding(close)).toBe(close)
  const supported = { ...pair, text: 'Sommer Helmut' }
  expect(checkNameEnding(supported)).toBe(supported)
  const partial = { ...pair, handwriting: { ...pair.handwriting, contextText: 'Sommer Reinulf' } }
  expect(checkNameEnding(partial)).toBe(partial)
  for (const other of ['Sommer Harald', 'Sommer Feinulf H.', 'Sommer einulf.', 'Sommer XFeinulf', 'Sommer Abelf'])
    expect(checkNameEnding({ ...pair, handwriting: { ...pair.handwriting, line: line(other) } }).endingCheck).toBeUndefined()
  expect(checkNameEnding({ ...pair, line: line('Sommer einulf', 84) }).endingCheck).toBeUndefined()
  expect(checkNameEnding({ ...pair, handwriting: undefined }).endingCheck).toBeUndefined()
  expect(checkNameEnding({ ...pair, atFilmEdge: true }).endingCheck).toBeUndefined()
})

test('keep a literal final word when both models and the page support the same pair', () => {
  const bounds = { x: 80, y: 45, w: 320, h: 55 }
  const line = (rawText: string) => ({ text: rawText, rawText, confidence: 96, dpi: 600 })
  const pair = {
    position: 1 as const, bounds, text: 'Näme- Sommer. Hilla',
    line: line('Sormer, Hilla'), contextText: 'Sommer Willi',
    handwriting: { bounds, line: line('Sommer Hilla'), contextText: 'Sommer Willi' },
  }
  const result = checkNameEnding(pair)
  expect(result.contextText).toBe('Sommer Hilla')
  expect(result.handwriting?.contextText).toBe('Sommer Hilla')
  expect(result.endingCheck?.initialPrint).toBe('Sommer Willi')
  const uncertain = checkNameEnding({ ...pair, text: 'Sommer Hilda' })
  expect(uncertain.contextText).toBeNull()
  expect(uncertain.handwriting?.contextText).toBeNull()
  const different = checkNameEnding({ ...pair, contextText: 'Sander Willi' })
  expect(different.contextText).toBeNull()
  expect(different.handwriting?.contextText).toBe('Sommer Hilla')
})

test('two raw trailing letters prevent a shared shortened name from looking complete', () => {
  const bounds = { x: 80, y: 45, w: 320, h: 55 }
  const contextText = 'Sommer Eri'
  const line = (rawText: string, confidence = 95) => ({ text: contextText, rawText, confidence, dpi: 600 })
  const pair = {
    position: 1 as const, bounds, text: 'Sommera .Er1.a', contextText, line: line('Sommer Eri u'),
    handwriting: { bounds, contextText, line: line('Sommer  Eri a') },
  }
  const result = checkTrailingLetters(pair)
  expect(result.contextText).toBeNull()
  expect(result.handwriting?.contextText).toBeNull()
  expect(result.trailingLetters).toEqual({ print: 'u', handwriting: 'a', initialPrint: contextText, initialHandwriting: contextText })
  expect(result.line).toBe(pair.line)
  expect(result.handwriting?.line).toBe(pair.handwriting.line)
  const variant = { ...pair.handwriting, line: { ...line('Sommer Eri A'), text: 'Sommer Eri Ei' }, contextText: 'Sommer Eri Ei' }
  expect(checkTrailingLetters({ ...pair, handwriting: variant }).handwriting?.contextText).toBeNull()
  for (const raw of ['Sommer Eri', 'Sommer Eri H.', 'Sommer Eri Wo', 'Sommer Eri |', 'Sommer Eva a', 'Meyer Eri u'])
    expect(checkTrailingLetters({ ...pair, line: line(raw) }).trailingLetters).toBeUndefined()
  expect(checkTrailingLetters({ ...pair, handwriting: undefined }).trailingLetters).toBeUndefined()
  expect(checkTrailingLetters({ ...pair, line: line('Sommer Eri u', 89) }).trailingLetters).toBeUndefined()
  expect(checkTrailingLetters({ ...pair, text: contextText }).trailingLetters).toBeUndefined()
  expect(checkTrailingLetters({ ...pair, contextText: 'Sommer Erika' }).trailingLetters).toBeUndefined()
  expect(hasLiteralFrameName('Sommer Karl', { ...line('Sommer Karl e'), text: 'Sommer Karl' })).toBe(false)
})

test('flags agreement introduced by roll context on the same card', () => {
  const bounds = { x: 80, y: 45, w: 320, h: 55 }
  const line = (text: string) => ({ text, rawText: text, confidence: 96, dpi: 600 })
  const contextText = 'Sommer Alma'
  const pair = {
    position: 1 as const, bounds, text: 'Sommer Alan', line: line('Sonmer Alam'), contextText,
    handwriting: { bounds, line: line('Sommer Alam'), contextText },
  }
  expect(contextOnlyAgreement(pair)).toBe(true)
  expect(contextOnlyAgreement({ ...pair, text: contextText })).toBe(false)
  expect(contextOnlyAgreement({ ...pair, line: line(contextText) })).toBe(false)
  expect(contextOnlyAgreement({ ...pair, handwriting: { ...pair.handwriting, line: line(contextText) } })).toBe(false)
  expect(contextOnlyAgreement({ ...pair, handwriting: { ...pair.handwriting, contextText: 'Sommer Adam' } })).toBe(false)
  expect(contextOnlyAgreement({ ...pair, handwriting: undefined })).toBe(false)
  expect(contextOnlyAgreement({ ...pair, contextText: null, handwriting: { ...pair.handwriting, contextText: null } })).toBe(false)
  const check = { bounds, initialContextText: 'Sommer Alan', line: line(contextText), selected: true }
  expect(contextOnlyAgreement({ ...pair, typedCheck: { ...check, part: 'pair' } })).toBe(false)
  expect(contextOnlyAgreement({ ...pair, typedCheck: { ...check, part: 'given', line: line('Alma') } })).toBe(true)
  expect(contextOnlyAgreement({ ...pair, typedRow: { ...check, text: pair.text } })).toBe(false)
  expect(contextOnlyAgreement({ ...pair, surnameCheck: check })).toBe(true)
})

test.skipIf(renderer?.kind !== 'pdftoppm' || !resolveLanguageModelPath('deu'))('a faint stroke above the name extends only its own card in both readers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nsdap-ascender-'))
  try {
    const pdf = join(dir, 'ascender.pdf')
    // A pale 1.5 pt stroke reaches above the first field without changing the heading.
    const text = 'BT /F 10 Tf 100 680 Td (Name:     Bauer Heinrich) Tj 0 -320 Td (Name:     Keller Franz) Tj ET 0.65 g 168 698 1.5 10 re f'
    writePdf(pdf, [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    ])
    using handwriting = OcrModel.load(resolveLanguageModelPath('deu')!)
    const frame = await readOriginalFrame(pdf, 1, 'deu', 200, { readNames: true, handwriting })
    const [upper, lower] = frame.ocr!.names
    const initial = upper!.initialBounds!
    expect(upper!.bounds.y).toBeLessThan(initial.y)
    expect(upper!.bounds.y + upper!.bounds.h).toBe(initial.y + initial.h)
    expect(upper!.handwriting!.bounds.y).toBe(upper!.bounds.y)
    expect(lower!.initialBounds).toBeUndefined()
    expect(frame.ocr!.names.map(n => n.line?.text)).toEqual(['Bauer Heinrich', 'Keller Franz'])
    expect(readdirSync(dir)).toEqual(['ascender.pdf'])
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)

test.skipIf(renderer?.kind !== 'pdftoppm' || !resolveLanguageModelPath('deu'))('focused name readings keep the whole-page text and both positions without files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nsdap-names-'))
  try {
    const pdf = join(dir, 'names.pdf')
    const text = 'BT /F 10 Tf 100 680 Td (Name:     Bauer Heinrich) Tj 0 -320 Td (Name:     Keller Franz) Tj ET'
    writePdf(pdf, [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F 4 0 R >> >> /Contents 5 0 R >>',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
      `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    ])
    const compared = await readOriginalFrame(pdf, 1, 'deu', 200, { readNames: true })
    expect(compared.ocr?.text).toContain('Bauer Heinrich')
    expect(compared.ocr?.text).toContain('Keller Franz')
    expect(compared.ocr?.names.map(n => [n.position, n.text])).toEqual([[1, 'Bauer Heinrich'], [2, 'Keller Franz']])
    expect(compared.ocr?.names.map(n => [n.position, n.line?.text])).toEqual([[1, 'Bauer Heinrich'], [2, 'Keller Franz']])
    expect(compared.ocr?.names.some(n => 'contextText' in n)).toBe(false)
    const pageSurnames = [1, 2, 3].map(page => ({ page, surname: 'Bauer' }))
    expect(compared.ocr?.names.some(n => 'handwriting' in n)).toBe(false)
    const [edge] = await readFrameNames(pdf, 1, 200, [{ ...compared.ocr!.names[0]!, atFilmEdge: true }], pageSurnames)
    expect(edge?.line?.text).toBe('Bauer Heinrich')
    expect(edge?.contextText).toBeUndefined()
    // Reuse the installed fixture model to test the independent path.
    using handwriting = OcrModel.load(resolveLanguageModelPath('deu')!)
    const roll = await readOriginalFrame(pdf, 1, 'deu', 200, { pageSurnames, handwriting })
    expect(roll.ocr?.names.map(n => n.handwriting?.line?.text)).toEqual(['Bauer Heinrich', 'Keller Franz'])
    expect(roll.ocr?.names.map(n => n.handwriting?.contextText)).toEqual(['Bauer Heinrich', 'Keller Franz'])
    for (const name of roll.ocr!.names) {
      expect(name.contextOnlyAgreement).toBe(false)
      expect(name.handwriting!.bounds.x).toBeGreaterThan(name.bounds.x)
      expect(name.handwriting!.line?.dpi).toBe(600)
      const hand = await renderFieldBytes(pdf, 1, name.handwriting!.bounds, 200)
      const print = await renderFieldBytes(pdf, 1, name.bounds, 200)
      expect(name.handwriting!.line?.pngSha256).toBe(Bun.SHA256.hash(hand!, 'hex'))
      expect(name.line?.pngSha256).toBe(Bun.SHA256.hash(print!, 'hex'))
    }
    expect(roll.ocr?.names.map(n => n.contextText)).toEqual(['Bauer Heinrich', 'Keller Franz'])
    expect(roll.ocr?.names.map(({ position, line }) => ({ position, line })))
      .toEqual(compared.ocr?.names.map(({ position, line }) => ({ position, line })))
    expect(roll.ocr?.text).toBe(compared.ocr?.text)
    expect(readdirSync(dir)).toEqual(['names.pdf'])
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30000)

test('protects compound surnames and titles when both scales retain punctuation', () => {
  const agreed = (whole: string, text = whole, rawText = 'me: ‚' + text, confidence = 94) =>
    hasLiteralFrameName(whole, { text, rawText, confidence, dpi: 600 })
  expect(agreed('Meyer - Wolf Paul')).toBe(true)
  expect(agreed('Meyer - Wolf Paul', 'Meyer Wolf Paul')).toBe(false)
  expect(agreed('Meyer - Wolf Paul', 'Meyer - Wolf Paul', 'Meyer Wolf Paul')).toBe(false)
  expect(agreed('Meyer - Wolf Pzul')).toBe(false)
  expect(agreed('Meyer - Wolf Paul', undefined, undefined, 89)).toBe(false)
  expect(agreed('Meyer - Wolf Paul Berlin')).toBe(false)
  expect(agreed('Meyer Paul Dipl.Ing.')).toBe(true)
  expect(agreed('Meyer Paul Dipl.-Ing.')).toBe(true)
  expect(agreed('Meyer Paul Dipl. Ing.')).toBe(true)
  expect(agreed('Meyer Paul Dipl.Ing')).toBe(false)
  expect(agreed('Meyer Paul Dipl.Ing.', 'Meyer Paul Dipl.Ing')).toBe(false)
  expect(agreed('Meyer Pzul Dipl.Ing.')).toBe(false)
})

test('an agreed title cannot make the decoder respell the given name', () => {
  const title = (whole: string, text = whole, confidence = 96) =>
    hasLiteralFrameName(whole, { text, rawText: '‚' + text + ' |', confidence, dpi: 600 })
  expect(title('Bauer Carl Dr.')).toBe(true)
  expect(title('Bauer Carl Heinz Dr.')).toBe(true)
  expect(title('Bauer Karl Dr.', 'Bauer Carl Dr.')).toBe(false)
  expect(title('Bauer Carl', 'Bauer Carl Dr.')).toBe(false)
  expect(title('Bauer Carl Dr.', 'Bauer Carl Dr.', 89)).toBe(false)
  expect(title('Bauer Cxrl Dr.')).toBe(false)
  expect(title('Bauer Carl Dr. II')).toBe(false)
  expect(title('Bauer Carl Drx')).toBe(false)
})

test('isolates a disputed given initial only when both surname readings support the repair', () => {
  const pages = [3, 4, 6, 13, 15, 17].map(page => ({ page, surname: 'Rosenberg' }))
  const check = (whole: string, text: string, context: string, entries = pages, confidence = 95) =>
    typedGivenCheck(whole, { text, rawText: text, dpi: 600, confidence }, context, 10, entries)
  expect(check('Baver Erich', 'Bauer Urich', 'Bauer Ulrich')).toEqual({ given: 'Erich', expected: 'Bauer Erich' })
  expect(check('Baver Erich', 'Bauer Urich', 'Bauer Ulrich', pages, 89)).toBeNull()
  expect(check('Baver Erich', 'Bauer Ulrich', 'Bauer Ulrich')).toBeNull()
  expect(check('Baver Erich', 'Bauer Urich', 'Bauer Walter')).toBeNull()
  expect(check('Baver Erich II', 'Bauer Urich', 'Bauer Ulrich')).toBeNull()
  expect(check('Baver Erich', 'Bauer Urich II', 'Bauer Ulrich')).toBeNull()
  expect(check('Baver Erich', 'Bauer Urich', 'Bauer Ulrich II')).toBeNull()
  expect(check('Baver Erich', 'Bauer Urich', 'Bauer Ulrich', [{ page: 8, surname: 'Baver' }])).toBeNull()
  expect(check('Mayer Erich', 'Bauer Urich', 'Bauer Ulrich')).toBeNull()
  expect(check('Xxxenberg Oswald', 'osenberg Dswald', 'Rosenberg Ewald')).toEqual({ given: 'Oswald', expected: 'Rosenberg Oswald' })
  expect(check('Xxxenberg Oswald', 'osenberg Dswald', 'Rosenberg Ewald', [])).toBeNull()
  expect(check('Xxxenberg Oswald', 'osenberg Dswald', 'Rosenberg Ewald', [...pages, { page: 4, surname: 'Posenberg' }])).toBeNull()
  expect(check('Xxxenberg Oswald', 'osenberg Dswald', 'Rosenberg Ewald', [...pages, { page: 7, surname: 'Posenberg' }])).toBeNull()
})

test('rechecks a dropped surname ending only when both scales retain it', () => {
  const check = (focused: string, context = 'Schneider Alfred', confidence = 94) =>
    typedLiteralCheck('Schneidere Alfred', { text: focused, rawText: focused, confidence, dpi: 600 }, context)
  expect(check('Schneidexe Alfred')).toEqual({ expected: 'Schneidere Alfred', minimum: 95, dpi: 600 })
  expect(check('Schneidexe Alfred', 'Schneider Alfred', 89)).toBeNull()
  expect(check('Schneider Alfred')).toBeNull()
  expect(check('Schneidexy Alfred')).toBeNull()
  expect(check('Schneidexe Albert')).toBeNull()
  expect(check('Schneidexe Alfred', 'Schneider Albert')).toBeNull()
  expect(check('Schneidexe Alfred', 'Schneider Alfred II')).toBeNull()
  expect(check('Schneidexe Alfred', 'Schneid Alfred')).toBeNull()
})

test('checks a long uncommon given name against uncorrected letters on the card', () => {
  const check = (focused: string, rawText = focused, whole = 'Schneider Renatus,') =>
    typedLiteralCheck(whole, { text: focused, rawText, confidence: 92, dpi: 600 }, 'Schneider Renate')
  const expected = { expected: 'Schneider Renatus', minimum: 95, dpi: 300 }
  expect(check('Schneider Renatus')).toEqual(expected)
  expect(check('ımes. SChneider Renatus')).toEqual(expected)
  expect(check('SChneider Renatus', 'SChneider Renatus', 'SChneider Renatus,')).toEqual(expected)
  expect(check('Schneider Renatus', 'Schneider Renate')).toBeNull()
  expect(check('Schneider Renate')).toBeNull()
  expect(check('Schneider Renatus Dr.')).toBeNull()
  expect(check('Schneider Renatus', 'Schneider Renatus', 'Schneider Renatus H.')).toBeNull()
  expect(check('Schneiter Renatus')).toBeNull()
  expect(check('Frau Schneider Renatus')).toBeNull()
  expect(check('Schneider Renata', 'Schneider Renata', 'Schneider Renata,')).toBeNull()
  expect(check('Schneider Tenate', 'Schneider Tenate', 'Schneider Tenate,')).toBeNull()
  expect(check('Schneider Holger', 'Schneider Holger', 'Schneider Holger,')).toBeNull()
})

test('checks a shortened surname against the same literal pair on the aligned row', () => {
  const text = 'Steinberg Rosa'
  const check = (page = '. Steinberg RoSa —', row = 'Steinberg RoSa', candidate = 'Stein Rosa', confidence = 86, rawText = text) =>
    typedPairCheck(page, row, { text, rawText, confidence, dpi: 600 }, candidate)
  expect(check()).toEqual({ expected: text, minimum: 95 })
  expect(check('Steinberg Rosa', 'Steinberg Rosa')).toEqual(check())
  expect(check(undefined, undefined, undefined, 84)).toBeNull()
  expect(check(undefined, undefined, undefined, 99, 'Steinberger Rosa')).toBeNull()
  for (const page of ['Dr. Steinberg RoSa', 'Steinberg RoSa II', 'Steinberg RoSa H.', 'Steinberg RoSa-', 'Steinberg RoSe'])
    expect(check(page)).toBeNull()
  for (const context of ['Steinber Rosa', 'Steiner Rosa', 'Stein Rose', 'Stein Rosa I'])
    expect(check(undefined, undefined, context)).toBeNull()
  expect(check(undefined, 'Steinber RoSa')).toBeNull()
})

test('checks a legible aligned pair when the close-up fused both names after a form label', () => {
  const row = 'Steinberger Annemarie'
  const check = (page = 'w.. ' + row, text = 'me Steinbermerannermie', confidence = 50, candidate = text) =>
    typedPairCheck(page, row, { text, rawText: text, confidence, dpi: 600 }, candidate)
  expect(check()).toEqual({ expected: row, minimum: 95 })
  for (const page of ['Frau ' + row, 'H. ' + row, row + ' I', 'w.. Steinberger Marie'])
    expect(check(page)).toBeNull()
  for (const reading of ['von Steinbergerannemarie', 'me Steina', 'me Albertannemarie', 'me Steinberger Anna', 'me Steinbergerannemarie II'])
    expect(check(undefined, reading)).toBeNull()
  expect(check(undefined, undefined, 95)).toBeNull()
  expect(check(undefined, undefined, 50, 'Steinberger Anna')).toBeNull()
})

test('a lost initial needs a matching typed pair at both close-up scales', () => {
  const row = 'Sommer lse'
  const line = { text: 'Sommer dlse', rawText: 'Sommer dlse ', confidence: 90, dpi: 600 }
  const tight = { text: 'Sommer Jlse', rawText: ' ‚Sommer Jlse |', confidence: 90, dpi: 600 }
  const check = (alternate = tight, whole = row, wide = line) =>
    typedPairCheck(whole, row, wide, wide.text, alternate)
  const pair = check()
  expect(pair?.expected).toBe('Sommer Jlse')
  const retry = { ...tight, dpi: 300, confidence: 89, rawText: '‚Sommer Jlse ' }
  expect(confirmsTypedSurname(pair!, retry)).toBe(true)
  expect(confirmsTypedSurname(pair!, { ...retry, text: 'Sommer Ilse' })).toBe(false)
  expect(confirmsTypedSurname(pair!, { ...retry, confidence: 80 })).toBe(false)
  expect(check({ ...tight, dpi: 300 })).toBeNull()
  expect(check({ ...tight, rawText: 'Sommer Ilse' })).toBeNull()
  expect(check({ ...tight, confidence: 75 })).toBeNull()
  expect(check(tight, 'Sommer Ilse')).toBeNull()
  for (const text of ['Sommer Else', 'Sommer Ilse', 'Sommer dlse Marie', 'Somer dlse', 'Sommer dlso'])
    expect(check(tight, row, { ...line, text, rawText: text })).toBeNull()
  const unknown = { text: 'Sommer dxxy', rawText: 'Sommer dxxy', confidence: 95, dpi: 600 }
  expect(typedPairCheck('Sommer xxy', 'Sommer xxy', unknown, unknown.text,
    { ...tight, text: 'Sommer Jxxy', rawText: 'Sommer Jxxy' })).toBeNull()
})

test('confirm a page J against its hook when context proposes I', () => {
  const size = { width: 2300, height: 3000 }
  const field = { x: 450, y: 840, w: 690, h: 127 }
  const word = (text: string, left: number) => ({ text, left, width: text.length * 20, height: 60, top: 890, conf: 95 })
  const words = [word('Name:', 420), word('Ahl', 590), word('Jngrid', 850)]
  const line = { text: 'Ahl_ yngrid', rawText: 'me: Ahl_ _ yngrid', confidence: 73, dpi: 600 }
  const check = (close = line, proposal = 'Ahl Ingrid', boxes = words, serif = false, page = 'Ahl Jngrid') =>
    printedPageInitial(boxes, field, size, page, close, proposal, ({ w, y }) => {
      const ink = new Uint32Array(w).fill(850, 19, 22)
      if (y === 890)
        return ink.fill(330, 23, 26)
      ink.fill(700, 9, 14)
      return serif ? ink.fill(350, 23, 26) : ink
    })
  expect(check()).toBe('Ahl Jngrid')
  expect(check(line, 'Ahl Ingrid', words, true)).toBeNull()
  expect(check(line, 'Ahl Ingrid', words, false, 'Ahl Ingrid')).toBeNull()
  expect(check(line, 'Ahl Ingrid', [words[0]!, words[1]!, word('Jngrid', 850), word('II', 1000)])).toBeNull()
  expect(check(line, 'Ahl Ingrid', [words[0]!, words[1]!, { ...words[2]!, conf: 72 }])).toBeNull()
  for (const text of ['Ahl Inge', 'Abl yngrid', 'Ahl yngrid II', 'Ahl yngrid,', 'Ahl Jugrid'])
    expect(check({ ...line, text, rawText: text })).toBeNull()
  expect(check({ ...line, rawText: 'Ahl Inge' })).toBeNull()
  expect(check(line, 'Ahl Inge')).toBeNull()
  const labeled = { text: 'ımc: Ahl Ingrid', rawText: 'ımc: Ahl  Ingrid', confidence: 92, dpi: 600 }
  expect(check(labeled, 'ımc: Ahler Ignaz')).toBe('Ahl Jngrid')
  expect(check(labeled, 'Ahler Ignaz')).toBeNull()
})

test('isolate a printed J missing from the page when every pass agrees on the family', () => {
  const check = (whole = 'Sommer rmgurd', text = 'Sommer Jrngurd', candidate = 'Sommer Irmgard', confidence = 88, rawText = text) =>
    typedGivenCheck(whole, { text, rawText, confidence, dpi: 600 }, candidate, 20, [])
  expect(check()).toEqual({ given: 'Jrmgard', expected: 'Sommer Jrmgard' })
  for (const page of ['Sommer Irmgard', 'Sommer rmgurd.', 'Sommer rmxurd', 'Sommer rmgurd II', 'Somme rmgurd'])
    expect(check(page)).toBeNull()
  for (const text of ['Sommer Irmgurd', 'Sommer Jrngart', 'Sommer Jrngurd II', 'Somme Jrngurd'])
    expect(check(undefined, text)).toBeNull()
  for (const candidate of ['Somme Irmgard', 'Sommer Irma', 'Sommer Irmgard I', 'Sommer Irmgurd'])
    expect(check(undefined, undefined, candidate)).toBeNull()
  expect(check(undefined, undefined, undefined, 72)).toBeNull()
  expect(check(undefined, undefined, undefined, 90, 'Sommer Irmgard')).toBeNull()
})

test('a third scale resolves ambiguous upright strokes only with the complete typed pair', () => {
  const probe = (page: string, given: string, confidence = 92, suggested = given) =>
    typedStrokeCheck('Sommer ' + page, { text: 'Sommer ' + given, rawText: 'Sommer ' + given, confidence, dpi: 600 }, 'Sommer ' + suggested)
  const read = (text: string, rawText = text, confidence = 96) => ({ text, rawText, confidence, dpi: 300 })
  const probeLisa = probe('TIisa.', 'Iisa')!
  expect(probeLisa).toBeTruthy()
  expect(confirmsTypedStrokes(probeLisa, read('Sommer Lisa', 'Sommer Lisa. -', 90))).toBe(true)
  expect(confirmsTypedStrokes(probe('01lga', '01ga')!, read('Sommer Olga'))).toBe(true)
  expect(confirmsTypedStrokes(probe('lse', '11se')!, read('Sommer Ilse'))).toBe(true)
  for (const text of ['Sommer Elsa', 'Sommer Lise', 'Sömmer Lisa', 'Sommer Iisa', 'Sommer Liza', 'Sommer Lisa II'])
    expect(confirmsTypedStrokes(probeLisa, read(text))).toBe(false)
  expect(confirmsTypedStrokes(probeLisa, read('Sommer Lisa', 'Sommer Lisa a'))).toBe(false)
  expect(confirmsTypedStrokes(probeLisa, read('Sommer Lisa', 'Sommer Lisa', 89))).toBe(false)
  expect(probe('Lisa', 'Lisa')).toBeNull()
  expect(probe('TIisa.', 'Iisa', 85)).toBeNull()
  expect(probe('TIisa.', 'Iisa', 96, 'Elsa')).toBeNull()
  for (const page of ['Lisa I', 'T1ise', 'Lise', 'TIisa Rose', 'isa', 'Anna', 'Tisa', 'LLLIsa'])
    expect(probe(page, 'Iisa')).toBeNull()
})

test('separates a fused form heading only when both scales preserve every letter', () => {
  const line = (rawText: string, confidence = 79, dpi = 300) => ({ rawText, text: rawText, confidence, dpi })
  const first = line('tame:SCHeuer  Maria ', 79, 600)
  const read = (raw: string, page: string | null = null, confidence = 78) =>
    confirmedLabelPair(page, first, line(raw, confidence))
  expect(confirmedLabelPair(null, first, first)).toBeNull()
  expect(read('iameScheuer Maria')).toBe('Scheuer Maria')
  expect(read('Scheuer Maria', 'Scheuer Maria', 98)).toBe('Scheuer Maria')
  expect(read('Scheuer Maria', 'Scheuer Maria', 89)).toBeNull()
  expect(read('Scheuer Maria I', 'Scheuer Maria', 99)).toBeNull()
  expect(read('Scheuer Maria', 'Scheuer Marie', 99)).toBeNull()
  expect(read('ume:..‚ScHeuer Maria', 'Scheuer Maria')).toBe('Scheuer Maria')
  expect(read('ume:..‚ScHeuer Maria')).toBeNull()
  expect(read('iameScheuer Maria', 'Scheuer Marie')).toBeNull()
  expect(read('iameScheuer Maria', null, 69)).toBeNull()
  for (const raw of ['iameSchaeur Maria', 'iameScheuer Marie', 'iameScheuer Maria II', 'Scheuer Maria', 'Frau:Scheuer Maria'])
    expect(read(raw)).toBeNull()
  expect(confirmedLabelPair(null, line('tame:Scheuer Mnrxa', 79, 600), line('iameScheuer Mnrxa'))).toBeNull()
  expect(confirmedLabelPair(null, line('tame:Scheuer Maria II', 79, 600), line('iameScheuer Maria'))).toBeNull()
})

test('a third scale can confirm a typed surname without dropping a competing name', () => {
  const pages = [4, 7, 9, 12, 14, 15].map(page => ({ page, surname: 'Bauer' }))
  const check = (whole: string, focused: string, candidate: string, entries = pages) =>
    typedSurnameCheck(whole, focused, candidate, 10, entries)
  expect(check('Bauer Anna', 'Bauer Anna', 'Bauer Anna')).toBeNull()
  expect(check('Bauer Anna', 'Bader Anna', 'Bader Anna')).toEqual({ expected: 'Bauer Anna', minimum: 85 })
  expect(check('Bauer Anna', 'Bader Anna', 'Bader Anna', pages.slice(0, 3))).toBeNull()
  const few = pages.slice(1, 5)
  expect(check('Bauer Anna', 'Bader Anna', 'Bader Anna', few)).toEqual({ expected: 'Bauer Anna', minimum: 90 })
  expect(check('Bauer Anna', 'Bader Anna', 'Bader Anna', [...few, { page: 7, surname: 'Bader' }])).toBeNull()
  expect(check('Bauer Anna', 'Bader Anna', 'Bader Anna', [...few, few[0]!, few[1]!])).toEqual({ expected: 'Bauer Anna', minimum: 90 })
  expect(check('Bauer Anna', 'Bader Anne', 'Bader Anna')).toBeNull()
  expect(check('Bauer Anna', 'Bader Anna', 'Bauer Anne')).toBeNull()
  expect(check('Bauer Anna', 'Baden Anna', 'Baden Anna')).toBeNull()
  expect(check('Bauer Anna', 'Bader Anna', 'Bader Anna II')).toBeNull()
  expect(check('Bauer Anna', 'Bader Anna II', 'Bader Anna')).toBeNull()
  expect(check('Bauer Anxa', 'Bader Anxa', 'Bader Anna')).toBeNull()
  expect(check('Bauer Anna', 'Bader Anna', 'Bader Anna', [{ page: 10, surname: 'Bauer' }, pages[0]!])).toBeNull()
  expect(check('rosenheim Paul', 'Rosenheinm Paul', 'Rosenheinm Paul', [])).toBeNull()
  expect(check('Rosenheim Paul', 'Rosenhein Paul', 'Rosenhein Paul', [])).toEqual({ expected: 'Rosenheim Paul', minimum: 95 })
  expect(check('Rosenheim Paul', 'Rosenhein Paul', 'Rosenhein Paul', [{ page: 12, surname: 'Rosenhein' }])).toBeNull()
  expect(check('Bauer Hans', 'bauer Kans', 'bauer Hans')).toEqual({ expected: 'Bauer Hans', minimum: 85 })
})

test('confirmation requires a literal pair without other letters or suffixes', () => {
  const expected = { expected: 'Meyer Franz', minimum: 90 }
  const accept = (rawText: string, confidence = 98, text = 'Meyer Franz') =>
    confirmsTypedSurname(expected, { text, rawText, confidence, dpi: 300 })
  expect(accept('„Meyer Franz |')).toBe(true)
  expect(accept('Meyer Franz II')).toBe(false)
  expect(accept('Meier Franz')).toBe(false)
  expect(accept('Meyer Franz', 89)).toBe(false)
  expect(accept('Meyer Franz', 98, 'Meyer Fritz')).toBe(false)
})

test('requires two literal readings to resolve a disputed final m or n', () => {
  const read = (prior: string, printed: string, text = printed, confidence = 98, rawText = text) =>
    preferTypedRow(prior, printed, { text, rawText, confidence, dpi: 600 }, printed)
  expect(read('Böhn Peter', 'Böhm Peter')).toBe(true)
  expect(read('Böhm Peter', 'Böhn Peter')).toBe(true)
  expect(read('Böhn Peter', 'Böhm Peter', 'Böhn Peter')).toBe(false)
  expect(read('Böhn Peter', 'Böhm Peter', 'Böhm Peter', 80)).toBe(false)
  expect(read('Böhn Peter', 'Böhm Peter', 'Böhm Peter', 99, 'Böhm Peter II')).toBe(false)
  expect(read('Böhn Peter', 'Böhm Paul')).toBe(false)
  expect(read('Böhn Peter', 'Bohm Peter')).toBe(false)
  expect(read('Böhn Peter', 'Böhm Peter II')).toBe(false)
  expect(read('Böhn Peter I', 'Böhm Peter')).toBe(false)
  expect(read('Böhn Pxter', 'Böhm Pxter')).toBe(false)
})

test('three literal given names can corroborate a roll repair on both close-ups', () => {
  const line = (text: string, confidence = 85) => ({ text, rawText: text, confidence, dpi: 600 })
  const read = (wide = 'Schneiter Anneliese', tight = 'Schneiler Anneliese', page = 'Schneiider Anneliese', prior = 'Schneider Auneliese', confidence = 80) =>
    preferTypedRow(prior, page, line(tight, confidence), 'Schneider Anneliese', line(wide))
  expect(read()).toBe(true)
  expect(read('Schneiter Annelies')).toBe(false)
  expect(read('Schneiter Anneliese II')).toBe(false)
  expect(read('Hartmann Anneliese')).toBe(false)
  expect(read(undefined, 'Schneiler Annaliese')).toBe(false)
  expect(read(undefined, 'Schneiler Anneliese', 'Schneiider Annaliese')).toBe(false)
  expect(read(undefined, undefined, undefined, 'Schneider Anneliese II')).toBe(false)
  expect(read(undefined, undefined, undefined, undefined, 79)).toBe(false)
})

test('an opening quote can stand for a lost surname initial on the page', () => {
  const read = (prior: string, printed: string, text = 'Beck Rita', confidence = 92, rawText = text) =>
    preferTypedRow(prior, printed, { text, rawText, confidence, dpi: 600 }, 'Beck Rita')
  expect(read('Beck Bita', '“eck Rita')).toBe(true)
  expect(read('Beck Bita', '“eck Rita', 'Beck Rita', 89)).toBe(false)
  expect(read('Beck Bita', '“eck Rita', 'Beck Rita', 98, 'Beck Rita II')).toBe(false)
  expect(read('Beck Bita', '“eck Rita', 'Beck Rlta')).toBe(false)
  expect(read('Beck Bita', '“ech Rita')).toBe(false)
  expect(read('Beck Bita', 'Heck Rita')).toBe(false)
  expect(read('Heck Bita', '“eck Rita')).toBe(false)
  expect(read('Beck Bita', '“eck Reta')).toBe(false)
  expect(read('Beck Reta', '“eck Rita')).toBe(false)
  expect(read('Beck Peter', '“eck Rita')).toBe(false)
  expect(read('Beck Bita II', '“eck Rita')).toBe(false)
})

test('a damaged form heading can be checked against a complete aligned typed pair', () => {
  const line = (text: string, confidence: number, rawText = text) => ({ text, rawText, confidence, dpi: 600 })
  const read = (page: string, wide = 'umeı BBeEE XXaa', narrow = 'Steinl Emil', confidence = 93, raw = '‚Steinl Emil') =>
    preferTypedRow('umeı Horst Gregor', page, line(narrow, confidence, raw), narrow, line(wide, 33))
  expect(read('Stein1 Emil')).toBe(true)
  expect(preferTypedRow('ume. Stein Irma', 'Stein1 Emil', line('Steinl Emil', 95),
    'Steinl Emil', line('ume. STein Enir', 34))).toBe(true)
  expect(read('Stein1 Emil', 'Herr Horst Gregor')).toBe(false)
  expect(read('Stein1 Emil', undefined, undefined, 89)).toBe(false)
  expect(read('Stein1 Emil', undefined, undefined, 97, 'Steinl Emil II')).toBe(false)
  for (const page of ['Stein1 Ernst', 'Stein1 Emil II', 'Steim1 Emil', 'Stein2 Emil'])
    expect(read(page)).toBe(false)
  const wide = 'ımc: Sommer Leopold'
  const agree = (page: string, text = wide, raw = 'Sommer Leopold.', confidence = 95) =>
    preferTypedRow(wide, page, line('Sommer Leopold', confidence, raw), 'Sommer Leopold', line(text, 97))
  expect(agree('Sommer DLeopold')).toBe(true)
  expect(agree('Sommer DLeopold', 'ımc: Sommer Leonhard')).toBe(false)
  expect(agree('Sommer DLeopold', wide, 'Sommer Leopold I')).toBe(false)
  expect(agree('Sommer DLeopold', wide, undefined, 90)).toBe(false)
  for (const page of ['Sommer D. Leopold', 'Sommer DLeopold I', 'Sommer DLeonhard', 'Sömmer DLeopold'])
    expect(agree(page)).toBe(false)
})

test('rescues a typed row after the first close-up picked up a heading or occupation', () => {
  const line = (text: string, confidence = 96) => ({ text, rawText: text, confidence, dpi: 600 })
  const read = (prior: string, printed: string, focused: string, candidate: string, confidence = 96) =>
    preferTypedRow(prior, printed, line(focused, confidence), candidate)
  expect(read('ame. Schneidermstr', 'Schmidt Oustav', 'Schmidt Gustav', 'Schmidt Gustav')).toBe(true)
  expect(read('tame- Schmidt Karl', 'Schmidt Karl', 'Schmidt Karl', 'Schmidt Karl')).toBe(true)
  expect(read('m6\' Schmidt Peter', 'Schmidt eter', 'Schmidt keter', 'Schmidt Peter')).toBe(true)
  expect(read('Schmidt Alexzander', 'Schmldt Alezander-', 'Schmldt Alexander', 'Schmidt Alexander')).toBe(true)
  expect(read('Schmidt Alexzander', 'Schmldt Alezander-', 'Schmldt Alexander', 'Schmidt Alexander', 74)).toBe(false)
})

test('preserves credible readings and refuses uncorroborated narrow interpretations', () => {
  const read = (prior: string, printed: string, focused: string, candidate: string) =>
    preferTypedRow(prior, printed, { text: focused, rawText: focused, confidence: 99, dpi: 600 }, candidate)
  expect(read('Schmidt Gustav', 'Schmidt Gustaf', 'Schmidt Gustaf', 'Schmidt Gustaf')).toBe(false)
  expect(read('Schmidt Karl Heinz', 'Schmidt Karl', 'Schmidt Karl', 'Schmidt Karl')).toBe(false)
  expect(read('Schmidt, Karl', 'Schmidt Karl', 'Schmidt Karl', 'Schmidt Karl')).toBe(false)
  expect(read('Dr. Schmidt Karl', 'Schmidt Karl', 'Schmidt Karl', 'Schmidt Karl')).toBe(false)
  expect(read('Schmidt Ernst', 'Schmidt Ernst', 'Schmidt Ernst', 'Schmidt Ernst')).toBe(false)
  expect(read('ame. Schneider', 'Schmidt Albert', 'Schmidt Gustav', 'Schmidt Gustav')).toBe(false)
  expect(read('ame. Schneider', 'Schmidt Oustav', 'Schmidt Herta', 'Schmidt Gustav')).toBe(false)
  expect(read('ame. Schneider', 'Schmidt Oustav', 'Müller Gustav', 'Müller Gustav')).toBe(false)
  expect(read('Schmidt Hxyz', 'Schmidt Hxyz', 'Schmidt Hxyz', 'Schmidt Hxyz')).toBe(false)
  expect(read('ame. Schneider', 'Schmidt Gustav Marie', 'Schmidt Gustav', 'Schmidt Gustav')).toBe(false)
  expect(read('ame. Schneider', 'Schmidt, Gustav', 'Schmidt Gustav', 'Schmidt Gustav')).toBe(false)
})

test('keeps a literal given name, family variants and additional name tokens on a disputed line', () => {
  const retry = (old: string, printed: string, reading: string, candidate = reading) =>
    preferTypedRow(old, printed, { text: reading, rawText: reading, confidence: 98, dpi: 600 }, candidate)
  expect(retry('ame. Maurer', 'Schmidt Erna', 'Schmidt Erma')).toBe(false)
  expect(retry('ame. Maurer', 'Schmidt Emil', 'Schmidt Emir')).toBe(false)
  expect(retry('von Schmidt Karl', 'Schmidt Karl', 'Schmidt Karl')).toBe(false)
  expect(retry('L. Schmidt Karl', 'Schmidt Karl', 'Schmidt Karl')).toBe(false)
  expect(retry('Schmidt-Mann Josef', 'Schmidt Josef', 'Schmidt Josef')).toBe(false)
  expect(retry('Schmidt, Erxc', 'Schmidt Erich', 'Schmidt Erich')).toBe(false)
  expect(retry('Ackermann Albreht', 'Akkermann Albrecht', 'Akkermann Albrecht', 'Ackermann Albrecht')).toBe(false)
  expect(retry('Schmidt Xaver', 'Schmidt Gustav', 'Schmidt Gustav')).toBe(false)
  expect(retry('Schmidt Errch', 'Schmidt Ernst', 'Schmidt Ernst')).toBe(false)
})

test('a damaged field can use a legible typed pair when both scales corroborate it', () => {
  const read = (prior: string, printed = 'Schmidt Gustav', text = 'Schmidt Gustav', confidence = 97) =>
    preferTypedRow(prior, printed, { text, rawText: text, confidence, dpi: 600 }, 'Schmidt Gustav')
  expect(read('maie an')).toBe(true)
  expect(read('TTTTK TEEEEEE Hans')).toBe(true)
  expect(read('AAZZ', 'Schmidt Gustu£.', 'Schmidt. Gustav')).toBe(true)
  expect(read('AAZZ', 'Schmidt Gustu£.', 'Schmidt. Gustav', 75)).toBe(false)
  expect(read('AAZZ', 'Schmidt Guera£.', 'Schmidt. Gustav')).toBe(false)
  expect(read('OTTO Karl')).toBe(false)
  expect(read('AAZZ', 'Schmitt Gustu£.', 'Schmidt. Gustav')).toBe(false)
  expect(read('AAZZ', 'Schmidt Erns£.', 'Schmidt. Gustav')).toBe(false)
  expect(read('AAZZ', 'Schmidt Gustaf')).toBe(false)
  expect(read('Schmidt')).toBe(false)
  expect(read('HANS PETER')).toBe(false)
  expect(read('von der Heide')).toBe(false)
  expect(read('H. Schmidt')).toBe(false)
  expect(read('maie an', 'Schmidt Gustav', 'Schmitt Gustav')).toBe(false)
})

test('roll surname evidence cannot silently rewrite a legible handwritten given name', () => {
  const anchors = [8, 11, 14, 21, 22, 23].map(page => ({ page, surname: 'Schneider' }))
  const read = (text: string, candidate: string, confidence = 98, rawText = text, entries = anchors) =>
    supportedHandwritingName({ text, rawText, confidence, dpi: 600 }, candidate, 15, entries)
  expect(read('Schneidr Willy', 'Schneider Willi')).toBe('Schneider Willy')
  expect(read('Schmeider Frida', 'Schneider Erich')).toBe('Schneider Frida')
  expect(read('Schmeider Frida', 'Schneider Erich', 82)).toBeNull()
  expect(read('Schmeider Frida', 'Schneider Erich', 98, 'Schmeider Frida Frau')).toBeNull()
  expect(read('Schmeider Frida', 'Schneider Erich', 98, 'Schmeider Frida', anchors.slice(3))).toBeNull()
  expect(read('Schmeider Frida', 'Schneider Erich', 98, 'Schmeider Frida', [...anchors, { page: 18, surname: 'Schmeider' }])).toBeNull()
  expect(read('Schmeider Frida', 'Schneider Erich Karl')).toBeNull()
  expect(read('Schmeider Franz Karl', 'Schneider Friedrich')).toBeNull()
  expect(read('Schmeider Friqa', 'Schneider Frida')).toBeNull()
  expect(read('Schulte Frida', 'Schneider Erich')).toBeNull()
})

test('only retries a damaged handwritten surname with independent support on both sides', () => {
  const anchors = [8, 11, 14, 21, 22, 23].map(page => ({ page, surname: 'Schneider' }))
  const read = (text: string, candidate: string, entries = anchors, confidence = 92, rawText = text) =>
    handwritingSurnameCheck({ text, rawText, confidence, dpi: 600 }, candidate, 15, entries)
  expect(read('Schneidr Frauz', 'Schneidr Franz')).toEqual({ expected: 'Schneider Franz', terms: ['Schneider'] })
  expect(read('Schneidr Frauz', 'Schneidr Franz', [...anchors, { page: 15, surname: 'Schneidr' }])?.expected).toBe('Schneider Franz')
  expect(read('Schneidr Frauz', 'Schneidr Franz', [...anchors, { page: 16, surname: 'Schneidr' }])).toBeNull()
  expect(read('Schneidr Frauz', 'Schneidr Franz', anchors.map(e => ({ ...e, page: e.page + 20 })))).toBeNull()
  expect(read('Schneidr Frauz', 'Schneidr Franz', [...anchors.slice(0, 5), anchors[0]!, { page: 15, surname: 'Schneider' }])).toBeNull()
  expect(read('Schneidr Frauz', 'Schneidr Franz', [...anchors, { page: 8, surname: 'Schmidt' }])).toBeNull()
  expect(read('Schneidr Frauz', 'Schneidr Franz', anchors, 70)).toBeNull()
  expect(read('Schneidr Frauz', 'Schneidr Franz', anchors, 95, 'Schneidr Frauz Anna')).toBeNull()
  expect(read('Schneidr Fritz', 'Schneidr Franz')).toBeNull()
  expect(read('Schneidr Franz', 'Schneidr Franz')).toBeNull()
  expect(read('Arens Frauz', 'Arens Franz', anchors.map(e => ({ ...e, surname: 'Ahrens' })))).toBeNull()
  expect(read('Schneidr Frauz', 'Schneidr Franz', [...anchors, { page: 16, surname: 'Schneidt' }, { page: 17, surname: 'Schneidt' }])?.terms).toEqual(['Schneider', 'Schneidt'])
  expect(read('Schneidr Frauz', 'Schneidr Franz Josef')).toBeNull()
  expect(read('Schneidr Frauz', 'Schneidr Fronz')).toBeNull()
  expect(read('Schneidr Frauz', 'Schneid Franz')).toBeNull()
  expect(read('Schulze Frauz', 'Schulze Franz')).toBeNull()
  const neighbors = anchors.map(e => ({ ...e, surname: 'Ackermann' }))
  expect(read('Ahhermann Gerann', 'Ahhermann Hermann', neighbors, 96)).toBeNull()
  expect(read('Achermant Antort', 'Achermant Anton', neighbors)?.expected).toBe('Ackermann Anton')
  expect(read('Akkermann Frauz', 'Akkermann Franz', neighbors)).toBeNull()
})

test('a tight row repairs one damaged given initial only with the same long stem at every scale', () => {
  const read = (printed = 'Schneider Teendert,', close = 'Schneider Teendert', wide = 'Schneidcr Teendert', confidence = 96) =>
    preferTypedRow('Schneider Landesamt', printed, { text: close, rawText: close, confidence, dpi: 600 }, 'Schneider Leendert',
      { text: wide, rawText: wide, confidence: 92, dpi: 600 })
  expect(read()).toBe(true)
  expect(read('Schneider Teendert')).toBe(true)
  expect(read('Schneider Beendert')).toBe(false)
  expect(read('Schneidcr Teendert')).toBe(false)
  expect(read(undefined, 'Schneider Beendert')).toBe(false)
  expect(read(undefined, undefined, 'Schneidcr Leendert')).toBe(false)
  expect(read(undefined, undefined, 'Browning Teendert')).toBe(false)
  expect(read(undefined, undefined, undefined, 88)).toBe(false)
  expect(preferTypedRow('Schneider Landesamt', 'Schneider Henning', { text: 'Schneider Henning', rawText: 'Schneider Henning', confidence: 99, dpi: 600 },
    'Schneider Benning', { text: 'Schneider Henning', rawText: 'Schneider Henning', confidence: 98, dpi: 600 })).toBe(false)
})

test('a family comma seen at both scales survives a roll correction', () => {
  const read = (page: string, line: string, candidate = 'Schneider Christian') =>
    supportedRollName(page, line, candidate, 10, [])
  expect(read('S27neider, Christian', 'SCHneider, Christinn')).toBe('Schneider, Christian')
  expect(read('S27neider, Christian', 'S8Hneider, Christian')).toBe('Schneider, Christian')
  expect(read('S27neider, Christian', 'S88neider, Christian')).toBeNull()
  expect(read('S27neider, Christian', 'S8Hneider, Christinn')).toBeNull()
  expect(read('Schneider, Christian', 'Schneider, Christian')).toBe('Schneider, Christian')
  expect(read('Schneider Christian', 'Schneider, Christian')).toBeNull()
  expect(read('Schneider, Christian', 'Schneider Christian')).toBeNull()
  expect(read('Schneider, Christian', 'Schneider, Christine')).toBeNull()
  expect(read('Schneider, Christian', 'Schneider, Christian Paul')).toBeNull()
  expect(read('Schneider, Christian', 'Schneider, Christian', 'Schneider Christoph')).toBeNull()
  expect(read('Schneider, Christian', 'Schneider, Christian', 'Schreiber Christian')).toBeNull()
})

test('a given name first can confirm a literal pair before roll decoding', () => {
  const check = (text: string, whole = text, rawText = text) =>
    hasLiteralFrameName(whole, { text, rawText, confidence: 96, dpi: 600 })
  expect(check('Stephan Baumgartner', 'Stephan Baumgartner', '; Stephan Baumgartner, ')).toBe(true)
  expect(check('Heinrich Müller')).toBe(true)
  expect(check('Stephan Baumgartner', 'Stephan Baumgart')).toBe(false)
  expect(check('Stephan Baumgartner', 'Stephan Baumgartner', 'Stephan Baumgärtner')).toBe(false)
  expect(check('Stephan Baumgartner Dr.')).toBe(false)
  expect(check('Stephan Mülle1')).toBe(false)
  expect(check('Stephan Wohnung')).toBe(false)
  expect(check('Stophan Baumgartner')).toBe(false)
})

test('a typed J survives normalization to I only when both scales show the same initial', () => {
  function check(whole: string, focused: string, raw = focused, confidence = 96) {
    return hasLiteralFrameName(whole, { text: focused, rawText: raw, confidence, dpi: 600 })
  }
  expect(check('wamas Ahlfeld Jrmgard', 'Ahlfeld Jrmgard', 'me: Ahlfeld  , Jrmgard ')).toBe(true)
  expect(check('Meier Jrmgard', 'Meier Jrmgard')).toBe(true)
  expect(check('Ahlfeld Irmgard', 'Ahlfeld Jrmgard')).toBe(false)
  expect(check('Ahlfeld Jrmgard', 'Ahlfeld Jrmgard', 'Ahlfeld Irmgard')).toBe(false)
  expect(check('von Ahlfeld Jrmgard', 'Ahlfeld Jrmgard', 'me: Ahlfeld Jrmgard')).toBe(false)
  expect(check('Frau Ahlfeld Jrmgard', 'Ahlfeld Jrmgard')).toBe(false)
  expect(check('Meier Jrmgard', 'Meier Jrmgard', 'Meier Jrmgard', 70)).toBe(false)
  expect(check('Meier Jzzling', 'Meier Jzzling')).toBe(false)
})

test('two readings can preserve a given name ending lost to a common spelling', () => {
  const size = { width: 1200, height: 1600 }
  const field = { x: 122, y: 582, w: 450, h: 78 }
  const word = (text: string, left: number, top = 612) => ({ text, left, top, width: 85, height: 25, conf: 90 })
  const read = (page: string, close: string, suggestion: string, top = 612) =>
    supportedGivenEnding([word('Meyer', 195), word(page, 401, top)], field, size, close, suggestion)
  expect(read('Oünter', 'Meyer Tünter', 'Meyer Günther')).toBe('Meyer Günter')
  expect(read('wöltraut', 'Meyer ltraut', 'Meyer Waltraud')).toBe('Meyer Waltraut')
  expect(read('Oünter', 'Meyer Tünther', 'Meyer Günther')).toBeNull()
  expect(read('Oünter', 'Meyer Tünter', 'Meyer Günther', 630)).toBeNull()
  expect(read('Oünter', 'Meyer Tünter', 'Huber Günther')).toBeNull()
  expect(read('Oünter', 'Meyer Tünter', 'Meyer Günther Karl')).toBeNull()
  expect(read('Oünter', 'Meyer Tünter,', 'Meyer Günther')).toBeNull()
  expect(read('Oünter', 'Meyer Tünter', 'Meyer Günter')).toBeNull()
  expect(read('Martin', 'Meyer Martin', 'Meyer Martina')).toBeNull()
})

test('aligned high confidence print preserves names outside the roll vocabulary', () => {
  const size = { width: 1200, height: 1600 }
  const field = { x: 140, y: 580, w: 404, h: 69 }
  const word = (text: string, left: number, conf = 99) => ({ text, left, conf, width: 68, height: 27, top: 610 })
  const heading = word('Name:', 126)
  const surname = word('Meyer', 211)
  const first = word('Ria', 399)
  const project = (w: typeof first) => /^\d/.test(w.text) ? 0 : 100
  const read = (line: string, ...words: typeof first[]) => alignedPrintPair(words, field, size,
    { text: line, rawText: ': ' + line, confidence: 98, dpi: 600 }, project)
  expect(read('Meyer Ria', heading, surname, first, word('2', 480, 32))).toBe('Meyer Ria')
  expect(read('Meyer Walfriede', heading, surname, word('2x.', 300, 75), word('Walfriede', 399))).toBe('Meyer Walfriede')
  expect(read('Meyer Robert', heading, word('Meyer,', 211), word('Robert', 399))).toBe('Meyer Robert')
  expect(read('Meyer Ria', heading, surname, first, word('II', 480))).toBeNull()
  expect(read('Meyer Ria', heading, surname, first, word('2', 480))).toBeNull()
  expect(read('Meyer Ria', heading, surname, first, word('Dr.', 300))).toBeNull()
  expect(read('Meyer Ria', heading, surname, { ...first, top: 623 })).toBeNull()
  expect(read('Meyer Ria', heading, surname, { ...first, conf: 60 })).toBeNull()
  expect(read('Meyer Ria', surname, first)).toBeNull()
  expect(read('Meyer Ria', heading, surname, word('Rita', 399))).toBeNull()
  expect(read('Meyer Beruf', heading, surname, word('Beruf', 399))).toBeNull()
  expect(read('Meyer Gustay', heading, surname, word('Gustay', 399))).toBeNull()
  const line = { text: 'Meyer Ria', rawText: 'Meyer Ria', confidence: 99, dpi: 600 }
  for (const ink of [0, 100])
    expect(alignedPrintPair([heading, surname, first, word('2', 480, 30)], field, size, line, () => ink)).toBeNull()
})

test('a lost final stroke before a hyphen needs a unique compound reading at both scales', () => {
  const read = (whole: string, close = whole) => supportedFrameName(whole, close)
  expect(read('Meyer Erns‘-August')).toBe('Meyer Ernst-August')
  expect(read('Meyer Erns‘-Karl')).toBe('Meyer Ernst-Karl')
  expect(read('Meyer Erns‘-Karl', 'Meyer Erns‘-Kurt')).toBeNull()
  expect(read('Meyer Erns‘ Karl')).toBeNull()
  expect(read('Meyer Erns‘-Beruf')).toBeNull()
  expect(read('Meyer Erns‘-August Jr.')).toBeNull()
  expect(read('Meyer Reinhar‘-Karl')).toBeNull()
  expect(read('Meyer Erns-August')).toBeNull()
  expect(read('Meyer Hans‘-Georg')).toBeNull()
})

test('a surname underline must not shorten an intact given name to a common prefix', () => {
  const read = (page: string, line: string, guess = 'Meyer Martin') => supportedRollName(page, line, guess, 10, [])
  expect(read('Meyer. Martina', 'Meyer_ Martina')).toBe('Meyer Martina')
  expect(read('Meyer. Martina', 'Meyer_ Martine')).toBeNull()
  expect(read('Meyer. Martina', 'Meyer_ Martina', 'Mayer Martin')).toBeNull()
  expect(read('Meyer. Martina', 'Meyer_ Martina', 'Meyer Maria')).toBeNull()
  expect(read('Meyer. Martina', 'Meyer_ Martina II')).toBeNull()
  expect(read('Meyer, Martina', 'Meyer_ Martina')).toBeNull()
})

test('a disputed umlaut needs a fresh aligned reading of the complete pair', () => {
  const read = (text: string, candidate = 'Hülzmann Friedrich', row = 'Hölzmann Friedrich') =>
    typedPairCheck(row, row, { text, rawText: text, confidence: 96, dpi: 600 }, candidate)
  expect(read('Hülzmann Fıiedrich')).toEqual({ expected: 'Hölzmann Friedrich', minimum: 95 })
  expect(read('Hülzmann Friedrich')).toBeNull()
  expect(read('Hülzmann Fıiedrich', 'Hülzmann Frieder')).toBeNull()
  expect(read('Hülzmann Fıiedrich', 'Hülzmann Friedrich', 'Holzmann Friedrich')).toBeNull()
  expect(read('Hülzmann Fıiedrich', 'Hülzmann Friedrich', 'Hölzman Friedrich')).toBeNull()
  expect(read('Hülzmann Fıiederich')).toBeNull()
})

test('a raised pair needs a heading below and agreement on the full name', () => {
  const size = { width: 1200, height: 1600 }
  const field = { x: 140, y: 580, w: 404, h: 69 }
  const word = (text: string, left: number, conf = 99) => ({ text, left, conf, width: 68, height: 25, top: 592 })
  const label = { ...word('Namer', 126, 87), top: 610, height: 16 }
  const surname = word('Weber', 204)
  const given = word('Josef', 420)
  const read = (text: string, rawText: string, ...words: typeof given[]) => raisedPrintPair(words, field, size, text,
    { text, rawText, confidence: 87, dpi: 600 })
  const exact = (...words: typeof given[]) => read('Weber Josef', '„Weber  Josef', ...words)
  expect(exact(label, surname, given)).toBe('Weber Josef')
  expect(raisedPrintPair([label, surname, given], field, size, 'w., Weber Josef',
    { text: 'Weber Josef', rawText: 'Weber Josef', confidence: 87, dpi: 600 })).toBeNull()
  expect(exact(surname, given)).toBeNull()
  expect(exact(label, surname, { ...given, conf: 80 })).toBeNull()
  expect(exact(label, surname, given, word('Dr.', 300))).toBeNull()
  expect(exact(label, surname, { ...given, top: 611 })).toBeNull()
  expect(exact(label, word('Weberl', 204), given)).toBeNull()
  expect(read('Weber Josef', 'A.Weber Josef', label, surname, given)).toBeNull()
  expect(read('Weber Josel', '„Weber Josel', label, surname, word('Josel', 420))).toBeNull()
})

test('a raised pair with digits needs a unique upright spelling and a surviving letter', () => {
  const size = { width: 1200, height: 1600 }
  const field = { x: 140, y: 580, w: 404, h: 69 }
  const label = { text: 'Name:', left: 126, top: 610, height: 16, width: 68, conf: 100 }
  const surname = { ...label, text: 'Schulz', left: 204, top: 592, height: 25 }
  const read = (word: string, focused: string, prefix = 'N... Schulz', conf = 86) => raisedPrintPair(
    [label, surname, { ...surname, text: word, left: 420, conf }], field, size, prefix + ' ' + word,
    { text: 'Schulz ' + focused, rawText: 'ıme: Schulz ' + focused, confidence: 95, dpi: 600 })
  expect(read('E11i', 'E111')).toBe('Schulz Elli')
  expect(read('Wi11i', 'Wi111', 'Schulz')).toBe('Schulz Willi')
  expect(read('E111', 'E111')).toBeNull()
  expect(read('E11i', 'E11y')).toBeNull()
  expect(read('E11i', 'E111', 'Dr. Schulz')).toBeNull()
  expect(read('E11i', 'E111', 'N... Schulz', 70)).toBeNull()
  expect(read('X11i', 'X111')).toBeNull()
})

test('a stamp over the gap needs clear space on the baseline and two literal readings', () => {
  const field = { x: 150, y: 590, w: 360, h: 69 }
  const size = { width: 1200, height: 1600 }
  const label = { text: 'Name:.Weber', left: 136, width: 200, top: 620, height: 42, conf: 95 }
  const given = { ...label, text: 'Jonann', left: 405, width: 75 }
  const mark = { ...label, text: '2*', left: 350, width: 26, conf: 30 }
  const row = [label, given, mark]
  const find = (words = row, top = 300, bottom = 0) => stampedNamePair(words, field, size,
    b => new Uint32Array(b.w).fill(b.y === field.y ? top : bottom))
  const pair = find()!
  expect(pair.family).toBe('Weber')
  expect(pair.surname.x + pair.surname.w).toBeLessThan(mark.left)
  expect(pair.first.x).toBeGreaterThan(mark.left + mark.width)
  expect(find(row, 0)).toBeNull()
  expect(find(row, 300, 10)).toBeNull()
  expect(find([label, given])).toBeNull()
  for (const text of ['II', 'Dr.', 'K.'])
    expect(find([label, given, { ...mark, text }])).toBeNull()
  expect(find([...row, { ...mark, left: 482, text: 'II' }])).toBeNull()
  expect(find([label, { ...given, top: 628 }, mark])).toBeNull()
  const line = (text: string, confidence = 99) => ({ text, rawText: text, confidence, dpi: 300 })
  expect(confirmedPrintWords(pair, line('Weber'), line('Johann'))).toBe('Weber Johann')
  expect(confirmedPrintWords(pair, line('Weber'), line('Johannes'))).toBeNull()
  expect(confirmedPrintWords(pair, line('Weber', 84), line('Johann'))).toBeNull()
  expect(confirmedPrintWords(pair, line('Weser'), line('Johann'))).toBeNull()
  expect(confirmedPrintWords(pair, line('Weber'), { ...line('Johann'), rawText: 'Johann II' })).toBeNull()
})

test('an abbreviated close-up needs both isolated words before restoring a damaged surname', () => {
  const field = { x: 150, y: 590, w: 360, h: 69 }
  const size = { width: 1200, height: 1600 }
  const label = { text: 'Name-', left: 136, width: 60, top: 620, height: 30, conf: 95 }
  const family = { ...label, text: 'Ändersen', left: 235, width: 95 }
  const given = { ...label, text: 'Gerharg', left: 385, width: 85 }
  const words = [label, family, given]
  const find = (line = 'Asen Gerharg', suggestion = 'Asen Gerhard', row = words) =>
    damagedPrintPair(row, field, size, 'Ändersen Gerharg', line, suggestion)
  const pair = find()!
  expect(pair.family).toBe('Andersen')
  expect(pair.surname.y).toBe(family.top)
  expect(pair.first.h).toBe(given.height)
  const line = (text: string) => ({ text, rawText: text, confidence: 97, dpi: 600 })
  expect(confirmedPrintWords(pair, line('Andersen'), line('Gerhard'))).toBe('Andersen Gerhard')
  expect(confirmedPrintWords(pair, line('Andersen'), line('Gerhart'))).toBeNull()
  expect(confirmedPrintWords(pair, line('Ändersen'), line('Gerhard'))).toBeNull()
  expect(find('Aren Gerharg', 'Aren Gerhard')).toBeNull()
  expect(find('Asen Gerharg', 'Asen Gerda')).toBeNull()
  expect(find('Asen Gerharg', 'Asen Gerhard', [family, given])).toBeNull()
  expect(find('Asen Gerharg', 'Asen Gerhard', [...words, { ...label, text: 'II', left: 478 }])).toBeNull()
})

test('compare the unaltered given names when the dictionary changes both to a distant name', () => {
  const bounds = { x: 0, y: 0, w: 500, h: 90 }
  const line = (text: string, confidence: number) => ({ text, rawText: text, confidence, dpi: 600 })
  const entries = [8, 11, 14, 21, 22, 23].map(page => ({ page, surname: 'Schneider' }))
  const contextText = 'Schneider Helmut'
  const handwriting = { contextText, bounds, line: line('Schneidr Reimar', 93) }
  const name = { text: '"chneider Reinur-', position: 1, line: line('chneider. Reimur', 79), bounds, contextText, handwriting }
  const read = (item = name, votes = entries) => corroboratedGivenCheck(item, 15, votes)
  expect(read()).toBe('Schneider Reimar')
  expect(contextOnlyAgreement(name)).toBe(true)
  expect(read({ ...name, text: '"chneider Erwin' })).toBeNull()
  expect(read({ ...name, text: '"chneider Reinur Paul' })).toBeNull()
  expect(read({ ...name, line: line('chneider Reimer', 60) })).toBeNull()
  expect(read({ ...name, line: line('chneider Helmut', 95) })).toBeNull()
  expect(read({ ...name, contextText: 'Schneider Reiner' })).toBeNull()
  expect(read({ ...name, handwriting: { ...handwriting, line: line('Schneidr Reimar', 89) } })).toBeNull()
  expect(read({ ...name, handwriting: { ...handwriting, line: { ...handwriting.line, rawText: 'Schneidr Reimar Uwe' } } })).toBeNull()
  expect(read(name, entries.slice(0, 5))).toBeNull()
  expect(read(name, [...entries, { page: 19, surname: 'Schneidr' }])).toBeNull()
})

test('retry a single inserted letter within an uninterrupted run of nearby surnames', () => {
  const run = [7, 9, 11, 13, 16, 18].map(page => ({ page, surname: 'Schneider' }))
  const mixed = [1, 2, 30, 35, 42].map(page => ({ page, surname: 'Schneiter' }))
  const read = (votes = run, family = 'Schrneider', confidence = 94) => {
    const text = family + ' Hilli'
    return handwritingSurnameCheck({ text, rawText: text, confidence, dpi: 600 }, family + ' Willi', 15, [...mixed, ...votes])
  }
  expect(read()).toEqual({ expected: 'Schneider Willi', terms: ['Schneiter', 'Schneider'], expectedRaw: 'Schneider Hilli' })
  expect(read(run.slice(1))).toBeNull()
  expect(read([...run, { page: 13, surname: 'Schneiter' }])).toBeNull()
  expect(read([...run, { page: 14, surname: 'Schneiter' }])).toBeNull()
  expect(read(run, 'Schmeider')).toBeNull()
  expect(read(run, 'Schrneider', 89)).toBeNull()
  expect(read(run.map(e => ({ ...e, page: e.page + 10 })))).toBeNull()
})

test('check a dictionary split against a complete local surname and a single raw given name', () => {
  const pages = [8, 11, 14, 21, 22, 23].map(page => ({ page, surname: 'Albrecht' }))
  const read = (text = 'AlbreHt Frant', suggestion = 'Albre Gert Franz', entries = pages, confidence = 96) =>
    handwritingSurnameCheck({ text, rawText: text, confidence, dpi: 600 }, suggestion, 15, entries)
  expect(read()).toEqual({ expected: 'Albrecht Franz', expectedRaw: 'AlbreHt Frant', terms: ['Albrecht'] })
  expect(read('AlbreHt Frant', 'Albre Gert Erich')).toBeNull()
  expect(read('AlbreHt Franz')).toBeNull()
  expect(read('AlbreHt Frant', 'Albre Gert Franz Josef')).toBeNull()
  expect(read('AlbreHt Gert Frant')).toBeNull()
  expect(read('AlbreHt Frant', 'Albre Gert Franz', pages.slice(1))).toBeNull()
  expect(read('AlbreHt Frant', 'Albre Gert Franz', [...pages, { page: 10, surname: 'Albreht' }])).toBeNull()
  expect(read('AlbreHt Frant', 'Albre Gert Franz', pages, 89)).toBeNull()
  expect(read('Altmann Frant')).toBeNull()
  expect(read('AlbreHt Frant', 'Albre Hans Franz')).toBeNull()
})

test('unfiltered handwriting needs two resolutions to overturn a short dictionary substitution', () => {
  const votes = [8, 11, 14, 21, 22, 23].map(page => ({ page, surname: 'Albrecht' }))
  const line = (text: string, confidence = 87, dpi = 600, rawText = text) => ({ text, rawText, confidence, dpi })
  const check = (raw = 'Albeedit Earl', adjusted = 'Albrecht Emil', entries = votes) =>
    unfilteredGivenCheck(line(raw), adjusted, 15, entries)
  const request = check()!
  expect(request.family).toBe('Albrecht')
  expect(check('Albeedit Carl')).toBeNull()
  expect(check('Albeedit Earl Otto')).toBeNull()
  expect(check('Albeedit Earl', 'Albrecht Emil', votes.slice(1))).toBeNull()
  expect(check('Albeedit Earl', 'Albrecht Emil', [...votes, { page: 13, surname: 'Albeedit' }])).toBeNull()
  expect(check('Albeedit Earl', 'Albrecht Ernst')).toBeNull()
  expect(check('Albeedit Earl', 'Albrecht Emil Anton')).toBeNull()
  const low = line('Albecdt Karl', 86, 300)
  const high = line('Albrecht Karl', 76, 600, 'Albecdlt Karl')
  expect(confirmsUnfilteredGiven(request, low, high)).toBe(true)
  expect(confirmsUnfilteredGiven(request, low, { ...high, rawText: 'Albecdlt Eail' })).toBe(false)
  expect(confirmsUnfilteredGiven(request, low, { ...high, text: 'Albrechts Karl' })).toBe(false)
  expect(confirmsUnfilteredGiven(request, { ...low, confidence: 77 }, high)).toBe(false)
  expect(confirmsUnfilteredGiven(request, { ...low, dpi: 600 }, high)).toBe(false)
  expect(confirmsUnfilteredGiven(request, { ...low, text: 'Albecdt Carl' }, high)).toBe(false)
  expect(confirmsUnfilteredGiven(request, line('Albecdt Bert', 98, 300), line('Albrecht Bert'))).toBe(false)
})

test('a projected pair can explain a lone initial or a clipped address heading', () => {
  const size = { width: 2000, height: 2800 }
  const bounds = { x: 220, y: 1040, w: 780, h: 132 }
  const box = (text: string, left: number, width: number) => ({ text, left, width, top: 1090, height: 58, conf: 97 })
  const surname = box('Sommer', 372, 116)
  const first = box('Elisa', 595, 95)
  const label = box('Namn.', 200, 86)
  const address = box('wWohnune:', 965, 106)
  const words = [first, address, surname, label]
  const line = { text: 'Sommer glisa we', rawText: 'ame: Sommer glisa — _.  we', confidence: 73, dpi: 600 }
  const read = (row = words, wide = line, context?: string) => projectedPairCheck(row, size, bounds, wide, context)
  const check = read()!
  expect(check.expected).toBe('Sommer Elisa')
  expect(check.bounds).toEqual({ x: 340, y: 1076, w: 382, h: 86 })
  expect(read(words, line, 'Sommer Elisa we')).toEqual(check)
  expect(read(words, line, 'Sommer Elsa we')).toBeUndefined()
  for (const word of words)
    expect(read(words.filter(w => w !== word))).toBeUndefined()
  for (const change of [{ left: 913 }, { text: 'Wohnort:' }, { top: 1120 }])
    expect(read(words.map(w => w === address ? { ...w, ...change } : w))).toBeUndefined()
  expect(read([...words, box('II', 750, 28)])).toBeUndefined()
  expect(read([...words, box('Dr.', 260, 44)])).toBeUndefined()
  expect(read(words, { ...line, text: 'Sommer glisa II' })).toBeUndefined()
  expect(read(words, { ...line, rawText: 'ame: Sommer glisa we' })).toBeUndefined()

  const single = { text: 'E', rawText: 'E    |', confidence: 38, dpi: 600 }
  const row = [first, surname, label]
  const lone = read(row, single)!
  expect(lone.expected).toBe(check.expected)
  expect(read(row, single, 'Elis')).toBeUndefined()
  for (const change of [{ confidence: 91 }, { text: 'A' }, { rawText: 'E jun.' }])
    expect(read(row, { ...single, ...change })).toBeUndefined()
  for (const change of [{ conf: 50 }, { text: 'Elise.' }, { top: 1091 }])
    expect(read([label, surname, { ...first, ...change }], single)).toBeUndefined()
  const confirm = (rawText: string, confidence = 96) =>
    confirmsProjectedPair(lone, { text: 'Sommer Elisa', rawText, confidence, dpi: 600 })
  expect(confirm('_Sommer  Elisa')).toBeTrue()
  expect(confirm('Sommer Elisa', 94)).toBeFalse()
  for (const raw of ['Sommer Elisabeth', 'Sommer Elisa I', 'Sommer, Elisa', 'Dr. Sommer Elisa'])
    expect(confirm(raw)).toBeFalse()
})

test('a split final stroke needs a full reading of the spaced surname and typed comma', () => {
  const size = { width: 1952, height: 2747 }
  const bounds = { x: 646, y: 1144, w: 372, h: 90 }
  const box = (text: string, left: number, width: number) => ({ text, left, width, top: 1167, height: 39, conf: 97 })
  const stem = box('Appe', 680, 115)
  const stroke = box('1,', 829, 31)
  const given = box('Maria', 894, 85)
  const check = (words = [given, stem, stroke], candidate = 'Appl Maria') =>
    splitFinalLetterCheck(words, size, bounds, 'Appe 1, Maria', candidate)
  const result = check()!
  expect(result.expected).toBe('Appel, Maria')
  const line = (rawText: string, confidence = 90) => ({ text: result.expected, rawText, confidence, dpi: 300 })
  expect(confirmsTypedSurname(result, line('Appel, Maria'))).toBe(true)
  for (const raw of ['Appel Maria', 'Appel, Marla', 'Appe1, Maria', 'Appel, Maria H.'])
    expect(confirmsTypedSurname(result, line(raw))).toBe(false)
  expect(confirmsTypedSurname(result, line('Appel, Maria', 89))).toBe(false)
  for (const change of [{ left: 804 }, { top: 1170 }, { conf: 65 }, { text: '1' }])
    expect(check([stem, { ...stroke, ...change }, given])).toBeFalsy()
  expect(check([stem, stroke, given, box('II', 985, 18)])).toBeFalsy()
  expect(check([{ ...stem, width: 70 }, stroke, given])).toBeFalsy()
  const checkLine = (text: string, rawText = text) =>
    splitFinalLetterCheck([given, stem, stroke], size, bounds, 'Appe 1, Maria', { text, rawText, confidence: 89, dpi: 600 })
  expect(checkLine('APP1, Marla', 'APP®1, Marla')).toEqual(result)
  expect(checkLine('Appe1, Maria')).toEqual(result)
  for (const text of ['App1, Marie', 'App1 Maria', 'Abc1, Maria', 'Appl, Maria', 'App1, Maria II'])
    expect(checkLine(text)).toBeUndefined()

  expect(check(undefined, 'Appen Maria')).toBeFalsy()
  expect(check(undefined, 'Appl Marie')).toBeFalsy()
})

test('isolate an initial vowel from the heading before deciding on an umlaut', () => {
  const size = { width: 2000, height: 2800 }
  const field = { x: 400, y: 800, w: 640, h: 118 }
  const box = (text: string, left: number, width: number) => ({ text, left, width, top: 844, height: 48, conf: 97 })
  const family = box('Osten', 520, 80)
  const first = box('Franz', 805, 80)
  const heading = box('Name-', 377, 74)
  const row = [first, heading, family]
  const request = (words = row, page = 'Osten Franz —', text = 'Östen Franz', rawText = 'ıme: „Östen Franz ,') =>
    typedUmlautCheck(words, size, field, page, { text, rawText, confidence: 88, dpi: 600 }, text)
  const check = request()!
  expect(check.bounds).toEqual({ x: 508, y: 832, w: 389, h: 72 })
  expect(check.expected).toBe('Osten Franz')
  expect(request([...row, { ...box('Beruf', 385, 98), top: 890 }])).toEqual(check)
  const retry = (text: string, confidence = 96) => confirmsTypedSurname(check, { text, rawText: text, confidence, dpi: 300 })
  expect(retry('Osten Franz')).toBe(true)
  expect(retry('Östen Franz')).toBe(false)
  expect(retry('Osten Franz', 94)).toBe(false)
  expect(retry('Osten Franz,')).toBe(false)
  expect(request([first, family])).toBeUndefined()
  expect(request([...row, box('II', 915, 29)])).toBeUndefined()
  for (const change of [{ top: 830 }, { text: 'Östen' }, { width: 158 }, { conf: 42 }])
    expect(request([first, heading, { ...family, ...change }])).toBeUndefined()
  for (const raw of ['Östen Franz', 'me: Östen Franz II', 'me: Östen Franzi', 'Dr. Östen Franz'])
    expect(request(row, undefined, undefined, raw)).toBeUndefined()
  expect(request(row, 'Osten Franz Karl')).toBeUndefined()
  expect(request(row, 'Osten Franz', 'Öster Franz', 'me: Öster Franz')).toBeUndefined()
})

test('an unavailable OCR model cannot mark pages as successfully blank', async () => {
  await expect(extractBatchWithOcrBytes([new Uint8Array([0])], 'missing-test-model')).rejects.toThrow('model')
})
