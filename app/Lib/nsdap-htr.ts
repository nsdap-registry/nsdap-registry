import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { projectPath } from '@stacksjs/path'
import { cleanFormName, OcrLexicon, OcrModel, ocrBinaryPath, recognizeBatchFilesWithModels, recognizeFileWithModels } from 'zig-ocr'
import { COMMON_GERMAN_GIVEN_NAMES, HISTORICAL_GERMAN_GIVEN_NAMES } from './nsdap-german-names'

/**
 * Handwritten-text recognition powered natively by `zig-ocr` (in-process FFI
 * for inference + standalone `ocr` binary for training).
 *
 * Loads Kraken 7 `.safetensors`, legacy `.mlmodel`, and Tesseract `.traineddata`
 * models directly in native memory with zero Python, PyTorch, or Kraken venv
 * overhead, keeping all card images strictly local on CPU.
 */

/** Where HTR training pairs and trained models live (shared across deploys). */
export function htrRoot(): string {
  return process.env.NSDAP_HTR_ROOT || projectPath('storage/htr')
}

/** Where field crops are written, and the URL they are served from. */
export function cropDir(): string {
  return process.env.NSDAP_CROP_DIR || projectPath('public/htr/crops')
}

/** The public URL for a stored crop key such as `crops/1-p300-name.png`. */
export function cropUrl(cropKey: string): string {
  const name = String(cropKey ?? '').split('/').pop()?.trim() ?? ''
  if (!name || name === '.' || name === '..' || name.includes('\\'))
    return ''
  return `/htr/crops/${encodeURIComponent(name)}`
}

/** Locate the standalone native `ocr` CLI binary shipped by `zig-ocr`. */
export function ocrCliPath(): string | null {
  return ocrBinaryPath() ?? Bun.which('ocr') ?? null
}

/**
 * Detect blank `geborene` / `verehelichte` crops on male cards where either:
 *  - the crop window drops down into the next printed row (`Geb.-Ort: Berlin`, `Geb.-Dat:`, etc.), or
 *  - the neural net emits a repeating dotted-baseline CTC hallucination (`Eressereegereisteerioo`,
 *    `AlehssEsEGGFe`, `ARbAr`, `Aith bttt`, `3 j 5 Er 3`, `28i`).
 */
export function isBlankMarriedFieldBleed(rawText: string | undefined, cleanText?: string): boolean {
  const raw = String(rawText ?? '').trim()
  const text = String(cleanText ?? raw).trim()
  if (!raw && !text)
    return false
  if (/^\s*(?:[GB]eb\s*[.,\-]*\s*(?:[O0D]rt|Dat|Zeit)|Geburts(?:ort|zeit|tag)|Ort\s*[:.]|Ortsgr|Wohn(?:ung|ort)|Beruf\s*[:.]|Aufn(?:ahme)?\s*[:.]|Mitgl|Nr\s*[:.])/i.test(raw))
    return true
  if (/^\d{1,2}[.,/\-]\d{1,2}[.,/\-]\d{2,4}\b/.test(text))
    return true
  if (/^[A-ZÄÖÜ][a-zäöüß]{2,}\/[A-ZÄÖÜ]/.test(text))
    return true
  // Digits, 3+ identical repeated characters (`bttt`, `eeee`, `iiiiii`), or erratic mid-word caps (`ARbAr`, `BermaNN`, `AlehssEsEGGFe`).
  if (/\d/.test(text))
    return true
  if (/(.)\1{2,}/i.test(text))
    return true
  if (/[a-zäöüß][A-ZÄÖÜ]{2,}|[A-ZÄÖÜ]{2}[a-zäöüß]+[A-ZÄÖÜ]|[A-ZÄÖÜ][a-zäöüß]+[A-ZÄÖÜ][a-zäöüß]+[A-ZÄÖÜ]/.test(text))
    return true
  // Long dotted-line CTC stroke loops (`Eressereegereisteerioo`, `Eeheseessesnsteesisebis`, `Essateguerenness`).
  const tokens = text.split(/\s+/).filter(Boolean)
  for (const tok of tokens) {
    if (tok.length >= 14) {
      const loopChars = (tok.match(/[eirsnuac]/gi) ?? []).length
      if (loopChars / tok.length >= 0.65)
        return true
    }
  }
  return false
}

/** Compatibility alias for `ocrCliPath()` (replaces `ketos`). */
export const ketosPath = ocrCliPath

/** Compatibility alias for `ocrCliPath()` (replaces `kraken`). */
export const krakenPath = ocrCliPath

/** Where ground-truth pairs are written for training. */
export function trainingDir(): string {
  return `${htrRoot()}/training`
}

/** The trainer reopens images throughout a run. Never replace a live manifest
 * or expose a new checkpoint to model discovery during training. */
export async function createTrainingRun(root = trainingDir()): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  return mkdtemp(join(root, 'run-'))
}

/** Where approved models live. `htrModel()` picks the best/newest from here. */
export function modelDir(): string {
  return `${htrRoot()}/models`
}

/** The first useful evaluation checkpoint, not a claim that labelling is done. */
export const MIN_TRAINING_PAIRS = 500

/** Convert the human-facing validation percentage to a training ratio. */
export function krakenTrainingPartition(validationPercent: number): number | null {
  if (!Number.isFinite(validationPercent) || validationPercent < 5 || validationPercent > 40)
    return null

  return Number(((100 - validationPercent) / 100).toFixed(4))
}

export interface HtrTrainingSplit {
  training: string[]
  evaluation: string[]
}

/**
 * Assign each crop permanently to training or evaluation by its file name.
 *
 * Hash bucketing keeps an existing crop on the same side as labels are added,
 * making checkpoint metrics directly comparable across training runs.
 */
export function splitHtrTrainingPairs(paths: string[], validationPercent: number): HtrTrainingSplit | null {
  const trainingPartition = krakenTrainingPartition(validationPercent)

  if (trainingPartition === null)
    return null

  const evaluationShare = 1 - trainingPartition
  const training: string[] = []
  const evaluation: string[] = []

  for (const path of [...paths].sort()) {
    // All revisions of one position must stay together to avoid data leakage.
    const key = (path.split('/').pop() ?? path).replace(/-r[a-f0-9]{64}\.png$/, '.png')
    const digest = createHash('sha256').update(key).digest('hex')
    const score = Number.parseInt(digest.slice(0, 12), 16) / 0xFFFFFFFFFFFF
    ;(score < evaluationShare ? evaluation : training).push(path)
  }

  return training.length > 0 && evaluation.length > 0
    ? { training, evaluation }
    : null
}

const PARTICLES = new Set(['von', 'zu', 'van', 'de', 'der', 'und'])

