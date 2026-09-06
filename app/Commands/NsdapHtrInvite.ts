import type { CLI } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { loadEnv } from '@stacksjs/env'
import { ExitCode } from '@stacksjs/types'
import { transcriptionInviteToken } from '../Lib/nsdap-transcription'

interface InviteOptions {
  production?: boolean
  url?: string
}

/** Print the private, revocable link shared with family transcribers. */
export default function (cli: CLI) {
  cli
    .command('nsdap:htr:invite', 'Print the private family transcription link')
    .option('--production', 'Use the encrypted production APP_KEY', { default: false })
    .option('--url <url>', 'Override the public site URL')
    .action(async (options: InviteOptions) => {
      if (options.production) {
        if (!existsSync('.env.keys') && !process.env.DOTENV_PRIVATE_KEY_PRODUCTION) {
          log.error('Production environment key is unavailable. Run this on the deployed host or provide DOTENV_PRIVATE_KEY_PRODUCTION.')
          await log.flush()
          process.exit(ExitCode.FatalError)
        }

        loadEnv({
          env: 'production',
          keysFile: '.env.keys',
          overload: true,
          path: '.env.production',
          quiet: true,
        })
      }

      const token = transcriptionInviteToken()

      if (!token) {
        log.error('APP_KEY or TRANSCRIPTION_INVITE_TOKEN must be configured first.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const configured = options.url || process.env.APP_URL || 'http://nsdap-registry.localhost'
      const base = /^https?:\/\//i.test(configured) ? configured : `https://${configured}`
      const url = new URL('/transcribe', base)
      url.searchParams.set('invite', token)

      log.info('Share this private link only with trusted family members:')
      log.info(url.toString())
      log.info('For English, add /en before /transcribe and keep the same invite query.')
      await log.flush()
      process.exit(ExitCode.Success)
    })
}
