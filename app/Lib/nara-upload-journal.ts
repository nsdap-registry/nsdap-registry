import type { MultipartUpload, UploadEvent } from './nara-multipart'
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import process from 'node:process'

interface Source {
  source: string
  key: string
  bucket: string
  bytes: number
  etag: string
}

/** Keep upload IDs private. A journal belongs to one exact source and key.
 * A torn receipt or an independently changed file requires inspection. */
export function openUploadJournal(file: string, source: Source) {
  const folder = dirname(file)
  const parent = lstatSync(folder)
  if (file !== resolve(file) || realpathSync(folder) !== folder || !parent.isDirectory()
    || parent.uid !== process.getuid?.() || (parent.mode & 0o077))
    throw new Error('Use an absolute upload journal path in a private directory')

  function inspect() {
    const s = lstatSync(file, { bigint: true })
    if (!s.isFile() || s.nlink !== 1n || Number(s.uid) !== parent.uid || (s.mode & 0o077n) || s.size > 8_000_000n)
      throw new Error('Unsafe upload journal')
    return [s.dev, s.ino, s.ctimeNs, s.size].join(':')
  }

  const fingerprint = Bun.SHA256.hash(JSON.stringify(source), 'hex')
  let identity: string | undefined
  let resume: MultipartUpload['resume']
  let completed = false
  if (existsSync(file)) {
    identity = inspect()
    const lines = readFileSync(file, 'utf8').split('\n')
    if (lines.pop() !== '' || !lines.length || inspect() !== identity)
      throw new Error('Incomplete or changing upload journal')
    for (const line of lines) {
      const item = JSON.parse(line)
      const event: UploadEvent = item.event
      if (item.fingerprint !== fingerprint || completed)
        throw new Error('Upload journal source or status changed')
      if (event.status === 'started' && !resume)
        resume = { uploadId: event.uploadId, parts: [] }
      else if (!resume || resume.uploadId !== event.uploadId)
        throw new Error('Upload journal ID changed')
      else if (event.status === 'part' && event.part.number === resume.parts.length + 1)
        resume.parts.push(event.part)
      else if (event.status === 'completed')
        completed = true
      else
        throw new Error('Invalid upload journal sequence')
    }
  }

  function record(event: UploadEvent) {
    const current = lstatSync(folder)
    if (completed || realpathSync(folder) !== folder || current.ino !== parent.ino || current.dev !== parent.dev
      || current.mode !== parent.mode || current.uid !== parent.uid || (identity && inspect() !== identity))
      throw new Error('Upload journal changed')
    const flags = constants.O_WRONLY | constants.O_NOFOLLOW
    const fd = openSync(file, flags | (identity ? constants.O_APPEND : constants.O_CREAT | constants.O_EXCL), 0o600)
    try {
      const s = fstatSync(fd, { bigint: true })
      if (identity && [s.dev, s.ino, s.ctimeNs, s.size].join(':') !== identity)
        throw new Error('Upload journal replaced')
      writeFileSync(fd, JSON.stringify({ at: new Date(), fingerprint, event }) + '\n')
      fsyncSync(fd)
      identity = inspect()
      completed = event.status === 'completed'
    }
    finally {
      closeSync(fd)
    }
  }
  return { resume, completed, record }
}
