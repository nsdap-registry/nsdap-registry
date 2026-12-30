import { expect, test } from 'bun:test'
import { readPagePpm } from '../app/Lib/nsdap-page-ppm'

async function* stream(bytes: Uint8Array, split: number) {
  yield bytes.subarray(0, split)
  yield bytes.subarray(split)
}

test('binary PPM boundaries may split anywhere, including within the header or a pixel', async () => {
  const bytes = Buffer.concat([Buffer.from('P6\n2 1\n255\n'), Buffer.from([10, 32, 35, 0, 255, 0])])
  for (let split = 0; split <= bytes.length; split++)
    expect(Buffer.from((await readPagePpm(stream(bytes, split)))!)).toEqual(bytes)
})

test('reject truncated, extra, unsupported and oversized renders before OCR', async () => {
  for (const data of ['', 'P6\n1 1\n255\nab', 'P6\n1 1\n255\nabcd', 'P6\n1 1\n255\nabcP6\n1 1\n255\ndef',
    'P6\n0 1\n255\n', 'P5\n1 1\n255\nx', 'P6\n1 1\n15\nabc', 'P6\n99999 99999\n255\n', 'x'.repeat(100)])
    expect(await readPagePpm(stream(Buffer.from(data), 10))).toBeNull()
})
