import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import {
  cleanHtrNameReading,
  completeClippedGermanGivenName,
  cropUrl,
  extractRollSurnamesFromPages,
  isBlankMarriedFieldBleed,
  krakenModel,
  krakenTrainingPartition,
  literalGivenNames,
  MIN_TRAINING_PAIRS,
  readSingleRollWithContext,
  splitHtrTrainingPairs,
} from '../app/Lib/nsdap-htr'
import {
  isNoisyGroundTruthLabel,
  isSliverDimensions,
} from '../app/Lib/nsdap-htr-preprocess'

describe('HTR training safeguards', () => {
  test('passes a worker limit to both decodes without splitting the roll', async () => {
    const items = [1, 2, 3].map(id => ({ id, path: `1-p${id}-name.png` }))
    const calls: Array<[number | undefined, number]> = []
    const readings = await readSingleRollWithContext(items, { threads: 1 }, async (batch, options) => {
      calls.push([options?.threads, batch.length])
      return batch.map(item => ({ ...item, ok: true, model: 'fixture', text: 'Adler Franz', confidence: 85 }))
    })
    expect(calls).toEqual([[1, 3], [1, 3]])
    expect(readings.map(r => r.id)).toEqual([1, 2, 3])
  })

  test('uses a substantive first evaluation checkpoint', () => {
    expect(MIN_TRAINING_PAIRS).toBe(500)
  })

  test('converts held-back validation percent to the ketos training share', () => {
    expect(krakenTrainingPartition(10)).toBe(0.9)
    expect(krakenTrainingPartition(15)).toBe(0.85)
  })

  test('rejects validation splits too small or too large to be useful', () => {
    expect(krakenTrainingPartition(4)).toBeNull()
    expect(krakenTrainingPartition(41)).toBeNull()
    expect(krakenTrainingPartition(Number.NaN)).toBeNull()
  })

  test('keeps every crop in a deterministic manifest as the corpus grows', () => {
    const firstBatch = Array.from({ length: 500 }, (_, index) => `/training/crop-${index}.png`)
    const largerBatch = Array.from({ length: 750 }, (_, index) => `/training/crop-${index}.png`)
    const first = splitHtrTrainingPairs(firstBatch, 10)
    const repeated = splitHtrTrainingPairs(firstBatch, 10)
    const larger = splitHtrTrainingPairs(largerBatch, 10)

    expect(first).toEqual(repeated)
    expect(first).not.toBeNull()
    expect(larger).not.toBeNull()
    expect(new Set([...(first?.training ?? []), ...(first?.evaluation ?? [])]).size).toBe(500)

    for (const path of first?.evaluation ?? [])
      expect(larger?.evaluation).toContain(path)
    for (const path of first?.training ?? [])
      expect(larger?.training).toContain(path)
  })

  test('recropping a card never moves it between training and evaluation', () => {
    const files = Array.from({ length: 100 }, (_, i) => `1-p${i + 1}-c1-name.png`)
    const revisions = files.map(key => key.replace('.png', '-r' + 'a'.repeat(64) + '.png'))
    const original = splitHtrTrainingPairs(files, 20)!
    const updated = splitHtrTrainingPairs(revisions, 20)!
    expect(updated.evaluation.map(key => key.split('-r')[0] + '.png')).toEqual(original.evaluation)
  })

  test('picks the newest .mlmodel file by mtime and sanitizes crop URLs', () => {
    const root = mkdtempSync(join(tmpdir(), 'nsdap-htr-model-'))
    const models = join(root, 'models')
    mkdirSync(models, { recursive: true })
    const older = join(models, 'z-older.mlmodel')
    const newer = join(models, 'a-newer.mlmodel')
    writeFileSync(older, 'old-weights')
    writeFileSync(newer, 'new-weights')
    utimesSync(older, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'))
    utimesSync(newer, new Date('2026-06-01T00:00:00Z'), new Date('2026-06-01T00:00:00Z'))

    const prevRoot = process.env.NSDAP_HTR_ROOT
    const prevModel = process.env.NSDAP_HTR_MODEL
    try {
      process.env.NSDAP_HTR_ROOT = root
      delete process.env.NSDAP_HTR_MODEL
      expect(krakenModel()).toBe(newer)
    }
    finally {
      if (prevRoot === undefined) delete process.env.NSDAP_HTR_ROOT
      else process.env.NSDAP_HTR_ROOT = prevRoot
      if (prevModel === undefined) delete process.env.NSDAP_HTR_MODEL
      else process.env.NSDAP_HTR_MODEL = prevModel
      rmSync(root, { recursive: true, force: true })
    }

    expect(cropUrl('crops/12-p300-name.png')).toBe('/htr/crops/12-p300-name.png')
    expect(cropUrl('crops/..')).toBe('')
    expect(cropUrl('')).toBe('')
  })

  test('prefers best*.safetensors checkpoints over legacy .mlmodel files', () => {
    const root = mkdtempSync(join(tmpdir(), 'nsdap-htr-st-'))
    const models = join(root, 'models', 'nsdap')
    mkdirSync(models, { recursive: true })
    const epochFile = join(models, 'nsdap_10.safetensors')
    const bestFile = join(models, 'best_0.9027.safetensors')
    writeFileSync(epochFile, 'epoch-weights')
    writeFileSync(bestFile, 'best-weights')
    utimesSync(bestFile, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'))
    utimesSync(epochFile, new Date('2026-06-01T00:00:00Z'), new Date('2026-06-01T00:00:00Z'))

    const prevRoot = process.env.NSDAP_HTR_ROOT
    const prevModel = process.env.NSDAP_HTR_MODEL
    try {
      process.env.NSDAP_HTR_ROOT = root
      delete process.env.NSDAP_HTR_MODEL
      expect(krakenModel()).toBe(bestFile)
    }
    finally {
      if (prevRoot === undefined) delete process.env.NSDAP_HTR_ROOT
      else process.env.NSDAP_HTR_ROOT = prevRoot
      if (prevModel === undefined) delete process.env.NSDAP_HTR_MODEL
      else process.env.NSDAP_HTR_MODEL = prevModel
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('cleans printed form furniture from HTR readings and filters slivers/stub labels', () => {
    expect(cleanHtrNameReading('me: Abbing Vorname: Elisabeth')).toBe('Abbing Elisabeth')
    expect(cleanHtrNameReading('Ae: Arend Hermann')).toBe('Arend Hermann')
    expect(cleanHtrNameReading('Achatz First name')).toBe('Achatz')
    expect(cleanHtrNameReading('Alscher Ernst Wohnu')).toBe('Alscher Ernst')
    expect(cleanHtrNameReading('Abhöh Paul Wo')).toBe('Abhöh Paul')
    expect(cleanHtrNameReading('Akerman Barbara von')).toBe('Akerman Barbara von')
    expect(cleanHtrNameReading('Als Alscher Bruno')).toBe('Alscher Bruno')
    expect(cleanHtrNameReading('Aohatz Achatz Josef')).toBe('Achatz Josef')
    expect(cleanHtrNameReading('Geborene: Rohfleisch')).toBe('Rohfleisch')
    expect(cleanHtrNameReading('Verehelichte: Adam')).toBe('Adam')
    expect(cleanHtrNameReading('Geb.-Ort: Berlin')).toBe('Berlin')

    expect(isSliverDimensions(79, 403)).toBe(true)
    expect(isSliverDimensions(2071, 403)).toBe(false)

    expect(isNoisyGroundTruthLabel('e')).toBe(true)
    expect(isNoisyGroundTruthLabel('e:')).toBe(true)
    expect(isNoisyGroundTruthLabel('me:')).toBe(true)
    expect(isNoisyGroundTruthLabel('Abe')).toBe(false)
    expect(isNoisyGroundTruthLabel('Abé')).toBe(false)
  })

  test('discards a numbered address before a second name label without banning a family name', () => {
    const pages = [
      { pageNumber: 869, rawText: 'Name: Berlin 14 Name: Abild Bruno Dr.' },
      { pageNumber: 870, rawText: 'Name: Berlin 7 Vorname: Kurt' },
      { pageNumber: 871, rawText: 'Name: Essen 4 | Name: Abild Hans' },
      { pageNumber: 872, rawText: 'Name: Bremen 2. Name: Alberts Willi' },
    ]
    expect(pages.flatMap(page => extractRollSurnamesFromPages([page]))).toEqual([
      { page: 869, surname: 'Abild' },
      { page: 870, surname: 'Berlin' },
      { page: 871, surname: 'Abild' },
      { page: 872, surname: 'Alberts' },
    ])
  })

  test('rejects Date from an adjacent English form while preserving a surname followed by a name', () => {
    for (const rawText of ['Name: Date', 'Name Date [] |', 'Name: Date d En EEG', 'Name: Date of birth'])
      expect(extractRollSurnamesFromPages([{ pageNumber: 8, rawText }])).toEqual([])
    expect(extractRollSurnamesFromPages([{ pageNumber: 8, rawText: 'Name: Date, Gustav' }])).toEqual([{ page: 8, surname: 'Date' }])
  })

  test('excludes clipped address headings before looking for repeated surnames', () => {
    const pages = ['Wohnu', 'Wohnur', 'Wohnun', 'Wohnung', 'Wohnunger', 'Wohnig']
      .flatMap((word, i) => [0, 1, 2].map(offset => ({
        pageNumber: i * 3 + offset + 1, rawText: `Name: ${word} Karl`,
      })))
    const found = extractRollSurnamesFromPages(pages)
    expect([...new Set(found.map(row => row.surname))]).toEqual(['Wohnunger', 'Wohnig'])
    expect(extractRollSurnamesFromPages(pages.slice(0, 2))).toEqual([])
  })

  test('joins split surname fields using independent nearby labels before Vorname', () => {
    const pages = [
      { pageNumber: 556, rawText: 'Name: __ Adom ei t Vorname: Erna' },
      { pageNumber: 541, rawText: 'Name: Adomeit Gustav' },
      { pageNumber: 574, rawText: 'Name: Adomeit Albert' },
      { pageNumber: 581, rawText: 'Name: Ad ome it Vorname: Emil' },
    ]
    const read = (input: typeof pages) => extractRollSurnamesFromPages(input).map(r => [r.page, r.surname])
    expect(read(pages)).toEqual([[541, 'Adomeit'], [556, 'Adomeit'], [574, 'Adomeit'], [581, 'Adomeit']])
    expect(read([pages[0]!, pages[1]!, pages[1]!, pages[3]!])).toEqual([[541, 'Adomeit']])
    expect(read([pages[0]!, pages[1]!, { ...pages[2]!, pageNumber: 900 }])).toEqual([[541, 'Adomeit'], [900, 'Adomeit']])
  })

  test('does not turn field fragments into rival surnames or join across columns', () => {
    const pages = [
      { pageNumber: 592, rawText: 'Name: Acker MZNNM Vorname: Emil\nName: Acker MANN Vorname: Emil' },
      { pageNumber: 603, rawText: 'Name: Ackermann Hans' },
      { pageNumber: 614, rawText: 'Name: Acker MANN Vorname: Emma' },
      { pageNumber: 616, rawText: 'Name: Ackermann Fritz' },
      { pageNumber: 626, rawText: 'Name: Acker MANN Vorname: Emmy' },
      { pageNumber: 627, rawText: 'Name: Acker Mann | Wohnung: Bremen' },
      { pageNumber: 628, rawText: 'Name: Acker\nMann Vorname: Gerd' },
    ]
    const found = extractRollSurnamesFromPages(pages)
    expect(found.filter(r => r.surname === 'Ackermann').map(r => r.page)).toEqual([592, 603, 614, 616, 626])
    expect(found.filter(r => r.surname === 'Acker').map(r => r.page)).toEqual([627, 628])
    // A fragment in the original OCR must not corroborate a singleton.
    expect(extractRollSurnamesFromPages(pages.slice(0, -1)).some(r => r.surname === 'Acker')).toBe(false)
  })

  test('keeps a short family run where the surrounding names have different prefixes', () => {
    const pages = [
      { pageNumber: 62, rawText: 'Name: Asthe . uil' },
      { pageNumber: 66, rawText: 'Name: Agthe Erika' },
      { pageNumber: 76, rawText: 'Agthe\nDate of birth' },
      { pageNumber: 78, rawText: 'Asthe Hermann' },
      { pageNumber: 89, rawText: 'Agthe Paul | Wohnung' },
      ...['Aha', 'Aha', 'Ahaus', 'Ahaus', 'Ahaus'].map((s, i) => ({
        pageNumber: 125 + i, rawText: `Name: ${s} Hans`,
      })),
    ]
    const family = (input: typeof pages) => extractRollSurnamesFromPages(input).filter(r => r.surname === 'Agthe').map(r => r.page)
    expect(family(pages)).toEqual([66, 76, 89])
    expect(family(pages.map(p => p.pageNumber === 89 ? { ...p, pageNumber: 800 } : p))).toEqual([])
    expect(family(pages.map(p => p.pageNumber === 89 ? { ...p, pageNumber: 76 } : p))).toEqual([])
    expect(family(pages.map(p => p.pageNumber === 89 ? { ...p, rawText: 'Wohnung: Agthe Straße' } : p))).toEqual([])
  })

  test('ignores damaged headings inside a better attested family run', () => {
    const pages = [2804, 2812, 2838, 2844, 2854, 2856, 2857, 2867].map(pageNumber => ({
      pageNumber, rawText: 'Name: Acker Wilhelm',
    }))
    pages.push(
      { pageNumber: 2837, rawText: 'Aoker riedrich' },
      { pageNumber: 2848, rawText: 'Name: Aoker U77 Wohnung:' },
      { pageNumber: 2869, rawText: 'Aoker Heinrich' },
    )
    expect(extractRollSurnamesFromPages(pages).map(r => r.surname)).toEqual(Array(8).fill('Acker'))
  })

  test('a given name used as a surname needs distinct pairs near its filing variant', () => {
    const form = (pageNumber: number, pair: string) => ({ pageNumber, rawText: 'Name: ' + pair })
    const evidence = [form(4, 'Adolph Anna'), form(7, 'Adolph Peter')]
    const first = form(5, 'Adolf Erika')
    const last = form(8, 'Adolf Martin')
    const read = (...items: typeof evidence) => extractRollSurnamesFromPages(items)
      .filter(r => r.surname === 'Adolf').map(r => r.page)
    expect(read(...evidence, first, last)).toEqual([5, 8])
    expect(read(...evidence, first)).toEqual([])
    expect(read(...evidence, first, form(5, 'Adolf Martin'))).toEqual([])
    expect(read(...evidence, first, form(6, 'Adolf Erika'))).toEqual([])
    expect(read(...evidence, first, form(6, 'Adolf Wohnung'))).toEqual([])
    expect(read(...evidence, first, form(6, 'Adolf\nMartin'))).toEqual([])
    expect(read(...evidence, first, form(600, 'Adolf Martin'))).toEqual([])
    expect(read(first, last)).toEqual([])
    expect(read(first, last, evidence[0]!)).toEqual([])
    expect(read(first, last, form(5, 'Adolph Kurt'), form(8, 'Adolph Paul'))).toEqual([])
    expect(read(first, last, form(6, 'Adolf Emil'), ...evidence)).toEqual([5, 6, 8])
  })

  test('learns a common given name as a surname from independent local pairs', () => {
    const form = (pageNumber: number, pair: string) => ({ pageNumber, rawText: 'Name: ' + pair })
    const nearby = [form(31, 'Alberth Lotte'), form(34, 'Alberth Josef')]
    const pairs = [form(3, 'Albert Alfred'), form(7, 'Albert, Alois'), form(22, 'Albert Anton')]
    const read = (...items: typeof pairs) => extractRollSurnamesFromPages(items)
      .filter(r => r.surname === 'Albert').map(r => r.page)
    const fourth = form(40, 'Albert Arthur')
    expect(read(fourth, ...nearby, ...pairs, fourth)).toEqual([3, 7, 22, 40])
    expect(read(...pairs, fourth)).toEqual([])
    expect(read(...pairs, fourth, form(33, 'Altmann Josef'))).toEqual([])
    for (const other of [
      form(8, 'Albert Alfred'), form(7, 'Albert Arthur'), form(500, 'Albert Arthur'),
      form(8, 'Albert Wohnung'), form(8, 'Albert Albert'), form(8, 'Albert\nArthur'),
      form(8, '\nAlbert Arthur'), form(8, 'Albert Arthur\nName: Albert Karl'),
    ])
      expect(read(...nearby, ...pairs, other)).toEqual([])
    expect(read(...nearby, ...pairs, fourth, form(500, 'Albert Emil'))).toEqual([3, 7, 22, 40])
    const run = Array.from({ length: 12 }, (_, i) => form(45 + i, 'Albert Hans'))
    const found = extractRollSurnamesFromPages([...pairs, ...nearby, fourth, ...run])
    expect(found.filter(r => r.surname === 'Alberth').map(r => r.page)).toEqual([31, 34])
    expect(found.filter(r => r.surname === 'Albert')).toHaveLength(16)
  })

  test('keeps separately attested k, ck and kk spellings filed together', () => {
    const surnames = [...Array<string>(12).fill('Adamek'), 'Adameck', 'Adameck', 'Adamekk', 'Adamekk']
    const pages = surnames.map((surname, pageNumber) => ({ pageNumber, rawText: `Name: ${surname} Werner` }))
    expect(extractRollSurnamesFromPages(pages).map(r => r.surname)).toEqual(surnames)
  })

  test('mines monotonic zero-label roll surnames from nara_pages while filtering form headers & 1-hit typos', () => {
    const pages = [
      { pageNumber: 571, rawText: 'Name: Ackermann Hans | Abgang: 1939' },
      { pageNumber: 573, rawText: 'Name: Ackermann Fritz | Geb: 1901' },
      { pageNumber: 575, rawText: 'Name: Ackermann Otto' },
      { pageNumber: 577, rawText: 'Name: Ackermann Paul' },
      { pageNumber: 579, rawText: 'Name: Ackermann Karl' },
      { pageNumber: 581, rawText: 'Name: Ackermann Erich' },
      { pageNumber: 583, rawText: 'Name: Ackermann Ernst' },
      { pageNumber: 585, rawText: 'Name: Ackermann Walter' },
      { pageNumber: 586, rawText: 'Name: Ackermann Kurt' },
      { pageNumber: 587, rawText: 'Name: Ackermann Max' },
      { pageNumber: 588, rawText: 'Name: Akkermann Eltje' },
      { pageNumber: 590, rawText: '---- Akkermann ----' },
      { pageNumber: 591, rawText: 'Name: Achermann Friedrich' },
      { pageNumber: 592, rawText: 'Name: Achermann Franz' },
      { pageNumber: 595, rawText: 'Name: Mekrrger Garbage' },
    ]
    const mined = extractRollSurnamesFromPages(pages)
    const names = new Set(mined.map(e => e.surname))
    expect(names.has('Ackermann')).toBe(true)
    expect(names.has('Akkermann')).toBe(true) // co-filed ck/kk spelling preserved!
    expect(names.has('Achermann')).toBe(false) // subordinate 1-char OCR typo absorbed into Ackermann!
    expect(names.has('Abgang')).toBe(false)
    expect(names.has('Geb')).toBe(false)
    expect(names.has('Mekrrger')).toBe(false)
  })

  test('keeps surname endings and word boundaries in letter-spaced type', () => {
    expect(cleanHtrNameReading('Name: A p p e l, Maria')).toBe('Appel, Maria')
    expect(cleanHtrNameReading('B ä r,Änne Wohnung: Berlin')).toBe('Bär,Änne')
    expect(cleanHtrNameReading('A l b r e ch t Otto')).toBe('Albrecht Otto')
    expect(cleanHtrNameReading('A d a m K a r l')).toBe('Adam Karl')
    expect(cleanHtrNameReading('Meyer , Franz')).toBe('Meyer Franz')
  })

  test('keeps typed commas without inserting spaces or absorbing the address', () => {
    expect(cleanHtrNameReading('Name: Adomeit,Johannes')).toBe('Adomeit,Johannes')
    expect(cleanHtrNameReading('Albers,Heinrich Wohnung: Berlin')).toBe('Albers,Heinrich')
    expect(cleanHtrNameReading('Adomeit,Johannes Bohnung: G.y')).toBe('Adomeit,Johannes')
    expect(cleanHtrNameReading('Müller,Änne wop')).toBe('Müller,Änne')
    expect(cleanHtrNameReading('Albers, Heinrich')).toBe('Albers, Heinrich')
    expect(cleanHtrNameReading('Albers,Heinrich H.')).toBe('Albers,Heinrich H.')
  })

  test('retains abbreviated names and suffixes while removing actual column fragments', () => {
    for (const suffix of ['R.', 'O.', 'v.', 'j.', 'I', 'I.', 'Dr.', 'jun.'])
      expect(cleanHtrNameReading(`Albert Ernst ${suffix} Wohnung:`)).toBe(`Albert Ernst ${suffix}`)
    expect(cleanHtrNameReading('Albert Ernst Wohnung: Hamburg')).toBe('Albert Ernst')
    expect(cleanHtrNameReading('Albert Ernst Wohnunz: .')).toBe('Albert Ernst')
    expect(cleanHtrNameReading('Ahland „Artur | WMohnung: £, Pförtnerot')).toBe('Ahland Artur')
    expect(cleanHtrNameReading('_ Ahlers Grete Wohnne‘ G.. Schulstr.')).toBe('Ahlers Grete')
    expect(cleanHtrNameReading('Adametz Hans | Mobnung: .')).toBe('Adametz Hans')
    expect(cleanHtrNameReading('Adams Hans wopnung: Hohe Str.')).toBe('Adams Hans')
    expect(cleanHtrNameReading('Adams Paul Bohnung: G.y')).toBe('Adams Paul')
    expect(cleanHtrNameReading('Adams Wilhelm Wohnunk-')).toBe('Adams Wilhelm')
    expect(cleanHtrNameReading('Adams Wilhelm Wohnune Ws')).toBe('Adams Wilhelm')
    expect(cleanHtrNameReading('Adelberger Georg Wohmnz: De')).toBe('Adelberger Georg')
    expect(cleanHtrNameReading('Adelt Charlotte wop')).toBe('Adelt Charlotte')
    expect(cleanHtrNameReading('Ahrens Karl woßnung: Be')).toBe('Ahrens Karl')
    expect(cleanHtrNameReading('Albrecht Franz Moßnung: Ve')).toBe('Albrecht Franz')
    expect(cleanHtrNameReading('Ahrens Johann Meßnung')).toBe('Ahrens Johann')
    expect(cleanHtrNameReading('Albrink Heinz wopaung: Köln')).toBe('Albrink Heinz')
    expect(cleanHtrNameReading('Adelt Charlotte Wopp')).toBe('Adelt Charlotte Wopp')
    expect(cleanHtrNameReading('Adelt Charlotte Wop')).toBe('Adelt Charlotte Wop')
    expect(cleanHtrNameReading('Ahrens Karl Wohmnz')).toBe('Ahrens Karl Wohmnz')
    expect(cleanHtrNameReading('Adams Wilhelm Bohnung')).toBe('Adams Wilhelm Bohnung')
    expect(cleanHtrNameReading('Huber Karl | Hans')).toBe('Huber Karl Hans')
    expect(cleanHtrNameReading('Wohnunger Ernst')).toBe('Wohnunger Ernst')
    expect(cleanHtrNameReading('Ahlers _.....Heino _. — Wohnung‘ Qa Zu')).toBe('Ahlers Heino')
    expect(cleanHtrNameReading('Ahlberg..... .. Leopold ... Wohnun')).toBe('Ahlberg Leopold')
    expect(cleanHtrNameReading('Albert Ernst E')).toBe('Albert Ernst')
    expect(cleanHtrNameReading('Albert Ernst i')).toBe('Albert Ernst')
  })

  test('completes physically clipped German given names only when unique', () => {
    for (const name of ['Andrea', 'Elisa', 'Hanne', 'Hilde', 'Johanne', 'Magda', 'Marga'])
      expect(completeClippedGermanGivenName(name)).toBeNull()
    expect(completeClippedGermanGivenName('Bernha')).toBe('Bernhard')
    expect(completeClippedGermanGivenName('Siegfrie')).toBe('Siegfried')
    expect(completeClippedGermanGivenName('Friedri')).toBe('Friedrich')
    expect(completeClippedGermanGivenName('Walter')).toBeNull() // already complete
    expect(completeClippedGermanGivenName('Her')).toBeNull() // too short / ambiguous
  })

  test('preserves the given names read on the same surname line before frequency corrections', () => {
    for (const spelling of ['Alex', 'Änne', 'Arnoldine', 'Bonifatius', 'Carsten', 'Centa', 'Cilly', 'Diedrich', 'Ehrhardt', 'Eldert', 'Ettje', 'Hanns', 'Heino', 'Jgnaz', 'Käthchen', 'Liddy', 'Ottmar', 'Reta', 'Rudi', 'Wilfred'])
      expect(literalGivenNames('Adler', `Adler ${spelling}`)).toBe(spelling)
    for (const spelling of ['Apke', 'Betti', 'Blasius', 'Chriemhild', 'Claus', 'Erasmus', 'Friedl', 'Genovefa', 'Genoveva', 'Gerdi', 'Herbert', 'Heribert', 'Iwer', 'Otti', 'Salomon', 'Steffie', 'Vera', 'Wenzel', 'Wera'])
      expect(literalGivenNames('Adler', `Adler ${spelling}`)).toBe(spelling)
    for (const spelling of ['Adrian', 'Amand', 'Ansas', 'Bernhold', 'Giselheid', 'Gretl', 'Henny'])
      expect(literalGivenNames('Adler', `Adler ${spelling}`)).toBe(spelling)
    for (const spelling of ['Edy', 'Felizitas', 'Ida', 'Jda', 'Julian', 'Julius', 'Leendert', 'Liesl', 'Lisl', 'Tinni'])
      expect(literalGivenNames('Adler', `Adler ${spelling}`)).toBe(spelling)
    expect(literalGivenNames('Adler', 'Adler Frida')).toBe('Frida')
    expect(literalGivenNames('Adler', 'Adler Gertraud Wohnun')).toBe('Gertraud')
    expect(literalGivenNames('Adler', 'Adler Karl-Heinz')).toBe('Karl-Heinz')
    expect(literalGivenNames('Adler', 'Adler Hans-Xyz')).toBeNull()
    expect(literalGivenNames('Adler', 'Adler Hans--Peter')).toBeNull()
    expect(literalGivenNames('Adler', 'Adler Joseph')).toBe('Joseph')
    expect(literalGivenNames('Adermann', 'Adermann Wilhelm')).toBe('Wilhelm')
    expect(literalGivenNames('Adler,', 'Adler, Carl Friedrich')).toBe('Carl Friedrich')
    for (const raw of ['Adeler Frida', 'Frida Adler', 'Adler Frida Wust', 'Adler Hang', 'Adler', ''])
      expect(literalGivenNames('Adler', raw)).toBeNull()
  })

  test('checks both raw passes before letting filing order change a given name', async () => {
    // Each row supplies the first pass, raw second pass, dictionary result and expected reading.
    const cases = [
      ['Adler Emil', 'Adler Emil', 'Adler Emil', 'Adler Emil'],
      ['Adler Frida', 'Adler Frida', 'Adler Frieda', 'Adler Frida'],
      ['Adler Artur', 'Adler Artar', 'Adler', 'Adler Artur'],
      ['Adler Artur', 'Adler Ernst', 'Adler', 'Adler'],
      ['Adler Artur', 'Adeler Artar', 'Adler', 'Adler'],
      ['Adler Bard.', 'Adler_ gerhard..... Wohnmg: .', 'Adler gerhard.....', 'Adler Gerhard'],
      ['Adler Giselheid', '. Adler Giselheid ', 'Adler Gisela', 'Adler Giselheid'],
      ['Adler Amand', 'Adler Amand', 'Adler Amanda', 'Adler Amand'],
      ['Adler Ansas', 'Adler Ansas', 'Adler Andreas', 'Adler Ansas'],
      ['Adler Gretl', '; Adler , Gretl .', 'Adler Grete', 'Adler Gretl'],
      ['Adler Frich', 'Adler Frich', 'Adler Erich', 'Adler Erich'],
      ['Adler Gertraud', 'Adler Gertraud Wohnun', 'Adler Gertrud', 'Adler Gertraud'],
      ['Adler Joseph', 'Adler Joseph', 'Adler Josef', 'Adler Joseph'],
      ['Adler Fritz', 'Adler Fritz', 'Adler Fritz', 'Adler Fritz'],
      ['Adler willi', 'Adler willi', 'Adler Wilhelm', 'Adler Willi'],
      ['Adler, Wilhelm', 'Adler, Wilhelm', 'Adler Wilhelm', 'Adler, Wilhelm'],
      ['Adler, Franz', 'Adler Franz', 'Adler Franz', 'Adler Franz'],
      ['Adler, Edgar', 'Adler, Edgar', 'Adler Edgar Josef', 'Adler Edgar Josef'],
    ] as const
    const items = cases.map((_, id) => ({ id, path: `1-p${id + 1}-name.png` }))
    const results = await readSingleRollWithContext(items, {}, async (batch, options) => batch.map((item) => {
      const [first, raw, refined] = cases[Number(item.id)]!
      const text = options?.tta ? refined : first
      return { ...item, ok: true, model: 'fixture', text, rawText: options?.tta ? raw : first, confidence: 97 }
    }))
    expect(results.map(r => r.text)).toEqual(cases.map(row => row[3]))
    expect(results[1]?.rawText).toBe('Adler Frida')
  })

  test('keep the original three words when the dictionary drops one and changes a clear given name', async () => {
    const items = [{ path: 'roll.pdf', pageNumber: 7, field: 'name', id: 1 }]
    const pageSurnames = [1, 2, 3].map(page => ({ page, surname: 'Adler' }))
    const line = 'Altr Zuber Anni'
    async function read(first = line, raw = first, confidence = 91, refined = 'Altr Anna') {
      const [result] = await readSingleRollWithContext(items, { pageSurnames }, async (batch, opts) => batch.map(item => ({
        ...item, ok: true, model: 'fixture', confidence,
        text: opts?.tta ? refined : first, rawText: opts?.tta ? raw : first,
      })))
      return result
    }
    expect(await read()).toMatchObject({ text: line, rawText: line })
    expect((await read('Adler Maria Anni', 'Adler Maria Anni', 97, 'Adler Anna'))?.text).toBe('Adler Maria Anni')
    expect((await read(line, 'Altr Zuber Anna'))?.text).toBe('Altr Anna')
    expect((await read(line, line, 80))?.text).toBe('Altr Anna')
    expect((await read('Altr Zuber Anni', line, 91, 'Altr Anni'))?.text).toBe('Altr Anni')
    expect((await read('Altr Zuber Annu'))?.text).toBe('Altr Anna')
    expect((await read('Altr Zuber Anni', line, 91, 'Altr Emil'))?.text).toBe('Altr Emil')
  })

  test('dictionary decoding cannot drop the second word of a clear given-first name', async () => {
    const items = [{ path: '1-p6-name.png', field: 'name', id: 1 }]
    const pageSurnames = [1, 2, 3].map(page => ({ page, surname: 'Abel' }))
    async function read(first: string, raw = first, confidence = 99, refined = 'Johann') {
      const [result] = await readSingleRollWithContext(items, { pageSurnames }, async (batch, opts) => batch.map(item => ({
        ...item, ok: true, model: 'fixture', confidence,
        text: opts?.tta ? refined : first, rawText: opts?.tta ? raw : first,
      })))
      return result?.text
    }
    expect(await read('Johann Abt')).toBe('Johann Abt')
    expect(await read('Johann Abt', 'Johann Abi')).toBe('Johann')
    expect(await read('Johann Abt', 'Johann Abt', 75)).toBe('Johann')
    expect(await read('Johann Wohnung')).toBe('Johann')
    expect(await read('Johann Ort')).toBe('Johann')
    expect(await read('Johann Abt', 'Johann Abt', 99, 'Johann Abel')).toBe('Johann Abel')
  })

  test('a distant surname cannot displace a literal reading across a repeated local family', async () => {
    async function read(neighbors: number[], distant: number[], reverse = false, confidence = 87) {
      const [first, suggested] = reverse ? ['Allen', 'Aljen'] : ['Aljen', 'Allen']
      const items = [{ path: 'roll.pdf', pageNumber: 500, field: 'name', id: 1 }]
      const pageSurnames = [
        ...distant.map(page => ({ page, surname: suggested! })),
        ...neighbors.map(page => ({ page, surname: 'Alka' })),
      ]
      const [result] = await readSingleRollWithContext(items, { pageSurnames }, async (batch, opts) => batch.map((item) => {
        const text = (opts?.tta ? suggested : first) + ' Elerns'
        return { ...item, ok: true, model: 'fixture', confidence, text, rawText: text }
      }))
      return result?.text
    }
    expect(await read([511, 514], [995, 998])).toBe('Aljen Elerns')
    expect(await read([489, 486], [2, 5], true)).toBe('Allen Elerns')
    expect(await read([511, 511], [995, 998])).toBe('Allen Elerns')
    expect(await read([511, 514], [501, 995, 998])).toBe('Allen Elerns')
    expect(await read([489, 486], [995, 998])).toBe('Allen Elerns')
    expect(await read([511, 514], [995, 998], false, 70)).toBe('Allen Elerns')
  })

  test('a damaged printed label does not let a distant spelling replace the surname', async () => {
    const items = [{ path: '1-p500-name.png', field: 'name', id: 1 }]
    const pageSurnames = [400, 411, 485, 491].map(page => ({ page, surname: page < 450 ? 'Abel' : 'Abeler' }))
    const [result] = await readSingleRollWithContext(items, { pageSurnames }, async (batch, opts) => batch.map(item => ({
      ...item, ok: true, model: 'fixture', confidence: 88,
      text: opts?.tta ? 'Abel Eduard' : 'Abelt Kduard',
      rawText: opts?.tta ? 'Abel Eduard' : 'me:. ‚Abelt Kduard ;',
    })))
    expect(result?.text).toBe('Abelt Eduard')
  })

  test('preserves a repeated given name when roll evidence repairs one surname letter', async () => {
    async function run(raw: string, confidence: number, field = 'name') {
      const items = [{ id: 1, path: '1-p1-name.png', field }]
      const pageSurnames = [1, 2].map(page => ({ page, surname: 'Adamiak' }))
      const [result] = await readSingleRollWithContext(items, { pageSurnames }, async (batch, opts) => batch.map(item => ({
        ...item, ok: true, model: 'fixture', confidence,
        text: opts?.tta ? 'Adamiak Ilse' : 'Alamiak Theo',
        rawText: opts?.tta ? raw : 'Alamiak Theo',
      })))
      return result?.text
    }
    expect(await run('Alamiak Theo', 87)).toBe('Adamiak Theo')
    expect(await run('Alamiak Ilse', 87)).toBe('Adamiak Ilse')
    expect(await run('Alamiak Theo', 71)).toBe('Adamiak Ilse')
    expect(await run('Alamiak Theo', 87, 'geborene')).toBe('Adamiak Ilse')
  })

  test('prefers a unique historical spelling supported by both raw readings', async () => {
    const cases = [
      ['Ciara', 'Ciara', 'Klara', 'Clara'],
      ['Afons', 'Afons', 'Alois', 'Alfons'],
      ['Zngelbert', 'Engelbort', 'Albert', 'Engelbert'],
      ['Ciara', 'Klara', 'Klara', 'Klara'],
      ['Ciara', 'Ciara', 'Ciara', 'Ciara'],
      ['Ciara', 'Klara', 'Clara', 'Klara'],
      ['Zngelbert', 'Adalbert', 'Albert', 'Adalbert'],
      ['Zngelbert', 'Engelbort', 'Engelbert', 'Engelbert'],
      ['Rudi', 'Rudi', 'Ruth', 'Rudi'],
      ['Jean', 'Jean', 'Johann', 'Jean'],
      ['Süntke', 'Süntke', 'Günther', 'Süntke'],
      ['Barthel', 'Barthel', 'Bertha', 'Barthel'],
      ['Theo', 'Theo', 'Ilse', 'Theo'],
      ['Vitus', 'Vitus', 'Viktor', 'Vitus'],
      ['Annemie', 'Annemie', 'Anneliese', 'Annemie'],
      ['Rudl', 'Rudl', 'Ruth', 'Ruth'],
      ['Jort', 'Jort', 'Gert', 'Gert'],
      ['Gerxa', 'Gerxa', 'Fritz', 'Fritz'],
    ] as const
    for (const [first, raw, refined, expected] of cases) {
      const items = [{ id: 1, path: '1-p1-name.png' }]
      const [result] = await readSingleRollWithContext(items, {}, async (batch, opts) => batch.map((item) => {
        const text = `Huber ${opts?.tta ? refined : first}`
        const rawText = `Huber ${opts?.tta ? raw : first}`
        return { ...item, ok: true, model: 'fixture', text, rawText, confidence: 96 }
      }))
      expect(result?.text).toBe(`Huber ${expected}`)
      expect(result?.rawText).toBe(`Huber ${raw}`)
    }
  })

  test('does not decode a clipped address as a second name after a false word break', async () => {
    const inputs = [
      ['Huber Ernst', 'Huber Ernst', 'Huber Ernst'],
      ['Huber Franz', '_ ‚Huber —..... FraNz . Wohnu', 'Huber Fra Vera'],
      ['Huber Gustav', 'Huber Gustav', 'Huber Gustav'],
      ['Huber Hans Karl', 'Huber HansKarl . Wohnu', 'Huber Hans Karl'],
      ['Huber Hans', 'Huber Hans Karl . Wohnu', 'Huber Hans Karl'],
    ] as const
    const items = Array.from(inputs.keys(), id => ({ id, path: `1-p${id + 1}-name.png` }))
    const results = await readSingleRollWithContext(items, {}, async (batch, options) => batch.map((item) => {
      const [first, raw, refined] = inputs[Number(item.id)]!
      const text = options?.tta ? refined : first
      const original = options?.tta ? raw : first + ' . Wohnu'
      return { ...item, ok: true, model: 'fixture', text, rawText: original, confidence: 75 }
    }))
    expect(results.map(r => r.text)).toEqual(['Huber Ernst', 'Huber Franz', 'Huber Gustav', 'Huber Hans Karl', 'Huber Hans Karl'])
  })

  test('drops a clipped heading only when the raw strip agrees with one printed pair', async () => {
    async function read(line = 'Name; Albert Erwin', prefix = 'Ars', firstGiven = 'Eroin', confirmed: string[] = []) {
      const pages = ['Name: Alberth Josef', 'Name: Albert Emil', 'Name: Albert Ernst',
        'Name: Aldert Erich', 'Name: Aldert Erika', line, 'Name: Albert Franz', 'Name: Albert Georg']
        .map((rawText, i) => ({ pageNumber: [1, 15, 22, 58, 59, 60, 61, 66][i]!, rawText }))
      const pageSurnames = extractRollSurnamesFromPages(pages)
      const [result] = await readSingleRollWithContext([{ path: '1-p60-name.png' }], {
        pageSurnames, confirmedTranscriptions: confirmed,
      }, async (batch, options) => batch.map((item) => {
        const text = prefix + ' Albert ' + (options?.tta ? 'Erwin' : firstGiven)
        return { ...item, ok: true, model: 'fixture', text, rawText: text, confidence: 89 }
      }))
      return result?.text
    }
    expect(await read()).toBe('Albert Erwin')
    expect(await read('Name; Albert Ernst')).toBe('Ars Albert Erwin')
    expect(await read('Name; Albert Erwin\nName: Albert Franz')).toBe('Ars Albert Erwin')
    expect(await read('Name; Albert Erwin\nName: Meier Hans')).toBe('Ars Albert Erwin')
    expect(await read(undefined, 'Dr.')).toBe('Dr. Albert Erwin')
    expect(await read(undefined, 'Dipl.-Ing.')).toBe('Dipl.-Ing. Albert Erwin')
    expect(await read(undefined, 'Max')).toBe('Max Albert Erwin')
    expect(await read(undefined, 'Abt', 'Eroin', ['Abt Werner'])).toBe('Abt Albert Erwin')
    expect(await read(undefined, 'Ars', 'Ernst')).toBe('Ars Albert Erwin')
    expect(await read(undefined, 'Abt', 'Erwin')).toBe('Abt Albert Erwin')
    expect(await read(undefined, 'Ass')).toBe('Ass Albert Erwin')
  })

  test('uses agreement between raw lines to discard spurious titles and address-column names', async () => {
    const cases = [
      ['Dr. Ernst Huber', 'Dr. Ernst Huber', 'u Dr. Ernst Huber', 'Dr. Ernst Huber'],
      ['Huber Hedwig', 'Huber Hedwig Wohnm', 'Huber Hedwig Heidi', 'Huber Hedwig'],
      ['Huber Anna', 'Huber Anna Maria Wohnung', 'Huber Anna Maria', 'Huber Anna Maria'],
      ['Huber Jda Wohnut', 'Huber Ida | Wohnut', 'Huber Ida Helmut', 'Huber Ida'],
      ['Huber Maria', 'Huber Maria Wohnun M.', 'Huber Maria Hermann M.', 'Huber Maria'],
      ['Huber Grete', 'Huber Grete Wohnne‘ G.. Schulstr.', 'Huber Grete Werner G.. Christa', 'Huber Grete'],
      ['Huber Hans', 'Huber Hans Karl Wohnun M.', 'Huber Hans Karl', 'Huber Hans Karl'],
      ['Huber Max', 'Huber Max', 'Huber Max Karl', 'Huber Max Karl'],
      ['Huber Johann', 'Huber Johann', 'Huber Johann', 'Huber Johann'],
      ['Huber Dohann', 'Huber Dohana', 'Huber Johanna', 'Huber Johann'],
      ['Huber Johanna', 'Huber Johanna', 'Huber Johanna', 'Huber Johanna'],
      ['Keller Johann', 'Keller Johann', 'Keller Johann', 'Keller Johann'],
      ['Keller ohann', 'Keller Dohana', 'Keller Johanna', 'Keller Johann'],
    ] as const
    const items = cases.map((_, id) => ({ id, path: `1-p${id + 1}-name.png` }))
    const results = await readSingleRollWithContext(items, {}, async (batch, options) => batch.map((item) => {
      const [first, raw, refined] = cases[Number(item.id)]!
      const text = options?.tta ? refined : first
      return { ...item, ok: true, model: 'fixture', text, rawText: raw, confidence: 87 }
    }))
    expect(results.map(r => r.text)).toEqual(cases.map(row => row[3]))
    expect(results[1]?.rawText).toBe('Huber Hedwig Wohnm')
  })

  test('distinguishes scattered double-letter errors from an attested family or a separate run', async () => {
    async function read(positions: number[], confirmed = false) {
      const items = Array.from({ length: 12 }, (_, id) => ({ id, path: `1-p${id + 1}-name.png` }))
      const options = confirmed ? { pageSurnames: [{ page: 1, surname: 'Kelaer' }] } : {}
      const results = await readSingleRollWithContext(items, options, async (batch, opts) => batch.map((item) => {
        const first = positions.includes(Number(item.id)) ? 'Kelaer' : 'Keller'
        const text = (opts?.tta ? 'Keller' : first) + ' Franz'
        return { ...item, ok: true, model: 'fixture', text, rawText: first + ' Franz', confidence: 96 }
      }))
      return positions.map(i => results[i]!.text)
    }
    expect(await read([0, 9])).toEqual(['Keller Franz', 'Keller Franz'])
    expect(await read([0, 1])).toEqual(['Kelaer Franz', 'Kelaer Franz'])
    expect(await read([0, 9], true)).toEqual(['Kelaer Franz', 'Kelaer Franz'])
  })

  test('checks repeated strip evidence before accepting a conflicting printed l', async () => {
    const items = [12, 23, 34].map(id => ({ id, path: `4-p${id}-name.png` }))
    const pageSurnames = [10, 12, 23, 34, 37].map(page => ({ page, surname: 'Wlnter' }))
    const results = await readSingleRollWithContext(items, { pageSurnames }, async batch =>
      batch.map(item => ({ ...item, ok: true, model: 'fixture', text: 'Winter Karl', rawText: 'Winter Karl', confidence: 96 })))
    expect(results.map(r => r.text)).toEqual(items.map(() => 'Winter Karl'))
    expect(pageSurnames.every(row => row.surname === 'Wlnter')).toBe(true)
  })

  test('uses the explicit PDF page for filing order and independent surname evidence', async () => {
    const pageSurnames = [9, 10, 12].map(page => ({ page, surname: 'Schulke' }))
    async function read(secondPage: number) {
      const items = [10, secondPage].map((pageNumber, id) => ({ id, pageNumber, path: 'roll-p90-copy.pdf' }))
      const results = await readSingleRollWithContext(items, { pageSurnames }, async batch => batch.map((item) => {
        const text = item.id === 0 ? 'Schulze Karl' : 'Schulze Peter'
        return { ...item, text, rawText: text, ok: true, model: 'fixture', confidence: 96 }
      }))
      return results[0]?.text
    }
    expect(await read(11)).toBe('Schulze Karl')
    expect(await read(10)).toBe('Schulke Karl')
    expect(await read(100)).toBe('Schulke Karl')
    await expect(read(0)).rejects.toThrow('Expected a positive integer PDF page')
  })

  test('keeps a surname ending corroborated on a distinct nearby page', async () => {
    async function run(page: number, confidence: number, text = 'Schulze Karl') {
      const items = [{ id: 1, path: '9-p10-c1-name.png' }, { id: 2, path: `9-p${page}-c2-name.png` }]
      const pageSurnames = [9, 10, 12].map(page => ({ page, surname: 'Schulke' }))
      const results = await readSingleRollWithContext(items, { pageSurnames }, async batch => batch.map((item) => {
        const line = item.id === 1 ? text : 'Schulze Peter'
        return { ...item, ok: true, model: 'fixture', text: line, rawText: line, confidence: item.id === 1 ? 95 : confidence }
      }))
      return results[0]?.text
    }
    expect(await run(11, 96)).toBe('Schulze Karl')
    expect(await run(11, 96, 'Schulze. Karl')).toBe('Schulze Karl')
    expect(await run(10, 96)).toBe('Schulke Karl')
    expect(await run(100, 96)).toBe('Schulke Karl')
    expect(await run(11, 85)).toBe('Schulke Karl')
  })

  test('uses a stronger flanking spelling only for an isolated weak reading', async () => {
    async function run(confidence: number, { protect = false, samePage = false, beforeOnly = false, variant = 'Weoker', literal = true } = {}) {
      const items = [4, 6, 9, 12].map(id => ({ id, path: `3-p${id}-name.png` }))
      const pageSurnames = [
        ...[2, 5, 7, beforeOnly ? 8 : 13].map(page => ({ page, surname: 'Wecker' })),
        ...[1, samePage ? 9 : 20].map(page => ({ page, surname: variant })),
      ]
      const result = await readSingleRollWithContext(items, {
        pageSurnames,
        confirmedTranscriptions: protect ? [`${variant.toUpperCase()}, Ludwig`] : [],
      }, async batch => batch.map((item) => {
        const weak = item.id === 9
        const text = weak ? `${variant} Franz` : 'Wecker Karl'
        const rawText = weak && !literal ? 'Wehker Franz' : text
        return { ...item, ok: true, model: 'fixture', text, rawText, confidence: weak ? confidence : 96 }
      }))
      return result[2]?.text
    }
    expect(await run(85, { variant: 'Wekker' })).toBe('Wekker Franz')
    expect(await run(85, { variant: 'Wekker', literal: false })).toBe('Wecker Franz')
    expect(await run(85)).toBe('Wecker Franz')
    expect(await run(95)).toBe('Weoker Franz')
    expect(await run(85, { protect: true })).toBe('Weoker Franz')
    expect(await run(85, { samePage: true })).toBe('Weoker Franz')
    expect(await run(85, { beforeOnly: true })).toBe('Weoker Franz')
  })

  test('requires interleaved page and strip evidence before restoring a damaged i', async () => {
    async function run(alternating: boolean, protect = false, pages = true) {
      const items = Array.from({ length: 40 }, (_, id) => ({ id, path: `24-p${id + 1}-c1-name.png` }))
      const family = (id: number) => {
        if (!alternating)
          return id >= 10 && id < 16 ? 'Wlnter' : id >= 24 && id < 30 ? 'Wnter' : 'Winter'
        return id % 6 === 1 ? 'Wlnter' : id % 6 === 3 ? 'Wnter' : 'Winter'
      }
      const results = await readSingleRollWithContext(items, {
        pageSurnames: pages ? items.map(({ id }) => ({ page: id + 1, surname: family(id) })) : [{ page: 1, surname: 'Wlnter' }],
        confirmedTranscriptions: protect ? ['WLNTER, Paul'] : [],
      }, async batch => batch.map((item) => {
        const text = family(Number(item.id)) + ' Karl'
        return { ...item, ok: true, model: 'fixture', text, rawText: text, confidence: 97 }
      }))
      return results.map(r => r.text)
    }
    const scattered = await run(true)
    expect(scattered[13]).toBe('Winter Karl')
    expect(scattered[15]).toBe('Winter Karl')
    expect((await run(false))[13]).toBe('Wlnter Karl')
    expect((await run(true, true))[13]).toBe('Wlnter Karl')
    expect((await run(true, false, false))[13]).toBe('Wlnter Karl')
  })

  test('requires the same loss of a dot across multiple interleaved surname groups', async () => {
    async function run(count: number, protect = false, differentRun = false, consecutive = false) {
      const items: Array<{ id: number, path: string, text: string }> = []
      const pageSurnames: Array<{ page: number, surname: string }> = []
      for (const [i, surname] of ['Winter', 'Winterberg', 'Winterfeld'].slice(0, count).entries()) {
        for (let j = 0; j < 8; j++) {
          const page = i * 100 + j + 1
          const name = j === 2 || j === (consecutive ? 3 : 5) ? surname.replace('i', 'l') : surname
          pageSurnames.push({ page, surname: name })
          const id = differentRun && j === 2 ? 500 + i : page
          items.push({ id, path: `7-p${id}-name.png`, text: name + ' Karl' })
        }
      }
      const results = await readSingleRollWithContext(items, {
        pageSurnames, confirmedTranscriptions: protect ? ['WLNTER, Max'] : [],
      }, async batch => batch.map(item => ({
        ...item, text: items.find(i => i.id === item.id)!.text, ok: true, model: 'fixture', confidence: 97,
      })))
      return results[2]?.text
    }
    expect(await run(3)).toBe('Winter Karl')
    expect(await run(2)).toBe('Wlnter Karl')
    expect(await run(3, true)).toBe('Wlnter Karl')
    expect(await run(3, false, true)).toBe('Wlnter Karl')
    expect(await run(3, false, false, true)).toBe('Wlnter Karl')
  })

  test('distinguishes recurring letter confusions from separate or confirmed surname runs', async () => {
    async function read(variant: string, positions: number[], evidence?: 'confirmed' | 'printed') {
      const items = Array.from({ length: 18 }, (_, id) => ({ id, path: `1-p${id + 1}-name.png` }))
      const options = {
        confirmedTranscriptions: evidence === 'confirmed' ? [`${variant.toUpperCase()}, Emil`] : [],
        pageSurnames: evidence === 'printed' ? [{ page: 90, surname: variant }] : [],
      }
      const results = await readSingleRollWithContext(items, options, async (batch, opts) => batch.map((item) => {
        const first = positions.includes(Number(item.id)) ? variant : 'Bachbauer'
        const text = (opts?.tta ? 'Bachbauer' : first) + ' Franz'
        return { ...item, ok: true, model: 'fixture', text, rawText: first + ' Franz', confidence: 96 }
      }))
      return positions.map(i => results[i]!.text.split(' ')[0])
    }
    for (const variant of ['Baohbauer', 'Bachdauer']) {
      expect(await read(variant, [4, 12])).toEqual(['Bachbauer', 'Bachbauer'])
      expect(await read(variant, [4, 6])).toEqual([variant, variant])
      expect(await read(variant, [0, 12])).toEqual([variant, variant])
      expect(await read(variant, [4, 12], 'confirmed')).toEqual([variant, variant])
      expect(await read(variant, [4, 12], 'printed')).toEqual([variant, variant])
      expect(await read(variant, [1, 7, 14])).toEqual(Array(3).fill('Bachbauer'))
      expect(await read(variant, [0, 1, 2])).toEqual(Array(3).fill(variant))
      expect(await read(variant, [0, 1, 16])).toEqual(Array(3).fill(variant))
      expect(await read(variant, [0, 7, 17])).toEqual([variant, 'Bachbauer', variant])
      expect(await read(variant, [1, 7, 14], 'confirmed')).toEqual(Array(3).fill(variant))
      expect(await read(variant, [1, 7, 14], 'printed')).toEqual(Array(3).fill(variant))
    }
  })

  test('detects blank geborene/verehelichte lower-row bleed (Geb.-Ort / cities / dates / dotted-line loops)', () => {
    expect(isBlankMarriedFieldBleed('Geb.-Ort: Berlin', 'Berlin')).toBe(true)
    expect(isBlankMarriedFieldBleed('Geb.-Ort: Frankfurt/M.', 'Frankfurt/M.')).toBe(true)
    expect(isBlankMarriedFieldBleed('Geb.-Datum: 12.4.1901', '12.4.1901')).toBe(true)
    expect(isBlankMarriedFieldBleed('Frankfurt/M.', 'Frankfurt/M.')).toBe(true)
    expect(isBlankMarriedFieldBleed('AlehssEsEGGFe Eressereegereisteerioo', 'AlehssEsEGGFe Eressereegereisteerioo')).toBe(true)
    expect(isBlankMarriedFieldBleed('Zimmieersegeeriieiiiiiiirniann', 'Zimmieersegeeriieiiiiiiirniann')).toBe(true)
    expect(isBlankMarriedFieldBleed('ARbAr', 'ARbAr')).toBe(true)
    expect(isBlankMarriedFieldBleed('3 j 5 Er 3', '3 j 5 Er 3')).toBe(true)
    expect(isBlankMarriedFieldBleed('Geborene: Rohfleisch', 'Rohfleisch')).toBe(false)
    expect(isBlankMarriedFieldBleed('Verehelichte: Müller', 'Müller')).toBe(false)
    expect(isBlankMarriedFieldBleed('Hoffmann', 'Hoffmann')).toBe(false)
  })

  test('strips Voname: and Hohnnngr (Wohnung:) OCR variants from HTR name readings', () => {
    expect(cleanHtrNameReading('Abel Voname: Charlotte')).toBe('Abel Charlotte')
    expect(cleanHtrNameReading('Adamheit Liselotte Hohnnngr E')).toBe('Adamheit Liselotte')
  })
})