// The vertical rule can become an extra letter and the colon can look
// like a quote. Require punctuation for the less reliable OCR variants.
const addressHeading = /^(?:(?:wohnu(?:n[gekz]?|[rt])?|mobnung)[.:,]*|(?:w(?:[mn]?ohn[umn]n?[gez]?|ebnung|op[na]ung|ohmnz)|[wm][oe]ßnung|bohnung)[:'‘’”]+)$/i

/**
 * Strip printed NSDAP form furniture (`Vorname:`, `First name`, trailing
 * `Wohnung:`/`Wohn`/`Wwoh`/`Wo`, leading `me:`/`e:`, and isolated trailing
 * single-letter/stamp debris) via native `zig-ocr` while preserving German
 * umlauts, `ß`, honorifics (`Dr,`), and particles.
 */
export function cleanHtrNameReading(raw: string): string {
  // Dotted rules can stick to a word at either end of the field.
  // Keep initials, abbreviations and gaps within a word intact.
  const base = cleanFormName(String(raw ?? ''))
    .replace(/(^|\s)[._]{3,}(?=\p{L})|(\p{L}{3,})[._]{3,}(?=\s|$)/gu, '$1$2')
  const tokens = base
    .split(/\s+/)
    .filter(tok => tok && !/^vor?[mnar]{2,5}e[:.;,]?$/i.test(tok))
  // A wide strip can include an address after the printed column label.
  // Only treat it as a boundary after the name has actually started.
  // A typewritten comma can separate both names within a single token.
  const nameTokens = /^[\p{L}-]+,[\p{L}-]+$/u.test(tokens[0] ?? '') ? 1 : 2
  const address = tokens.findIndex((token, i) => i >= nameTokens && addressHeading.test(token))
  if (address >= 0)
    tokens.splice(address)
  while (tokens.length > nameTokens) {
    const tail = tokens[tokens.length - 1]!
    const lower = tail.toLowerCase()
    // zig-ocr retains printed periods on initials and abbreviated particles.
    if (PARTICLES.has(lower) || tail === 'I' || /^\p{L}\.$/u.test(tail))
      break
    const lettersOnly = tail.replace(/[^a-zäöüß]/gi, '')
    const isColumnBleed = tail === 'wop' || /^m[eo]ßnung$|^w+o[hlmnrug]*$|^[whm]+o[hlmnrug]{3,}$|^oh[n]?$|^orts(?:gr|er|zer)?$/i.test(lettersOnly)
    const isTinyDebris = lettersOnly.length <= 1
    if (isColumnBleed || isTinyDebris) {
      tokens.pop()
      continue
    }
    break
  }
  // Collapse consecutive exact or near-duplicate leading surname tokens
  // (`Adler Adler Vera` -> `Adler Vera`, `Aohatz Achatz Josef` -> `Achatz Josef`).
  const deduped: string[] = []
  for (const tok of tokens) {
    if (deduped.length === 0 || deduped[deduped.length - 1]!.toLowerCase() !== tok.toLowerCase())
      deduped.push(tok)
  }
  if (deduped.length >= 3 && deduped[0]!.length >= 3 && deduped[1]!.length >= 4) {
    const a = deduped[0]!.toLowerCase()
    const b = deduped[1]!.toLowerCase()
    // Collapse prefix-duplicate (`Als Alscher Bruno` -> `Alscher Bruno`) or near-duplicate
    // (`Aohatz Achatz Josef` -> `Achatz Josef`, `Ahlborm Ahlborn Erwin` -> `Ahlborn Erwin`).
    if (b.startsWith(a) && a.length >= 3) {
      deduped.splice(0, 1)
    }
    else if (a.length >= 4 && Math.abs(a.length - b.length) <= 1 && a[0] === b[0]) {
      let diffs = 0
      const n = Math.min(a.length, b.length)
      for (let i = 0; i < n; i++) {
        if (a[i] !== b[i]) diffs++
      }
      if (diffs + Math.abs(a.length - b.length) <= 2)
        deduped.splice(0, 1)
    }
  }
  return deduped.join(' ')
}

// German k, ck and kk spellings can share a filing position. A more
// common spelling on adjacent pages does not invalidate a rarer one.
function isKVariant(a: string, b: string): boolean {
  const left = a.toLowerCase()
  const right = b.toLowerCase()
  return left !== right && left.replace(/ck|kk/g, 'k') === right.replace(/ck|kk/g, 'k')
}

/** Surnames filed together can have distinct literal spellings. */
export function isFilingVariant(a: string, b: string): boolean {
  const left = a.toLowerCase()
  const right = b.toLowerCase()
  return isKVariant(a, b) || (left !== right && left.replace(/^([aeiou])h/, '$1') === right.replace(/^([aeiou])h/, '$1'))
}

export interface RollPageSurnameEntry {
  page: number
  surname: string
  labeledGiven?: string
}

const ROLL_PAGE_STOP_WORDS = new Set([
  'name', 'vorname', 'zuname', 'geb', 'geboren', 'geborene', 'geborer', 'gehe', 'verehlichte',
  'wohnu', 'wohnun', 'wohnur', 'wohnung', 'orts', 'ortsgr', 'beruf', 'hinweis', 'gau', 'mitgl', 'mitglieds', 'datum', 'first',
  'herr', 'frau', 'ledig', 'verheiratet', 'eingetr', 'ausget', 'wieder', 'monatsmeldg', 'aufn',
  'aufnah', 'aufnahme', 'wiederaufn', 'ausg', 'austritt', 'gelöscht', 'ausschl', 'abgang',
  'zugang', 'zurück', 'bemerk', 'bemerkungen', 'gestorben', 'ausgeschieden', 'ausgeschlossen',
  'verzogen', 'ort', 'kreis', 'bezirk', 'welt', 'siehe', 'unter', 'karte', 'buch',
  'straße', 'strasse', 'platz', 'dorf', 'stadt', 'arbeiter', 'kaufmann', 'angestellter',
  'beamter', 'landwirt', 'hausfrau', 'schüler',
])

const foldGermanSortKeyGlobal = (s: string): string =>
  s.toLowerCase()
    .replace(/ä/g, 'a')
    .replace(/ö/g, 'o')
    .replace(/ü/g, 'u')
    .replace(/ß/g, 'ss')
    .replace(/[éèê]/g, 'e')

type LabeledPair = RollPageSurnameEntry & { given: string }

function withFamilyRuns(entries: RollPageSurnameEntry[], ambiguous: LabeledPair[]) {
  // A given-first form can repeat the same pair on many cards. Count
  // only distinct given names on independent pages of a local family
  // run. A page with two different pairs cannot be a deciding vote.
  const pairs = new Map<string, Map<number, LabeledPair | null>>()
  for (const pair of ambiguous) {
    const { page, surname, given } = pair
    let group = pairs.get(surname)
    if (!group) {
      group = new Map()
      pairs.set(surname, group)
    }
    group.set(page, group.has(page) && group.get(page)?.given !== given ? null : pair)
  }

  // Keep these entries out of typo absorption and singleton expansion.
  // A frequent Albert must never swallow Alberth or match a lone given name.
  const extra: RollPageSurnameEntry[] = []
  for (const [surname, group] of pairs) {
    if (group.size < 4)
      continue
    const prefix = filingKey(surname).slice(0, 3)
    const nearby = entries.filter(e => e.surname !== surname && filingKey(e.surname).startsWith(prefix))
    for (const [page, pair] of group) {
      if (!pair || entries.some(e => e.page === page && e.surname === surname)
        || !nearby.some(e => e.page !== page && Math.abs(e.page - page) <= 180))
        continue
      const names = new Set<string>()
      for (const [other, name] of group) {
        if (name && Math.abs(other - page) <= 180)
          names.add(name.given)
      }
      if (names.size >= 4)
        extra.push(pair.labeledGiven ? { page, surname, labeledGiven: pair.labeledGiven } : { page, surname })
    }
  }
  return extra.length ? entries.concat(extra).sort((a, b) => a.page - b.page) : entries
}

/**
 * Harvest clean, alphabetically monotonic printed surnames (and their page numbers)
 * directly from already-extracted `nara_pages.raw_text` on the same microfilm roll.
 *
 * Requires zero human transcriptions and works across every NARA roll!
 */
export function extractRollSurnamesFromPages(
  pages: ReadonlyArray<{ pageNumber: number, rawText: string }>,
): RollPageSurnameEntry[] {
  const raw: RollPageSurnameEntry[] = []
  const ambiguous: LabeledPair[] = []
  const splitFields: RollPageSurnameEntry[] = []
  const fragments = new Set<string>()
  const labelPages = new Map<string, Set<number>>()
  function add(page: number, surname: string) {
    let seen = labelPages.get(surname)
    if (!seen) {
      seen = new Set()
      labelPages.set(surname, seen)
    }
    if (!seen.has(page)) {
      seen.add(page)
      raw.push({ page, surname })
    }
  }
  const re = /(?:^|[\s|;,.])(?:Vor-?\s*und\s*)?(?:Zu)?Name[:;.,\s_—–-]{1,24}([A-ZÄÖÜ][a-zäöüßé-]{0,22})(?=[\s.,;|]|$)/g
  for (const p of pages) {
    const text = String(p.rawText ?? '')
    if (text.length < 10)
      continue
    for (const m of text.matchAll(re)) {
      const following = text.slice(m.index + m[0].length)
      // On reference cards the Vorname heading ends the surname field.
      // OCR can split a single printed name into pieces such as Adom ei t.
      const tail = following.match(/^((?:[ \t]+[A-Za-zÄÖÜäöüßé]{1,10}){1,8}?)[ \t]+Vorname\b/)
      if (tail) {
        const surname = m[1]! + tail[1]!.replace(/[ \t]/g, '').toLowerCase()
        splitFields.push({ page: p.pageNumber, surname })
        fragments.add(`${p.pageNumber}:${m[1]}`)
        continue
      }
      // Column order can put a postal district between two Name
      // labels. A number before Vorname can still follow a real surname.
      if (/^\s+\d{1,3}[.\s|,;]*Name[:;.]/.test(following))
        continue
      const cand = (m[1] ?? '').replace(/^-+|-+$/g, '')
      // The edge of the adjacent English card can show only the
      // headings Name and Date. Require a following name on this line.
      if (cand === 'Date' && !/^[., \t]+\p{Lu}(?:\p{Ll}+|\.)/u.test(following))
        continue
      if (cand.length < 3 || !/^[A-ZÄÖÜ][a-zäöüßé-]+$/.test(cand))
        continue
      const low = cand.toLowerCase()
      if (ROLL_PAGE_STOP_WORDS.has(low))
        continue
      if (COMMON_GERMAN_GIVEN_NAMES.has(cand)) {
        // Some surnames are common forenames. Require a different
        // forename on this same line before considering one.
        const given = following.match(/^[, \t]+(\p{Lu}\p{Ll}{2,})(?=[\s.,;|]|$)/u)?.[1]
        if (cand.length >= 5 && given && given !== cand && isKnownGivenName(given) && !/[\r\n]/.test(m[0].trimStart())) {
          // Only keep a complete first line with no competing Name label.
          const single = m.index === 0 && /^Name[:;][ \t]+\p{Lu}\p{Ll}+[ \t]+\p{Lu}\p{Ll}+[ \t]*(?:\r?\n|$)/u.test(text)
            && !/\b(?:zu)?name\b/i.test(text.slice(m[0].length))
          ambiguous.push({ page: p.pageNumber, surname: cand, given, labeledGiven: single ? given : undefined })
        }
        continue
      }
      add(p.pageNumber, cand)
    }
  }
  // The archive files final f and ph together. Require two other
  // labeled pages with the ph spelling and a second distinct pair.
  // Neither a duplicate card nor its neighbour on the frame can vote.
  const witnessed = ambiguous.filter(({ page, surname }) => {
    if (!surname.endsWith('f'))
      return false
    const pages = labelPages.get(surname.slice(0, -1) + 'ph')
    return pages && [...pages].filter(p => p !== page && Math.abs(p - page) <= 90).length >= 2
  })
  for (const { page, surname, given } of witnessed) {
    if (witnessed.some(w => w.surname === surname && w.page !== page && w.given !== given))
      add(page, surname)
  }
  // Only intact labels on two other nearby pages can corroborate a join.
  // Resolve all candidates before adding any, so splits cannot boost each other.
  const supported = splitFields.filter(({ page, surname }) => {
    const seen = labelPages.get(surname)
    return seen && [...seen].filter(n => n !== page && Math.abs(n - page) <= 45).length >= 2
  })
  for (const { page, surname } of supported)
    add(page, surname)

  raw.sort((a, b) => a.page - b.page)
  if (raw.length <= 4)
    return withFamilyRuns(raw, ambiguous)

  // Enforce roll alphabetical monotonicity AND require >= 2 attestations across the roll
  // (counting both `Name:` lines and standalone word hits on other pages for already-seen
  // `Name:` surnames) so 1-hit full-page OCR typos (`Ackerma`, `Ablborn`, `Adslphs`,
  // `Adamloka`, `Mekrrger`, `Ahena`, `Adamitzky`) NEVER corrupt clean HTR readings!
  // Use German archival phonetic filing folding (`ck`/`kk` -> `k`, silent `h` after initial vowel
  // like `Ahrend`/`Arend`) so authentic co-filed spelling variants are never dropped!
  const filtered: RollPageSurnameEntry[] = []
  const counts = new Map<string, number>()
  const pageByWord = new Map<string, Set<number>>()
  const keys = raw.map(entry => filingKey(entry.surname))
  for (let i = 0; i < raw.length; i++) {
    const cur = raw[i]!
    const ck = keys[i]!
    const lo = Math.max(0, i - 8)
    const hi = Math.min(raw.length - 1, i + 8)
    let samePrefixNeighbors = 0
    for (let j = lo; j <= hi && samePrefixNeighbors < 2; j++) {
      if (j === i) continue
      const nk = keys[j]!
      if (nk[0] === ck[0] && (nk.slice(0, 2) === ck.slice(0, 2) || Math.abs((nk.charCodeAt(1) || 0) - (ck.charCodeAt(1) || 0)) <= 2))
        samePrefixNeighbors++
    }
    if (samePrefixNeighbors >= 2) {
      filtered.push(cur)
      counts.set(cur.surname, (counts.get(cur.surname) ?? 0) + 1)
      let set = pageByWord.get(cur.surname)
      if (!set) {
        set = new Set<number>()
        pageByWord.set(cur.surname, set)
      }
      set.add(cur.page)
    }
  }

  // A short family run at a change of prefix can lose all but one
  // printed Name label. Look for the same word starting lines on two
  // other nearby pages, with another labeled surname of the same initial.
  const missing = raw.filter(r => r.surname.length >= 5 && !counts.has(r.surname))
  const lineStarts = new Map(missing.map(r => [r.surname, new Set<number>()]))
  if (lineStarts.size) {
    for (const { pageNumber, rawText } of pages) {
      for (const m of String(rawText ?? '').matchAll(/^[ \t]*([A-ZÄÖÜ][a-zäöüßé-]{4,22})(?=[\s.,;|]|$)/gm)) {
        if (!fragments.has(`${pageNumber}:${m[1]}`))
          lineStarts.get(m[1]!)?.add(pageNumber)
      }
    }
    for (const { surname, page } of missing) {
      const hits = lineStarts.get(surname)!
      if (hits.size < 2 || counts.has(surname))
        continue
      const nearby = [...hits].filter(p => p !== page && Math.abs(p - page) <= 45)
      if (nearby.length < 2 || !raw.some(r => r.page !== page && r.surname[0] === surname[0] && Math.abs(r.page - page) <= 45))
        continue
      // Repeated OCR errors within a better attested run are weak
      // evidence for a new surname (for example, Aoker within Acker).
      const lo = Math.min(page, ...nearby)
      const hi = Math.max(page, ...nearby)
      if ([...pageByWord.values()].some(set => set.size > nearby.length + 1
        && [...set].filter(n => n >= lo && n <= hi).length > nearby.length + 1))
        continue
      counts.set(surname, nearby.length + 1)
      for (const n of [page, ...nearby])
        filtered.push({ page: n, surname })
    }
  }

  // Boost single-`Name:` surnames (>= 5 chars) that also appear cleanly as standalone words
  // on nearby pages where `Name:` was damaged by full-page OCR (e.g. `Adami`, `Abbing`, `Akkermann`,
  // `Ahlvers`, `Adamietz`), skipping short <= 4-char tokens (`Ade`, `Abl`, `Ado`) that match OCR noise!
  const singletons = [...counts.entries()].filter(([w, c]) => c === 1 && w.length >= 5).map(([w]) => w)
  if (singletons.length > 0) {
    const mentions = standaloneSurnames(singletons)
    for (const p of pages) {
      const text = String(p.rawText ?? '')
      if (text.length < 10) continue
      for (const word of mentions(text)) {
        const seen = pageByWord.get(word)!
        if (seen.has(p.pageNumber) || fragments.has(`${p.pageNumber}:${word}`)) continue
        seen.add(p.pageNumber)
        counts.set(word, (counts.get(word) ?? 0) + 1)
        filtered.push({ page: p.pageNumber, surname: word })
      }
    }
  }
  filtered.sort((a, b) => a.page - b.page)

  // Absorb subordinate 1-char full-page OCR typos into dominant (>= 4x more frequent)
  // printed surnames on the same roll (e.g. `Achermann`/`Ackerma` -> `Ackermann`,
  // `Ablborn` -> `Ahlborn`, `Ade`/`Abl` -> `Abe`, `Allrat` -> `Allram`), while NEVER
  // merging distinct repeated surnames of comparable frequency!
  const attested = [...counts.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1])
  const canonicalMap = new Map<string, string>()
  const canonicalEntries: Array<{ word: string, count: number }> = []
  const ed = (a: string, b: string): number => {
    const la = [...a.toLowerCase()]
    const lb = [...b.toLowerCase()]
    const dp = Array.from({ length: lb.length + 1 }, (_, j) => j)
    for (let i = 1; i <= la.length; i++) {
      let prev = dp[0]!
      dp[0] = i
      for (let j = 1; j <= lb.length; j++) {
        const tmp = dp[j]!
        dp[j] = la[i - 1] === lb[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!)
        prev = tmp
      }
    }
    return dp[lb.length]!
  }
  for (const [word, cnt] of attested) {
    // Only absorb clearly subordinate >= 6-char full-page OCR typos (`Achermann`/`Ackerma` -> `Ackermann`,
    // `Ablborn` -> `Ahlborn`, `Allrat` -> `Allram`) into a >= 5x stronger dominant printed surname!
    // Never absorb short <= 5-char surnames (`Abe`, `Adami`, `Ahls`), distinct German `k`/`ck`/`kk`
    // spellings (`Akkermann` vs `Ackermann`), or distinct surnames of similar frequency.
    const parent = word.length >= 6
      ? canonicalEntries.find(c =>
          c.count >= cnt * 5
          && c.word[0] === word[0]
          && !isFilingVariant(c.word, word)
          && ((ed(c.word, word) <= 1) || (c.word.toLowerCase().startsWith(word.toLowerCase()) && c.word.length - word.length <= 2)),
        )
      : undefined
    if (parent) {
      canonicalMap.set(word, parent.word)
      parent.count += cnt
    }
    else {
      canonicalMap.set(word, word)
      canonicalEntries.push({ word, count: cnt })
    }
  }

  const entries = filtered
    .filter(e => canonicalMap.has(e.surname))
    .map(e => ({ page: e.page, surname: canonicalMap.get(e.surname)! }))
  return withFamilyRuns(entries, ambiguous)
}

/** Find the same standalone mentions as an independent boundary check per
 * spelling. A hyphen or é may be both part of a name and a word boundary. */
function standaloneSurnames(words: readonly string[]) {
  const letter = /[A-Za-zÄÖÜäöüß]/
  // A few literal searches are cheaper than indexing every word boundary.
  if (words.length <= 48) {
    return (text: string) => words.filter((word) => {
      for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
        if (!letter.test(text.charAt(at - 1)) && !letter.test(text.charAt(at + word.length)))
          return true
      }
      return false
    })
  }

  const prefixes = new Map<string, number[]>()
  for (const [index, word] of words.entries()) {
    const prefix = word.slice(0, 5)
    if (!prefixes.has(prefix))
      prefixes.set(prefix, [])
    prefixes.get(prefix)!.push(index)
  }
  return (text: string) => {
    const found = new Set<number>()
    for (const start of text.matchAll(/(?:^|[^A-Za-zÄÖÜäöüß])[A-ZÄÖÜ]/g)) {
      const at = start.index + start[0].length - 1
      const candidates = prefixes.get(text.slice(at, at + 5))
      if (!candidates)
        continue
      for (const i of candidates) {
        const word = words[i]!
        if (!found.has(i) && text.startsWith(word, at) && !letter.test(text.charAt(at + word.length)))
          found.add(i)
      }
    }
    // Preserve the original tie order for multiple matches on one page.
    return [...found].sort((a, b) => a - b).map(i => words[i]!)
  }
}

