import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { filesystems } from '@stacksjs/config'
import { ensureNaraBucket, naraStorage, rollStorageKey } from '../Lib/nara-storage'

/**
 * Verify object storage, and create the bucket if it is missing.
 *
 * Hetzner Object Storage cannot be provisioned from the Cloud API — every
 * `object_storage*` route there answers `404 api route not found`, with a token
 * that authenticates fine against `/servers`. Buckets are made in the Console,
 * or over the S3 API with S3 credentials, which are a different credential type
 * from HCLOUD_TOKEN and are not stored anywhere on disk or on the servers.
 *
 * So the one manual step is minting a key pair in the Console. Everything after
 * that is this command: it creates the bucket, proves the credentials actually
 * work with a round-trip, and reports exactly which setting is wrong when they
 * do not — rather than letting a 1.53 TB harvest be the thing that discovers a
 * typo in an endpoint.
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:storage:setup', 'Create and verify the NARA object storage bucket')
    .option('--skip-write', 'Check configuration and bucket only, without a write test', { default: false })
    .example('buddy nsdap:storage:setup')
    .action(async (options: { skipWrite: boolean }) => {
      const s3 = filesystems.s3
      const missing: string[] = []

      if (!s3?.bucket)
        missing.push('AWS_S3_BUCKET')
      if (!s3?.credentials?.accessKeyId)
        missing.push('AWS_ACCESS_KEY_ID')
      if (!s3?.credentials?.secretAccessKey)
        missing.push('AWS_SECRET_ACCESS_KEY')

      if (missing.length > 0) {
        log.error(`Not configured: ${missing.join(', ')}`)
        log.info('')
        log.info('Hetzner Console → Object Storage → Create Bucket, then Security →')
        log.info('S3 credentials → Generate. Put them in .env.production:')
        log.info('')
        log.info('  AWS_S3_BUCKET=nsdap-archive')
        log.info('  AWS_ENDPOINT=https://fsn1.your-objectstorage.com')
        log.info('  AWS_REGION=fsn1')
        log.info('  AWS_ACCESS_KEY_ID=…')
        log.info('  AWS_SECRET_ACCESS_KEY=…')
        log.info('')
        log.info('The region must match the location in the endpoint: Hetzner signs against it.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.info(`  bucket     ${s3!.bucket}`)
      log.info(`  endpoint   ${s3!.endpoint ?? 'AWS (no custom endpoint)'}`)
      log.info(`  region     ${s3!.region}`)
      log.info(`  path-style ${s3!.usePathStyleEndpoint ? 'yes' : 'no'}`)

      // A Hetzner endpoint with virtual-hosted-style addressing puts the bucket
      // in the hostname, and their wildcard certificate covers a single label,
      // so a bucket name containing a dot fails TLS. Worth catching here rather
      // than as a handshake error mid-harvest.
      if (s3!.endpoint?.includes('your-objectstorage') && !s3!.usePathStyleEndpoint)
        log.warn('  Hetzner endpoint without path-style addressing — set AWS_USE_PATH_STYLE_ENDPOINT=true')

      if (s3!.endpoint && s3!.region && !s3!.endpoint.includes(String(s3!.region)))
        log.warn(`  region "${s3!.region}" does not appear in the endpoint — Hetzner signs against the location`)

      log.info('')

      try {
        await ensureNaraBucket()
      }
      catch (error) {
        log.error(`Could not create or reach the bucket: ${error instanceof Error ? error.message : String(error)}`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      if (options.skipWrite) {
        log.success('Configuration looks right. Re-run without --skip-write to prove it.')
        await log.flush()
        process.exit(ExitCode.Success)
      }

      // Round-trip a small object. Credentials that list but cannot write are a
      // real failure mode with scoped S3 keys, and the harvest is write-only.
      const probeKey = `${rollStorageKey('SETUP', 'PROBE')}.txt`
      const payload = `nsdap:storage:setup ${new Date().toISOString()}\n`

      try {
        const storage = naraStorage()
        await storage.write(probeKey, payload)
        const read = await storage.readToString(probeKey)
        await storage.deleteFile(probeKey)

        if (read.trim() !== payload.trim())
          throw new Error('the object read back did not match what was written')
      }
      catch (error) {
        log.error(`Write test failed: ${error instanceof Error ? error.message : String(error)}`)
        log.info('The credentials reached the endpoint but could not complete a write.')
        log.info('Check the key pair has write permission on this bucket.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      log.success('Bucket ready and writable. Next: `buddy nsdap:harvest --limit 1`.')
      await log.flush()
      process.exit(ExitCode.Success)
    })
}
