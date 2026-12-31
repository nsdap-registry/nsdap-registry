import { lstatSync } from 'node:fs'
import { defineCommand } from '@stacksjs/cli'
import { print } from '@stacksjs/cli/output'
import { auditOverlap } from '../Lib/nsdap-quality-overlap'

export default defineCommand({
  name: 'nsdap:quality:overlap',
  description: 'Check a private evaluation cohort for overlap with previously exposed examples',
  options: {
    '--file <path>': { description: 'Local JSON manifest of exposed examples and evaluation candidates' },
  },
  async handle(options) {
    if (typeof options.file !== 'string' || !options.file)
      throw new Error('Provide --file with a private overlap manifest')
    const stat = lstatSync(options.file, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > 4 * 1024 * 1024)
      throw new Error('Expected a regular local manifest up to 4 MiB')
    const bytes = await Bun.file(options.file).bytes()
    if (bytes.length !== stat.size)
      throw new Error('Manifest size changed while reading')
    let input: unknown
    try {
      input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    }
    catch {
      throw new Error('Invalid UTF-8 JSON overlap manifest')
    }
    print(JSON.stringify({ packet: Bun.SHA256.hash(bytes, 'hex'), ...auditOverlap(input) }))
  },
})
