import { expect, test } from 'bun:test'
import { frameInk, frameInkGrid, frameInkLayout, repeatInk, repeatPages, repeatWindow, reviewFrames } from '../app/Lib/nsdap-card-repeat'

const size = { width: 300, height: 379 }
function scan(offset = 0, lower = 0, jitter = 0) {
  return frameInk(size, (area, bands) => {
    expect(area).toEqual({ x: 54, y: 38, width: 192, height: 288 })
    const ink = new Uint32Array(bands * area.height)
    for (const half of [0, 1]) {
      for (let i = 0; i < 100; i++) {
        const col = 8 + (i * 13 % 67) + offset + half * lower
          + (i % 3 === 0 ? jitter : 0)
        const row = 6 + (i * 7 % 58) + half * 72
        ink[2 * row * bands + col] = 100
      }
    }
    return ink
  })
}

test('whole-frame review distinguishes a centered form from two stacked forms', () => {
  function layout(start: number, end: number, stripe = false, gap?: [number, number]) {
    const ink = frameInk(size, (area, bands) => {
      const pixels = new Uint32Array(bands * area.height)
      for (let row = start; row < end; row++) {
        if (gap && row >= gap[0] && row < gap[1])
          continue
        for (let col = 0; col < 22; col++) {
          const x = col * 4 + (stripe ? 0 : row % 3)
          pixels[row * 2 * bands + x] = 100
        }
      }
      return pixels
    })
    return frameInkLayout(size, ink)
  }
  expect(layout(4, 141)).toBe('stacked')
  // An application with no later events can have very little ink
  // between its admission stamp and the next form.
  expect(layout(4, 141, false, [25, 73])).toBe('stacked')
  expect(layout(4, 141, false, [13, 73])).toBe('unclear')
  expect(layout(37, 98)).toBe('centered')
  expect(layout(52, 113)).toBe('centered')
  expect(layout(6, 101)).toBe('unclear')
  expect(layout(1, 143, true)).toBe('unclear')
  expect(frameInkLayout(size, undefined)).toBe('unclear')
  expect(frameInkLayout({ width: 400, height: 300 }, scan())).toBe('unclear')
})

test('faint names and dark addresses support layout but cannot establish a repeat', () => {
  function form(names: boolean) {
    return frameInkGrid(size, (area, bands) => {
      const pixels = new Uint32Array(bands * area.height)
      for (let row = 4; row < 141; row++) {
        for (let col = names ? 0 : 12; col < 24; col++) {
          const x = col * 4 + row % 3
          pixels[row * 2 * bands + x] = col < 12 ? 32 : 100
        }
      }
      return pixels
    })
  }
  const faint = form(true)
  expect(frameInkLayout(size, faint)).toBe('stacked')
  expect(repeatInk(faint)).toBeUndefined()
  expect(frameInkLayout(size, form(false))).toBe('unclear')
})

test('centering cannot turn a right-heavy exposure into a repeat candidate', () => {
  const form = (shadow: boolean) => frameInk(size, (area, bands) => {
    const pixels = new Uint32Array(bands * area.height)
    for (let row = 30; row < 90; row++) {
      for (let x = 36; x < 84; x += 4)
        pixels[row * 2 * bands + x] = 32
    }
    // A faint shadow below the form falls off the grid when centered.
    if (shadow)
      pixels[140 * 2 * bands + 80] = 4
    return pixels
  })
  expect(form(false)).toBeDefined()
  expect(form(true)).toBeUndefined()
})

test('a shifted exposure can match across a blank, within two PDF pages', () => {
  const check = repeatWindow()
  expect(check(510, scan())).toBeUndefined()
  expect(check(511, undefined)).toBeUndefined()
  expect(check(512, scan(1))).toEqual({ page_number: 510, similarity: 1 })
  expect(check(515, scan())).toBeUndefined()
})

test('a matching upper card alone cannot establish a repeat', () => {
  const check = repeatWindow()
  expect(check(1, scan())).toBeUndefined()
  expect(check(2, scan(0, 8))).toBeUndefined()
  expect(check(3, scan(0, 8))?.page_number).toBe(2)
})

test('skip tiny frames, empty paper, uniform film and isolated rules', () => {
  expect(frameInk({ width: 80, height: 180 }, () => { throw new Error('unexpected projection') })).toBeUndefined()
  for (const density of [0, 10, 240]) {
    expect(frameInk(size, (area, bands) => new Uint32Array(area.height * bands).fill(density))).toBeUndefined()
  }
  expect(frameInk(size, (area, bands) => {
    const ink = new Uint32Array(area.height * bands)
    for (let row = 0; row < area.height; row++)
      ink[row * bands + 48] = 50
    return ink
  })).toBeUndefined()
})

