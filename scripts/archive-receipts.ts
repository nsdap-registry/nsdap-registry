import { Database } from 'bun:sqlite'
import process from 'node:process'
import { auditReceipts } from '../app/Lib/nara-offload-receipts'

async function readLog() {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of Bun.stdin.stream()) {
    size += chunk.length
    if (size > 256 * 1024)
      throw new Error('Expected one bounded worker log')
    chunks.push(chunk)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}

const database = process.argv[2]
const interrupted = process.argv.length === 4 && process.argv[3] === '--interrupted'
if (!database || (!interrupted && process.argv.length !== 3))
  throw new Error('Provide the SQLite path and pipe one worker log to stdin')

const log = await readLog()
const db = new Database(database, { readonly: true, create: false })
try {
  db.run('PRAGMA busy_timeout=2000')
  console.log(JSON.stringify(auditReceipts(db, log, interrupted ? 'interrupted' : 'complete')))
}
finally {
  db.close()
}
