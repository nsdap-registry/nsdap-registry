import type { StorageAdapter } from '@stacksjs/storage'
import { mkdir, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { filesystems } from '@stacksjs/config'
import { createS3Storage, ensureBucket } from '@stacksjs/storage'

/**
 * The object store the harvested roll PDFs live in.
 *
 * Built explicitly rather than through the default `Storage` facade because
 * the harvest is the one part of this app that must not silently fall back to
 * local disk: writing 1.5 TB to `storage/app` because a bucket was
 * misconfigured would fill the machine long before anyone noticed the files
 * were in the wrong place.
 *
 * That choice also happens to be load-bearing. `@stacksjs/storage`'s s3 driver
 * discards `endpoint` and `credentials` when it builds its adapter from config,
 * which pins it to AWS no matter how it is configured. The fix is in the
 * framework repo but not in the published 0.70.324 this app installs, so
 * routing through the facade today would reach AWS instead of Hetzner and fail
 * on a bucket that does not exist. `createS3Storage` is the adapter itself and
 * has always honoured both, so calling it directly is correct now and stays
 * correct after the fix ships.
 *
 * Do not "simplify" this to `Storage.disk(...)` without first checking that the
 * installed driver passes `endpoint` through.
 */
/**
 * Create the bucket if it is not there yet.
 *
 * The harvest is the first thing that ever writes to this bucket, so requiring
 * someone to have created it by hand first is a step that will be forgotten
 * exactly once, halfway through a 1.53 TB run. `ensureBucket` is idempotent, so
 * this is safe on every run.
 */
export async function ensureNaraBucket(): Promise<void> {
  const s3 = filesystems.s3

  if (!s3?.bucket)
    return

  const result = await ensureBucket(s3.bucket, {
    region: s3.region,
    endpoint: s3.endpoint?.replace(/^https?:\/\//, ''),
    credentials: s3.credentials?.accessKeyId && s3.credentials?.secretAccessKey
      ? { accessKeyId: s3.credentials.accessKeyId, secretAccessKey: s3.credentials.secretAccessKey }
      : undefined,
  })

  if (result.status === 'created')
    console.warn(`[nsdap] created bucket ${result.bucket} on ${result.provider} (${result.region})`)
}

export function naraStorage(): StorageAdapter {
  const s3 = filesystems.s3

  if (!s3?.bucket)
    throw new Error('No bucket configured. Set AWS_S3_BUCKET in .env.production.')

  // Hetzner Object Storage credentials are minted in the Hetzner Console: the
  // Cloud API token (HCLOUD_TOKEN) cannot create them, and has no object
  // storage routes at all, so there is nothing to fall back to here.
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
export function rollStorageKey(collection: string, pdfUrl: string): string {
  // Titles can repeat across distinct file units. The filename in the
  // published URL distinguishes copies, even when the title label does not.
  const match = /^https:\/\/catalog\.archives\.gov\/medialz\/dc-metro\/rg-242\/12044361\/A3340-(MFKL|MFOK)\/(A3340-[A-Za-z0-9%-]+)\/(A3340-[A-Za-z0-9%-]+)\.pdf$/.exec(pdfUrl)
  const directory = match?.[2]
  const filename = match?.[3]
  if (!directory || !filename || match?.[1] !== collection
    || directory.toLowerCase() !== filename.toLowerCase()
    || !filename.startsWith(`A3340-${collection}-`))
    throw new Error('Unexpected NARA PDF location')

  const decoded = decodeURIComponent(filename)
  if (!/^A3340-(MFKL|MFOK)-[A-Za-z0-9`-]+$/.test(decoded))
    throw new Error('Unexpected NARA PDF filename')

  return `nara/rg-242/12044361/A3340-${collection}/${decoded}.pdf`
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

/**
 * Download a stored roll to a local path, streaming.
 *
 * The adapter's `read()` buffers the whole object in memory and returns it in
 * one piece. At ~400 MB a roll that is both wasteful and, in practice, fatal:
 * the single request took eleven minutes and then died with "The operation
 * timed out" before a byte reached disk.
 *
 * A presigned GET streamed straight into the file avoids both problems. Bun
 * writes a `Response` by piping its body, so memory stays flat regardless of
 * roll size, and there is no text decode anywhere on the path — which is the
 * bug that silently inflated a 400 MB PDF to 722 MB before this.
 */
export async function downloadRoll(storageKey: string, localPath: string, expectedBytes: number): Promise<number> {
  // Timed per step. A download that stalls somewhere in this function is
  // otherwise indistinguishable from a slow one: the first attempt produced no
  // output, no file and no error for twenty minutes, and there was no way to
  // tell whether the signing, the request or the write was the thing hanging.
  const t0 = Date.now()
  const since = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`

  const storage = naraStorage()
  console.warn(`[download] adapter ready ${since()}`)

  // Signed rather than public: the bucket is private, and it stays private.
  const url = await storage.temporaryUrl(storageKey, { expiresIn: 3600 })
  console.warn(`[download] signed url ${since()}`)

  // Downloaded with curl.
  //
  // Bun's fetch cannot pull a body this size from this endpoint: it returns
  // headers (200 in ~1.4s) and then never yields a chunk, hanging indefinitely
  // with nothing written and no error, intermittently enough that one run
  // answered and the next did not. `Bun.write(path, response)`, an explicit
  // reader loop, and `getObjectBytes`'s arrayBuffer all stall the same way.
  //
  // None of it is server-side: headObject reports the object complete at its
  // exact uploaded length, and curl streams the same presigned URL at ~2 MB/s.
  // So the transfer is handed to the tool that demonstrably works. curl is a
  // system dependency this project already relies on, and `-f` makes an HTTP
  // error an exit code rather than an error page written to disk as a PDF.
  // The expected length comes from nara_assets, recorded at harvest time.
  // Asking the endpoint again would put another Bun HTTP call on this path,
  // and every one of them so far has hung: the HEAD stalls under the CLI's
  // preloaded environment exactly as the GET did. curl is now the only thing
  // here that touches the network.
  const total = expectedBytes

  if (!total)
    throw new Error(`no recorded size for ${storageKey}`)

  await mkdir(dirname(localPath), { recursive: true })

  const partPath = `${localPath}.part`
  const curl = Bun.which('curl') ?? '/usr/bin/curl'
  const proc = Bun.spawn(
    [curl, '-fsSL', '--retry', '3', '--retry-delay', '2', '--max-time', '1800', '-o', partPath, url],
    { stdout: 'pipe', stderr: 'pipe' },
  )

  try {
    const stderr = await new Response(proc.stderr).text()
    const code = await proc.exited

    if (code !== 0)
      throw new Error(`curl exited ${code}${stderr ? `: ${stderr.trim().slice(0, 200)}` : ''}`)

    const written = Bun.file(partPath).size

    // curl reports success on a truncated transfer if the connection closed
    // cleanly, so the length is checked before promoting the file.
    if (written !== total)
      throw new Error(`downloaded ${written} bytes, expected ${total}`)

    await rename(partPath, localPath)
    console.warn(`[download] wrote ${written} bytes ${since()}`)

    return written
  }
  catch (error) {
    await rm(partPath, { force: true }).catch(() => {})
    throw error
  }
}
