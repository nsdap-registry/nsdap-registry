import { describe, expect, test } from 'bun:test'
import {
  krakenTrainingPartition,
  MIN_TRAINING_PAIRS,
} from '../app/Lib/nsdap-htr'

describe('HTR training safeguards', () => {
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
})
