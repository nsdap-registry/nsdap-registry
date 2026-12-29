import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  evaluateTranscriptions,
  evaluateNameReadings,
  formatHtrRate,
  isPartialNameReference,
  levenshtein,
  parseGroundTruthJsonl,
  partitionAndSelectExemplars,
  serializeGroundTruthJsonl,
} from '../app/Lib/nsdap-htr-eval'
import { parseVisionJson, readCropWithVision, resolveVisionReading } from '../app/Lib/nsdap-htr-vision'

describe('HTR evaluation, exemplars, and vision parsing', () => {
  test('requires two confident matching readings to promote an ensemble prediction', () => {
    const local = { text: 'Albert Walter', confidence: 95 }
    const vision = { ...local, badCrop: false, illegible: false }
    expect(resolveVisionReading(vision, local, true, 94).promote).toBe(true)
    expect(resolveVisionReading(vision, { ...local, confidence: 93 }, true, 94).promote).toBe(false)
    expect(resolveVisionReading({ ...vision, confidence: 93 }, local, true, 94).promote).toBe(false)
    expect(resolveVisionReading(vision, { ...local, text: 'Alberti Walter' }, true, 94).promote).toBe(false)
    expect(resolveVisionReading(vision, null, true, 94).promote).toBe(false)
    expect(resolveVisionReading(vision, null, false, 94).promote).toBe(true)
    expect(resolveVisionReading(null, local, true, 94)).toEqual({ text: local.text, promote: false })
    expect(resolveVisionReading({ ...vision, badCrop: true }, local, true, 94).promote).toBe(false)
    expect(resolveVisionReading(vision, local, true, null).promote).toBe(false)
  })

  test('a single typo in a large audit never reports perfect accuracy or zero error', () => {
    const pairs = Array.from({ length: 20001 }, (_, i) => ({
      cropKey: String(i),
      expected: 'Müller',
      predicted: i === 0 ? 'Muller' : 'Müller',
    }))
    const summary = evaluateTranscriptions(pairs)
    expect(summary.exactMatchRate).toBe(20000 / 20001)
    expect(formatHtrRate(summary.exactMatchRate, 1)).toBe('>99.9% and <100%')
    expect(formatHtrRate(summary.caseInsensitiveMatchRate, 1)).toBe('>99.9% and <100%')
    expect(formatHtrRate(summary.cer, 2)).toBe('<0.01%')
    expect(formatHtrRate(summary.wer, 2)).toBe('<0.01%')
    expect(formatHtrRate(1, 1)).toBe('100.0%')
    expect(formatHtrRate(0, 2)).toBe('0.00%')
  })

  test('computes exact match, CER, and WER accurately', () => {
    expect(levenshtein([...'Müller'], [...'Muller'])).toBe(1)

    const summary = evaluateTranscriptions([
      { cropKey: '1', expected: 'Zimmer Heinrich', predicted: 'Zimmer Heinrich' },
      { cropKey: '2', expected: 'Müller Karl', predicted: 'Muller Karl' },
      { cropKey: '3', expected: 'Gorsler Paul', predicted: 'gorsler paul' },
    ])

    expect(summary.total).toBe(3)
    expect(summary.exactMatches).toBe(1)
    expect(summary.caseInsensitiveMatchRate).toBeCloseTo(2 / 3, 3)
    expect(summary.cer).toBeGreaterThan(0)
    expect(summary.cer).toBeLessThan(0.15)
    expect(summary.worstMismatches.length).toBe(2)
  })

  test('reports surname agreement separately without counting extra words as exact lines', () => {
    const rows = [
      { cropKey: '1', expected: 'Abbing', predicted: 'Abbing Elisabeth' },
      { cropKey: '2', expected: 'Müller Karl', predicted: 'Müller, Fritz' },
      { cropKey: '3', expected: 'Abé', predicted: 'Abe' },
      { cropKey: '4', expected: 'Abel', predicted: '' },
    ]
    expect(evaluateNameReadings(rows)).toEqual({ total: 4, singleTokenReferences: 3, firstTokenMatches: 2 })
    expect(evaluateTranscriptions(rows).exactMatches).toBe(0)
  })

  test('selects few-shot exemplars strictly from the training side without leaking evaluation pairs', () => {
    const pairs = Array.from({ length: 100 }, (_, i) => ({
      cropKey: `crops/1-p${100 + i}-name.png`,
      cropPath: `/tmp/1-p${100 + i}-name.png`,
      field: 'name',
      transcription: `Zimmer ${'A'.repeat((i % 8) + 3)}`,
    }))

    const { training, evaluation, exemplars } = partitionAndSelectExemplars(pairs, {
      validationPercent: 15,
      fewShotCount: 8,
    })

    expect(training.length + evaluation.length).toBe(100)
    expect(exemplars.length).toBe(8)

    const evalKeys = new Set(evaluation.map(p => p.cropKey))
    for (const ex of exemplars)
      expect(evalKeys.has(ex.cropKey)).toBe(false)
  })

  test('keeps surname-only references for vocabulary without demonstrating incomplete lines', () => {
    expect(isPartialNameReference('name', ' Müller, ')).toBe(true)
    expect(isPartialNameReference('name', 'Müller-Anker')).toBe(true)
    expect(isPartialNameReference('name', 'M ü l l e r')).toBe(true)
    expect(isPartialNameReference('name', 'M ü l l e r.')).toBe(true)
    expect(isPartialNameReference('name', 'Müller , .')).toBe(true)
    expect(isPartialNameReference('name', 'Müller 12')).toBe(true)
    expect(isPartialNameReference('name', 'M ü l l e r, Otto')).toBe(false)
    expect(isPartialNameReference('name', 'Müller H.')).toBe(false)
    expect(isPartialNameReference('name', 'Müller,Anna')).toBe(false)
    expect(isPartialNameReference('profession', 'Tischler')).toBe(false)
    const pairs = Array.from({ length: 100 }, (_, i) => ({
      cropKey: `crops/1-p${100 + i}-name.png`,
      cropPath: 'strip.png',
      field: 'name',
      transcription: i % 2 ? 'Müller' : 'Müller Anna',
    }))
    const { training, evaluation, exemplars } = partitionAndSelectExemplars(pairs)
    expect(training.some(pair => pair.transcription === 'Müller')).toBe(true)
    expect(evaluation.some(pair => pair.transcription === 'Müller')).toBe(true)
    expect(exemplars).toHaveLength(8)
    expect(exemplars.every(pair => pair.transcription === 'Müller Anna')).toBe(true)
  })

  test('rejects malformed labels instead of silently dropping or coercing rows', () => {
    const row = { crop_key: 'crops/1.png', field: 'name', transcription: 'Zimmer Karl' }
    for (const change of [{ field: ' ' }, { transcription: [] }, { transcription: 'Two\nlines' }, { status: 'pending' }, { crop_key: '../bad.png' }])
      expect(() => parseGroundTruthJsonl(JSON.stringify({ ...row, ...change }))).toThrow()
  })

  test('round-trips family ground truth JSONL cleanly', () => {
    const jsonl = serializeGroundTruthJsonl([
      { crop_key: 'crops/1-p1041-name.png', field: 'name', transcription: 'Zimmer Heinz', status: 'done', transcribed_by: 'Oma' },
      { crop_key: 'crops/1-p1028-name.png', field: 'name', transcription: 'Zimmer Heinrich', status: 'done', transcribed_by: 'Opa' },
    ])
    const parsed = parseGroundTruthJsonl(jsonl)
    expect(parsed).toHaveLength(2)
    expect(parsed[0]?.transcription).toBe('Zimmer Heinz')
    expect(parsed[0]?.transcribed_by).toBe('Oma')
  })

  test('parses structured vision HTR output and handles illegible/bad_crop flags', () => {
    expect(parseVisionJson('```json\n{"text":"Zimmer Heinz","confidence":96,"script":"handwritten","illegible":false,"bad_crop":false}\n```', 'gemini', 'gemini-2.5-flash')).toEqual({
      text: 'Zimmer Heinz',
      confidence: 96,
      script: 'handwritten',
      illegible: false,
      badCrop: false,
      provider: 'gemini',
      model: 'gemini-2.5-flash',
    })

    const illegible = parseVisionJson('{"text":"maybe","confidence":20,"script":"handwritten","illegible":true,"bad_crop":false}', 'gemini', 'gemini-2.5-flash')
    expect(illegible?.text).toBe('')
    expect(illegible?.illegible).toBe(true)
    expect(illegible?.confidence).toBe(0)
  })

  test('malformed vision output cannot turn into a confident transcription', () => {
    const valid = { text: 'Albert Walter', confidence: 99, script: 'typewritten', illegible: false, bad_crop: false }
    const parse = (change: Record<string, unknown>) => parseVisionJson(JSON.stringify({ ...valid, ...change }), 'gemini', 'example')
    for (const change of [
      { text: { surname: 'Albert' } }, { text: ['Albert', 'Walter'] }, { text: 'Albert\nWalter' },
      { text: 'A'.repeat(501) }, { bad_crop: undefined }, { illegible: undefined }, { bad_crop: 'false' },
      { confidence: 101 }, { confidence: '100' }, { confidence: -1 },
    ])
      expect(parse(change)).toBeNull()
    const below = parse({ confidence: 94.9 })
    expect(below?.confidence).toBe(94.9)
    expect(resolveVisionReading(below, null, false, 95)).toEqual({ text: valid.text, promote: false })
    for (const confidence of [101, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(resolveVisionReading(parse({}), { text: valid.text, confidence }, true, 95).promote).toBe(false)
      expect(resolveVisionReading({ ...parse({})!, confidence }, null, false, 95).promote).toBe(false)
    }
  })

  test('sends few-shot family exemplars alongside target crop to vision provider', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nsdap-vision-test-'))
    const exPath = join(dir, 'ex.png')
    const targetPath = join(dir, 'target.png')
    writeFileSync(exPath, Buffer.from([137, 80, 78, 71]))
    writeFileSync(targetPath, Buffer.from([137, 80, 78, 71]))

    let capturedBody = ''
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = String(init?.body ?? '')
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"text":"Zimmer Heinz","confidence":95,"script":"handwritten","illegible":false,"bad_crop":false}' }] } }],
      }), { status: 200 })
    }) as typeof fetch

    try {
      const reading = await readCropWithVision(targetPath, {
        provider: 'gemini',
        apiKey: 'test-key',
        field: 'name',
        exemplars: [{ cropKey: 'crops/ex.png', cropPath: exPath, field: 'name', transcription: 'Zimmer Heinrich' }],
        fetchImpl: mockFetch,
      })
      expect(reading?.text).toBe('Zimmer Heinz')
      expect(reading?.confidence).toBe(95)
      expect(capturedBody).toContain('Zimmer Heinrich')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