const knownGivenNames = new Set([...COMMON_GERMAN_GIVEN_NAMES, ...HISTORICAL_GERMAN_GIVEN_NAMES])

// Spellings seen on the cards that should survive a literal reading.
// Keep them out of the decoder vocabulary and automatic promotion rules.
const literalOnlyGivenNames = new Set([
  'Abram', 'Adrian', 'Alex', 'Amand', 'Änne', 'Annemie', 'Ansas', 'Antoine', 'Apke', 'Arnoldine', 'Athanasius', 'Bärbl', 'Barthel',
  'Bernhardt', 'Bernhold', 'Betti', 'Blasius', 'Bonifatius', 'Carsten', 'Centa', 'Chriemhild', 'Cilly',
  'Claus', 'Diedrich', 'Edy', 'Ehrhardt', 'Eldert', 'Erasmus', 'Erichheinz', 'Ettje', 'Felizitas', 'Friedl', 'Fridolin', 'Gerdi', 'Giselheid', 'Gretl', 'Hanns', 'Heino', 'Henny', 'Iwer', 'Jda', 'Jean', 'Jgnaz', 'Justin',
  'Käthchen', 'Korbinian', 'Liddy', 'Lisa', 'Lisl', 'Mariedl', 'Otti', 'Ottmar', 'Reta', 'Rösel', 'Rudi', 'Salomon', 'Steffie', 'Süntke', 'Theo', 'Tinni', 'Toni', 'Vitus', 'Vollrad', 'Wenzel', 'Wenzl', 'Wilfred', 'Wulff',
])

function isKnownGivenName(name: string): boolean {
  const parts = name.split('-')
  return parts.length <= 2 && parts.every(part => knownGivenNames.has(part) || literalOnlyGivenNames.has(part))
}

/** Keep the spelling on the line when the surname and every given name align. */
export function literalGivenNames(surname: string, raw: string): string | null {
  const [family, ...given] = cleanHtrNameReading(raw).split(/\s+/)
  if (!surname || family !== surname || !given.length || given.length > 2 || !given.every(isKnownGivenName))
    return null
  return given.join(' ')
}

/**
 * Complete a physically crop-clipped German given name (e.g. `Bernha` -> `Bernhard`,
 * `Siegfrie` -> `Siegfried`) ONLY when `rawGiven` (>= 5 letters) is NOT itself a known
 * given name and has a unique extension in `COMMON_GERMAN_GIVEN_NAMES`.
 */
export function completeClippedGermanGivenName(rawGiven: string): string | null {
  if (!rawGiven || rawGiven.length < 5 || !/^[A-ZÄÖÜ][a-zäöüß]+$/.test(rawGiven))
    return null
  if (knownGivenNames.has(rawGiven))
    return null
  const low = rawGiven.toLowerCase()
  const matches: string[] = []
  for (const name of COMMON_GERMAN_GIVEN_NAMES) {
    if (name.length > rawGiven.length && name.length <= rawGiven.length + 4 && name.toLowerCase().startsWith(low))
      matches.push(name)
  }
  if (matches.length === 1)
    return matches[0]!
  // If 2 matches are simply masculine/feminine pair like `Bernhard` / `Bernhardine`, pick shortest common stem.
  if (matches.length === 2) {
    matches.sort((a, b) => a.length - b.length)
    if (matches[1]!.toLowerCase().startsWith(matches[0]!.toLowerCase()))
      return matches[0]!
  }
  return null
}

/**
 * Resolve the active HTR model. Picks explicit `NSDAP_HTR_MODEL`, or scans
 * `models/` for `.safetensors`, `.mlmodel`, and `.traineddata` weights
 * (preferring `*_best.*` checkpoints over numbered epoch files).
 */
export function htrModel(): string | null {
  const explicit = process.env.NSDAP_HTR_MODEL
  if (explicit && Bun.file(explicit).size > 0)
    return explicit

  const candidates: Array<{ path: string, mtime: number, isBest: boolean }> = []

  try {
    for (const pattern of ['models/**/*.safetensors', 'models/**/*.mlmodel', 'models/**/*.traineddata']) {
      for (const rel of new Bun.Glob(pattern).scanSync({ cwd: htrRoot() })) {
        const full = `${htrRoot()}/${rel}`
        try {
          const stat = statSync(full)
          if (stat.size > 0) {
            candidates.push({
              path: full,
              mtime: stat.mtimeMs,
              isBest: /(?:^|\/|_)best(?:[_.-][\d.]+)?\.(?:safetensors|mlmodel|traineddata)$/i.test(rel),
            })
          }
        }
        catch {
          continue
        }
      }
    }
  }
  catch {
    return null
  }

  if (candidates.length === 0)
    return null

  const bestOnly = candidates.filter(c => c.isBest)
  const pool = bestOnly.length > 0 ? bestOnly : candidates
  pool.sort((a, b) => b.mtime - a.mtime)
  return pool[0]?.path ?? null
}

/** Compatibility alias for `htrModel()`. */
export const krakenModel = htrModel

export interface HtrResult {
  text: string
  rawText?: string
  /** Integer percent, 0-100, calibrated from CTC posteriors. */
  confidence: number
  /** Normalized per-frame Shannon entropy (0 = sharp, 1 = uncertain). */
  entropy?: number
  model: string
  ms?: number
}

export interface HtrBatchItem {
  /** One-based PDF page when the reading comes directly from a roll. */
  pageNumber?: number
  id?: string | number
  path: string
  field?: string
}

export interface HtrBatchResult extends HtrResult {
  id?: string | number
  path: string
  ok: boolean
  reason?: string
}

const residentHtrModels = new Map<string, { model: OcrModel, mtimeMs: number }>()

/** Close and evict all cached HTR models (useful after training or in tests). */
export function clearResidentHtrModels(): void {
  for (const entry of residentHtrModels.values())
    entry.model.close()
  residentHtrModels.clear()
}

function getResidentHtrModel(modelPath: string, quantizeInt8 = false): OcrModel {
  const st = statSync(modelPath)
  // Automatically INT8-quantize large FP32 Kraken checkpoints (> 4 MB) for 4x lower RAM & 3x faster inference!
  const wantInt8 = quantizeInt8
    || st.size > 4 * 1024 * 1024
    || process.env.NSDAP_OCR_INT8 === '1'
    || process.env.NSDAP_OCR_INT8 === 'true'
  const mtimeMs = st.mtimeMs
  const cached = residentHtrModels.get(modelPath)
  if (cached && cached.mtimeMs === mtimeMs) {
    if (wantInt8 && !cached.model.info().quantized)
      cached.model.quantizeInt8()
    return cached.model
  }
  if (cached)
    cached.model.close()
  const model = OcrModel.load(modelPath)
  if (wantInt8 && !model.info().quantized)
    model.quantizeInt8()
  residentHtrModels.set(modelPath, { model, mtimeMs })
  return model
}

/**
 * Build a resident frequency-weighted `OcrLexicon` from confirmed family
 * transcriptions (and optionally the historical 1870–1945 German given-name
 * vocabulary) for CTC prefix beam search + OCR visual-confusion reranking.
 */
export function buildFamilyLexicon(
  transcriptions: readonly string[],
  options: { includeGermanGivenNames?: boolean, commonGivenNamesOnly?: boolean } = {},
): OcrLexicon {
  const counts = new Map<string, number>()
  if (options.includeGermanGivenNames) {
    const pool = options.commonGivenNamesOnly
      ? [...COMMON_GERMAN_GIVEN_NAMES]
      : HISTORICAL_GERMAN_GIVEN_NAMES
    for (const given of pool) {
      const w = COMMON_GERMAN_GIVEN_NAMES.has(given) ? 80 : 4
      counts.set(given, (counts.get(given) ?? 0) + w)
    }
  }
  for (const line of transcriptions) {
    for (const rawWord of String(line ?? '').split(/\s+/)) {
      const word = rawWord.replace(/^[,.;:()[\]"]+|[.,;:()[\]"]+$/g, '').trim()
      if (word.length < 2)
        continue
      counts.set(word, (counts.get(word) ?? 0) + 40)
    }
  }
  const tsv = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([word, count]) => `${word}\t${count}`)
    .join('\n')
  return OcrLexicon.fromText(tsv)
}

/**
 * Read a batch of cropped field images in-process via resident `zig-ocr` FFI
 * (zero Python startup, zero subprocesses, calibrated confidence + entropy,
 * optional frequency-weighted lexicon shallow fusion + multi-view TTA).
 */
