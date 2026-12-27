import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { cardReviewQueue } from '../Lib/nsdap-card-queue'
import { getReadDatabase } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:cards:queue',
  description: 'List outstanding frames and their separate OCR and crop evidence as JSON lines',
  options: {
    '--references': { description: 'List unnumbered reference slips separately', default: false },
    '--after <id>': { description: 'Continue after this page ID', type: [Number], default: 0 },
    '--limit <n>': { description: 'Maximum number of frames', type: [Number], default: 50 },
  },
  async handle(options) {
    for (const row of cardReviewQueue(getReadDatabase(), Number(options.after), Number(options.limit), Boolean(options.references)))
      await printAsync(JSON.stringify(row))
  },
})
