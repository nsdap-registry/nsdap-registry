import { filesystems } from '@stacksjs/config'
import { acceptsPdfSize, type PartRequest } from './nara-multipart'
import { openUploadJournal } from './nara-upload-journal'

export interface LargePdfOptions {
  sourceBytes?: number
  sourceEtag?: string
  uploadJournal?: string
}

export async function prepareLargePdf(source: string, storageKey: string, catalog: number, options: LargePdfOptions) {
  const bytes = Number(options.sourceBytes)
  const { sourceEtag, uploadJournal } = options
  if (!acceptsPdfSize(catalog, bytes, bytes) || !sourceEtag || !/^[a-z0-9._-]+$/i.test(sourceEtag) || !uploadJournal)
    throw new Error('A capped catalog size requires an exact byte count, a strong ETag without quotes and a private journal path')

  const s3 = filesystems.s3
  if (!s3?.bucket || !s3.region || !s3.credentials?.accessKeyId || !s3.credentials.secretAccessKey)
    throw new Error('Missing archive storage configuration')
  const { bucket, region } = s3
  const endpoint = s3.endpoint?.replace(/^https:\/\//, '').replace(/\/$/, '')
  if (s3.endpoint && (!endpoint || !/^[a-z0-9.-]+(:\d+)?$/i.test(endpoint)))
    throw new Error('Expected an HTTPS object storage endpoint')
  const key = s3.prefix ? `${s3.prefix.replace(/\/+$/, '')}/${storageKey}` : storageKey
  const etag = `"${sourceEtag}"`
  const journal = openUploadJournal(uploadJournal, { source, bucket, key, bytes, etag })
  const { AWSClient } = await import('@stacksjs/cloud')
  const client = new AWSClient(s3.credentials, {
    endpoint, forcePathStyle: s3.usePathStyleEndpoint, cacheEnabled: false, maxRetries: 0,
  })
  async function send(request: PartRequest): Promise<Response> {
    try {
      return await client.request({
        ...request, region, service: 's3', bucket, path: `/${key}`,
        streamResponse: true, retries: 0, timeoutMs: 120_000,
      })
    }
    catch {
      throw new Error(`Multipart ${request.method} request failed. Check the upload journal before retrying.`)
    }
  }
  return { ...journal, key, bucket, bytes, etag, send }
}
