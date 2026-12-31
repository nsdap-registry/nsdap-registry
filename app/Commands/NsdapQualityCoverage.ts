import { defineCommand } from '@stacksjs/cli'
import { print } from '@stacksjs/cli/output'
import { auditCoverage } from '../Lib/nsdap-quality-coverage'
import { getReadDatabase } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:quality:coverage',
  description: 'Reconcile source ordinals, registered pages, card readings and index rows without writing',
  options: {
    '--na-id <id>': { description: 'NARA file unit ID', type: [Number] },
    '--after <page>': { description: 'Resume after this original scan ordinal', type: [Number], default: 0 },
    '--limit <n>': { description: 'Scan ordinals to inspect, from 1 to 250', type: [Number], default: 50 },
  },
  handle(options) {
    print(JSON.stringify(auditCoverage(getReadDatabase(), Number(options.naId), Number(options.after), Number(options.limit))))
  },
})
