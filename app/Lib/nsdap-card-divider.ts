import type { PngDimensions } from './nsdap-htr-preprocess'

interface Bounds {
  x: number
  y: number
  w: number
  h: number
}

type Project = (area: PngDimensions & { x: number, y: number }, bands: number) => Uint32Array

const bands = 8

// A surname underline can be darker than the divider. Require a single
// shallow line running through both ends and at least six sections.
function fitDivider(peaks: number[], height: number) {
  let best: number[] = []
  for (const left of [0, 1]) {
    for (const right of [7, 6]) {
      const start = peaks[left]!
      const end = peaks[right]!
      const slope = (end - start) / (right - left)
      if (start < 0 || end < 0 || Math.abs(slope) * (bands - 1) > height * 0.015)
        continue
      const hits = peaks.filter((y, i) => y >= 0 && Math.abs(y - start - slope * (i - left)) <= height * 0.002)
      if (hits.length > best.length)
        best = hits
    }
  }
  return best.length >= 6 ? best : undefined
}

function measureDivider(field: Bounds, row: Bounds, page: PngDimensions, project: Project) {
  const { x, w: width } = row
  const bottom = row.y + row.h
  if (field.x <= page.width * 0.30 || width < page.width * 0.30 || x < 0 || x + width > page.width
    || row.y < 0 || row.h <= 0 || width < bands || row.y < field.y || bottom > page.height || page.height < 500)
    return
  const px = (fraction: number) => Math.round(page.height * fraction)
  const y = Math.max(0, field.y, row.y - px(0.04))
  const end = Math.min(page.height, bottom + px(0.016))
  const ink = project({ x, y, width, height: end - y }, bands)
  const mean = (line: number, band: number) => ink[(line - y) * bands + band]! * bands / width
  const peaks: number[] = []
  for (let band = 0; band < bands; band++) {
    let peak = -1
    let darkness = 35
    for (let line = row.y + px(0.016); line < end; line++) {
      const value = mean(line, band)
      if (value > darkness) {
        peak = line
        darkness = value
      }
    }
    // Both sides of a printed rule must return to lighter paper.
    const pad = px(0.004)
    peaks.push(peak >= y + pad && peak + pad < end
      && Math.max(mean(peak - pad, band), mean(peak + pad, band)) < darkness / 2 ? peak : -1)
  }
  const hits = fitDivider(peaks, page.height)
  if (!hits)
    return
  const first = Math.min(...hits)
  const last = Math.max(...hits)
  return { first, last, hits, y, end, mean, px, bottom }
}

type StripProject = (area: Parameters<Project>[0], bands: number, cutoff: number) => Uint32Array

// A displaced Name heading puts the cut through both words and the
// occupation inside the field. Use the printed label as a baseline
// only when a substantial part of the surname crosses the top edge.
function recoverHighRow(field: Bounds, page: PngDimensions, project: StripProject, sample: boolean) {
  const { x, y, w, h } = field
  const px = (fraction: number) => Math.round(page.height * fraction)
  const col = (fraction: number) => Math.round(page.width * fraction)
  const above = px(0.024)
  const below = px(0.03)
  if (page.height < 500 || page.width < 400 || x < 0 || x + w > page.width || y < above
    || y + h > page.height || w < col(0.33) || w > col(0.37) || h > px(0.063))
    return field
  const ink = project({ x, y: y - above, width: w, height: above + below }, w, 210)
  function hits(line: number, left: number, right: number) {
    let count = 0
    const offset = (line + above) * w
    const end = col(right)
    for (let i = col(left); i < end; i++) {
      if (ink[offset + i]! >= 16)
        count++
    }
    return count
  }
  for (let line = -px(0.004); line <= px(0.006); line++) {
    const count = hits(line, 0.05, 0.18)
    if (count < col(0.004) || count > col(0.08))
      return field
  }
  let first = below
  let last = -1
  for (let line = 0; line < below; line++) {
    if (hits(line, 0, 0.04) >= col(0.009)) {
      first = Math.min(first, line)
      last = line
    }
  }
  if (first < px(0.008) || last > px(0.026) || last - first < px(0.004) || last - first > px(0.011))
    return field
  let given = 0
  for (let line = 0; line <= last; line++) {
    if (hits(line, 0.19, 0.32) >= col(0.007))
      given++
  }
  if (given < px(0.004))
    return field

  // Include the taller of the two capitals. Leave the original lower
  // margin for review samples, but read only the line by the heading.
  let gap = 0
  for (let line = -1; line >= -above; line--) {
    gap = hits(line, 0.04, 0.326) < col(0.0015) ? gap + 1 : 0
    if (gap >= px(0.004))
      return { x, y: y + line, w, h: (sample ? h : last + 1 + px(0.003)) - line }
  }
  return field
}

