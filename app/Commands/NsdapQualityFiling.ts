import { defineCommand } from '@stacksjs/cli'
import { print } from '@stacksjs/cli/output'
import { REVIEW_THRESHOLD } from '../Lib/nsdap-ocr'
import { auditFiling } from '../Lib/nsdap-quality-filing'
import { getReadDatabase } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:quality:filing',
  description: 'Find review proposals affected by the roll code without storing either parser reading',
  options: {
    '--asset <id>': { description: 'Verified PDF asset ID', type: [Number] },
    '--after <page>': { description: 'Resume after this PDF page number', type: [Number], default: 0 },
    '--limit <n>': { description: 'Registered pages to inspect, from 1 to 250', type: [Number], default: 50 },
    '--min-confidence <n>': { description: 'Review threshold in both runs', type: [Number], default: REVIEW_THRESHOLD },
  },
  handle(options) {
    const report = auditFiling(getReadDatabase(), Number(options.asset), Number(options.after), Number(options.limit), Number(options.minConfidence))
    print(JSON.stringify(report))
  },
})
