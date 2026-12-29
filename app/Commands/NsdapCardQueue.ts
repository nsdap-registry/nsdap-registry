import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { cardReviewQueue } from '../Lib/nsdap-card-queue'
import { getReadDatabase } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:cards:queue',
  description: 'List outstanding frames and their separate OCR and crop evidence as JSON lines',
  options: {
    '--references': { description: 'List unnumbered reference slips separately', default: false },
    '--slips': { description: 'Inspect possible English and German reference slips before confirming them', default: false },
    '--crossed': { description: 'Review cards with crossed-out numbers and admissions', default: false },
    '--partial': { description: 'Review incomplete stamps alongside other readings on the same frame', default: false },
    '--repeats': { description: 'Compare repeated film exposures with the original readings', default: false },
    '--single': { description: 'Inspect frames with one located reading for a second card', default: false },
    '--neighbors': { description: 'Find a completed name opposite the only located card on a frame', default: false },
    '--after <id>': { description: 'Continue after this page ID', type: [Number], default: 0 },
    '--limit <n>': { description: 'Maximum number of frames', type: [Number], default: 50 },
  },
  async handle(options) {
    const modes = (['references', 'slips', 'single', 'neighbors', 'repeats', 'crossed', 'partial'] as const).filter(key => options[key])
    if (modes.length > 1)
      throw new Error('Choose one of --references, --slips, --single, --neighbors, --repeats, --crossed or --partial')
    const mode = modes[0] ?? 'open'
    for (const row of cardReviewQueue(getReadDatabase(), Number(options.after), Number(options.limit), mode))
      await printAsync(JSON.stringify(row))
  },
})