// A handwritten replacement above a typed name can be too faint for
// page OCR. A loop can reach below the dotted line. Follow only strokes
// that cross the edge of the field and stop at clear paper.
function expandShortRow(field: Bounds, page: PngDimensions, project: StripProject) {
  const { x, y, w, h } = field
  const px = (fraction: number) => Math.round(page.height * fraction)
  if (page.height < 500 || x < 0 || x + w > page.width
    || w < page.width * 0.27 || w > page.width * 0.37 || h < px(0.04) || h > px(0.052)
    || y < px(0.02) || y + h > page.height)
    return field

  const sections = 12
  const depth = Math.max(2, px(0.001))
  function follow(top: boolean) {
    // The next row can begin inside the field. Require a longer
    // continuous stroke back into the name before extending down.
    const inside = top ? depth : px(0.008)
    const limit = top ? px(0.02) : Math.min(px(0.009), page.height - y - h)
    if (limit <= depth)
      return 0
    const start = top ? y - limit : y + h - inside
    const ink = project({ x, y: start, width: w, height: limit + inside }, sections, 210)
    const mean = (line: number, section: number) => {
      const index = top ? limit - 1 - line : inside + line
      return ink[index * sections + section]! * sections / w
    }
    const crossing: number[] = []
    // Exclude the printed heading and the address divider at the edges.
    for (let section = 1; section < sections - 1; section++) {
      let line = -inside
      for (; line < depth; line++) {
        const darkness = mean(line, section)
        if (darkness < 0.5 || darkness > 30)
          break
      }
      if (line === depth)
        crossing.push(section)
    }
    if (!crossing.length || crossing.length > (top ? 3 : 2))
      return 0

    let gap = 0
    for (let line = depth; line < limit; line++) {
      if (crossing.some(section => mean(line, section) > 30))
        return 0
      gap = crossing.some(section => mean(line, section) >= 0.5) ? 0 : gap + 1
      if (gap >= px(top ? 0.003 : 0.0015))
        return line + 1
    }
    return 0
  }

  // A capital above Name can start outside the printed label. Check
  // the upper part only, before the label begins. The loop may be
  // separated from its diagonal by a few faded pixels.
  function leftLoop() {
    const limit = Math.round(page.width * 0.03)
    const gap = Math.round(page.width * 0.006)
    if (x < limit || gap < 2)
      return 0
    const width = limit + gap
    const height = px(0.019)
    const ink = project({ x: x - limit, y, width, height }, width, 210)
    let clear = 0
    let columns = 0
    let loop = 0
    for (let i = width - 1; i >= 0; i--) {
      let hits = 0
      let previous = -1
      let open = false
      for (let j = 0; j < height; j++) {
        if (!ink[j * width + i])
          continue
        hits++
        if (previous >= 0 && j - previous > px(0.004))
          open = true
        previous = j
      }
      if (hits > height * 0.7)
        return 0
      if (hits && i < limit) {
        columns++
        if (open)
          loop++
      }
      clear = hits ? 0 : clear + 1
      if (clear >= gap)
        return columns >= gap && loop >= gap / 2 ? limit - i : 0
    }
    return 0
  }

  const above = follow(true)
  const below = follow(false)
  const left = above ? leftLoop() : 0
  return above || below ? { x: x - left, y: y - above, w: w + left, h: h + above + below } : field
}

