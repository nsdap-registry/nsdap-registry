import { afterEach, expect, spyOn, test } from 'bun:test'
import { OcrModel } from 'zig-ocr'
import { clearResidentHtrModels, readBatchWithZigOcr } from '../app/Lib/nsdap-htr'
import { clearResidentOcrModels, loadResidentModels } from '../app/Lib/nsdap-ocr'
import { ResidentModels } from '../app/Lib/nsdap-resident-models'

const file = import.meta.path

function checkpoint(quantized = false) {
  return {
    info: () => ({ quantized }),
    quantizeInt8() { quantized = true },
    close() {},
  } as OcrModel
}

afterEach(() => {
  clearResidentOcrModels()
  clearResidentHtrModels()
})

test('a request for INT8 leaves the original OCR handle unchanged in either load order', () => {
  const load = spyOn(OcrModel, 'load').mockImplementation(() => checkpoint())
  try {
    for (const first of [true, false]) {
      const [a] = loadResidentModels(file, { quantizeInt8: first })
      const [b] = loadResidentModels(file, { quantizeInt8: !first })
      expect(a!.info().quantized).toBe(first)
      expect(b!.info().quantized).toBe(!first)
      expect(loadResidentModels(file, { quantizeInt8: first })[0]).toBe(a)
      clearResidentOcrModels()
    }
  }
  finally {
    load.mockRestore()
  }
})

test('an already quantized checkpoint can serve both precision requests', () => {
  const load = spyOn(OcrModel, 'load').mockImplementation(() => checkpoint(true))
  try {
    const [a] = loadResidentModels(file, { quantizeInt8: false })
    expect(loadResidentModels(file, { quantizeInt8: true })[0]).toBe(a)
    expect(load).toHaveBeenCalledTimes(1)
  }
  finally {
    load.mockRestore()
  }
})

test('handwriting batches isolate optional INT8 conversion across calls', async () => {
  const models: OcrModel[] = []
  const load = spyOn(OcrModel, 'load').mockImplementation(() => {
    const model = checkpoint()
    models.push(model)
    return model
  })
  const env = process.env.NSDAP_OCR_INT8
  try {
    delete process.env.NSDAP_OCR_INT8
    // Stop at the missing second checkpoint before inference with a test double.
    for (const quantizeInt8 of [false, true, false]) {
      const [result] = await readBatchWithZigOcr([{ path: file }], { models: [file, file + '.missing'], quantizeInt8 })
      expect(result!.ok).toBe(false)
    }
    expect(models.map(model => model.info().quantized)).toEqual([false, true])
  }
  finally {
    if (env !== undefined)
      process.env.NSDAP_OCR_INT8 = env
    load.mockRestore()
  }
})

test('failed conversion closes the new handle and preserves the original until reload', () => {
  const cache = new ResidentModels()
  const closed: number[] = []
  let id = 0
  const load = spyOn(OcrModel, 'load').mockImplementation(() => {
    const n = ++id
    const model = checkpoint(n === 4)
    model.close = () => { closed.push(n) }
    if (n === 2)
      model.quantizeInt8 = () => { throw new Error('conversion failed') }
    return model
  })
  try {
    const original = cache.get(file, 1, false)
    expect(() => cache.get(file, 1, true)).toThrow('conversion failed')
    expect(closed).toEqual([2])
    expect(cache.get(file, 1, false)).toBe(original)
    expect(cache.get(file, 1, true).info().quantized).toBe(true)
    expect(cache.get(file, 2, true)).toBe(cache.get(file, 2, false))
    expect(closed).toEqual([2, 1, 3])
    cache.clear()
    expect(closed).toEqual([2, 1, 3, 4])
  }
  finally {
    cache.clear()
    load.mockRestore()
  }
})