// Selection controls what the reader sees. Repeat checks run on physical
// neighbors, including unregistered pages and gaps in the review queue.
test('a single selected page can find a repeat before the start of a batch', () => {
  const frame = { page_number: 4, nara_page_id: null }
  const check = repeatWindow()
  const pages = [...repeatPages([frame], 4)]
  expect(pages.map(p => p.page)).toEqual([2, 3, 4])
  const matches = pages.map(({ page, selected }) => {
    const match = check(page, page === 3 ? undefined : scan())
    return selected && { selected, match }
  }).filter(Boolean)
  expect(matches).toEqual([{ selected: frame, match: { page_number: 2, similarity: 1 } }])
})

test('sparse selections render shared neighbors once and skip distant gaps', () => {
  const frames = [1, 2, 4, 11].map(page_number => ({ page_number }))
  const pages = [...repeatPages(frames, 11)]
  expect(pages.map(p => p.page)).toEqual([1, 2, 3, 4, 5, 6, 9, 10, 11])
  expect(pages.map(p => p.selected).filter(Boolean)).toEqual(frames)
  expect([...repeatPages([], 9)]).toEqual([])
})

test('both cards can move independently when the frame is photographed again', () => {
  const check = repeatWindow()
  check(18, scan())
  expect(check(20, scan(-3, 5))).toEqual({ page_number: 18, similarity: 1 })
})

test('minor print displacement within a card can still match a second exposure', () => {
  const check = repeatWindow()
  check(1, scan())
  const jitter = scan(0, 0, 1)
  expect(check(2, jitter)?.page_number).toBe(1)
})

test('similar ink density without matching details is insufficient', () => {
  const check = repeatWindow()
  check(1, scan())
  expect(check(2, scan(0, 0, 2))).toBeUndefined()
})

test('matching blurred layouts still need fine detail at the same offset', () => {
  // Horizontal and vertical rulings have similar density after smoothing.
  const ruled = (vertical: boolean) => frameInk(size, (area, bands) => {
    const ink = new Uint32Array(bands * area.height)
    for (let y = 0; y < area.height; y += 2) {
      for (let x = 0; x < bands; x++) {
        if ((vertical ? x : y / 2) % 3 === 0)
          ink[y * bands + x] = 100
      }
    }
    return ink
  })
  const check = repeatWindow()
  check(1, ruled(true))
  expect(check(2, ruled(false))).toBeUndefined()
  expect(check(3, ruled(false))?.page_number).toBe(2)
})

test('a pending first exposure can find a later copy beyond the limit', async () => {
  const visits: number[] = []
  const frames = [{ page_number: 7, id: 42 }]
  const results = []
  for await (const result of reviewFrames(frames, 9, async (page, frame) => {
    visits.push(page)
    return { ink: page === 7 || page === 9 ? scan() : undefined, output: frame }
  }))
    results.push(result)
  expect(visits).toEqual([5, 6, 7, 8, 9])
  expect(results).toEqual([{ ...frames[0], followingRepeat: { page_number: 9, similarity: 1 } }])
})

test('lookahead keeps PDF order without rereading a shared neighbor or crossing the roll end', async () => {
  const visits: number[] = []
  const frames = [1, 2, 3, 10].map(page_number => ({ page_number }))
  const results = []
  for await (const result of reviewFrames(frames, 11, async (page, frame) => {
    visits.push(page)
    return { ink: scan(), output: frame }
  }))
    results.push(result)
  expect(visits).toEqual([1, 2, 3, 4, 5, 8, 9, 10, 11])
  expect(results.map(item => item.page_number)).toEqual([1, 2, 3, 10])
  expect(results[0]?.followingRepeat?.page_number).toBe(2)
  expect(results[1]?.possibleRepeat?.page_number).toBe(1)
  expect(results[1]?.followingRepeat?.page_number).toBe(3)
  expect(results[3]?.possibleRepeat?.page_number).toBe(8)
  expect(results[3]?.followingRepeat?.page_number).toBe(11)
})

