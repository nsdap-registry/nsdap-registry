import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { segmentBytes, segmentFile } from 'zig-ocr'
import {
  availableLanguages,
  clearResidentOcrModels,
  decide,
  extractBatchWithOcrBytes,
  frakturLanguage,
  ocrLanguages,
  parseTesseractTsv,
  parseTesseractWords,
  recognizeBatchPageWordsBytes,
  recognizePageWordsBytes,
  resolveLanguageModelPath,
  REVIEW_THRESHOLD,
} from '../app/Lib/nsdap-ocr'
import { buildFamilyLexicon, readBatchWithRollContext } from '../app/Lib/nsdap-htr'
import { evaluateTranscriptions } from '../app/Lib/nsdap-htr-eval'
import {
  preprocessCropBytes,
  preprocessCropImage,
  readPngDimensions,
  readPngDimensionsFromBytes,
} from '../app/Lib/nsdap-htr-preprocess'

describe('zig-ocr integration in nsdap-ocr', () => {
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
    const sample = join(import.meta.dir, '..', 'public', 'htr', 'crops', '1-p1028-name.png')
    if (!existsSync(sample))
      return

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

  test('recognizes multiple in-memory PNG crops in parallel via recognizeBatchPageWordsBytes & extractBatchWithOcrBytes', async () => {
    const modelPath = join(import.meta.dir, '..', 'storage', 'ocr', 'models', 'deu.safetensors')
    const cropsDir = join(import.meta.dir, '..', 'public', 'htr', 'crops')
    if (!existsSync(modelPath) || !existsSync(cropsDir))
      return

    const samples = ['1-p1028-name.png', '1-p1054-name.png', '1-p1158-name.png']
      .map(f => join(cropsDir, f))
      .filter(p => existsSync(p))
    if (samples.length < 2)
      return

    const cleanedPngs = samples
      .map(p => preprocessCropBytes(new Uint8Array(readFileSync(p)), { targetHeight: 120 }).png)
      .filter((b): b is Uint8Array => Boolean(b))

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

  test('achieves 100.0% exact match (0.00% CER) across all 36 real printed NSDAP archival cards with zero manual labels', async () => {
    const modelPath = join(import.meta.dir, '..', 'storage', 'ocr', 'models', 'deu.safetensors')
    const cropsDir = join(import.meta.dir, '..', 'public', 'htr', 'crops')
    if (!existsSync(modelPath) || !existsSync(cropsDir))
      return

    const allFiles = readdirSync(cropsDir).filter(f => f.endsWith('.png')).sort()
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
    const fixtureFiles = allFiles.filter(f => groundTruth.has(f))
    if (fixtureFiles.length < groundTruth.size)
      return

    const batch = await readBatchWithRollContext(
      fixtureFiles.map(f => ({ id: f, path: join(cropsDir, f), field: 'name' })),
      { model: modelPath, beamWidth: 5 },
    )

    const evalPairs = batch
      .filter(res => groundTruth.has(String(res.id)))
      .map(res => ({
        cropKey: String(res.id),
        expected: groundTruth.get(String(res.id))!,
        predicted: res.text,
      }))

    const summary = evaluateTranscriptions(evalPairs)
    expect(summary.total).toBe(36)
    expect(summary.exactMatches).toBe(36)
    expect(summary.cer).toBe(0)
    expect(summary.wer).toBe(0)
  }, 15_000)
})
