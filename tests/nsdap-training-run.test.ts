import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { createTrainingRun } from '../app/Lib/nsdap-htr'

test('concurrent training exports keep existing data and candidate checkpoints separate', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nsdap-training-'))
  try {
    writeFileSync(join(root, 'training.lst'), 'existing')
    const runs = await Promise.all([createTrainingRun(root), createTrainingRun(root)])
    expect(new Set(runs).size).toBe(2)
    for (const dir of runs) {
      expect(dir.startsWith(join(root, 'run-'))).toBe(true)
      expect(readdirSync(dir)).toEqual([])
      writeFileSync(join(dir, 'nsdap_best.safetensors'), dir)
    }
    expect(readFileSync(join(root, 'training.lst'), 'utf8')).toBe('existing')
    for (const dir of runs)
      expect(readFileSync(join(dir, 'nsdap_best.safetensors'), 'utf8')).toBe(dir)
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
})