test('a wider search finds retakes across a sequence of intervening pages', async () => {
  const frames = [306, 307, 308, 316].map(page_number => ({ page_number }))
  const visits: number[] = []
  const results = []
  for await (const result of reviewFrames(frames, 317, async (page, frame) => {
    visits.push(page)
    const ink = [308, 316].includes(page) ? scan() : [306, 312].includes(page) ? scan(0, 0, 2) : undefined
    return { ink, output: frame }
  }, 8))
    results.push(result)
  expect(visits).toEqual(Array.from({ length: 20 }, (_, i) => 298 + i))
  expect(results.map(t => t.page_number)).toEqual([306, 307, 308, 316])
  expect(results[0]?.followingRepeat?.page_number).toBe(312)
  expect(results[1]).toEqual(frames[1]!)
  expect(results[2]?.followingRepeat?.page_number).toBe(316)
  expect(results[3]?.possibleRepeat?.page_number).toBe(308)
  const compare = repeatWindow(8)
  compare(8, scan())
  expect(compare(17, scan())).toBeUndefined()
})

test('invalid repeat distances fail before rendering a page', async () => {
  for (const radius of [0, -1, 2.5, Number.NaN, Infinity, 33]) {
    const reviews = reviewFrames([{ page_number: 4 }], 9, async () => {
      throw new Error('unexpected render')
    }, radius)
    await expect(reviews.next()).rejects.toThrow('--repeat-radius')
  }
})

test('without a repeat check, only selected pages are opened', async () => {
  const frames = [{ page_number: 2 }, { page_number: 20 }]
  const visits: number[] = []
  const results = []
  for await (const result of reviewFrames(frames, undefined, async (page, frame) => {
    visits.push(page)
    return { output: frame }
  }))
    results.push(result)
  expect(visits).toEqual([2, 20])
  expect(results).toEqual(frames)
})

test('a requested page must produce a review even if no ink is found', async () => {
  for (const limit of [undefined, 4]) {
    const reviews = reviewFrames([{ page_number: 2 }], limit, async () => ({}))
    await expect(reviews.next()).rejects.toThrow('Missing review for page 2')
  }
})

function singleCard(top: number, bottom = 0) {
  return frameInk(size, (area, bands) => {
    const ink = new Uint32Array(bands * area.height)
    for (let i = 0; i < 240; i++) {
      const local = i * 13 % 60
      const col = 8 + (i * 23 % 73) + (local >= 30 ? bottom : 0)
      ink[2 * (top + local) * bands + col] = 100
    }
    return ink
  })
}

test('a single card can move across the middle of a mostly blank page', () => {
  const check = repeatWindow()
  check(1, singleCard(29))
  expect(check(3, singleCard(41))).toEqual({ page_number: 1, similarity: 1 })
  expect(check(4, singleCard(41, 9))).toBeUndefined()
})

function tiltedCard(angle: number, changed = false) {
  return frameInk(size, (area, bands) => {
    const ink = new Uint32Array(bands * area.height)
    for (const half of [0, 1]) {
      const theta = half === 0 ? angle : 0
      for (let i = 0; i < 180; i++) {
        const x = i * 17 % 79 - 39
        const y = i * 7 % 53 - 26
        const col = Math.round(47.5 + x * Math.cos(theta) - y * Math.sin(theta))
        const row = Math.round(35.5 + x * Math.sin(theta) + y * Math.cos(theta))
        ink[2 * (row + 72 * half) * bands + (half && changed ? 95 - col : col)] = 100
      }
    }
    return ink
  })
}

test('a tilted upper card can repeat only with the same lower card', () => {
  const check = repeatWindow()
  check(23, tiltedCard(0))
  expect(check(24, tiltedCard(0.045, true))).toBeUndefined()
  expect(check(25, tiltedCard(0.045))?.page_number).toBe(23)
})

test('a printed table on the right cannot establish a repeat on a sparse reverse', () => {
  const form = (filled: boolean) => frameInk(size, (area, bands) => {
    const ink = new Uint32Array(bands * area.height)
    for (let row = 40; row < 104; row++) {
      for (let col = 6; col < 90; col++) {
        const rule = col >= 54 && (col % 9 === 0 || row % 20 === 0)
        const text = col < 48 && row % 5 === 0 && (filled || col % 4 === 0)
        if (rule || text)
          ink[2 * row * bands + col] = rule ? 100 : 72
      }
    }
    return ink
  })
  const check = repeatWindow()
  check(1, form(false))
  expect(check(3, form(false))).toBeUndefined()
  check(5, form(true))
  expect(check(7, form(true))).toEqual({ page_number: 5, similarity: 1 })
})
