import type { PdfProof } from './nara-harvest'

interface Transfer {
  existingOnly?: boolean
  source: string
  expected: number
  sign: (method: 'GET' | 'PUT') => string
  guard: () => void
  signal: AbortSignal
}

async function readPdf(url: string, signal: AbortSignal, optional = false) {
  const response = await fetch(url, { signal, redirect: 'error', headers: { 'Accept-Encoding': 'identity' } })
  if (response.status === 404 && optional) {
    await response.body?.cancel()
    return null
  }
  const bytes = Number(response.headers.get('content-length'))
  if (response.status !== 200 || !response.body || !Number.isSafeInteger(bytes) || bytes <= 0
    || (!optional && !response.headers.get('content-type')?.startsWith('application/pdf'))) {
    await response.body?.cancel()
    throw new Error(`Invalid PDF response (HTTP ${response.status})`)
  }

  const hash = new Bun.CryptoHasher('sha256')
  let length = 0
  let header = ''
  let tail = ''
  let last: Uint8Array | undefined
  const decoder = new TextDecoder('latin1')
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      hash.update(chunk)
      length += chunk.length
      if (header.length < 5)
        header += decoder.decode(chunk.subarray(0, 5 - header.length))
      tail = (tail + decoder.decode(chunk.subarray(-1024))).slice(-1024)
      // Hold back the final chunk until the trailer and length pass.
      if (last)
        controller.enqueue(last)
      last = chunk
    },
    flush(controller) {
      if (!last || length !== bytes || header !== '%PDF-' || !/%%EOF\s*$/.test(tail))
        throw new Error('Incomplete or malformed PDF')
      controller.enqueue(last)
    },
  }))
  return { bytes, stream, digest: () => hash.digest('hex') }
}

async function inspectObject(options: Transfer) {
  const object = await readPdf(options.sign('GET'), options.signal, true)
  if (!object)
    return null
  await object.stream.pipeTo(new WritableStream())
  return { bytes: object.bytes, sha256: object.digest() }
}

export async function transferPdf(options: Transfer): Promise<PdfProof> {
  let stored = await inspectObject(options)
  if (!stored && options.existingOnly)
    throw new Error('Missing stored PDF')
  options.guard()
  const source = await readPdf(options.source, options.signal)
  if (!source)
    throw new Error('Missing source PDF')

  // Catalog sizes are rounded. The exact HTTP length and both hashes must
  // agree, even for a file recovered after an interrupted registration.
  if (!Number.isSafeInteger(options.expected) || options.expected <= 0 || Math.abs(source.bytes - options.expected) > 64) {
    await source.stream.cancel()
    throw new Error('Catalog size mismatch')
  }
  if (stored) {
    await source.stream.pipeTo(new WritableStream())
  }
  else {
    options.guard()
    const upload = await fetch(options.sign('PUT'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(source.bytes), 'If-None-Match': '*' },
      body: source.stream,
      redirect: 'error',
      signal: options.signal,
    })
    await upload.body?.cancel()
    if (!upload.ok)
      throw new Error(`Conditional PDF upload failed (HTTP ${upload.status})`)
    stored = await inspectObject(options)
  }
  if (!stored || stored.bytes !== source.bytes || stored.sha256 !== source.digest())
    throw new Error('Stored PDF digest or length differs from NARA')
  options.guard()
  return stored
}
