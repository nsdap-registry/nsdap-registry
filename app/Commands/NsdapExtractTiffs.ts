import type { CLI } from '@stacksjs/types'
import { Database } from 'bun:sqlite'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { harvestStore } from '../Lib/nara-storage'
import { readTiff } from '../Lib/nara-tiff'
import { claimScan, failScan, finishScan, planScan, renewScan } from '../Lib/nara-tiff-extract'
import { availableLanguages, ocrLanguages, recognizePageWordsBytes } from '../Lib/nsdap-ocr'
import { resolveDatabasePath } from '../Lib/nsdap-search'

interface Options {
  objectId?: string
  expect?: string
  dryRun: boolean
  retry: boolean
  apply: boolean
}

async function extract(db: Database, options: Options) {
  const plan = planScan(db, String(options.objectId ?? ''), options.retry)
  const { scan, token } = plan
  log.info(`TIFF object ${scan.object_id} page ${scan.page_number} SHA-256 ${scan.sha256} preview ${token}`)
  if (!options.apply)
    return
  const store = harvestStore()
  if (scan.bucket !== store.bucket)
    throw new Error('Unexpected TIFF bucket')
  const available = await availableLanguages()
  if (!available.includes('deu'))
    throw new Error('Missing German OCR model')
  const languages = ocrLanguages(available)
  const engine = (await Bun.file(new URL('../package.json', import.meta.resolve('zig-ocr'))).json()).version
  if (typeof engine !== 'string' || !engine)
    throw new Error('Missing zig-ocr version')
  const lease = claimScan(db, plan, options.expect ?? '')
  let stage = 'read original'
  try {
    const file = await readTiff(store.sign(scan.storage_key, 'GET'), AbortSignal.timeout(120_000))
    stage = 'verify original'
    if (!file || file.data.byteLength !== scan.bytes || file.sha256 !== scan.sha256)
      throw new Error('Original mismatch')
    renewScan(db, lease)
    stage = 'recognize scan'
    const reading = await recognizePageWordsBytes(file.data, languages, 'auto', { threads: 1, autoDeskew: false })
    if (reading.error)
      throw new Error('OCR failed')
    stage = 'save page'
    const id = finishScan(db, lease, {
      driver: 'zig-ocr', text: reading.text, confidence: reading.confidence, script: languages,
    }, engine)
    log.info(`TIFF object ${scan.object_id} saved for review as page ID ${id}`)
  }
  catch {
    // A fetch error can contain the private signed URL.
    const reason = `Could not ${stage} for TIFF object ${scan.object_id}`
    failScan(db, lease, reason)
    throw new Error(reason)
  }
}

export default function (cli: CLI) {
  cli.command('nsdap:extract:tiffs', 'Preview or read one verified TIFF into the private review queue')
    .option('--object-id <id>', 'Catalog object ID for an individual scan')
    .option('--expect <token>', 'Expected preview token for this scan')
    .option('--retry', 'Allow an explicitly failed scan', { default: false })
    .option('--dry-run', 'Preview without writing or downloading', { default: false })
    .option('--apply', 'Reserve and read the previewed scan', { default: false })
    .action(async (options: Options) => {
      if (options.dryRun && options.apply)
        throw new Error('Choose preview or apply')
      const db = new Database(resolveDatabasePath(), { readonly: !options.apply, create: false })
      let failed = false
      try {
        db.run('PRAGMA busy_timeout=5000')
        db.run('PRAGMA foreign_keys=ON')
        await extract(db, options)
      }
      catch (error) {
        failed = true
        log.error(error instanceof Error ? error.message : 'TIFF extraction failed')
      }
      finally {
        db.close()
      }
      await log.flush()
      process.exit(failed ? ExitCode.FatalError : ExitCode.Success)
    })
}
