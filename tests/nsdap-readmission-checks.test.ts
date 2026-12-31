import { expect, test } from 'bun:test'
import { frameOcrEvidence, readmissionNumberChecks } from '../app/Lib/nsdap-card-layout'

const size = { width: 2000, height: 2800 }

function word(text: string, left: number, top: number, width: number, height: number) {
  return { text, left, top, width, height, conf: 95 }
}

const form = [
  word('ae', 200, 1060, 32, 70), word('3572416', 320, 1060, 202, 70), word('_aun1.3.37', 580, 1060, 260, 70),
  word('Aufoahme', 198, 1124, 79, 48), word('beanragt', 300, 1124, 76, 48), word('am:', 400, 1124, 29, 48),
  word('Wiederaufn.', 197, 1188, 100, 32), word('beantragt', 310, 1188, 80, 32), word('am', 402, 1188, 26, 32),
  word('Austritt:', 201, 1240, 79, 26),
]

function read(words = form) {
  return readmissionNumberChecks(frameOcrEvidence(words, size, { readNumbers: true }))
}

test('align a review window with the readmission row without claiming a number field', () => {
  const page = frameOcrEvidence(form, size, { readNumbers: true })
  expect(page.numbers).toEqual([])
  expect(read([...form].reverse())).toEqual([{
    position: 1,
    digits: '3572416',
    confidence: 95,
    requiresCheck: true,
    readmissionHeading: 'Wiederaufn.',
    bounds: { x: 320, y: 1060, w: 202, h: 70 },
  }])
  expect(page.numbers).toEqual([])
  expect(readmissionNumberChecks({ ...page, possible_reference: true })).toEqual([])
  expect(readmissionNumberChecks({ ...page, numbers: read() })).toEqual([])
  expect(readmissionNumberChecks({ ...page, size: { width: 2900, height: 2800 } })).toEqual([])
})

test('reject incomplete labels, partial groups, competing digits and adjacent forms', () => {
  for (const index of [0, 1, 2, 3, 6, 7, 8, 9])
    expect(read(form.filter((_, i) => i !== index))).toEqual([])
  for (const [index, text] of [[0, 'Geb'], [1, '987103'], [1, '391725?'], [1, '1111111'], [2, 'Ort'], [6, 'Aufnahme'], [7, 'genehmigt'], [8, 'um'], [9, 'Eintritt']] as const)
    expect(read(form.map((w, i) => i === index ? { ...w, text } : w))).toEqual([])
  expect(read([...form, word('8', 529, 1060, 16, 70)])).toEqual([])
  expect(read([...form, word('7', 314, 1056, 20, 72)])).toEqual([])
  expect(read(form.map((w, i) => i === 1 ? { ...w, conf: 70 } : w))).toEqual([])
  expect(read(form.map((w, i) => i >= 6 ? { ...w, left: w.left + 160 } : w))).toEqual([])
  expect(read([...form, ...form.map(w => ({ ...w, top: w.top - 500 }))])).toEqual([])
})
