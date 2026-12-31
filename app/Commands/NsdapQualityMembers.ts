import { defineCommand } from '@stacksjs/cli'
import { print } from '@stacksjs/cli/output'
import { auditMembers } from '../Lib/nsdap-quality-members'
import { getReadDatabase } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:quality:members',
  description: 'Compare indexed members with their primary card readings without writing',
  options: {
    '--after <id>': { description: 'Resume after this member ID', type: [Number], default: 0 },
    '--limit <n>': { description: 'Members to inspect, from 1 to 250', type: [Number], default: 100 },
  },
  handle(options) {
    print(JSON.stringify(auditMembers(getReadDatabase(), Number(options.after), Number(options.limit))))
  },
})
