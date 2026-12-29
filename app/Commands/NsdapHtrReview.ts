import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { Database } from 'bun:sqlite'
import { cropDir } from '../Lib/nsdap-htr'
import { applyNameReviews, nameReviewSources } from '../Lib/nsdap-htr-review'
import { getReadDatabase, resolveDatabasePath } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:htr:review',
  description: 'List pending name crops without predictions or validate an AI visual review',
  options: {
    '--asset <id>': 'Restrict listing and review files to one roll asset',
    '--unlocated': { description: 'Restrict listings and review files to strips without a card position', default: false },
    '--field <field>': { description: 'name | geborene | verehelichte', default: 'name' },
    '--after <id>': { description: 'Continue after this sample ID', type: [Number], default: 0 },
    '--limit <n>': { description: 'Maximum crops to list', type: [Number], default: 50 },
    '--file <path>': 'Validate a JSON array of reviewed crops',
    '--recheck': { description: 'Revisit completed AI readings with revision checks', default: false },
    '--complete-names': { description: 'Complete a contributor surname from a full line confirmed by the same card', default: false },
    '--locate': { description: 'Locate completed legacy strips without changing the label or reader', default: false },
    '--locate-pending': { description: 'Locate legacy strips while leaving the text pending', default: false },
    '--apply': { description: 'Commit the validated file in one transaction', default: false },
  },
  async handle(options) {
    if ([options.locate, options.locatePending, options.recheck, options.completeNames].filter(Boolean).length > 1)
      throw new Error('Choose only one of --locate, --locate-pending, --recheck or --complete-names')
    const asset = options.asset === undefined ? undefined : Number(options.asset)
    const mode = options.completeNames ? 'complete'
      : options.locatePending ? 'locate-pending' : options.locate ? 'locate' : options.recheck ? 'recheck' : 'pending'
    if (!options.file) {
      if (options.apply)
        throw new Error('Provide --file to apply reviews')
      const rows = nameReviewSources(getReadDatabase(), cropDir(), Number(options.after), Number(options.limit), mode, options.field, asset, options.unlocated)
      await printAsync(JSON.stringify(rows, null, 2))
      return
    }
    const input = await Bun.file(options.file).json()
    const db = new Database(resolveDatabasePath(), { readwrite: true, create: false })
    try {
      db.run('PRAGMA busy_timeout = 5000')
      const counts = applyNameReviews(db, cropDir(), input, !options.apply, mode, options.field, asset, options.unlocated)
      await printAsync(JSON.stringify({ applied: Boolean(options.apply), ...counts }))
    }
    finally {
      db.close()
    }
  },
})
