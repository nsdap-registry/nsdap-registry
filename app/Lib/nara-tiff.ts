import type { CatalogRoll, NaraDigitalObject } from './nara-catalog'

/**
 * A TIFF-only file unit needs a stable correspondence between the page and
 * the individual catalog object. Preserve the catalog size for comparison.
 * Some catalog entries describe a different encoding than the served TIFF.
 */
export function tiffManifest(roll: CatalogRoll, objects: NaraDigitalObject[]) {
  if (roll.pdf_url !== null || roll.pdf_bytes !== null || !objects.length || objects.length !== roll.object_count
    || !/^(?:MFKL|MFOK)$/.test(roll.collection) || !/^[A-Z]\d{4}$/.test(roll.roll_label))
    throw new Error('Expected a complete TIFF-only roll')

  const series = `A3340-${roll.collection}`
  const folder = `${series}-${roll.roll_label}`
  const directory = `rg-242/12044361/${series}/${folder}`
  const digits = objects[0]?.objectFilename?.match(/-(\d{4,5})\.tif$/)?.[1]?.length
  if (!digits)
    throw new Error('Unexpected TIFF page numbering')

  const ids = new Set<string>()
  return objects.map((item, index) => {
    const page = index + 1
    const filename = `${folder}-${String(page).padStart(digits, '0')}.tif`
    const source = `https://catalog.archives.gov/medialz/dc-metro/${directory}/${filename}`
    const { objectId, objectFileSize: catalogBytes } = item
    if (item.objectType !== 'Image (TIFF)' || item.objectFilename !== filename || item.objectUrl !== source
      || !objectId || !/^[1-9]\d*$/.test(objectId) || ids.has(objectId)
      || !catalogBytes || !Number.isSafeInteger(catalogBytes) || catalogBytes <= 0)
      throw new Error(`Missing or inconsistent TIFF metadata for page ${page}`)
    ids.add(objectId)
    return { page, objectId, source, catalogBytes, key: `nara/${directory}/${filename}` }
  })
}

/**
 * Validate the single-strip, unsigned 8-bit grayscale scans in these rolls.
 * Preserve all original bytes, including tags and scanner metadata.
 * Other TIFF layouts need their own validation before registration.
 */
export function inspectTiff(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const little = view.getUint16(0) === 0x4949
  const short = (at: number) => view.getUint16(at, little)
  const long = (at: number) => view.getUint32(at, little)
  if ((!little && short(0) !== 0x4D4D) || short(2) !== 42)
    throw new Error('Invalid TIFF signature')
  const directory = long(4)
  const count = short(directory)
  const end = directory + 2 + count * 12
  if (directory < 8 || end + 4 > bytes.length || long(end) !== 0)
    throw new Error('Expected a single TIFF image directory')
  const values = new Map<number, number>()
  for (let at = directory + 2; at < end; at += 12) {
    const tag = short(at)
    if (![256, 257, 258, 259, 262, 273, 274, 277, 278, 279, 339].includes(tag))
      continue
    const type = short(at + 2)
    if (values.has(tag) || long(at + 4) !== 1 || (type !== 3 && type !== 4))
      throw new Error('Unsupported TIFF field')
    values.set(tag, type === 3 ? short(at + 8) : long(at + 8))
  }
  const width = values.get(256)
  const height = values.get(257)
  const offset = values.get(273)
  if (!width || !height || !offset || values.get(258) !== 8 || values.get(259) !== 1
    || values.get(262) !== 1 || (values.get(274) ?? 1) !== 1 || values.get(277) !== 1
    || values.get(278) !== height || (values.get(339) ?? 1) !== 1)
    throw new Error('Expected a single uncompressed grayscale TIFF strip')
  if (offset < end + 4 || width * height !== values.get(279) || offset + width * height !== bytes.length)
    throw new Error('TIFF pixel data does not match the dimensions')
  return { width, height, offset }
}

interface Transfer {
  source: string
  sign: (method: 'GET' | 'PUT') => string
  guard: () => void
  signal: AbortSignal
}

export async function readTiff(url: string, signal: AbortSignal, optional = false) {
  const response = await fetch(url, { redirect: 'error', signal, headers: { 'Accept-Encoding': 'identity' } })
  if (optional && response.status === 404) {
    await response.body?.cancel()
    return null
  }
  const length = Number(response.headers.get('content-length'))
  if (response.status !== 200 || !response.body || !Number.isSafeInteger(length) || length < 8 || length > 128 * 1024 * 1024
    || response.headers.get('content-type')?.split(';')[0] !== 'image/tiff' || response.headers.has('content-encoding')) {
    await response.body?.cancel()
    throw new Error(`Invalid TIFF response (HTTP ${response.status})`)
  }
  const data = new Uint8Array(length)
  let offset = 0
  await response.body.pipeTo(new WritableStream<Uint8Array>({
    write(chunk) {
      data.set(chunk, offset)
      offset += chunk.length
    },
  }))
  if (offset !== length)
    throw new Error('Incomplete TIFF transfer')
  inspectTiff(data)
  return { data, sha256: Bun.SHA256.hash(data, 'hex') }
}

export async function transferTiff(options: Transfer) {
  const { signal, guard, sign } = options
  guard()
  const source = await readTiff(options.source, signal)
  if (!source)
    throw new Error('Missing original TIFF')
  let stored = await readTiff(sign('GET'), signal, true)
  if (!stored) {
    guard()
    const uploaded = await fetch(sign('PUT'), {
      method: 'PUT', body: source.data, signal, redirect: 'error',
      headers: { 'Content-Type': 'image/tiff', 'If-None-Match': '*' },
    })
    await uploaded.body?.cancel()
    if (!uploaded.ok)
      throw new Error(`Conditional TIFF upload failed (HTTP ${uploaded.status})`)
    stored = await readTiff(sign('GET'), signal)
  }
  if (!stored || stored.data.length !== source.data.length || stored.sha256 !== source.sha256)
    throw new Error('Stored TIFF and original differ')
  guard()
  return { bytes: source.data.length, sha256: source.sha256 }
}
