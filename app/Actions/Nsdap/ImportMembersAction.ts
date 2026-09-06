import { Action } from '@stacksjs/actions'
import { response } from '@stacksjs/router'
import type { RequestInstance } from '@stacksjs/types'
import { normalizeNsdapRecord, type RawNsdapRecord } from '../../Lib/nsdap-normalize'
import NsdapMember from '../../Models/NsdapMember'

export default new Action({
  name: 'ImportMembersAction',
  description: 'Bulk-import and normalize raw NARA NSDAP membership records',
  method: 'POST',

  async handle(request: RequestInstance) {
    const body = await request.json() as { records?: RawNsdapRecord[] }
    const records = Array.isArray(body?.records) ? body.records : []

    if (records.length === 0) {
      return response.json({ error: 'Provide { records: [...] } with at least one entry.' }, 422)
    }

    const results: Array<{ membership_number: number, status: 'created' | 'updated' | 'error', message?: string }> = []

    for (const raw of records) {
      try {
        const normalized = normalizeNsdapRecord(raw)
        const existing = await NsdapMember.query()
          .where('membership_number', normalized.membership_number)
          .first()

        if (existing) {
          await NsdapMember.query()
            .where('membership_number', normalized.membership_number)
            .update(normalized)
          results.push({ membership_number: normalized.membership_number, status: 'updated' })
        }
        else {
          await NsdapMember.create(normalized)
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

    const summary = {
      total: results.length,
      created: results.filter(r => r.status === 'created').length,
      updated: results.filter(r => r.status === 'updated').length,
      errors: results.filter(r => r.status === 'error').length,
    }

    return response.json({ summary, results })
  },
})
