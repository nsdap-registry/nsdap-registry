import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { segmentBytes, segmentFile } from 'zig-ocr'
import {
  availableLanguages,
  clearResidentOcrModels,
  decide,
  frakturLanguage,
  ocrLanguages,
  parseTesseractTsv,
  parseTesseractWords,
  recognizePageWordsBytes,
  resolveLanguageModelPath,
  REVIEW_THRESHOLD,
} from '../app/Lib/nsdap-ocr'
import { buildFamilyLexicon } from '../app/Lib/nsdap-htr'
import { preprocessCropImage, readPngDimensions } from '../app/Lib/nsdap-htr-preprocess'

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

      // Exercise v0.2.0 native segmentation on both file path and in-memory bytes
      const segFromFile = segmentFile(dst, { mode: 'line' })
      const segFromBytes = segmentBytes(new Uint8Array(readFileSync(dst)), { mode: 'line' })
      expect(segFromFile.width).toBe(dims!.width)
      expect(segFromFile.height).toBe(dims!.height)
      expect(segFromFile.lines).toEqual(segFromBytes.lines)
    }
    finally {
      rmSync(outDir, { recursive: true, force: true })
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
})
