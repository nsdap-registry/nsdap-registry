import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mainReleaseRetention } from '../scripts/main-release-retention'

test('the next deploy keeps the oldest busy release until the worker moves', () => {
  const root = mkdtempSync(join(tmpdir(), 'nsdap-retention-'))
  try {
    const releases = join(root, 'releases')
    const proc = join(root, 'proc')
    mkdirSync(proc)
    expect(mainReleaseRetention(releases, proc)).toBe(8)
    for (let i = 1; i <= 10; i++) {
      const dir = join(releases, String(i))
      mkdirSync(dir, { recursive: true })
      utimesSync(dir, i, i)
    }
    for (const pid of ['1', '2', '3', '4'])
      mkdirSync(join(proc, pid))
    symlinkSync(join(releases, '10'), join(proc, '1/cwd'))
    symlinkSync(join(root, 'other/releases/1'), join(proc, '2/cwd'))
    // PID 3 exited during inspection. Release 1 has no processes.
    expect(mainReleaseRetention(releases, proc)).toBe(8)
    symlinkSync(join(releases, '2/app'), join(proc, '4/cwd'))
    expect(mainReleaseRetention(releases, proc)).toBe(10)
    utimesSync(join(releases, '1'), 2, 2)
    expect(mainReleaseRetention(releases, proc)).toBe(11)
    rmSync(join(proc, '4/cwd'))
    expect(mainReleaseRetention(releases, proc)).toBe(8)
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
})
