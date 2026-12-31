type Reader<T> = (page: number) => Promise<T>

/**
 * One render per reader. Retain results in source order, optionally
 * allowing a second window of pages so a slow frame needn't stall the
 * other readers. A failure stops new dispatch even before its turn.
 */
export class OrderedReads<T> {
  private readonly pending = new Map<number, Promise<PromiseSettledResult<T>>>()
  private readonly idle: Reader<T>[]
  private readonly window: number
  private issued = 0
  private next = 0
  private busy = false
  private failed = false
  private closed = false

  constructor(private readonly pages: readonly number[], readers: readonly Reader<T>[], ahead = false) {
    if (!readers.length || readers.length > 16 || !pages.length || pages.length > 128
      || pages.some((p, i) => !Number.isSafeInteger(p) || p <= (pages[i - 1] ?? 0)))
      throw new Error('Invalid parallel read plan')
    this.idle = [...readers]
    this.window = readers.length * (ahead ? 2 : 1)
  }

  get complete() {
    return this.next === this.pages.length && !this.busy && !this.failed
  }

  close() {
    this.closed = true
  }

  private fill() {
    while (!this.closed && !this.failed && this.idle.length && this.pending.size < this.window && this.issued < this.pages.length) {
      const index = this.issued++
      const read = this.idle.shift()!
      const task = Promise.resolve().then(() => {
        if (this.closed)
          throw new Error('Reader stopped')
        return read(this.pages[index]!)
      })
      this.pending.set(index, task.then(
        (value) => {
          this.idle.push(read)
          this.fill()
          return { status: 'fulfilled' as const, value }
        },
        (reason) => {
          this.failed = true
          return { status: 'rejected' as const, reason }
        },
      ))
    }
  }

  async take(page: number) {
    if (this.closed || this.busy || this.pages[this.next] !== page)
      throw new Error('Unexpected page request')
    this.busy = true
    try {
      this.fill()
      const result = await this.pending.get(this.next)
      if (!result || this.closed)
        throw new Error('Reader stopped')
      if (result.status === 'rejected')
        throw result.reason
      this.pending.delete(this.next++)
      this.fill()
      return result.value
    }
    finally {
      this.busy = false
    }
  }
}
