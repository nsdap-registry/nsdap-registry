import type { RawNsdapRecord } from '../../Lib/nsdap-normalize'
import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import { normalizeNsdapRecord } from '../../Lib/nsdap-normalize'
import { upsertMembersInSearchHQ } from '../../Lib/nsdap-search'

const MAX_IMPORT_BATCH = 500

export default new Action({
  name: 'ImportMembersAction',
  description: 'Bulk-import and normalize raw NARA NSDAP membership records',
  method: 'POST',

  async handle(request) {
    let body: { records?: RawNsdapRecord[] } | null = null
    try {
      body = await request.json() as { records?: RawNsdapRecord[] }
    }
    catch {
      return response.json({ error: 'Request body must be valid JSON.' }, 400)
    }

    const records = Array.isArray(body?.records) ? body.records : []

    if (records.length === 0)
      return response.json({ error: 'Provide { records: [...] } with at least one entry.' }, 422)

    if (records.length > MAX_IMPORT_BATCH)
      return response.json({ error: `Import batch exceeds limit of ${MAX_IMPORT_BATCH} records per request.` }, 422)

    const results: Array<{ membership_number: number, status: 'created' | 'updated' | 'error', message?: string }> = []
    const syncedRows: Array<Record<string, unknown>> = []

    for (const raw of records) {
      try {
        const normalized = normalizeNsdapRecord(raw)
        const existing = await NsdapMember.where('membership_number', normalized.membership_number).first()

        if (existing) {
          await existing.update(normalized)
          const plain = typeof (existing as any).toJSON === 'function' ? (existing as any).toJSON() : { ...existing }
          syncedRows.push({ ...plain, ...normalized })
          results.push({ membership_number: normalized.membership_number, status: 'updated' })
        }
        else {
          const created = await NsdapMember.create(normalized)
          const plain = typeof (created as any).toJSON === 'function' ? (created as any).toJSON() : { ...created }
          syncedRows.push(plain)
          results.push({ membership_number: normalized.membership_number, status: 'created' })
        }
      }
      catch (err) {
        results.push({
          membership_number: Number(raw.membership_number) || 0,
          status: 'error',
          message: (err as Error).message,
        })
      }
    }

    await upsertMembersInSearchHQ(syncedRows)

    const summary = {
      total: results.length,
      created: results.filter(r => r.status === 'created').length,
      updated: results.filter(r => r.status === 'updated').length,
      errors: results.filter(r => r.status === 'error').length,
    }

    return response.json({ summary, results })
  },
})
