import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, utimesSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeSnapshot, retireSnapshot } from '../scripts/archive-retention'

let dir: string
const old = 'pre-archive-20261229-120000.sqlite'
const latest = 'pre-archive-20261229-130000.sqlite'
const files = [old, old + '-wal', old + '-shm', latest, 'protected']
const idle = () => true
const audit: string[] = []

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'archive-retention-'))
  for (const file of files)
    writeFileSync(join(dir, file), file.endsWith('-wal') ? '' : file, { mode: 0o600 })
  utimesSync(join(dir, old), 1000, 1000)
  audit.length = 0
})

afterEach(() => {
  for (const name of [...files, 'renamed']) {
    try {
      unlinkSync(join(dir, name))
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw error
    }
  }
  rmdirSync(dir)
})

test('dry run and retention protect the newest snapshot and never remove extra files', () => {
  const snapshot = describeSnapshot(dir, old)
  const policy = { dir, newest: latest, retain: 1, idle, log: (line: string) => audit.push(line) }
  expect(retireSnapshot(snapshot, policy)).toBe(0)
  expect(retireSnapshot(snapshot, { ...policy, apply: true, retain: 2 })).toBe(0)
  expect(retireSnapshot(describeSnapshot(dir, latest), { ...policy, apply: true })).toBe(0)
  expect(files.every(name => existsSync(join(dir, name)))).toBe(true)
  expect(retireSnapshot(snapshot, { ...policy, apply: true })).toBeGreaterThan(0)
  expect(files.filter(name => existsSync(join(dir, name)))).toEqual([latest, 'protected'])
  expect(audit.length).toBeGreaterThan(0)
})

test('a restart after sidecar cleanup can finish without touching live files', () => {
  const snapshot = describeSnapshot(dir, old)
  const policy = { dir, newest: latest, retain: 1, apply: true, idle, log: () => {} }
  expect(() => retireSnapshot(snapshot, { ...policy, log(line) {
    if (JSON.parse(line).action === 'removed')
      throw new Error('interrupted')
  } })).toThrow('interrupted')
  expect(existsSync(join(dir, old))).toBe(true)
  expect(retireSnapshot(snapshot, { ...policy, idle: () => false })).toBe(0)
  expect(retireSnapshot(snapshot, policy)).toBeGreaterThan(0)
  expect(retireSnapshot(snapshot, policy)).toBe(0)
})

test('replacement and symlink races abort cleanup', () => {
  const snapshot = describeSnapshot(dir, old)
  const policy = { dir, newest: latest, retain: 1, apply: true, idle, log: () => {} }
  const file = join(dir, old)
  expect(() => retireSnapshot(snapshot, { ...policy, log() {
    renameSync(file, join(dir, 'renamed'))
    symlinkSync(join(dir, 'protected'), file)
  } })).toThrow()
  expect(existsSync(join(dir, 'protected'))).toBe(true)
  expect(existsSync(file + '-wal')).toBe(true)
})