export async function readBatchWithZigOcr(
  items: HtrBatchItem[],
  options: {
    model?: string
    models?: readonly string[]
    preprocess?: boolean
    rawText?: boolean
    beamWidth?: number
    lexicon?: OcrLexicon
    lexiconWeight?: number
    threads?: number
    quantizeInt8?: boolean
    tta?: boolean
  } = {},
): Promise<HtrBatchResult[]> {
  if (items.length === 0)
    return []

  const modelPaths = (options.models && options.models.length > 0)
    ? [...options.models]
    : (options.model ? [options.model] : (htrModel() ? [htrModel()!] : []))

  if (modelPaths.length === 0) {
    return items.map(item => ({
      id: item.id,
      path: item.path,
      ok: false,
      text: '',
      confidence: 0,
      model: '',
      reason: 'zig-ocr model unavailable',
    }))
  }

  const modelName = modelPaths.map(p => p.split('/').pop() ?? 'zig-ocr').join('+')
  let loadedModels: OcrModel[]
  try {
    loadedModels = modelPaths.map(p => getResidentHtrModel(p, options.quantizeInt8 === true))
  }
  catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return items.map(item => ({
      id: item.id,
      path: item.path,
      ok: false,
      text: '',
      confidence: 0,
      model: modelName,
      reason,
    }))
  }

  // A native batch shares its cleanup mode. Group names separately so
  // their cleanup rules cannot remove text from dates or occupations.
  const isFormNameField = (item: HtrBatchItem): boolean =>
    !options.rawText && (!item.field || item.field === 'name' || item.field === 'geborene' || item.field === 'verehelichte')

  if (items.length >= 2) {
    const cleanIndices: number[] = []
    const rawIndices: number[] = []
    for (let i = 0; i < items.length; i++) {
      if (isFormNameField(items[i]!))
        cleanIndices.push(i)
      else
        rawIndices.push(i)
    }

    const out: HtrBatchResult[] = Array.from({ length: items.length })
    const runGroup = (idxs: number[], cleanFlag: boolean) => {
      if (idxs.length === 0)
        return
      const batchOut = recognizeBatchFilesWithModels(
        loadedModels,
        idxs.map(i => items[i]!.path),
        {
          mode: 'line',
          preprocess: options.preprocess === false ? 'none' : 'cardStrip',
          threads: options.threads,
          cleanFormName: cleanFlag,
          beamWidth: options.beamWidth ?? (options.lexicon ? 5 : 1),
          lexicon: options.lexicon,
          lexiconWeight: options.lexiconWeight,
          tta: options.tta,
        },
      )
      for (let k = 0; k < idxs.length; k++) {
        const origIdx = idxs[k]!
        const item = items[origIdx]!
        const reading = batchOut[k]
        if (!reading || !reading.ok) {
          out[origIdx] = {
            id: item.id,
            path: item.path,
            ok: false,
            text: '',
            confidence: 0,
            model: modelName,
            ms: reading?.ms ?? 0,
            reason: reading?.error || 'recognition_failed',
          }
          continue
        }
        if (reading.rejectedSliver) {
          out[origIdx] = {
            id: item.id,
            path: item.path,
            ok: false,
            text: '',
            rawText: '',
            confidence: 0,
            entropy: 1,
            model: modelName,
            ms: reading.ms,
            reason: 'sliver',
          }
          continue
        }
        const rawCleanText = cleanFlag ? cleanHtrNameReading(reading.text) : reading.text
        const marriedBleed = (item.field === 'geborene' || item.field === 'verehelichte')
          && isBlankMarriedFieldBleed(reading.rawText, rawCleanText)
        const cleanText = marriedBleed ? '' : rawCleanText
        out[origIdx] = {
          id: item.id,
          path: item.path,
          ok: !marriedBleed,
          text: cleanText,
          rawText: reading.rawText,
          confidence: marriedBleed ? 0 : reading.confidence,
          entropy: marriedBleed ? 1 : reading.entropy,
          model: modelName,
          ms: reading.ms,
          reason: marriedBleed ? 'blank_field_bleed' : undefined,
        }
      }
    }

    runGroup(cleanIndices, true)
    runGroup(rawIndices, false)
    return out
  }

  const results: HtrBatchResult[] = []
  for (const item of items) {
    const t0 = performance.now()
    const cleanFlag = isFormNameField(item)
    try {
      const reading = recognizeFileWithModels(loadedModels, item.path, {
        mode: 'line',
        preprocess: options.preprocess === false ? 'none' : 'cardStrip',
        threads: options.threads,
        cleanFormName: cleanFlag,
        beamWidth: options.beamWidth ?? (options.lexicon ? 5 : 1),
        lexicon: options.lexicon,
        lexiconWeight: options.lexiconWeight,
        tta: options.tta,
      })
      const ms = Math.round(performance.now() - t0)

      if (reading.rejectedSliver) {
        results.push({
          id: item.id,
          path: item.path,
          ok: false,
          text: '',
          rawText: '',
          confidence: 0,
          entropy: 1,
          model: modelName,
          ms,
          reason: 'sliver',
        })
        continue
      }

      const rawCleanText = cleanFlag ? cleanHtrNameReading(reading.text) : reading.text
      const marriedBleed = (item.field === 'geborene' || item.field === 'verehelichte')
        && isBlankMarriedFieldBleed(reading.rawText, rawCleanText)
      const cleanText = marriedBleed ? '' : rawCleanText

      results.push({
        id: item.id,
        path: item.path,
        ok: !marriedBleed,
        text: cleanText,
        rawText: reading.rawText,
        confidence: marriedBleed ? 0 : reading.confidence,
        entropy: marriedBleed ? 1 : reading.entropy,
        model: modelName,
        ms,
        reason: marriedBleed ? 'blank_field_bleed' : undefined,
      })
    }
    catch (err) {
      results.push({
        id: item.id,
        path: item.path,
        ok: false,
        text: '',
        confidence: 0,
        model: modelName,
        ms: Math.round(performance.now() - t0),
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return results
}

/**
 * Two-pass roll-context batch reader tailored for alphabetically sorted NARA
 * microfilm rolls:
 *  1. Collect repeated surnames from the initial readings on this roll.
 *  2. Compare uncertain readings against the roll and German given names.
 */
export async function readBatchWithRollContext(
  items: HtrBatchItem[],
  options: {
    model?: string
    models?: readonly string[]
    preprocess?: boolean
    confirmedTranscriptions?: readonly string[]
    confirmedByRoll?: ReadonlyMap<string, readonly string[]>
    pageSurnamesByRoll?: ReadonlyMap<string, readonly RollPageSurnameEntry[]>
    threads?: number
    quantizeInt8?: boolean
    beamWidth?: number
  } = {},
): Promise<HtrBatchResult[]> {
  if (items.length === 0)
    return []

  // Partition `name` crops from non-name crops (`geborene`, `verehelichte`, `birth_place`,
  // `profession`, `residence`): alphabetical roll surname ordering applies ONLY to primary
  // card `name` lines, so non-name fields run in one clean batch pass with zero surname distortion!
  const nameIndices: number[] = []
  const nonNameIndices: number[] = []
  for (let i = 0; i < items.length; i++) {
    const f = items[i]!.field
    if (!f || f === 'name')
      nameIndices.push(i)
    else
      nonNameIndices.push(i)
  }
  if (nonNameIndices.length > 0) {
    const merged: HtrBatchResult[] = Array.from({ length: items.length })
    if (nameIndices.length > 0) {
      const nameItems = nameIndices.map(i => items[i]!)
      const nameRes = await readBatchWithRollContext(nameItems, options)
      for (let k = 0; k < nameIndices.length; k++)
        merged[nameIndices[k]!] = nameRes[k]!
    }
    const nonNameItems = nonNameIndices.map(i => items[i]!)
    const nonNameRes = await readBatchWithZigOcr(nonNameItems, {
      model: options.model,
      models: options.models,
      preprocess: options.preprocess,
      threads: options.threads,
      quantizeInt8: options.quantizeInt8,
      beamWidth: options.beamWidth ?? 5,
    })
    for (let k = 0; k < nonNameIndices.length; k++)
      merged[nonNameIndices[k]!] = nonNameRes[k]!
    return merged
  }

  // Partition multi-roll batches by asset/roll prefix (`<assetId>-p<page>-`) so
  // each alphabetically sorted microfilm roll gets its own isolated surname lexicon
  // and page-order monotonicity anchors without cross-roll surname leakage.
  const rollKeyOf = (item: HtrBatchItem): string => {
    const s = String(item.path || item.id || '').split('/').pop() ?? ''
    const m = s.match(/^(\d+)-p\d+-/i)
    return m?.[1] ?? '__single__'
  }
  const groups = new Map<string, number[]>()
  for (let i = 0; i < items.length; i++) {
    const k = rollKeyOf(items[i]!)
    const arr = groups.get(k) ?? []
    arr.push(i)
    groups.set(k, arr)
  }
  if (groups.size > 1) {
    // Share the initial worker pool, then build a separate lexicon per roll.
    const allFirstPass = await readBatchWithZigOcr(items, {
      model: options.model,
      models: options.models,
      preprocess: options.preprocess,
      threads: options.threads,
      quantizeInt8: options.quantizeInt8,
      beamWidth: 1,
    })
    const merged: HtrBatchResult[] = Array.from({ length: items.length })
    for (const [rollKey, idxs] of groups.entries()) {
      const subItems = idxs.map(i => items[i]!)
      const subFirstPass = idxs.map(i => allFirstPass[i]!)
      const rollConfirmed = options.confirmedByRoll?.get(rollKey) ?? options.confirmedTranscriptions
      const rollPages = options.pageSurnamesByRoll?.get(rollKey)
      const subRes = await readSingleRollWithContext(subItems, {
        ...options,
        confirmedTranscriptions: rollConfirmed,
        pageSurnames: rollPages,
        precomputedFirstPass: subFirstPass,
      })
      for (let k = 0; k < idxs.length; k++)
        merged[idxs[k]!] = subRes[k]!
    }
    return merged
  }

  const singleKey = groups.keys().next().value ?? '__single__'
  const singleConfirmed = options.confirmedByRoll?.get(singleKey) ?? options.confirmedTranscriptions
  const singlePages = options.pageSurnamesByRoll?.get(singleKey)
  return readSingleRollWithContext(items, {
    ...options,
    confirmedTranscriptions: singleConfirmed,
    pageSurnames: singlePages,
  })
}

// A closed c or mirrored b can recur throughout a typed surname run.
// Keep these decisions out of the decoder's vocabulary so they cannot
// change given names or the anchors used to interpret neighboring cards.
function correctScatteredSurnames(
  ordered: readonly { res: HtrBatchResult, page: number | null }[],
  dominant: string,
  surnamePages: ReadonlyMap<string, Set<number>>,
  printed: ReadonlyMap<string, Set<number>>,
  confirmed: readonly string[],
): void {
  const anchors = [...(surnamePages.get(dominant) ?? [])].sort((a, b) => a - b)
  if (anchors.length < 12 || dominant.length < 5)
    return

  const confirmedNames = new Set(confirmed.map(line => line.trim().split(/[\s,]+/)[0]!.toLowerCase()))
  const printedPages = printed.get(dominant)
  // A damaged dot or stem can leave l, d or nothing at the same position.
  // Require both OCR sources to favor the intact spelling, and at least
  // two different errors scattered across the same run of pages.
  if (dominant.includes('i') && printedPages && printedPages.size >= 12) {
    const intact = [...new Set([...anchors, ...printedPages])].sort((a, b) => a - b)
    const damaged = new Set<string>()
    for (let i = 1; i < dominant.length - 1; i++) {
      if (dominant[i] !== 'i')
        continue
      const candidates = ['', 'l', 'd'].map(c => dominant.slice(0, i) + c + dominant.slice(i + 1))
      const scattered = candidates.filter((word) => {
        const pages = [...(surnamePages.get(word) ?? [])].sort((a, b) => a - b)
        if (confirmedNames.has(word.toLowerCase()) || pages.length < 3 || pages.length >= anchors.length
          || (printed.get(word)?.size ?? 0) * 1.5 > printedPages.size)
          return false
        const separated = pages.filter((p, j) => j > 0 && intact.some(n => n > pages[j - 1]! && n < p))
        return separated.length >= 2
      })
      if (scattered.length >= 2)
        scattered.forEach(word => damaged.add(word))
    }
    if (damaged.size)
      correctBetweenAnchors(ordered, dominant, intact, damaged)
  }
  const protectedNames = new Set([...confirmedNames, ...[...printed.keys()].map(name => name.toLowerCase())])
  const variants = new Set<string>()
  for (const [word, pages] of surnamePages) {
    if (word.length !== dominant.length || pages.size < 2 || anchors.length < pages.size * 4
      || protectedNames.has(word.toLowerCase()))
      continue
    const i = [...word].findIndex((c, j) => c !== dominant[j])
    if (i < 1 || word.slice(i + 1) !== dominant.slice(i + 1)
      || !['co', 'oc', 'bd', 'db'].includes(dominant[i]! + word[i]!))
      continue

    const sorted = [...pages].sort((a, b) => a - b)
    // A pair needs stronger evidence of a single run. Require at least
    // three intact pages before, between and after the two occurrences.
    if (sorted.length === 2) {
      const left = sorted[0]!
      const right = sorted[1]!
      if (anchors[2]! < left && anchors[anchors.length - 3]! > right
        && anchors.filter(p => p > left && p < right).length >= 3)
        variants.add(word)
      continue
    }
    // Larger groups need three separate runs with intact readings between them.
    let gaps = 0
    for (let j = 1; j < sorted.length; j++) {
      if (anchors.some(p => p > sorted[j - 1]! && p < sorted[j]!))
        gaps++
    }
    if (gaps >= 2)
      variants.add(word)
  }
  if (variants.size)
    correctBetweenAnchors(ordered, dominant, anchors, variants)
}

// Look for an OCR error repeated across different surnames with the
// same prefix. A distinct family usually occupies its own page range.
function correctMissingDots(
  ordered: readonly { res: HtrBatchResult, page: number | null }[],
  strips: ReadonlyMap<string, Set<number>>,
  printed: ReadonlyMap<string, Set<number>>,
  confirmed: ReadonlySet<string>,
): void {
  const groups = new Map<string, Array<{ family: string, variant: string, anchors: number[] }>>()
  for (const [family, pages] of printed) {
    if (pages.size < 3 || !strips.has(family))
      continue
    for (let i = 1; i + 2 < family.length; i++) {
      if (family[i] !== 'i')
        continue
      const variant = family.slice(0, i) + 'l' + family.slice(i + 1)
      const other = printed.get(variant)
      if (!other || other.size < 2 || other.size > pages.size || confirmed.has(variant.toLowerCase()))
        continue
      const anchors = [...new Set([...pages, ...strips.get(family)!])].sort((a, b) => a - b)
      const variants = new Set([...other, ...(strips.get(variant) ?? [])])
      if (variants.size > anchors.length)
        continue
      // A block of consecutive l readings could be a separate family.
      // Require two occurrences separated and surrounded by i readings.
      const inside = [...variants].filter(p => p > anchors[0]! && p < anchors[anchors.length - 1]!)
      if (inside.length < 2)
        continue
      const left = Math.min(...inside)
      const right = Math.max(...inside)
      if (!anchors.some(p => p > left && p < right))
        continue
      const prefix = family.slice(0, i + 3)
      const group = groups.get(prefix) ?? []
      group.push({ family, variant, anchors })
      groups.set(prefix, group)
    }
  }
  for (const group of groups.values()) {
    if (group.length < 3)
      continue
    for (const { family, variant, anchors } of group)
      correctBetweenAnchors(ordered, family, anchors, new Set([variant]))
  }
}

function correctBetweenAnchors(
  ordered: readonly { res: HtrBatchResult, page: number | null }[],
  dominant: string,
  anchors: readonly number[],
  variants: ReadonlySet<string>,
): void {
  let next = 0
  for (const { res, page } of ordered) {
    if (!res.ok || page === null)
      continue
    while (next < anchors.length && anchors[next]! < page)
      next++
    const before = anchors[next - 1]
    const after = anchors[next] === page ? anchors[next + 1] : anchors[next]
    if (before === undefined || after === undefined || after - before > 180)
      continue
    const parts = res.text.split(' ')
    if (parts.length === 2 && variants.has(parts[0]!) && knownGivenNames.has(parts[1]!))
      res.text = `${dominant} ${parts[1]}`
  }
}

function indexSurnamePages(entries: readonly RollPageSurnameEntry[]): Map<string, Set<number>> {
  const pages = new Map<string, Set<number>>()
  for (const { surname, page } of entries) {
    const numbers = pages.get(surname) ?? new Set<number>()
    numbers.add(page)
    pages.set(surname, numbers)
  }
  return pages
}

function filingKey(surname: string) {
  return foldGermanSortKeyGlobal(surname).replace(/ck|kk/g, 'k').replace(/^([aeiou])h/, '$1')
}

// A spelling found only far away on an alphabetical roll is weak evidence
// if adopting it would skip a different family on two nearby pages.
function crossesLocalFamily(page: number | null, original: string, proposed: string, printed: ReadonlyMap<string, Set<number>>) {
  const sightings = printed.get(proposed)
  if (!page || !sightings || sightings.size < 2)
    return false
  const from = filingKey(original)
  const to = filingKey(proposed)
  if (from === to)
    return false
  const direction = from < to ? 1 : -1
  for (const other of sightings) {
    if ((other - page) * direction <= 25)
      return false
  }
  for (const [family, pages] of printed) {
    if (pages.size < 2)
      continue
    const key = filingKey(family)
    if (!(from < key && key < to) && !(to < key && key < from))
      continue
    let local = 0
    for (const other of pages) {
      const distance = (other - page) * direction
      if (distance > 0 && distance <= 25)
        local++
      if (local === 2)
        return true
    }
  }
  return false
}

function reconcilePrintedSurnames(
  entries: readonly RollPageSurnameEntry[],
  surnamePages: ReadonlyMap<string, Set<number>>,
  highConfSurnameSet: ReadonlySet<string>,
  confirmedFamilies: ReadonlySet<string>,
): RollPageSurnameEntry[] {
  // The page reader can systematically lose the dot on an i. Require a
  // direct disagreement on the same page, repeated clean strip evidence,
  // and no independent support for the l spelling before pooling votes.
  const printedPages = indexSurnamePages(entries)
  return entries.map((entry) => {
    const { surname, page } = entry
    if (surname.length < 6 || surnamePages.has(surname) || confirmedFamilies.has(surname.toLowerCase()))
      return entry
    let replacement: string | undefined
    for (let i = 1; i < surname.length - 1; i++) {
      if (surname[i] !== 'l')
        continue
      const dotted = surname.slice(0, i) + 'i' + surname.slice(i + 1)
      const pages = surnamePages.get(dotted)
      if (!pages || pages.size < 3 || !highConfSurnameSet.has(dotted)
        || ![...pages].some(p => Math.abs(p - page) <= 45)
        || ![...pages].some(p => printedPages.get(surname)?.has(p) && Math.abs(p - page) <= 120))
        continue
      if (replacement)
        return entry
      replacement = dotted
    }
    return replacement ? { page, surname: replacement } : entry
  })
}

export async function readSingleRollWithContext(
  items: HtrBatchItem[],
  options: {
    model?: string
    models?: readonly string[]
    preprocess?: boolean
    confirmedTranscriptions?: readonly string[]
    pageSurnames?: readonly RollPageSurnameEntry[]
    threads?: number
    quantizeInt8?: boolean
    beamWidth?: number
    precomputedFirstPass?: readonly HtrBatchResult[]
  } = {},
  decode = readBatchWithZigOcr,
): Promise<HtrBatchResult[]> {
  if (items.length === 0)
    return []

  const pages = items.map((item) => {
    if (item.pageNumber !== undefined) {
      if (!Number.isSafeInteger(item.pageNumber) || item.pageNumber < 1)
        throw new Error('Expected a positive integer PDF page')
      return item.pageNumber
    }
    const page = String(item.path || item.id || '').match(/-p(\d+)-/i)?.[1]
    return page ? Number(page) : null
  })
  const firstPass = options.precomputedFirstPass
    ? [...options.precomputedFirstPass]
    : await decode(items, {
        model: options.model,
        models: options.models,
        preprocess: options.preprocess,
        threads: options.threads,
        quantizeInt8: options.quantizeInt8,
        beamWidth: 1,
      })

  // Harvest repeated high-confidence first tokens (surnames on alphabetically sorted rolls),
  // PLUS zero-label printed surnames mined from `nara_pages` on the SAME roll!
  // NEVER collapse two distinct surnames that each appear >= 2 times (keeps `Aberle` vs `Abert`,
  // `Ahrend` vs `Ahrendt`, `Alschner` vs `Alscher`, `Adami` vs `Adams` strictly distinct!).
  const surnamePages = new Map<string, Set<number>>()
  const strongSurnamePages = new Map<string, Set<number>>()
  const rawSurnameHits = new Map<string, number>()
  const highConfSurnameSet = new Set<string>()
  for (const [idx, res] of firstPass.entries()) {
    if (!res.ok || res.confidence < 84)
      continue
    const firstTok = (res.text.trim().split(/[\s,]+/)[0] ?? '').replace(/^[.,;:]+|[.,;:]+$/g, '')
    if (firstTok.length >= 3 && /^[A-ZÄÖÜ][a-zäöüßé-]+$/.test(firstTok)) {
      const page = pages[idx]
      if (page) {
        const seen = surnamePages.get(firstTok) ?? new Set<number>()
        seen.add(page)
        surnamePages.set(firstTok, seen)
        if (res.confidence >= 92) {
          const strong = strongSurnamePages.get(firstTok) ?? new Set<number>()
          strong.add(page)
          strongSurnamePages.set(firstTok, strong)
        }
      }
      rawSurnameHits.set(firstTok, (rawSurnameHits.get(firstTok) ?? 0) + 1)
      if (res.confidence >= 94)
        highConfSurnameSet.add(firstTok)
    }
  }

  const confirmedFamilies = new Set(options.confirmedTranscriptions?.map(line => line.trim().split(/[\s,]+/)[0]!.toLowerCase()))
  const pageSurnames = reconcilePrintedSurnames(options.pageSurnames ?? [], surnamePages, highConfSurnameSet, confirmedFamilies)

  const printedBySurname = indexSurnamePages(pageSurnames)
  // Count printed surnames harvested from `nara_pages` of this roll.
  const pageSurnameCounts = new Map<string, number>()
  for (const { surname } of pageSurnames)
    pageSurnameCounts.set(surname, (pageSurnameCounts.get(surname) ?? 0) + 1)

  // Two distinct surnames normally form separate runs. A damaged
  // double letter can recur on either side of many intact readings.
  function splitDouble(word: string, other: string) {
    const pages = surnamePages.get(word)
    const anchors = surnamePages.get(other)
    if (!pages || !anchors || word.length !== other.length || word.length < 5
      || pages.size < 2 || anchors.size < pages.size * 4 || pageSurnameCounts.has(word)
      || options.confirmedTranscriptions?.some(line => line.split(/\s+/)[0] === word))
      return false
    const i = [...word].findIndex((c, j) => c !== other[j])
    if (i < 1 || word.slice(i + 1) !== other.slice(i + 1)
      || (other[i] !== other[i - 1] && other[i] !== other[i + 1]))
      return false
    let lo = Infinity
    let hi = -Infinity
    for (const p of pages) {
      lo = Math.min(lo, p)
      hi = Math.max(hi, p)
    }
    let inside = 0
    let outside = false
    for (const p of anchors) {
      if (p > lo && p < hi) inside++
      if (p < lo || p > hi) outside = true
    }
    return inside >= 3 && outside
  }

  const sortedHits = [...rawSurnameHits.entries()].sort((a, b) => b[1] - a[1])
  const canonicalSurnames: Array<{ word: string, count: number }> = []
  const editDist = (a: string, b: string): number => {
    const la = [...a.toLowerCase()]
    const lb = [...b.toLowerCase()]
    const dp = Array.from({ length: lb.length + 1 }, (_, j) => j)
    for (let i = 1; i <= la.length; i++) {
      let prev = dp[0]!
      dp[0] = i
      for (let j = 1; j <= lb.length; j++) {
        const tmp = dp[j]!
        dp[j] = la[i - 1] === lb[j - 1] ? prev : 1 + Math.min(prev, dp[j]!, dp[j - 1]!)
        prev = tmp
      }
    }
    return dp[lb.length]!
  }
  // A common-name dictionary can choose a more distant spelling than the
  // historical list. Check both raw readings before overriding it.
  function closerGivenName(first: HtrBatchResult, refined: HtrBatchResult, family: string, current: string): string | null {
    if (!first.ok || first.confidence < 80 || !first.rawText || !refined.rawText)
      return null
    const a = cleanHtrNameReading(first.rawText).split(' ')
    const b = cleanHtrNameReading(refined.rawText).split(' ')
    if (a.length !== 2 || b.length !== 2 || a[0] !== family || b[0] !== family)
      return null
    const x = a[1]!
    const y = b[1]!
    if (isKnownGivenName(x) || isKnownGivenName(y) || Math.min(x.length, y.length) < 5
      || editDist(x, current) <= 1 || editDist(y, current) <= 1)
      return null
    let candidate: string | null = null
    for (const name of knownGivenNames) {
      if (Math.abs(name.length - x.length) > 1 || Math.abs(name.length - y.length) > 1
        || editDist(name, x) !== 1 || editDist(name, y) !== 1)
        continue
      if (candidate)
        return null
      candidate = name
    }
    // One uncertain letter in a short name can change its identity.
    return candidate && candidate.length >= 5 ? candidate : null
  }
  const isSameLenVisualSub = (a: string, b: string): boolean => {
    const la = [...a.toLowerCase()]
    const lb = [...b.toLowerCase()]
    if (la.length !== lb.length || la.length < 4) return false
    let diffIdx = -1
    for (let ci = 0; ci < la.length; ci++) {
      if (la[ci] !== lb[ci]) {
        if (diffIdx !== -1) return false
        diffIdx = ci
      }
    }
    if (diffIdx <= 0) return false
    const visSubs = new Set([
      'h:k', 'k:h', 'c:k', 'k:c', 'r:k', 'k:r', 'b:h', 'h:b', 'r:v', 'v:r', 'o:e', 'e:o',
      'a:o', 'o:a', 'a:e', 'e:a', 's:o', 'o:s', 'n:h', 'h:n', 'r:n', 'n:r',
      'm:n', 'n:m', 'm:r', 'r:m', 'm:u', 'u:m', 'i:l', 'l:i', 'b:l', 'l:b',
      'k:ä', 'ä:k', 'a:ä', 'o:ö', 'u:ü', 't:m', 'm:t', 'z:m', 'm:z', 'g:e', 'e:g',
    ])
    return visSubs.has(`${la[diffIdx]}:${lb[diffIdx]}`)
  }
  for (const [word, count] of sortedHits) {
    // Absorb clearly subordinate OCR typos into a dominant canonical surname:
    // 1. Same-length 1-char visual-confusion typo (`Zimner`/`Zinmer` -> `Zimmer`) when dominant has >= 3x hits
    //    (NEVER merges different-length surnames like `Aberle`/`Abert`, `Alschner`/`Alscher`, `Ahrendt`/`Ahrend`,
    //    or non-confusion pairs like `Adami`/`Adams` / `Alsches`/`Alscher`!).
    // 2. Single-hit non-high-confidence unattested typos at edit distance <= 2 into >= 6-hit dominant surname.
    const canAbsorbSingle = count === 1 && !highConfSurnameSet.has(word) && (pageSurnameCounts.get(word) ?? 0) === 0
    const cluster = canonicalSurnames.find((c) => {
      if ((pageSurnameCounts.get(word) ?? 0) === 0 && c.count >= count * 2 && isSameLenVisualSub(word, c.word))
        return true
      if (count >= 2 && splitDouble(word, c.word))
        return true
      if (!canAbsorbSingle)
        return false
      const d = editDist(c.word, word)
      return (d <= 1 && c.count >= 3) || (d <= 2 && c.count >= 6 && c.word[0] === word[0] && Math.min(c.word.length, word.length) >= 5)
    })
    if (cluster)
      cluster.count += count
    else
      canonicalSurnames.push({ word, count })
  }

  const rollSurnameSet = new Set<string>()
  const rollSurnameCounts = new Map<string, number>()
  const rollTerms: string[] = [...(options.confirmedTranscriptions ?? [])]
  for (const { word, count } of canonicalSurnames) {
    rollSurnameCounts.set(word, count)
    if (count >= 2) {
      rollSurnameSet.add(word)
      for (let k = 0; k < Math.min(count * 8, 120); k++)
        rollTerms.push(word)
    }
  }
  // Also add strongly attested printed surnames (>= 2 pages on this roll) into the roll lexicon!
  for (const [word, pcnt] of pageSurnameCounts.entries()) {
    if (pcnt >= 2) {
      rollSurnameSet.add(word)
      rollSurnameCounts.set(word, (rollSurnameCounts.get(word) ?? 0) + pcnt)
      for (let k = 0; k < Math.min(pcnt * 4, 80); k++)
        rollTerms.push(word)
    }
  }

  // Use the high-frequency 1880-1940 German registry given-name lexicon for Pass 2
  // so rare diminutives (e.g. `Traute`) never hijack common historical names (`Franz`, `Günther`).
  const lexicon = buildFamilyLexicon(rollTerms, {
    includeGermanGivenNames: true,
    commonGivenNamesOnly: true,
  })
  const dominantRollSurname = canonicalSurnames.length > 0 && canonicalSurnames[0]!.count >= 5
    ? canonicalSurnames[0]!.word
    : null

  try {
    // Only re-run Pass 2 (lexicon beam search + TTA) on crops that did not already
    // produce a high-confidence exact (rollSurname, commonGermanGivenName) pair or a 98%+
    // crystal-clear printed reading in Pass 1!
    const needPass2Indices: number[] = []
    const needPass2Items: HtrBatchItem[] = []
    for (let i = 0; i < items.length; i++) {
      const r = firstPass[i]!
      // Never re-decode rejected slivers in Pass 2!
      if (r.reason === 'sliver')
        continue
      const toks = r.text.trim().split(/\s+/).filter(Boolean)
      const isName = !items[i]!.field || items[i]!.field === 'name'
      const alreadyExact = r.ok
        && isName
        && toks.length === 2
        && r.confidence >= 92
        && rollSurnameSet.has(toks[0]!)
        && COMMON_GERMAN_GIVEN_NAMES.has(toks[1]!)
      if (!alreadyExact) {
        needPass2Indices.push(i)
        needPass2Items.push(items[i]!)
      }
    }

    const protectedByOrder = new Set<number>()
    const secondPass: HtrBatchResult[] = firstPass.map(r => ({ ...r }))
    if (needPass2Items.length > 0) {
      const refined = await decode(needPass2Items, {
        model: options.model,
        models: options.models,
        preprocess: options.preprocess,
        threads: options.threads,
        quantizeInt8: options.quantizeInt8,
        beamWidth: options.beamWidth ?? 5,
        lexicon,
        tta: true,
      })
      for (let k = 0; k < needPass2Indices.length; k++) {
        const idx = needPass2Indices[k]!
        const p1 = firstPass[idx]!
        const p2 = refined[k]!
        const isNameField = !items[idx]!.field || items[idx]!.field === 'name'
        if (isNameField && p1.ok && p2.ok) {
          const t1 = p1.text.trim().split(/\s+/).filter(Boolean)
          const t2 = p2.text.trim().split(/\s+/).filter(Boolean)
          const p1Sur = t1[0] ?? ''
          // A speck above the title can be decoded as an extra letter.
          // Both readings must agree on the title and the rest of the line.
          if (/^(?:dr|prof|dipl|ing)[.,]$/i.test(p1Sur) && /^[a-z]$/.test(t2[0] ?? '')
            && t2.slice(1).join(' ') === t1.join(' '))
            t2.shift()
          const p2Sur = t2[0] ?? ''
          const p1LooksCleanSur = p1Sur.length >= 3 && /^[A-ZÄÖÜ][a-zäöüßé-]+$/.test(p1Sur)
          // Position-0 (Surname) protection:
          // 1. NEVER let a German given name (`Anna`, `Walter`, `Albert`, `Horst`, ...) hijack a Pass-1
          //    surname unless that given name itself is a confirmed repeated surname on this roll.
          const givenHijackedSurname = p1Sur.length >= 3
            && p2Sur !== p1Sur
            && COMMON_GERMAN_GIVEN_NAMES.has(p2Sur)
            && !rollSurnameSet.has(p2Sur)
          // 2. NEVER let Pass-2 overwrite a clean Pass-1 surname that is:
          //    - in `rollSurnameSet` (`Aberle` vs `Abert`, `Alschner` vs `Alscher`, `Adami` vs `Adams`), OR
          //    - high-confidence (>= 91%) clean alphabetic (`Abe`, `Ache`, `Akerman`, `Aberth`, `Abet`,
          //      `Ahrend`, `Ahrendt`, `Alsches`, `Allraum`, `Alschmid`, `Ahlbach`, `Adametz`, `Adamicka`,
          //      `Adamheit`, `Ahlbäumer`) UNLESS `p1Sur` is an unattested single-hit SAME-LENGTH 1-char
          //      visual-confusion substitution (`Achermann->Ackermann`, `Ablborn->Ahlborn`,
          //      `Ahlrers->Ahlvers`, `Adslphs->Adolphs`, `Abormann->Abermann`) of a strongly repeated
          //      (>= 5 hits) roll surname!
          const isSingleVisualSub = isSameLenVisualSub
          // Check if `a` is simply `b` with a single consecutive doubled-letter OCR glitch
          // (e.g. `Zimnner` -> `Zimmer`), NEVER stripping a distinct letter like `Aberth` -> `Abert`!
          const isDoubledCharGlitch = (a: string, b: string): boolean => {
            if (a.length !== b.length + 1) return false
            const la = a.toLowerCase()
            const lb = b.toLowerCase()
            for (let ci = 1; ci < la.length; ci++) {
              if (la[ci] === la[ci - 1] && la.slice(0, ci) + la.slice(ci + 1) === lb)
                return true
            }
            return false
          }
          const isDominantSurnameTypo = Boolean(
            dominantRollSurname
            && p2Sur === dominantRollSurname
            && (rollSurnameCounts.get(p2Sur) ?? 0) >= 10
            && !rollSurnameSet.has(p1Sur)
            && (pageSurnameCounts.get(p1Sur) ?? 0) === 0
            && (
              (p1Sur.length === p2Sur.length && editDist(p1Sur, p2Sur) <= 2 && p1Sur[0] === p2Sur[0])
              || (isDoubledCharGlitch(p1Sur, p2Sur) || (p1Sur.length === p2Sur.length + 1 && /(.)\1/.test(p1Sur) && editDist(p1Sur, p2Sur) <= 2 && p1Sur[0] === p2Sur[0]))
              || (p2Sur.toLowerCase().endsWith(p1Sur.toLowerCase()) && p1Sur.length >= 4)
            )
            && !(p1Sur.endsWith('s') && p2Sur.endsWith('r')),
          )
          const isUnattestedOneCharTypo = isDominantSurnameTypo
            || ((rawSurnameHits.get(p1Sur) ?? 0) <= 1
              && (pageSurnameCounts.get(p1Sur) ?? 0) === 0
              && ((rollSurnameCounts.get(p2Sur) ?? 0) >= 4 || (rollSurnameSet.has(p2Sur) && p2Sur === cleanHtrNameReading(p2.rawText ?? '').split(/\s+/)[0]))
              && isSingleVisualSub(p1Sur, p2Sur))
          // Preserve honorific prefix (`Dr,`) verbatim if Pass-1 read `Dr,` cleanly (`Dr, Helmut Zimmer`).
          if (/^dr[,.]$/i.test(p1Sur) && t2.length >= 2 && /^dr[a-z]?[,.]?$/i.test(p2Sur)) {
            t2[0] = p1Sur
          }
          // Allow Pass-2 to fix a GivenName-first card (e.g. `Eeon Ach` -> `Egon Ach`) when
          // `p1Sur` is an unattested 1-char visual typo of a common German given name AND Token 1 is not a given name!
          const givenFirstFixed = t1.length === 2
            && !COMMON_GERMAN_GIVEN_NAMES.has(t1[1]!)
            && (rawSurnameHits.get(p1Sur) ?? 0) <= 1
            && (pageSurnameCounts.get(p1Sur) ?? 0) === 0
            && COMMON_GERMAN_GIVEN_NAMES.has(p2Sur)
            && isSingleVisualSub(p1Sur, p2Sur)
          const highConfCleanProtected = p1LooksCleanSur
            && p1.confidence >= 91
            && p2Sur !== p1Sur
            && !isUnattestedOneCharTypo
            && !givenFirstFixed
          const canProtect = p1LooksCleanSur && p1.confidence >= 82 && p2Sur !== p1Sur && !givenFirstFixed
          if (canProtect && editDist(p1Sur, p2Sur) === 1 && cleanHtrNameReading(p1.rawText ?? '') === p1.text
            && crossesLocalFamily(pages[idx] ?? null, p1Sur, p2Sur, printedBySurname))
            protectedByOrder.add(idx)
          const distinctSurnameOverwritten = canProtect
            && (rollSurnameSet.has(p1Sur)
              || highConfCleanProtected
              || protectedByOrder.has(idx)
              || (p1Sur.length >= 6 && editDist(p1Sur, p2Sur) >= 3)
              || (p1.confidence >= 88 && !isSingleVisualSub(p1Sur, p2Sur) && (rollSurnameCounts.get(p2Sur) ?? 0) < 6))
          if ((givenHijackedSurname && !givenFirstFixed) || distinctSurnameOverwritten) {
            if (t2.length >= 1)
              t2[0] = p1Sur
          }
          // Protect a clean short Token 1 surname on GivenName-first cards (`Eeon Ach` -> never turn `Ach` into `Erich`).
          if (givenFirstFixed && t1.length === 2 && t2.length >= 2 && t1[1]!.length >= 3 && Math.abs(t2[1]!.length - t1[1]!.length) >= 2) {
            t2[1] = t1[1]!
          }

          // Guard against Pass-2 / TTA inserting a spurious middle word between a clean 2-word
          // Pass-1 reading (`Alscher Bruno` -> `Alscher Elisabeth Bruno`, `Adamheit` -> `Adametz Liselotte Werner`).
          if (t1.length === 2 && t2.length === 3 && t2[0] === t1[0] && (t2[2] === t1[1] || editDist(t2[2]!, t1[1]!) <= 1)) {
            t2.splice(1, 1)
          }

          // A frequency correction must not erase a literal spelling or a second given name.
          const literal = literalGivenNames(t2[0] ?? '', p2.rawText ?? '')
          if (literal && literal.split(' ').length === t2.length - 1) {
            t2.splice(1, t2.length - 1, ...literal.split(' '))
          }
          else if (t2.length === 1 && p1Sur === p2Sur && t1.length === 2 && p1.confidence >= 92 && knownGivenNames.has(t1[1]!)) {
            // The decoder dropped the given name. Require a matching second raw
            // reading with at most one character of disagreement (Artur / Artar).
            const raw = cleanHtrNameReading(p2.rawText ?? '').split(' ')
            if (raw.length === 2 && raw[0] === p1Sur && editDist(raw[1]!, t1[1]!) <= 1 && (!literal || literal === t1[1]))
              t2.push(t1[1]!)
          }
          else if (t2.length === 1 && p1Sur === p2Sur && t1.length === 2 && p1.confidence >= 95
            && COMMON_GERMAN_GIVEN_NAMES.has(p1Sur) && p1.rawText === p1.text && p2.rawText === p1.text
            && /^\p{Lu}\p{Ll}{2,}$/u.test(t1[1]!) && !addressHeading.test(t1[1]!)
            && !/^(?:ort|geb|stand|gau|name|beruf)$/i.test(t1[1]!)) {
            // On given-first forms the dictionary can discard a surname
            // that both raw passes read identically.
            t2.push(t1[1]!)
          }
          else if (t1.length >= 2 && t2.length >= 2) {
            const p1Completed = completeClippedGermanGivenName(t1[1]!)
            if (p1Completed)
              t2[1] = p1Completed
          }
          // A capital inside a damaged word can split it in two before
          // cleanup. Check the physical words up to the address heading
          // on both passes before treating a decoder suffix as a name.
          if (t1.length === 2 && t2.length === 3 && t2[1]!.length >= 3 && !isKnownGivenName(t2[1]!)
            && (p1Sur === p2Sur || (rollSurnameSet.has(p2Sur) && editDist(p1Sur, p2Sur) === 1))) {
            const [first, second] = [p1, p2].map((pass) => {
              const words = (pass.rawText ?? '').split(/\s+/).filter(word => /\p{L}/u.test(word))
              return words.length === 3 && addressHeading.test(words[2]!) ? words[1] : null
            })
            if (first && second && second.startsWith(t2[1]!) && /^\p{Lu}\p{Ll}+$/u.test(second.slice(t2[1]!.length))
              && !isKnownGivenName(second.slice(t2[1]!.length)) && !literalGivenNames(p2Sur, p2.rawText ?? '')) {
              t2.pop()
              if (isKnownGivenName(first) && first.toLowerCase() === second.toLowerCase())
                t2[1] = first
            }
          }
          // The dictionary can turn the next column's Wohnung heading
          // into a second given name. Require both raw lines to end there.
          if (t2.length >= 3 && t1[0] === t2[0] && knownGivenNames.has(t2[1]!)
            && [p1, p2].every((pass) => {
              const raw = pass.rawText ?? ''
              return (/\bwohn[\p{L}]*[.:]?\s*$/iu.test(raw) || raw.split(/\s+/).some(token => addressHeading.test(token)))
                && cleanHtrNameReading(raw).split(' ').length === 2
            }))
            t2.splice(2)
          p2.text = cleanHtrNameReading(t2.join(' '))
        }
        secondPass[idx] = p2
      }
    }

    // Position-aware & NARA alphabetical roll-order monotonicity resolution for `Name` fields:
    const foldGermanSortKey = foldGermanSortKeyGlobal

    const ocrGivenDist = (raw: string, cand: string): number => {
      const a = [...raw.toLowerCase()]
      const b = [...cand.toLowerCase()]
      const confPairs = new Set([
        'a:e', 'e:a', 'a:ä', 'ä:a', 'e:o', 'o:e', 'u:ü', 'ü:u', 'o:ö', 'ö:o',
        'a:o', 'o:a', 'a:u', 'u:a', 'a:r', 'r:a', 'c:k', 'k:c', 'v:k', 'k:v',
        'b:h', 'h:b', 'b:l', 'l:b', 'd:t', 't:d', 's:e', 'e:s', 'k:ä', 'ä:k',
        'm:n', 'n:m', 'i:l', 'l:i', 'i:r', 'r:i', 't:f', 'f:t', 'l:t', 't:l',
        'z:s', 's:z', 't:n', 'n:t', 'e:z', 'z:e', 'h:m', 'm:h', 'h:n', 'n:h',
        'h:w', 'w:h', 'g:q', 'q:g', 'f:7', '7:f', 'n:ä', 'ä:n', 'e:c', 'c:e',
        'r:t', 't:r', 'z:®', '®:z', 'r:v', 'v:r', 'd:l', 'l:d', 'c:s', 's:c',
      ])
      const m = a.length
      const n = b.length
      const dp: number[][] = Array.from({ length: m + 1 }, () => Array.from({ length: n + 1 }, () => 0))
      for (let i = 1; i <= m; i++) dp[i]![0] = i * 0.85
      for (let j = 1; j <= n; j++) dp[0]![j] = j * 0.85
      for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
          const ca = a[i - 1]!
          const cb = b[j - 1]!
          const sub = ca === cb ? 0 : confPairs.has(`${ca}:${cb}`) ? 0.35 : 1.0
          // Silent/aspirated `h` after `t`/`r` (`Günter`/`Gumter` -> `Günther`) has low insertion cost.
          const ins = (cb === 'h' && j >= 2 && (b[j - 2] === 't' || b[j - 2] === 'r')) ? 0.30 : 0.85
          const del = (ca === 'h' && i >= 2 && (a[i - 2] === 't' || a[i - 2] === 'r')) ? 0.30 : 0.85
          dp[i]![j] = Math.min(
            dp[i - 1]![j - 1]! + sub,
            dp[i - 1]![j]! + del,
            dp[i]![j - 1]! + ins,
          )
        }
      }
      return dp[m]![n]!
    }

    const decodedTwice = new Set(needPass2Indices)
    const ordered = secondPass
      .map((res, idx) => ({
        idx,
        res,
        item: items[idx]!,
        page: pages[idx] ?? null,
      }))
      .sort((a, b) => (a.page ?? a.idx) - (b.page ?? b.idx))

    // High-confidence anchors: both surname and given name cleanly recognized (>= 80% conf).
    const anchors = ordered.filter((entry) => {
      if (!entry.res.ok || entry.res.confidence < 80 || (entry.item.field && entry.item.field !== 'name'))
        return false
      const toks = entry.res.text.trim().split(/\s+/).filter(Boolean)
      return toks.length === 2
        && rollSurnameSet.has(toks[0]!)
        && COMMON_GERMAN_GIVEN_NAMES.has(toks[1]!)
    })

    for (const entry of ordered) {
      const { res, item } = entry
      if (!res.ok || res.confidence < 45 || (item.field && item.field !== 'name'))
        continue
      const toks = res.text.trim().split(/\s+/).filter(Boolean)
      if (toks.length < 2)
        continue

      const pagePos = entry.page ?? entry.idx
      const prevAnchor = [...anchors].reverse().find(a => (a.page ?? a.idx) < pagePos)
      const nextAnchor = anchors.find(a => (a.page ?? a.idx) > pagePos)

      // 0. Zero-label local `nara_pages` page-window surname resolver:
      //    When printed neighbor pages `[pagePos - 25 .. pagePos + 25]` on THIS roll attest
      //    specific surnames, resolve OCR-corrupted or out-of-order surnames against the
      //    visually closest local surname while NEVER overwriting a clean high-confidence
      //    surname that already fits inside the local alphabetical bracket `[loKey, hiKey]`!
      const hasHonorific = /^(?:dr|prof|dipl|ing)[.,]?$/i.test(toks[0]!)
      if (!hasHonorific && entry.page !== null && pageSurnames.length > 0) {
        const nearby = pageSurnames.filter(ps => Math.abs(ps.page - entry.page!) <= 25)
        if (nearby.length > 0) {
          const curSur = toks[0]!
          const curSurLow = curSur.toLowerCase()
          const exactPageEntry = nearby.find(ps => ps.page === entry.page!)
          const truncatedExactPage = Boolean(
            exactPageEntry
            && res.confidence < 90
            && exactPageEntry.surname.toLowerCase() !== curSurLow
            && exactPageEntry.surname.toLowerCase().startsWith(curSurLow)
            && exactPageEntry.surname.length - curSur.length === 1,
          )
          // Protect surnames already confirmed in `rollSurnameSet` (e.g. `Ahrend` on Roll 7) unless
          // an exact same-page printed surname repairs a degraded truncation (`Adam` -> `Adami` on p509).
          const alreadyAttestedInRoll = rollSurnameSet.has(curSur) && !exactPageEntry
          const exactNearby = (nearby.some(ps => ps.surname.toLowerCase() === curSurLow) || alreadyAttestedInRoll) && !truncatedExactPage
          // A single weak strip can share a typo with page OCR elsewhere.
          // Only prefer an alternative independently repeated on both sources
          // when it flanks this card and has no competing local candidate.
          const pageCount = printedBySurname.get(curSur)?.size ?? 0
          if (res.confidence < 90 && !exactPageEntry && curSur.length >= 6
            && !confirmedFamilies.has(curSurLow) && (surnamePages.get(curSur)?.size ?? 0) <= 1
            && pageCount >= 2) {
            // A dictionary suggestion alone is not evidence of a spelling variant.
            const literal = cleanHtrNameReading(res.rawText ?? '').split(/[ ,]/)[0] === curSur
            const candidates = new Set(nearby.filter(({ surname, page }) =>
              page < pagePos && surname.length === curSur.length && surname[0] === curSur[0]
              && (surnamePages.get(surname)?.size ?? 0) >= 3
              && (printedBySurname.get(surname)?.size ?? 0) >= 2 * pageCount
              && editDist(surname, curSur) === 1 && !(literal && isKVariant(surname, curSur))
              && (ocrGivenDist(curSur, surname) < 1 || curSur.replaceAll('o', 'c') === surname.replaceAll('o', 'c'))
              && nearby.some(p => p.surname === surname && p.page > pagePos && p.page - page <= 25),
            ).map(p => p.surname))
            if (candidates.size === 1) {
              toks[0] = [...candidates][0]!
              res.text = toks.join(' ')
            }
          }
          else if (!exactNearby) {
            // Compute local alphabetical bracket & dominant flanking surname from strictly
            // preceding and following printed pages (ignoring isolated 1-page outliers like `Abee`).
            const before = nearby.filter(ps => ps.page < entry.page!)
            const after = nearby.filter(ps => ps.page > entry.page!)
            const modeSurname = (arr: RollPageSurnameEntry[]): { surname: string, page: number } | null => {
              if (arr.length === 0) return null
              const freq = new Map<string, { count: number, closestPage: number }>()
              for (const e of arr) {
                const prev = freq.get(e.surname)
                const dist = Math.abs(e.page - entry.page!)
                if (!prev)
                  freq.set(e.surname, { count: 1, closestPage: e.page })
                else
                  freq.set(e.surname, { count: prev.count + 1, closestPage: dist < Math.abs(prev.closestPage - entry.page!) ? e.page : prev.closestPage })
              }
              let best: { surname: string, page: number, score: number } | null = null
              for (const [s, info] of freq.entries()) {
                const sc = info.count * 10 - Math.abs(info.closestPage - entry.page!) * 0.35
                if (!best || sc > best.score)
                  best = { surname: s, page: info.closestPage, score: sc }
              }
              return best ? { surname: best.surname, page: best.page } : null
            }
            const nearBefore = modeSurname(before)
            const nearAfter = modeSurname(after)
            const loKey = nearBefore ? filingKey(nearBefore.surname) : ''
            const hiKey = nearAfter ? filingKey(nearAfter.surname) : 'zzzzzz'
            const curKey = filingKey(curSur)
            const outOfAlphaOrder = loKey <= hiKey && (curKey < loKey || curKey > hiKey)
            const curClean = curSur.length >= 3 && /^[A-ZÄÖÜ][a-zäöüßé-]+$/.test(curSur)
            const sameFlank = Boolean(
              nearBefore && nearAfter
              && nearBefore.surname.toLowerCase() === nearAfter.surname.toLowerCase()
              && (nearAfter.page - nearBefore.page) <= 45,
            )

            // Aggregate nearby candidates with proximity weighting.
            const candScoreMap = new Map<string, { word: string, minDist: number, hits: number }>()
            for (const ps of nearby) {
              const d = Math.abs(ps.page - entry.page!)
              const prev = candScoreMap.get(ps.surname)
              if (!prev)
                candScoreMap.set(ps.surname, { word: ps.surname, minDist: d, hits: 1 })
              else
                candScoreMap.set(ps.surname, { word: ps.surname, minDist: Math.min(prev.minDist, d), hits: prev.hits + 1 })
            }

            // Allow exact same-page printed surname (`ps.page === entry.page`) to repair a
            // degraded HTR reading (e.g. `11-p509`: `Adam` -> `Adami` when p509 prints `Adami`).
            const sameLenVisual = (a: string, b: string) =>
              a.length === b.length && a[0]?.toLowerCase() === b[0]?.toLowerCase() && editDist(a, b) === 1
            const prefixTruncated = (a: string, b: string) =>
              a.length >= 4 && b.length > a.length && b.length <= a.length + 2 && b.toLowerCase().startsWith(a.toLowerCase())
            // An intervening family can rule out a distant suggestion.
            // Its position on just one side cannot establish a replacement.
            const protectedCleanInOrder = curClean && !sameFlank && !exactPageEntry
              && (res.confidence >= 93 || (!outOfAlphaOrder && protectedByOrder.has(entry.idx)))
            if (!protectedCleanInOrder) {
              let bestCand: string | null = null
              let bestNorm = 1e9
              let bestRank = 1e9
              for (const { word, minDist, hits } of candScoreMap.values()) {
                if (truncatedExactPage && word.toLowerCase() === curSurLow)
                  continue
                if (Math.abs(word.length - curSur.length) > 4)
                  continue
                const norm = ocrGivenDist(curSur, word) / Math.max(curSur.length, word.length)
                // Prefer candidates on the exact same page (minDist === 0), closer in page number,
                // and attested on multiple pages.
                const exactPageBonus = minDist === 0 ? 0.08 : 0
                const rank = norm - exactPageBonus - Math.min(0.08, hits * 0.015) + minDist * 0.002
                if (rank < bestRank) {
                  bestRank = rank
                  bestNorm = norm
                  bestCand = word
                }
              }
              const sameInitial = bestCand ? bestCand[0]!.toLowerCase() === curSur[0]!.toLowerCase() : false
              const bestHits = bestCand ? (candScoreMap.get(bestCand)?.hits ?? 0) : 0
              const isExactPageMatch = Boolean(
                bestCand
                && exactPageEntry
                && exactPageEntry.surname === bestCand
                && (pageSurnameCounts.get(bestCand) ?? 0) >= 2
                && bestCand.length >= 5
                && editDist(curSur, bestCand) * 10 <= bestCand.length * 3,
              )
              const highConfAllowed = !(curClean && res.confidence >= 93)
                || Boolean(bestCand && (sameLenVisual(curSur, bestCand) || prefixTruncated(curSur, bestCand) || (isExactPageMatch && bestNorm <= 0.30)))
              const maxAllowed = (sameFlank && sameInitial && bestCand && nearBefore && bestCand.toLowerCase() === nearBefore.surname.toLowerCase() && bestHits >= 2)
                ? (curClean && res.confidence >= 93 ? 0.25 : 0.62)
                : (isExactPageMatch ? 0.36 : (outOfAlphaOrder && bestHits >= 2 ? 0.38 : 0.26))
              // Nearby families often share a long stem. A page may show
              // two different endings, so check the strip itself and require
              // another distinct page to corroborate its spelling.
              const [rawFamily, rawGivenStart] = cleanHtrNameReading(res.rawText ?? '').split(/[.,\s]+/)
              const stem = curSur.replace(/\.$/, '')
              const repeatedEnding = bestCand && res.confidence >= 92
                && /^[A-ZÄÖÜ][a-zäöüßé-]{4,}$/.test(stem) && bestCand.startsWith(stem.slice(0, -2))
                && rawFamily === stem && /^[A-ZÄÖÜ]/.test(rawGivenStart ?? '')
                && [...(strongSurnamePages.get(stem) ?? [])].some(p => p !== pagePos && Math.abs(p - pagePos) <= 45)
              if (repeatedEnding && stem !== curSur) {
                toks[0] = stem
                res.text = toks.join(' ')
              }
              else if (bestCand && !repeatedEnding && highConfAllowed && bestNorm <= maxAllowed) {
                toks[0] = bestCand
                res.text = cleanHtrNameReading(toks.join(' '))
              }
            }
          }
        }
      }

      // 1. Surname sandwich invariant: if strictly between two close anchors sharing the SAME surname
      //    and Token 1 is a recognized German given name, repair a faded or 1-char-typo Token 0 -> anchor surname.
      //    NEVER overwrite a clean, high-confidence distinct surname (`Aberle`, `Alschner`, `Adamietz`, `Adami`),
      //    honorific prefixes (`Dr,`/`Dr.`), or names that already contain a roll surname.
      const alreadyHasRollSurname = toks.some(t => rollSurnameSet.has(t))
      if (prevAnchor && nextAnchor && !alreadyHasRollSurname && COMMON_GERMAN_GIVEN_NAMES.has(toks[1]!)) {
        const prevSur = prevAnchor.res.text.trim().split(/\s+/)[0]!
        const nextSur = nextAnchor.res.text.trim().split(/\s+/)[0]!
        const spanPages = (nextAnchor.page ?? nextAnchor.idx) - (prevAnchor.page ?? prevAnchor.idx)
        const d0 = editDist(toks[0]!, prevSur)
        const hasCorruptChars = !/^[A-ZÄÖÜ][a-zäöüß-]+$/.test(toks[0]!)
        const looksCleanDistinct = toks[0]!.length >= 4 && !hasCorruptChars && res.confidence >= 84 && d0 >= 2
        const matchesCluster = prevSur === nextSur
          && spanPages <= 180
          && !looksCleanDistinct
          && (d0 <= 1 || (prevSur === dominantRollSurname && (res.confidence < 82 || d0 <= 2 || hasCorruptChars)))
        if (matchesCluster) {
          if (!hasHonorific && toks.length === 2) {
            toks[0] = prevSur
            res.text = toks.join(' ')
          }
          else if (hasHonorific && toks.length === 3 && !rollSurnameSet.has(toks[2]!)) {
            toks[2] = prevSur
            res.text = toks.join(' ')
          }
        }
      }

      // 2. Given-name alphabetical window disambiguation: when Token 0 matches a neighboring
      //    anchor's surname and Token 1 isn't already an exact high-confidence match (or violates
      //    alphabetical roll order), pick the visually closest historical German given name inside [lo, hi]!
      if (rollSurnameSet.has(toks[0]!) && !literalGivenNames(toks[0]!, res.rawText ?? '')) {
        const prevToks = prevAnchor?.res.text.trim().split(/\s+/)
        const nextToks = nextAnchor?.res.text.trim().split(/\s+/)
        const prevSame = Boolean(prevToks && prevToks[0] === toks[0] && prevToks[1])
        const nextSame = Boolean(nextToks && nextToks[0] === toks[0] && nextToks[1])
        if (prevSame || nextSame) {
          const loKey = prevSame ? foldGermanSortKey(prevToks![1]!) : ''
          const hiKey = nextSame ? foldGermanSortKey(nextToks![1]!) : 'zzzzzz'
          const curKey = foldGermanSortKey(toks[1]!)
          const p1Tokens = cleanHtrNameReading(firstPass[entry.idx]?.text ?? '').split(/\s+/).filter(Boolean)
          const rawTokens = cleanHtrNameReading(res.rawText ?? '').split(/\s+/).filter(Boolean)
          const p1Given = p1Tokens.length >= 2 ? p1Tokens[1]! : toks[1]!
          const rawGiven = rawTokens.length >= 2 ? rawTokens[1]! : toks[1]!
          const rawIsExact = knownGivenNames.has(p1Given) && knownGivenNames.has(rawGiven)
          // The decoder and raw line can agree on a lowercase given name
          // even when the family spelling differs. Check it before using
          // filing order to choose a different name.
          if (rawTokens[1] === toks[1]) {
            const capitalized = rawGiven.replace(/^[a-zäöü]/, c => c.toUpperCase())
            if (capitalized !== rawGiven && isKnownGivenName(capitalized)) {
              toks[1] = capitalized
              res.text = toks.join(' ')
              continue
            }
          }
          const curIsExact = knownGivenNames.has(toks[1]!)
          const outOfOrder = curKey < loKey || curKey > hiKey
          // Compare a dictionary suffix with the preceding name when the
          // second raw reading has its length. The first pass may have
          // lost the initial, in which case require the entire remaining stem.
          const previous = prevSame ? prevToks![1]! : ''
          const repeated = !knownGivenNames.has(p1Given) && !knownGivenNames.has(rawGiven)
            && previous !== '' && previous === toks[1]!.slice(0, -1)
            && rawGiven.length === previous.length && editDist(rawGiven, previous) <= 2
            && ((p1Given.length === previous.length && editDist(p1Given, previous) === 1)
              || (p1Given.length >= 4 && p1Given === previous.slice(1)))
          if (!rawIsExact && (outOfOrder || !curIsExact || res.confidence < 75 || repeated)) {
            let bestCand: string | null = null
            let bestNorm = 1e9
            const probes = p1Given === rawGiven ? [rawGiven] : [rawGiven, p1Given]
            for (const cand of COMMON_GERMAN_GIVEN_NAMES) {
              const ck = foldGermanSortKey(cand)
              if (ck < loKey || ck > hiKey)
                continue
              for (const probe of probes) {
                if (Math.abs(cand.length - probe.length) > 3)
                  continue
                const norm = ocrGivenDist(probe, cand) / Math.max(probe.length, cand.length)
                if (norm < bestNorm) {
                  bestNorm = norm
                  bestCand = cand
                }
              }
            }
            // Filing order is approximate. Protect a dictionary match within one
            // edit per four letters unless the alternative fits the ink better.
            const budget = Math.max(1, Math.floor(toks[1]!.length / 4))
            const supported = curIsExact && probes.some(probe => editDist(probe, toks[1]!) <= budget)
            const currentNorm = supported
              ? Math.min(...probes.map(probe => ocrGivenDist(probe, toks[1]!) / Math.max(probe.length, toks[1]!.length)))
              : Infinity
            if (bestCand && bestNorm <= 0.42 && bestNorm < currentNorm) {
              toks[1] = bestCand
              res.text = toks.join(' ')
            }
          }
        }
      }
      if (toks.length === 2 && !hasHonorific && decodedTwice.has(entry.idx)) {
        const closer = closerGivenName(firstPass[entry.idx]!, res, toks[0]!, toks[1]!)
        if (closer)
          res.text = `${toks[0]} ${closer}`
      }
    }

    if (dominantRollSurname)
      correctScatteredSurnames(ordered, dominantRollSurname, surnamePages, printedBySurname, options.confirmedTranscriptions ?? [])

    correctMissingDots(ordered, surnamePages, printedBySurname, confirmedFamilies)

    // A comma or a restored capital on one card must not change the
    // alphabetical window or surname evidence used by another card.
    for (const { res, idx, item } of ordered) {
      if (item.field && item.field !== 'name')
        continue
      const first = firstPass[idx]!
      if (!res.ok || res.confidence < 80 || first.confidence < 80 || !decodedTwice.has(idx))
        continue
      const [family, given, extra] = res.text.split(' ')
      // The strip may start partway through the printed Name heading.
      // Both raw passes must see the surname and the second must already
      // contain the entire printed pair. Only remove a stray prefix.
      if (family && given && extra && pages[idx] && res.text === res.rawText && first.text === first.rawText
        && /^[A-Z][a-z]{2}$/.test(family) && family[0] === given[0]
        && !PARTICLES.has(family.toLowerCase()) && !/^(?:Ing|Drs|Mag|Med|Jur|Agr|Ass)$/i.test(family)
        && !isKnownGivenName(family) && !confirmedFamilies.has(family.toLowerCase())
        && !rollSurnameSet.has(family) && !pageSurnameCounts.has(family) && rawSurnameHits.get(family) === 1
        && res.text === family + ' ' + given + ' ' + extra
        && pageSurnames.some(e => e.page === pages[idx] && e.surname === given && e.labeledGiven === extra)) {
        const [prefix, surname, name, more] = first.text.split(' ')
        if (!more && prefix === family && surname === given && name && editDist(name, extra) === 1 && !isKnownGivenName(name))
          res.text = given + ' ' + extra
      }
      if (!family || !given || extra)
        continue
      // An amended card can show two surnames above the same given
      // name. Retain both readings of the surname for visual review
      // when both passes agree and the dictionary changes the name.
      if (first.confidence >= 90 && res.confidence >= 90 && first.text === first.rawText && first.rawText === res.rawText) {
        const [initial, middle, last, more] = first.text.split(' ')
        if (initial === family && middle && last && !more && /^\p{Lu}\p{Ll}{2,}$/u.test(middle)
          && isKnownGivenName(last) && isKnownGivenName(given) && editDist(last, given) === 1) {
          res.text = first.text
          continue
        }
      }
      if (!rollSurnameSet.has(family))
        continue
      const raw = cleanHtrNameReading(res.rawText ?? '')
      if (raw !== cleanHtrNameReading(first.rawText ?? ''))
        continue
      const [surname, spelling, tail] = raw.split(' ')
      if (!surname || !spelling || tail)
        continue
      // A corrected surname should not displace a given name read
      // identically on both passes. Keep the roll spelling of the family.
      if (surname !== family && surname !== family + ',') {
        if (family.length >= 5 && surname.length === family.length && surname[0] === family[0]
          && editDist(surname, family) === 1 && isKnownGivenName(spelling))
          res.text = `${family} ${spelling}`
        continue
      }
      const name = spelling.replace(/^[a-zäöü]/, c => c.toUpperCase())
      if (isKnownGivenName(name))
        res.text = `${surname} ${name}`
    }

    return secondPass
  }
  finally {
    lexicon.close()
  }
}

/** Compatibility alias for `readBatchWithZigOcr`. */
export const readBatchWithKraken = readBatchWithZigOcr

/** Read one cropped field image in-process via resident `zig-ocr` FFI. */
export async function readWithZigOcr(
  imagePath: string,
  options: {
    model?: string
    preprocess?: boolean
    field?: string
    beamWidth?: number
    lexicon?: OcrLexicon
    lexiconWeight?: number
    threads?: number
    quantizeInt8?: boolean
    tta?: boolean
  } = {},
): Promise<HtrResult | null> {
  const [first] = await readBatchWithZigOcr(
    [{ path: imagePath, field: options.field ?? 'name' }],
    {
      model: options.model,
      preprocess: options.preprocess,
      beamWidth: options.beamWidth,
      lexicon: options.lexicon,
      lexiconWeight: options.lexiconWeight,
      threads: options.threads,
      quantizeInt8: options.quantizeInt8,
      tta: options.tta,
    },
  )
  if (!first || !first.ok || !first.text)
    return null

  return {
    text: first.text,
    rawText: first.rawText,
    confidence: first.confidence,
    entropy: first.entropy,
    model: first.model,
    ms: first.ms,
  }
}

/** Compatibility alias for `readWithZigOcr`. */
export const readWithKraken = readWithZigOcr
