export interface PartRequest {
  method: 'POST' | 'PUT'
  queryParams: Record<string, string>
  headers: Record<string, string>
  body?: Uint8Array | string
}

interface Part {
  number: number
  sha256: string
  etag: string
}

export type UploadEvent =
  | { status: 'started', uploadId: string }
  | { status: 'part', uploadId: string, part: Part }
  | { status: 'completed', uploadId: string }

export interface MultipartUpload {
  bucket: string
  key: string
  bytes: number
  guard: () => void
  send: (request: PartRequest) => Promise<Response>
  record: (event: UploadEvent) => void
  resume?: { uploadId: string, parts: Part[] }
}

// Some catalog byte counts saturate at the maximum signed 32-bit integer.
// Rounding tolerance never applies to an independently measured size.
export function acceptsPdfSize(catalog: number, received: number, measured?: number) {
  if (![catalog, received].every(n => Number.isSafeInteger(n) && n > 0))
    return false
  if (measured !== undefined)
    return catalog === 2 ** 31 - 1 && received > catalog && measured === received
  return Math.abs(received - catalog) <= 64
}

async function receipt(response: Response, root: string, upload: MultipartUpload) {
  // Completion may return HTTP 200 and an Error document.
  const value = Bun.XML.parse((await response.text()).trim())[root]
  if (!response.ok || !value || typeof value === 'string'
    || value.Bucket !== upload.bucket || value.Key !== upload.key || value.Error)
    throw new Error('Missing or mismatched multipart receipt')
  return value
}

/** Re-read the original on resume, including its already uploaded prefix.
 * Only reuse parts whose exact bytes match the durable receipt. */
export async function streamParts(stream: ReadableStream<Uint8Array>, upload: MultipartUpload, partSize = 16 * 1024 ** 2) {
  const { bytes, guard, send, record, resume } = upload
  if (!Number.isSafeInteger(partSize) || partSize < 5 * 1024 ** 2 || partSize > 64 * 1024 ** 2
    || !Number.isSafeInteger(bytes) || bytes <= 0 || Math.ceil(bytes / partSize) > 10000)
    throw new Error('Invalid multipart transfer size')
  guard()
  let id: unknown = resume?.uploadId
  if (!resume) {
    const response = await send({ method: 'POST', queryParams: { uploads: '' }, headers: { 'Content-Type': 'application/pdf' } })
    id = (await receipt(response, 'InitiateMultipartUploadResult', upload)).UploadId
  }
  if (typeof id !== 'string' || !/^[a-z0-9._~+\/=:-]{1,1024}$/i.test(id))
    throw new Error('Invalid multipart upload ID')
  const uploadId = id
  if (!resume)
    record({ status: 'started', uploadId })
  const tags: string[] = []
  async function part(body: Uint8Array) {
    const number = tags.length + 1
    const sha256 = Bun.SHA256.hash(body, 'hex')
    const prior = resume?.parts[number - 1]
    if (prior && (prior.number !== number || prior.sha256 !== sha256))
      throw new Error('Multipart source prefix changed')
    let etag = prior?.etag
    if (!prior) {
      guard()
      const response = await send({ method: 'PUT', queryParams: { uploadId, partNumber: String(number) }, headers: {}, body })
      await response.body?.cancel()
      if (!response.ok)
        throw new Error('Multipart part rejected')
      etag = response.headers.get('etag') ?? ''
    }
    if (!etag || !/^"[a-z0-9._-]+"$/i.test(etag))
      throw new Error('Missing or invalid part ETag')
    if (!prior)
      record({ status: 'part', uploadId, part: { number, sha256, etag } })
    tags.push(`<Part><PartNumber>${number}</PartNumber><ETag>${etag}</ETag></Part>`)
  }

  let received = 0
  let offset = 0
  let buffer = new Uint8Array(partSize)
  for await (const chunk of stream) {
    received += chunk.length
    if (received > bytes)
      throw new Error('Multipart stream larger than expected')
    let start = 0
    while (start < chunk.length) {
      const size = Math.min(partSize - offset, chunk.length - start)
      buffer.set(chunk.subarray(start, start + size), offset)
      start += size
      offset += size
      if (offset === partSize) {
        await part(buffer)
        buffer = new Uint8Array(partSize)
        offset = 0
      }
    }
  }
  if (received !== bytes)
    throw new Error('Incomplete multipart stream')
  if (offset)
    await part(buffer.subarray(0, offset))
  if (resume && resume.parts.length > tags.length)
    throw new Error('Unexpected additional part receipts')
  guard()
  const response = await send({
    method: 'POST',
    queryParams: { uploadId },
    headers: { 'If-None-Match': '*', 'Content-Type': 'application/xml' },
    body: `<CompleteMultipartUpload>${tags.join('')}</CompleteMultipartUpload>`,
  })
  const result = await receipt(response, 'CompleteMultipartUploadResult', upload)
  if (typeof result.ETag !== 'string' || !result.ETag)
    throw new Error('Missing multipart completion ETag')
  record({ status: 'completed', uploadId })
}
