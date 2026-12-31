import { expect, test } from 'bun:test'
import { OrderedReads } from '../app/Lib/nara-ordered-reads'

test('read only the issued pages, buffer one per reader and deliver them in order', async () => {
  const log: number[] = []
  const delayed = Promise.withResolvers<number>()
  const read = async (page: number) => {
    log.push(page)
    return page === 1 ? delayed.promise : page
  }
  const queue = new OrderedReads([1, 3, 7, 9, 12], [read, read])
  const first = queue.take(1)
  await Bun.sleep(1)
  expect(log).toEqual([1, 3])
  delayed.resolve(1)
  expect(await first).toBe(1)
  expect(await queue.take(3)).toBe(3)
  expect(await queue.take(7)).toBe(7)
  expect(await queue.take(9)).toBe(9)
  expect(await queue.take(12)).toBe(12)
  expect(log).toEqual([1, 3, 7, 9, 12])
  expect(queue.complete).toBe(true)
  await expect(queue.take(13)).rejects.toThrow()
})

test('reject duplicate, out-of-order and unauthorized requests before starting more work', async () => {
  const read = async (page: number) => page
  for (const pages of [[1, 1], [2, 1], [0, 1], [1.2], [], Array.from({ length: 129 }, (v, i) => i + 1)])
    expect(() => new OrderedReads(pages, [read, read])).toThrow()
  expect(() => new OrderedReads([1], [])).toThrow()
  expect(() => new OrderedReads([1], Array.from({ length: 17 }, () => read))).toThrow()
  const log: number[] = []
  const track = async (page: number) => log.push(page)
  const queue = new OrderedReads([7, 8, 9], [track, track])
  await expect(queue.take(8)).rejects.toThrow()
  expect(log).toEqual([])
  expect(queue.complete).toBe(false)
})

test('a rejected speculative read stays with its page and prevents further dispatch', async () => {
  const log: number[] = []
  const read = async (page: number) => {
    log.push(page)
    if (page === 2)
      throw new Error('invalid raster')
    await Bun.sleep(2)
    return page
  }
  const queue = new OrderedReads([1, 2, 3, 4], [read, read])
  expect(await queue.take(1)).toBe(1)
  await expect(queue.take(2)).rejects.toThrow('invalid raster')
  expect(queue.complete).toBe(false)
  expect(log).toEqual([1, 2])
})

test('idle readers can take the next page while an earlier page runs, up to a second window', async () => {
  const log: number[] = []
  const delayed = Promise.withResolvers<number>()
  const read = async (page: number) => {
    log.push(page)
    return page === 1 ? delayed.promise : page
  }
  const queue = new OrderedReads([1, 2, 3, 5, 8], [read, read], true)
  const first = queue.take(1)
  await Bun.sleep(2)
  expect(log).toEqual([1, 2, 3, 5])
  await expect(queue.take(1)).rejects.toThrow()
  delayed.resolve(1)
  expect(await first).toBe(1)
  for (const page of [2, 3, 5, 8])
    expect(await queue.take(page)).toBe(page)
  expect(log).toEqual([1, 2, 3, 5, 8])
  expect(queue.complete).toBe(true)
})

test('cancelling an in-flight plan prevents all further dispatch', async () => {
  const log: number[] = []
  const read = async (page: number) => {
    log.push(page)
    await Bun.sleep(5)
    return page
  }
  const queue = new OrderedReads([1, 2, 3, 4], [read, read], true)
  const issued = queue.take(1)
  await Bun.sleep(1)
  queue.close()
  await expect(issued).rejects.toThrow()
  await expect(queue.take(2)).rejects.toThrow()
  expect(log).toEqual([1, 2])
})
