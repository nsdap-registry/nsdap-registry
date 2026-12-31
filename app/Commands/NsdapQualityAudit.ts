import { defineCommand } from '@stacksjs/cli'
import { print } from '@stacksjs/cli/output'
import { auditPages } from '../Lib/nsdap-quality'
import { getReadDatabase } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:quality:audit',
  description: 'Check a bounded page range for source, recognition and repeat exposure risks without writing',
  options: {
    '--after <id>': { description: 'Resume after this page ID', type: [Number], default: 0 },
    '--limit <n>': { description: 'Pages to inspect, from 1 to 1000', type: [Number], default: 100 },
  },
  handle(options) {
    print(JSON.stringify(auditPages(getReadDatabase(), Number(options.after), Number(options.limit))))
  },
})
