import type { StorageAdapter } from '@stacksjs/storage'
import { createS3Storage } from '@stacksjs/storage'
import { filesystems } from '@stacksjs/config'

/**
 * The object store the harvested roll PDFs live in.
 *
 * Built explicitly rather than through the default `Storage` facade because
 * the harvest is the one part of this app that must not silently fall back to
 * local disk: writing 1.5 TB to `storage/app` because a bucket was
 * misconfigured would fill the machine long before anyone noticed the files
 * were in the wrong place.
 */
export function naraStorage(): StorageAdapter {
  const s3 = filesystems.s3

  if (!s3?.bucket)
    throw new Error('No bucket configured. Set AWS_S3_BUCKET in .env.production.')

  if (!s3.credentials?.accessKeyId || !s3.credentials?.secretAccessKey)
    throw new Error('No S3 credentials configured. Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.')

  return createS3Storage(null, {
    bucket: s3.bucket,
    region: s3.region,
    prefix: s3.prefix,
    endpoint: s3.endpoint,
    usePathStyleEndpoint: s3.usePathStyleEndpoint,
    credentials: {
      accessKeyId: s3.credentials.accessKeyId,
      secretAccessKey: s3.credentials.secretAccessKey,
    },
  })
}

/**
 * Object key for a roll's PDF.
 *
 * Mirrors NARA's own path layout so the mapping between what they publish and
 * what we hold stays obvious, and so a future re-harvest diffs cleanly against
 * a listing instead of needing a translation table.
 */
export function rollStorageKey(collection: string, rollLabel: string): string {
  return `nara/rg-242/12044361/A3340-${collection}/A3340-${collection}-${rollLabel}.pdf`
}

/**
 * Tee a byte stream so it can be uploaded and hashed in one pass.
 *
 * The alternative is to upload, then download again to checksum, which at
 * ~300 MB a roll and 5,441 rolls means moving the whole corpus twice. Hashing
 * the bytes on their way past costs nothing and produces a digest of exactly
 * what was sent.
 */
export function hashingTee(
  source: ReadableStream<Uint8Array>,
): { stream: ReadableStream<Uint8Array>, digest: () => string, bytes: () => number } {
  const hasher = new Bun.CryptoHasher('sha256')
  let total = 0

  const stream = source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        hasher.update(chunk)
        total += chunk.byteLength
        controller.enqueue(chunk)
      },
    }),
  )

  return {
    stream,
    digest: () => hasher.digest('hex'),
    bytes: () => total,
  }
}
