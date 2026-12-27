import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { compareCardNames } from '../Lib/nsdap-card-names'
import { getReadDatabase } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:cards:names',
  description: 'Compare completed name crops with readings at the same card position',
  options: {
    '--details': { description: 'Print one JSON line per completed crop before the totals', default: false },
  },
  async handle(options) {
    const { details, ...summary } = compareCardNames(getReadDatabase(), Boolean(options.details))
    for (const row of details ?? [])
      await printAsync(JSON.stringify(row))
    await printAsync(JSON.stringify(summary))
  },
})