// A replacement can sit entirely above "Vor- und Zuname", left of the
// original surname. Use the divider as the baseline even when page OCR
// missed the handwriting. Stop short of the membership number.
function includeWideCorrection(field: Bounds, page: PngDimensions, first: number, project: StripProject) {
  const px = (fraction: number) => Math.round(page.height * fraction)
  const width = Math.round(page.width * 0.095)
  const y = Math.max(field.y, first - px(0.044))
  const height = first - px(0.024) - y
  const sections = 12
  // A field already widened for a correction includes this area.
  if (field.w < page.width * 0.38 || field.w > page.width * 0.41
    || field.x < width || width < sections || height < px(0.014))
    return field

  const x = field.x - width
  const ink = project({ x, y, width, height }, sections, 210)
  const depth: number[] = []
  let adjacent = 0
  let longest = 0
  for (let band = 0; band < sections; band++) {
    let traces = 0
    let strokes = 0
    for (let line = 0; line < height; line++) {
      const darkness = ink[line * sections + band]! * sections / width
      if (darkness >= 0.5 && darkness < 90)
        strokes++
      if (darkness >= 0.5 && darkness < 35)
        traces++
    }
    depth.push(strokes)
    // A thin rule is too short vertically. A film edge, shadow or
    // isolated flourish should not look like a word.
    adjacent = traces >= px(0.004) && traces < height * 0.9 ? adjacent + 1 : 0
    longest = Math.max(longest, adjacent)
  }
  if (longest >= 5)
    return longest < sections ? { ...field, x, w: field.w + width } : field

  // Sometimes just the capital starts over the heading. Find its
  // left margin before trying to join it to the rest of the word.
  // Allow denser strokes here since the next letters must corroborate it.
  let start = sections
  while (start > 0 && depth[start - 1]! >= px(0.004) && depth[start - 1]! < height * 0.9)
    start--
  const leading = sections - start
  if (leading < 2 || leading > 4 || depth[start - 1]! >= px(0.002))
    return field

  const inside = 3
  const span = Math.round(width * inside / sections)
  const next = project({ x: field.x, y, width: span, height }, inside, 210)
  for (let band = 0; band < inside; band++) {
    let overlap = 0
    for (let line = 0; line < height; line++) {
      const edge = ink[line * sections + sections - 1]! * sections / width
      const stroke = next[line * inside + band]! * inside / span
      if (edge >= 0.5 && edge < 90 && stroke >= 0.5 && stroke < 90)
        overlap++
    }
    if (overlap < px(0.003))
      return field
  }
  const left = Math.ceil(width * (leading + 1) / sections)
  return { ...field, x: field.x - left, w: field.w + left }
}

