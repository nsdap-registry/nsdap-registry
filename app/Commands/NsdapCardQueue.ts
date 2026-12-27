import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { cardReviewQueue } from '../Lib/nsdap-card-queue'
import { getReadDatabase } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:cards:queue',
  description: 'List outstanding frames and their separate OCR and crop evidence as JSON lines',
  options: {
    '--references': { description: 'List unnumbered reference slips separately', default: false },
    '--repeats': { description: 'Compare repeated film exposures with the original readings', default: false },
    '--single': { description: 'Inspect frames with one located reading for a second card', default: false },
    '--after <id>': { description: 'Continue after this page ID', type: [Number], default: 0 },
    '--limit <n>': { description: 'Maximum number of frames', type: [Number], default: 50 },
  },
  async handle(options) {
    if ([options.references, options.single, options.repeats].filter(Boolean).length > 1)
      throw new Error('Choose one of --references, --single or --repeats')
    const mode = options.references ? 'references' : options.single ? 'single' : options.repeats ? 'repeats' : 'open'
    for (const row of cardReviewQueue(getReadDatabase(), Number(options.after), Number(options.limit), mode))
      await printAsync(JSON.stringify(row))
  },
})
