import { crc32 } from 'node:zlib'

/** Accept only Poppler's single binary RGB frame. Parse before allocating,
 * including when the header and the first pixels share a pipe chunk. The
 * first sample can itself be a newline. Never scan the raster for delimiters. */
export async function readPagePpm(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array | null> {
  const header = new Uint8Array(32)
  let size = 0
  let checksum = 0
  let output: Uint8Array | undefined
  let lines = 0
  for await (const chunk of chunks) {
    checksum = crc32(chunk, checksum)
    let offset = 0
    while (!output && offset < chunk.length) {
      if (size === header.length)
        return null
      const byte = chunk[offset++]!
      header[size++] = byte
      if (byte === 10 && ++lines === 3) {
        const match = /^P6\n([1-9]\d{0,4}) ([1-9]\d{0,4})\n255\n$/.exec(String.fromCharCode(...header.subarray(0, size)))
        if (!match)
          return null
        const length = size + Number(match[1]) * Number(match[2]) * 3
        if (length > 64 * 1024 * 1024)
          return null
        output = new Uint8Array(length)
        output.set(header.subarray(0, size))
      }
    }
    if (output) {
      if (size + chunk.length - offset > output.length)
        return null
      output.set(chunk.subarray(offset), size)
      size += chunk.length - offset
    }
  }
  return output && size === output.length && crc32(output) === checksum ? output : null
}