// On a tall Name field a new surname can sit entirely within the original
// margins. Require a separate word above a struck line in the same column.
export function correctionAboveStrike(field: Bounds, row: Bounds, page: PngDimensions, project: StripProject): Bounds | undefined {
  const px = (fraction: number) => Math.round(page.height * fraction)
  const width = Math.round(page.width * 0.22)
  const height = Math.min(field.h, px(0.065))
  if (page.height < 500 || width < 100 || field.x < 0 || field.y < 0 || field.x > page.width * 0.30
    || field.x + field.w > page.width || field.y + field.h > page.height || field.w < width
    || field.h < px(0.056) || field.h > px(0.08) || row.y - field.y < px(0.017))
    return

  const ink = project({ x: field.x, y: field.y, width, height }, width, 210)
  const left = Math.round(page.width * 0.074)
  const right = Math.round(page.width * 0.158)
  const rows: { first: number, last: number }[] = []
  // Measure the middle of the surname so that a handwritten "geb."
  // on the left cannot bridge the gap between the lines.
  for (let y = 0; y < height; y++) {
    let sum = 0
    for (let x = left; x < right; x++)
      sum += ink[y * width + x]!
    if (sum < (right - left) / 2)
      continue
    const previous = rows.at(-1)
    if (!previous || y - previous.last > Math.max(2, px(0.0007)))
      rows.push({ first: y, last: y })
    else
      previous.last = y
  }

  // Follow the horizontal stroke inside the older line. Allow a slight
  // slope, but leave the underline and printed baseline out of the search.
  function crossed(first: number, last: number, start: number, end: number) {
    const radius = Math.max(1, px(0.0004))
    for (let y = first + px(0.002); y < Math.min(first + px(0.018), last - px(0.002)); y++) {
      let run = 0
      for (let x = Math.round(page.width * 0.038); x < Math.round(page.width * 0.178); x++) {
        let dark = false
        for (let j = y - radius; j <= y + radius; j++)
          dark ||= ink[j * width + x]! > 24
        run = dark ? run + 1 : 0
        if (run >= page.width * 0.03 && Math.min(x + 1, end + 1) - Math.max(x + 1 - run, start) >= page.width * 0.012)
          return true
      }
    }
    return false
  }

  for (const [i, upper] of rows.entries()) {
    const lower = rows[i + 1]
    const depth = upper.last - upper.first + 1
    if (!lower || depth < px(0.009) || depth > px(0.024) || upper.last > row.y - field.y + px(0.014)
      || lower.first > px(0.055) || lower.last - lower.first < px(0.007))
      continue

    // Separate a prefix from the surname and require clear margins.
    let start = 0
    let last = -width
    let columns = 0
    for (let x = 0; x < width; x++) {
      let hits = 0
      for (let y = upper.first; y <= upper.last; y++) {
        if (ink[y * width + x]! >= 12)
          hits++
      }
      if (hits < 2 || hits > depth * 0.9)
        continue
      if (x - last > page.width * 0.009) {
        start = x
        columns = 0
      }
      last = x
      columns++
    }
    const pad = Math.round(page.width * 0.006)
    if (start < pad || start > page.width * 0.12 || last + pad >= width
      || columns < page.width * 0.042 || columns < (last - start) * 0.60
      || !crossed(lower.first, lower.last, start, last))
      continue
    const top = Math.max(0, upper.first - px(0.003))
    const end = Math.min(lower.first, upper.last + 1 + px(0.003))
    return { x: field.x + start - pad, y: field.y + top, w: last - start + 1 + pad * 2, h: end - top }
  }
}

/** Isolate the writing that made the strip wider. Do not feed the
 * printed heading or the old surname into the same handwriting line. */
export function raisedHeadingBounds(initial: Bounds, field: Bounds, page: PngDimensions, project: Project): Bounds | undefined {
  if (field.x >= initial.x || field.x < 0 || field.x + field.w !== initial.x + initial.w)
    return
  if (initial.x <= page.width * 0.30) {
    if (field.y >= initial.y)
      return
    return { x: field.x, y: field.y, w: Math.round(page.width * 0.15), h: Math.round(page.height * 0.026) }
  }
  const rule = measureDivider(initial, initial, page, project)
  if (!rule)
    return
  // A detached word usually ends near the original margin. When just
  // its capital crossed that margin, leave space for the next letters.
  const leading = initial.x - field.x
  const extra = leading > page.width * 0.05 ? 0.03 : 0.065
  const y = Math.max(field.y, rule.first - rule.px(0.044))
  const bottom = rule.first - rule.px(0.017)
  if (bottom <= y)
    return
  return { x: field.x, y, w: leading + Math.round(page.width * extra), h: bottom - y }
}

/** Keep all of the sampled field, including corrections above the heading.
 * A low rule or a short stroke crossing the cut needs extra space below. */
