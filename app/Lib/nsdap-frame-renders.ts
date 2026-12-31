import { statSync } from 'node:fs'
import { renderPageBytes } from './nsdap-ocr'

function stamp(file: string) {
  const info = statSync(file, { bigint: true })
  if (!info.isFile())
    throw new Error('Expected a PDF file')
  return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':')
}

/** One original PNG ahead. Only the current page undergoes recognition,
 * comparisons and evidence writes. Discard speculative work on early exit. */
export class FrameRenders {
  private readonly original: string
  private readonly pages: Iterator<number>
  private pending?: { page: number, result: Promise<PromiseSettledResult<Uint8Array | null>> }
  private busy = false
  private closed = false

  constructor(private readonly pdf: string, private readonly dpi: number, pages: Iterable<number>) {
    if (!Number.isSafeInteger(dpi) || dpi < 1 || dpi > 300)
      throw new Error('Render ahead supports 1 to 300 dpi')
    this.original = stamp(pdf)
    this.pages = pages[Symbol.iterator]()
  }

  verify() {
    if (stamp(this.pdf) !== this.original)
      throw new Error('Changed PDF during frame review')
  }

  private start() {
    const next = this.pages.next()
    if (next.done)
      return undefined
    const page = next.value
    if (!Number.isSafeInteger(page) || page < 1)
      throw new Error('Invalid PDF page')
    // A rejection can arrive before the consumer asks for this page.
    // Keep it with the page and throw it in the original selection order.
    const result = Promise.allSettled([renderPageBytes(this.pdf, page, this.dpi)]).then(([entry]) => entry)
    return { page, result }
  }

  async take(pdf: string, page: number, dpi: number) {
    if (this.closed || this.busy || pdf !== this.pdf || dpi !== this.dpi)
      throw new Error('Unexpected frame request')
    this.verify()
    const current = this.pending ??= this.start()
    if (!current || current.page !== page)
      throw new Error('Unexpected page in render sequence')
    this.busy = true
    try {
      const outcome = await current.result
      if (outcome.status === 'rejected')
        throw outcome.reason
      const bytes = outcome.value
      this.verify()
      if (!bytes)
        throw new Error('Failed to render original page ' + page)
      if (!this.closed)
        this.pending = this.start()
      return bytes
    }
    finally {
      this.busy = false
    }
  }

  async [Symbol.asyncDispose]() {
    this.closed = true
    await this.pending?.result
    this.pending = undefined
    this.pages.return?.()
  }
}
