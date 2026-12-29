import { writeFile } from 'node:fs/promises'
import { defineCommand } from '@stacksjs/cli'
import { printAsync } from '@stacksjs/cli/output'
import { Database } from 'bun:sqlite'
import { cropDir } from '../Lib/nsdap-htr'
import { publishNameRecrop, renderNameRecrop } from '../Lib/nsdap-htr-recrop'
import { getReadDatabase, resolveDatabasePath } from '../Lib/nsdap-search'

export default defineCommand({
  name: 'nsdap:htr:recrop',
  description: 'Review a wider name strip from the original PDF for a cited surname',
  options: {
    '--sample <id>': { description: 'Completed name sample', type: [Number] },
    '--pdf <file>': 'Local copy of the original roll PDF',
    '--preview <png>': 'Write a new private PNG for blind review',
    '--file <json>': 'Validate the reviewed preview with a full transcription',
    '--apply': { description: 'Publish the validated replacement', default: false },
  },
  async handle(options) {
    const filename = options.preview || options.file
    if (!options.sample || !options.pdf || !filename || (options.preview && (options.file || options.apply)))
      throw new Error('Provide --sample and --pdf with either --preview or --file. Use --apply only with --file.')
    const root = cropDir()
    const draft = await renderNameRecrop(getReadDatabase(), root, Number(options.sample), options.pdf)
    if (options.preview) {
      await writeFile(filename, draft.candidate, { flag: 'wx', mode: 0o600 })
      await printAsync(JSON.stringify(draft.review, null, 2))
      return
    }
    const input = await Bun.file(filename).json()
    const db = new Database(resolveDatabasePath(), { readwrite: true, create: false })
    try {
      db.run('PRAGMA busy_timeout = 5000')
      const result = publishNameRecrop(db, root, draft, input, !options.apply)
      await printAsync(JSON.stringify(result))
    }
    finally {
      db.close()
    }
  },
})
