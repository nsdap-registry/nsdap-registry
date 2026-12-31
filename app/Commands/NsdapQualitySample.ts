import { lstatSync } from 'node:fs'
import { defineCommand } from '@stacksjs/cli'
import { print } from '@stacksjs/cli/output'
import { sampleClusters } from '../Lib/nsdap-quality-sample'

export default defineCommand({
  name: 'nsdap:quality:sample',
  description: 'Plan separate release and holdout samples from private source metadata',
  options: {
    '--file <path>': { description: 'Local JSON sampling plan with pre-grouped source clusters' },
  },
  async handle(options) {
    if (typeof options.file !== 'string' || !options.file)
      throw new Error('Provide --file with a private sampling plan')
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
      throw new Error('Invalid UTF-8 JSON sampling plan')
    }
    print(JSON.stringify({ packet: Bun.SHA256.hash(bytes, 'hex'), ...sampleClusters(input) }))
  },
})
