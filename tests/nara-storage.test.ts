import { expect, test } from 'bun:test'
import { rollStorageKey } from '../app/Lib/nara-storage'

const base = 'https://catalog.archives.gov/medialz/dc-metro/rg-242/12044361'
const prefix = 'nara/rg-242/12044361'

test('two catalog file units with the same roll title keep separate PDFs', () => {
  const original = `${base}/A3340-MFKL/A3340-MFKL-O0068/A3340-MFKL-O0068.pdf`
  const copy = `${base}/A3340-MFKL/A3340-MFKL-O0068A/A3340-MFKL-O0068A.pdf`
  expect(rollStorageKey('MFKL', original)).toBe(`${prefix}/A3340-MFKL/A3340-MFKL-O0068.pdf`)
  expect(rollStorageKey('MFKL', copy)).toBe(`${prefix}/A3340-MFKL/A3340-MFKL-O0068A.pdf`)
})

test('catalog directory case and escaped filename punctuation survive key generation', () => {
  expect(rollStorageKey('MFOK', `${base}/A3340-MFOK/A3340-MFOK-H0030%60/A3340-MFOK-H0030%60.pdf`))
    .toBe(`${prefix}/A3340-MFOK/A3340-MFOK-H0030\`.pdf`)
  expect(rollStorageKey('MFKL', `${base}/A3340-MFKL/A3340-MFKL-k0001/A3340-MFKL-K0001.pdf`))
    .toBe(`${prefix}/A3340-MFKL/A3340-MFKL-K0001.pdf`)
})

test('a wrong collection, mismatched directory or encoded separator cannot alias a PDF', () => {
  const url = `${base}/A3340-MFKL/A3340-MFKL-A0001/A3340-MFKL-A0001.pdf`
  expect(() => rollStorageKey('MFOK', url)).toThrow()
  expect(() => rollStorageKey('MFKL', url.replace('A0001/', 'B0001/'))).toThrow()
  expect(() => rollStorageKey('MFKL', url.replaceAll('A0001', 'A%2F0001'))).toThrow()
})
