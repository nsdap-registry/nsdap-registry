import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { compareCardNames } from '../Lib/nsdap-card-names'
import { getReadDatabase } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:cards:names',
  description: 'Compare completed name crops with readings at the same card position',
  options: {
    '--differences': { description: 'Print only disagreements with PDF citations and differing text before the totals', default: false },
    '--details': { description: 'Print one JSON line per completed crop before the totals', default: false },
  },
  async handle(options) {
    if (options.details && options.differences)
      throw new Error('Choose either --details or --differences')
    const { details, ...summary } = compareCardNames(getReadDatabase(), options.differences ? 'differences' : Boolean(options.details))
    for (const row of details ?? [])
      await printAsync(JSON.stringify(row))
    await printAsync(JSON.stringify(summary))
  },
})
