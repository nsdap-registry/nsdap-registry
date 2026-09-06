import { describe, expect, test } from 'bun:test'
import {
  krakenTrainingPartition,
  MIN_TRAINING_PAIRS,
  splitHtrTrainingPairs,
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
})
