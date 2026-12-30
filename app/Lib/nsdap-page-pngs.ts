import { crc32 } from 'node:zlib'

const signature = [137, 80, 78, 71, 13, 10, 26, 10]

/** Poppler can write several complete PNGs to stdout. Walk chunk boundaries,
 * since arbitrary signatures can occur inside compressed image data. Reject
 * the whole range on a count or checksum mismatch before assigning pages. */
export function splitPagePngs(bytes: Uint8Array, count: number): Uint8Array[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const images: Uint8Array[] = []
  let offset = 0
  while (offset < bytes.length) {
    if (images.length >= count || !signature.every((value, i) => bytes[offset + i] === value))
      return null
    const start = offset
    offset += signature.length
    let data = false
    while (true) {
      if (offset + 12 > bytes.length)
        return null
      const length = view.getUint32(offset)
      const end = offset + 8 + length
      if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== view.getUint32(end))
        return null
      const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
      const first = offset === start + signature.length
      if (first ? type !== 'IHDR' || length !== 13 : type === 'IHDR')
        return null
      offset = end + 4
      if (type === 'IDAT' && length > 0)
        data = true
      if (type === 'IEND') {
        if (!data || length !== 0)
          return null
        images.push(bytes.subarray(start, offset))
        break
      }
    }
  }
  return images.length === count && count > 0 ? images : null
}
