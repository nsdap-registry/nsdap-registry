import { defineCommand } from '@stacksjs/cli'
import { print } from '@stacksjs/cli/output'
import { compareReadings } from '../Lib/nsdap-quality-compare'

export default defineCommand({
  name: 'nsdap:quality:compare',
  description: 'Compare paired field readings against one private reference cohort',
  options: {
    '--calibration': { description: 'Report field confidence, coverage and error risk by threshold', default: false },
    '--file <path>': { description: 'Private JSON with references and both prediction runs' },
  },
  async handle(options) {
    if (typeof options.file !== 'string' || !options.file)
      throw new Error('Provide --file with a private comparison packet')
    const file = Bun.file(options.file)
    if (!await file.exists() || file.size > 4 * 1024 * 1024)
      throw new Error('Expected a local comparison packet up to 4 MiB')
    const bytes = await file.bytes()
    let input: unknown
    try {
      input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    }
    catch {
      throw new Error('Invalid UTF-8 JSON comparison packet')
    }
    const packet = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    print(JSON.stringify({ packet, ...compareReadings(input, { calibration: options.calibration }) }))
  },
})
