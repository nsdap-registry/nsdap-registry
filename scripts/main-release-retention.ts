import { existsSync, readdirSync, readlinkSync, statSync } from 'node:fs'
import { join } from 'node:path'

// A worker can run several commands from the same directory for an entire
// film roll. ts-cloud prunes by directory mtime after activating a new build.
export function mainReleaseRetention(releases: string, proc: string): number {
  const minimum = 8
  if (!existsSync(releases))
    return minimum

  const busy = new Set<string>()
  for (const pid of readdirSync(proc)) {
    if (!/^\d+$/.test(pid))
      continue
    try {
      const cwd = readlinkSync(join(proc, pid, 'cwd'))
      if (cwd.startsWith(`${releases}/`))
        busy.add(cwd.slice(releases.length + 1).split('/')[0]!)
    }
    catch (error) {
      // A process may exit between readdir and readlink.
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ESRCH')
        throw error
    }
  }

  const dirs = readdirSync(releases).flatMap((name) => {
    const stat = statSync(join(releases, name), { bigint: true })
    return stat.isDirectory() ? [{ name, time: stat.mtimeNs }] : []
  })
  let oldest: bigint | undefined
  for (const { name, time } of dirs) {
    if (busy.has(name) && (oldest === undefined || time < oldest))
      oldest = time
  }
  // Include ties and leave a slot for the incoming release.
  return Math.max(minimum, dirs.filter(d => oldest !== undefined && d.time >= oldest).length + 1)
}

if (import.meta.main)
  console.log(mainReleaseRetention('/var/www/nsdap-registry-main/releases', '/proc'))
