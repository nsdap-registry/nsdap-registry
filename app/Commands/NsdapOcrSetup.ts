import type { CLI } from '@stacksjs/types'
import { existsSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'
import { availableLanguages, ocrCliBinary, ocrModelDir } from '../Lib/nsdap-ocr'

interface OcrSetupOptions {
  langs: string
  int8: boolean
  fp16: boolean
  keepSource: boolean
}

/**
 * Download and optionally quantize printed German + Fraktur `zig-ocr` models
 * into `storage/ocr/models` (or `NSDAP_OCR_MODEL_DIR`).
 */
export default function (cli: CLI) {
  cli
    .command('nsdap:ocr:setup', 'Download and optionally quantize zig-ocr language models')
    .option('--langs <list>', 'Comma-separated language codes to download', { default: 'deu,deu_latf' })
    .option('--int8', 'Quantize downloaded models to compact INT8 .safetensors (~962 KB)', { default: false })
    .option('--fp16', 'Convert downloaded models to FP16 .safetensors (~1.9 MB)', { default: false })
    .option('--keep-source', 'Keep original .traineddata files after quantization', { default: false })
    .example('buddy nsdap:ocr:setup')
    .example('buddy nsdap:ocr:setup --int8')
    .action(async (options: OcrSetupOptions) => {
      const cliBin = ocrCliBinary()
      if (!cliBin) {
        log.error('Native `ocr` CLI binary not found. Run `bun install` to install `zig-ocr`.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const langs = String(options.langs || 'deu,deu_latf')
        .split(/[\s,+]+/)
        .map(s => s.trim())
        .filter(Boolean)

      if (langs.length === 0) {
        log.error('No languages specified.')
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      const dir = ocrModelDir()
      await mkdir(dir, { recursive: true })

      log.info(`Installing zig-ocr models (${langs.join(', ')}) into ${dir}...`)

      const getProc = Bun.spawn([cliBin, 'models', 'get', ...langs, '-o', dir], {
        stdout: 'inherit',
        stderr: 'inherit',
      })
      const getCode = await getProc.exited
      if (getCode !== 0) {
        log.error(`ocr models get exited with code ${getCode}`)
        await log.flush()
        process.exit(ExitCode.FatalError)
      }

      if (options.int8 || options.fp16) {
        const flag = options.int8 ? '--int8' : '--fp16'
        for (const lang of langs) {
          const src = join(dir, `${lang}.traineddata`)
          const dst = join(dir, `${lang}.safetensors`)
          if (!existsSync(src))
            continue

          log.info(`Converting ${lang}.traineddata -> ${lang}.safetensors (${flag})...`)
          const qProc = Bun.spawn([cliBin, 'models', 'quantize', src, dst, flag], {
            stdout: 'inherit',
            stderr: 'inherit',
          })
          const qCode = await qProc.exited
          if (qCode !== 0) {
            log.error(`Quantization failed for ${lang} (exit code ${qCode})`)
            await log.flush()
            process.exit(ExitCode.FatalError)
          }

          if (!options.keepSource && existsSync(dst) && Bun.file(dst).size > 0)
            await rm(src, { force: true })
        }
      }

      const installed = await availableLanguages()
      log.info('')
      log.success(`OCR models ready in ${dir}: ${installed.join(', ') || 'none'}`)
      await log.flush()
      process.exit(ExitCode.Success)
    })
}
