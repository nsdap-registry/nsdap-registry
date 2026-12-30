import { mkdtempSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { openUploadJournal } from '../app/Lib/nara-upload-journal'
import { acceptsPdfSize, streamParts, type PartRequest } from '../app/Lib/nara-multipart'

test('a saturated catalog length needs a separate exact measurement', () => {
  const ceiling = 2 ** 31 - 1
  const measured = 6_500_000_000
  expect(acceptsPdfSize(1000, 1001)).toBe(true)
  expect(acceptsPdfSize(1000, 1065)).toBe(false)
  expect(acceptsPdfSize(ceiling, measured)).toBe(false)
  expect(acceptsPdfSize(ceiling, measured, measured)).toBe(true)
  expect(acceptsPdfSize(ceiling, measured, measured + 1)).toBe(false)
  expect(acceptsPdfSize(ceiling - 1, measured, measured)).toBe(false)
  expect(acceptsPdfSize(ceiling, measured + 0.1, measured + 0.1)).toBe(false)
})

function fixture() {
  const calls: PartRequest[] = []
  const events: string[] = []
  let lost = false
  const options = {
    bucket: 'test',
    key: 'nara/roll.pdf',
    bytes: 5 * 1024 ** 2 + 11,
    guard() {
      if (lost)
        throw new Error('Lost lease')
    },
    record(event: { status: string }) { events.push(event.status) },
    async send(request: PartRequest) {
      calls.push(request)
      const id = request.queryParams.uploadId
      if (!id)
        return new Response('<InitiateMultipartUploadResult><Bucket>test</Bucket><Key>nara/roll.pdf</Key><UploadId>ours</UploadId></InitiateMultipartUploadResult>')
      if (id !== 'ours')
        throw new Error('Wrong upload')
      if (request.method === 'PUT')
        return new Response(null, { headers: { ETag: '"1234567890abcdef1234567890abcdef"' } })
      return new Response('<CompleteMultipartUploadResult><Bucket>test</Bucket><Key>nara/roll.pdf</Key><ETag>"finished"</ETag></CompleteMultipartUploadResult>')
    },
  }
  const stream = () => new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(options.bytes - 12).fill(7))
      controller.enqueue(new Uint8Array(12).fill(8))
      controller.close()
    },
  })
  const run = () => streamParts(stream(), options, 5 * 1024 ** 2)
  return { options, calls, events, run, expire: () => { lost = true } }
}

test('joins input across part boundaries and creates the object conditionally', async () => {
  const { run, calls, events } = fixture()
  await run()
  expect(calls.map(r => r.method)).toEqual(['POST', 'PUT', 'PUT', 'POST'])
  expect(calls[1]!.body).toHaveLength(5 * 1024 ** 2)
  expect((calls[1]!.body as Uint8Array).at(-1)).toBe(8)
  expect(calls[2]!.body).toHaveLength(11)
  expect(calls[3]!.headers['If-None-Match']).toBe('*')
  expect(calls[3]!.body).toContain('<PartNumber>2</PartNumber>')
  expect(events).toEqual(['started', 'part', 'part', 'completed'])
})

test('an embedded error in a 200 response cannot complete an upload', async () => {
  const { run, options, events } = fixture()
  const send = options.send
  options.send = async request => request.method === 'POST' && request.queryParams.uploadId
    ? new Response('<Error><Code>InternalError</Code></Error>')
    : send(request)
  await expect(run()).rejects.toThrow()
  expect(events).not.toContain('completed')
})

test('lease loss prevents further part writes and completion', async () => {
  const { run, options, expire, calls } = fixture()
  const send = options.send
  options.send = async (request) => {
    const response = await send(request)
    if (request.method === 'PUT')
      expire()
    return response
  }
  await expect(run()).rejects.toThrow('Lost lease')
  expect(calls.map(r => r.method)).toEqual(['POST', 'PUT'])
})

test('an interrupted upload reuses only matching parts and cannot switch sources', async () => {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'nsdap-receipts-'))
  const file = join(folder, 'parts.jsonl')
  const { options, calls, expire, run } = fixture()
  const source = { source: 'original', key: options.key, bytes: options.bytes, bucket: options.bucket, etag: 'a' }
  const journal = openUploadJournal(file, source)
  try {
    const send = options.send
    options.record = journal.record
    options.send = async (request) => {
      const response = await send(request)
      if (request.method === 'PUT')
        expire()
      return response
    }
    await expect(run()).rejects.toThrow('Lost lease')
    expect(() => openUploadJournal(file, { ...source, etag: 'b' })).toThrow()
    const restarted = openUploadJournal(file, source)
    expect(restarted.resume?.parts).toHaveLength(1)
    const next = { ...options, ...restarted, guard() {}, send }
    const wrong = new Blob([new Uint8Array(options.bytes)]).stream()
    await expect(streamParts(wrong, next, 5 * 1024 ** 2)).rejects.toThrow('prefix changed')
    const original = new Blob([new Uint8Array(options.bytes - 12).fill(7), new Uint8Array(12).fill(8)])
    await streamParts(original.stream(), next, 5 * 1024 ** 2)
    expect(calls.map(r => r.method)).toEqual(['POST', 'PUT', 'PUT', 'POST'])
    expect(calls[2]!.queryParams.partNumber).toBe('2')
    expect(openUploadJournal(file, source).completed).toBe(true)
    expect(() => journal.record({ status: 'completed', uploadId: 'ours' })).toThrow()
  }
  finally {
    unlinkSync(file)
    rmdirSync(folder)
  }
})
