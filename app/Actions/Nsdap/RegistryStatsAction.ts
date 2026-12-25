import { isAbsolute } from 'node:path'
import process from 'node:process'
import { Action } from '@stacksjs/actions'
import { projectPath } from '@stacksjs/path'
import { response } from '@stacksjs/router'
import { Database } from 'bun:sqlite'
import { activeSearchDriver } from '../../Lib/nsdap-search'

/**
 * Public read-only summary of catalog, extraction, HTR, and index progress.
 */
export default new Action({
  name: 'RegistryStatsAction',
  description: 'Return aggregate NARA catalog, extraction, HTR, and index counts',
  method: 'GET',

  handle() {
    const configured = process.env.DB_DATABASE_PATH || 'database/stacks.sqlite'
    const dbPath = isAbsolute(configured) ? configured : projectPath(configured)
    const database = new Database(dbPath, { readonly: true, create: false })
    database.run('PRAGMA busy_timeout = 3000')

    try {
      const rolls = database.query<{
        total: number
        zentralkartei: number
        ortsgruppenkartei: number
        stored: number
        scans: number
      }, []>(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN collection = 'MFKL' THEN 1 ELSE 0 END) AS zentralkartei,
          SUM(CASE WHEN collection = 'MFOK' THEN 1 ELSE 0 END) AS ortsgruppenkartei,
          SUM(CASE WHEN harvest_status = 'stored' THEN 1 ELSE 0 END) AS stored,
          COALESCE(SUM(object_count), 0) AS scans
        FROM nara_rolls
      `).get()

      const pages = database.query<{ total: number }, []>('SELECT COUNT(*) AS total FROM nara_pages').get()
      const members = database.query<{ total: number }, []>('SELECT COUNT(*) AS total FROM nsdap_members').get()
      const htr = database.query<{
        done: number
        pending: number
        illegible: number
        bad_crop: number
      }, []>(`
        SELECT
          SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
          SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
          SUM(CASE WHEN status = 'illegible' THEN 1 ELSE 0 END) AS illegible,
          SUM(CASE WHEN status = 'bad_crop' THEN 1 ELSE 0 END) AS bad_crop
        FROM htr_samples
      `).get()
      const disputes = database.query<{ open: number }, []>(`SELECT COUNT(*) AS open FROM nsdap_disputes WHERE status = 'open'`).get()

      return response.json({
        rolls: {
          total: Number(rolls?.total ?? 0),
          zentralkartei: Number(rolls?.zentralkartei ?? 0),
          ortsgruppenkartei: Number(rolls?.ortsgruppenkartei ?? 0),
          stored: Number(rolls?.stored ?? 0),
          scans: Number(rolls?.scans ?? 0),
        },
        pages: Number(pages?.total ?? 0),
        members: Number(members?.total ?? 0),
        htr: {
          done: Number(htr?.done ?? 0),
          pending: Number(htr?.pending ?? 0),
          illegible: Number(htr?.illegible ?? 0),
          bad_crop: Number(htr?.bad_crop ?? 0),
        },
        open_disputes: Number(disputes?.open ?? 0),
        search_driver: activeSearchDriver(),
      }, {
        headers: {
          'Cache-Control': 'public, max-age=60',
        },
      })
    }
    finally {
      database.close()
    }
  },
})
