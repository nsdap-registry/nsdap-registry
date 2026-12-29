import { expect, test } from 'bun:test'
import { rollStorageKey } from '../app/Lib/nara-storage'
import { transferPdf } from '../app/Lib/nara-transfer'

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


const original = '%PDF-1.5\nsource\n%%EOF\n'
const proof = { bytes: original.length, sha256: new Bun.CryptoHasher('sha256').update(original).digest('hex') }

async function transfer(source: string, stored?: string, corrupt = false, existingOnly = false) {
  const requests: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const file = new URL(request.url).pathname
      requests.push(`${request.method} ${file}`)
      if (request.method === 'PUT') {
        if (request.headers.get('if-none-match') !== '*' || stored !== undefined)
          return new Response(null, { status: 412 })
        stored = await request.text()
        if (corrupt)
          stored = stored.replace('source', 'damage')
        return new Response(null)
      }
      const text = file === '/source' ? source : stored
      return text === undefined
        ? new Response(null, { status: 404 })
        : new Response(text, { headers: { 'Content-Type': 'application/pdf' } })
    },
  })
  try {
    const result = await transferPdf({
      source: `${server.url}source`, expected: proof.bytes + 1, existingOnly,
      sign: () => `${server.url}object`, guard: () => {}, signal: AbortSignal.timeout(5000),
    })
    return { result, requests }
  }
  finally {
    server.stop(true)
  }
}

test('an unregistered object is recovered only after an independent digest match without writes', async () => {
  const { result, requests } = await transfer(original, original)
  expect(result).toEqual(proof)
  expect(requests.every(request => request.startsWith('GET '))).toBe(true)
  await expect(transfer(original, original.replace('source', 'damage'))).rejects.toThrow('digest')
})

test('new objects require conditional creation followed by a fresh read', async () => {
  const { result, requests } = await transfer(original)
  expect(requests).toEqual(['GET /object', 'GET /source', 'PUT /object', 'GET /object'])
  expect(result).toEqual(proof)
  await expect(transfer(original, undefined, true)).rejects.toThrow('digest')
})

test('an HTML response or missing trailer cannot become a stored PDF', async () => {
  await expect(transfer('<html>error</html>')).rejects.toThrow()
  await expect(transfer(original.slice(0, -6))).rejects.toThrow()
})

test('recovery stops if the object disappears before the worker starts', async () => {
  await expect(transfer(original, undefined, false, true)).rejects.toThrow('Missing stored PDF')
})
