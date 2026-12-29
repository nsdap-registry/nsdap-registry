import { writeFile } from 'node:fs/promises'
import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { cropDir } from '../Lib/nsdap-htr'
import { renderNameRecrop } from '../Lib/nsdap-htr-recrop'
import { getReadDatabase } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:htr:recrop',
  description: 'Review a wider name strip from the original PDF for a cited surname',
  options: {
    '--sample <id>': { description: 'Completed name sample', type: [Number] },
    '--pdf <file>': 'Local copy of the original roll PDF',
    '--preview <png>': 'Write a new private PNG for blind review',
  },
  async handle(options) {
    if (!options.sample || !options.pdf || !options.preview)
      throw new Error('Provide --sample, --pdf and --preview')
    const { candidate, review } = await renderNameRecrop(getReadDatabase(), cropDir(), Number(options.sample), options.pdf)
    await writeFile(options.preview, candidate, { flag: 'wx', mode: 0o600 })
    await printAsync(JSON.stringify(review, null, 2))
  },
})