export function nameStripBounds(field: Bounds, page: PngDimensions, project: StripProject, purpose: 'sample' | 'reading' = 'sample') {
  if (field.x <= page.width * 0.30) {
    if (field.h >= Math.round(page.height * 0.056))
      return recoverHighRow(field, page, project, purpose === 'sample')
    return expandShortRow(field, page, project)
  }
  const rule = measureDivider(field, field, page, (area, count) => project(area, count, 160))
  if (!rule)
    return field
  const expanded = includeWideCorrection(field, page, rule.first, project)
  const { last, bottom, mean, px, end } = rule
  // Clear a low rule, then follow descending strokes only until the ink
  // stops. A fixed margin can pick up the address or truncate a long loop.
  const cut = Math.max(bottom, Math.min(page.height, last + px(0.003)))
  const limit = Math.min(end, last + px(0.02))
  // Samples retain the divider as a visual landmark. The close-up reader
  // only needs more space when ink continues past it.
  const extend = (line: number) => {
    if (line <= bottom || (purpose === 'reading' && line === cut))
      return expanded
    return { ...expanded, h: line - field.y }
  }
  if (cut >= limit || cut > last + px(0.008))
    return extend(cut)

  // Ignore film edges. Dense or widespread ink suggests another row.
  const strokes: number[] = []
  for (let band = 1; band < bands - 1; band++) {
    const ink = mean(cut, band)
    if (ink >= 10)
      return extend(cut)
    if (ink >= 0.5 && mean(cut - 1, band) >= 0.25)
      strokes.push(band)
  }
  if (strokes.length > 2)
    return extend(cut)

  let lower = cut
  // A vertical address rule can drift across a band boundary. If the
  // two bands touch, follow them together until both are clear.
  const adjacent = strokes.length === 2 && strokes[1] === strokes[0]! + 1
  for (const group of adjacent ? [strokes] : strokes.map(band => [band])) {
    let gap = 0
    for (let line = cut + 1; line < limit; line++) {
      gap = group.every(band => mean(line, band) < 0.5) ? gap + 1 : 0
      if (gap >= px(0.002)) {
        lower = Math.max(lower, line + 1)
        break
      }
    }
  }
  return extend(lower)
}

/** Locate the heavy rule between the wide name and address rows on the original page. */
export function locateNameDivider(field: Bounds, row: Bounds, page: PngDimensions, project: Project) {
  const rule = measureDivider(field, row, page, project)
  if (!rule)
    return
  const { first, last, hits, y, end, mean, px, bottom } = rule

  // Follow strokes crossing the upper edge back to a clear margin.
  // A distant speck or the film edge must not pull the row upward.
  function dark(line: number, threshold: number) {
    for (let band = 0; band < bands; band++) {
      if (mean(line, band) >= threshold)
        return true
    }
    return false
  }
  let touches = 0
  for (let line = Math.max(y, row.y - px(0.003)); line < Math.min(end, row.y + px(0.003)); line++) {
    if (dark(line, 1.5))
      touches++
  }
  let top = row.y
  if (touches >= px(0.001)) {
    let gap = 0
    const limit = Math.max(y, first - px(0.05))
    for (let line = row.y - 1; line >= limit; line--) {
      gap = dark(line, 1) ? 0 : gap + 1
      if (gap >= px(0.004) || line === limit) {
        top = line
        break
      }
    }
  }
  if (top === row.y && last < bottom)
    return

  // A descending loop can cross the rule. Leave a small margin for it
  // while excluding the next line of writing on a high name row.
  const lower = last >= bottom ? Math.min(page.height, last + px(0.007)) : Math.min(bottom, last + px(0.008))
  return { initialBounds: row, bounds: { ...row, y: top, h: lower - top }, first, last, bands: hits.length }
}

// A corrected surname may start above "Vor- und Zuname" and run into
// the line. Inspect only the space above the printed heading. A number
// in the previous column or an isolated flourish is insufficient.
export function includeHeadingNote(field: Bounds, check: NonNullable<ReturnType<typeof locateNameDivider>>, page: PngDimensions, project: (area: PngDimensions & { x: number, y: number }) => Uint32Array) {
  const { bounds } = check
  const width = bounds.x - field.x
  const height = check.first - bounds.y - Math.round(page.height * 0.022)
  if (bounds.y >= check.initialBounds.y || field.x < 0 || width < page.width * 0.08 || height < page.height * 0.01)
    return check
  const ink = project({ x: field.x, y: bounds.y, width, height })
  const threshold = page.height * 0.02
  let count = 0
  let last = -1
  for (const [i, value] of ink.entries()) {
    if (value >= threshold) {
      count++
      last = i
    }
  }
  if (count < width * 0.32 || last < width - page.width * 0.005)
    return check
  const pad = Math.min(bounds.y - field.y, Math.round(page.height * 0.004))
  return {
    ...check,
    overHeading: true,
    bounds: { x: field.x, y: bounds.y - pad, w: bounds.w + width, h: bounds.h + pad },
  }
}
