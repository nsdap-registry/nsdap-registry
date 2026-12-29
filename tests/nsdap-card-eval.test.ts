import { expect, test } from 'bun:test'
import { evaluateCardParser } from '../app/Lib/nsdap-card-eval'
import { normalizeNsdapRecord } from '../app/Lib/nsdap-normalize'

const top = normalizeNsdapRecord({ membership_number: 1234567, surname: 'Test', given_name: 'A', birth_date: '3.2.01' })
const lower = normalizeNsdapRecord({ ...top, membership_number: 1234568, given_name: 'B', birth_date: '2.4.02' })

test('a correct name on the wrong number or frame cannot count as a match', () => {
  const report = evaluateCardParser([
    { references: [top, lower], candidates: [{ ...lower, membership_number: top.membership_number }] },
    { references: [{ ...top, membership_number: 1234569 }], candidates: [lower] },
  ])
  expect(report).toMatchObject({ frames: 2, cards: 3, candidates: 2, numbers: 1, identities: 0, missing: 2, unmatched: 1 })
  expect(report.fields.birth_date).toEqual({ reference: 3, exact: 0, different: 1, missing: 2 })
})

test('duplicates cannot earn extra credit and empty references never prove correctness', () => {
  const report = evaluateCardParser([
    { references: [top, lower], candidates: [top, top, { ...lower, profession: 'X', birth_date: null }] },
    { references: [top], candidates: [] },
  ])
  expect(report).toMatchObject({ cards: 3, candidates: 3, numbers: 1, identities: 1, ambiguous: 1, missing: 1 })
  expect(report.fields.profession.reference).toBe(0)
  expect(report.fields.birth_date).toEqual({ reference: 3, exact: 0, different: 0, missing: 3 })
})

test('same names and distinct dates match by number regardless of extraction order', () => {
  const other = { ...lower, given_name: top.given_name }
  const report = evaluateCardParser([{ references: [top, other], candidates: [other, top] }])
  expect(report.identities).toBe(2)
  expect(report.fields.birth_date.exact).toBe(2)
})

test('count missing and incorrect later events even with a correct identity', () => {
  const reference = { ...top, resignation_date: '1931-05-01', readmission_approved_at: '1933-05-01', remarks: 'Nachtrag' }
  const candidate = { ...top, readmission_approved_at: reference.resignation_date, remarks: reference.remarks }
  const { fields } = evaluateCardParser([{ references: [reference], candidates: [candidate] }])
  expect(fields.resignation_date).toEqual({ reference: 1, exact: 0, different: 0, missing: 1 })
  expect(fields.readmission_approved_at).toEqual({ reference: 1, exact: 0, different: 1, missing: 0 })
  expect(fields.remarks.exact).toBe(1)
  expect(fields.died_at.reference).toBe(0)
})
