import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

function identity(file: string) {
  const stat = lstatSync(file, { bigint: true })
  if (!stat.isFile() || stat.uid !== BigInt(process.getuid!()) || stat.nlink !== 1n || (stat.mode & 0o022n) !== 0n)
    throw new Error('Unsafe snapshot identity')
  return { id: [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(':'), bytes: Number(stat.size) }
}

function digest(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (!fstatSync(fd).isFile())
      throw new Error('Not a regular snapshot')
    const hash = new Bun.CryptoHasher('sha256')
    const buffer = new Uint8Array(1024 * 1024)
    let length
    while ((length = readSync(fd, buffer, 0, buffer.length, null)) > 0)
      hash.update(buffer.subarray(0, length))
    return hash.digest('hex')
  }
  finally {
    closeSync(fd)
  }
}

const namePattern = /^pre-archive-\d{8}-\d{6}\.sqlite$/
const suffixes = ['-wal', '-shm', ''] as const

function checkDirectory(dir: string) {
  const stat = lstatSync(dir)
  if (realpathSync(dir) !== dir || !stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o022) !== 0)
    throw new Error('Unsafe backup directory')
  return `${stat.dev}:${stat.ino}`
}

/** Record at creation, after verification and closing all SQLite connections. */
export function describeSnapshot(dir: string, name: string) {
  if (!namePattern.test(name))
    throw new Error('Unexpected backup name')
  const directory = checkDirectory(dir)
  const files = suffixes.flatMap((suffix) => {
    const file = join(dir, name + suffix)
    if (suffix && !existsSync(file))
      return []
    const { id, bytes } = identity(file)
    if (suffix === '-wal' && bytes !== 0)
      throw new Error('Snapshot has uncheckpointed data')
    return [{ suffix, id, bytes }]
  })
  return { name, directory, files, sha256: digest(join(dir, name)) }
}

interface Policy {
  dir: string
  newest: string
  retain: number
  apply?: boolean
  /** Called under the shared lock. Check readers, claims and dependencies. */
  idle: (files: string[]) => boolean
  log: (line: string) => void
}

/** Only pass a completed, owned manifest. The caller holds the directory lock
 * and verifies the newest backup first. Delete sidecars before the database so
 * a restart with the same manifest can finish an interrupted retirement. */
export function retireSnapshot(snapshot: ReturnType<typeof describeSnapshot>, policy: Policy): number {
  const { name, directory, files, sha256 } = snapshot
  const { dir, newest, retain, apply, idle, log } = policy
  if (!namePattern.test(name) || !namePattern.test(newest) || !Number.isSafeInteger(retain) || retain < 1 || name === newest)
    return 0

  function eligible() {
    if (checkDirectory(dir) !== directory)
      return false
    const backups = readdirSync(dir).filter(file => /^pre-[\w-]+\.sqlite$/.test(file))
      .map((file) => {
        identity(join(dir, file))
        return { file, time: lstatSync(join(dir, file)).mtimeMs }
      })
      .sort((a, b) => b.time - a.time)
    const index = backups.findIndex(row => row.file === name)
    const cutoff = backups[retain - 1]?.time
    if (backups[0]?.file !== newest || index < retain || !cutoff || backups[index]!.time >= cutoff)
      return false
    const current = describeSnapshot(dir, name)
    return current.sha256 === sha256 && current.files.every(item => files.some(f => f.suffix === item.suffix && f.id === item.id))
  }

  const paths = suffixes.map(suffix => join(dir, name + suffix))
  let bytes = 0
  for (const suffix of suffixes) {
    const file = join(dir, name + suffix)
    if (!existsSync(file))
      continue
    const recorded = files.find(f => f.suffix === suffix)
    if (!recorded || !eligible() || !idle(paths))
      return bytes
    log(JSON.stringify({ at: new Date(), action: apply ? 'retiring' : 'dry-run', name, ...recorded }))
    if (!apply)
      continue
    if (!idle(paths) || !eligible() || identity(file).id !== recorded.id)
      return bytes
    unlinkSync(file)
    bytes += recorded.bytes
    log(JSON.stringify({ at: new Date(), action: 'removed', name, ...recorded }))
  }
  return bytes
}
