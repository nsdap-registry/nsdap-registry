export interface CommandConfig {
  /** The command file name (without .ts extension) */
  file: string
  /** Whether the command is enabled */
  enabled?: boolean
  /** Command aliases */
  aliases?: string[]
}

export type CommandRegistry = Record<string, string | CommandConfig>

/**
 * The application's command registry.
 *
 * Commands listed here will be auto-loaded by the CLI.
 * You can use a simple string (file name) or a config object for more control.
 *
 * @example
 * // Simple registration
 * 'inspire': 'Inspire',
 *
 * // With config
 * 'send-emails': {
 *   file: 'SendEmails',
 *   enabled: true,
 *   aliases: ['emails', 'mail'],
 * },
 */
export default {
  'nsdap:catalog': 'NsdapCatalog',
  'nsdap:harvest': 'NsdapHarvest',
  'nsdap:harvest:tiffs': 'NsdapHarvestTiffs',
  'nsdap:extract': 'NsdapExtract',
  'nsdap:extract:tiffs': 'NsdapExtractTiffs',
  'nsdap:index': 'NsdapIndex',
  'nsdap:cards:import': 'NsdapCardReadings',
  'nsdap:cards:eval': 'NsdapCardEval',
  'nsdap:cards:names': 'NsdapCardNames',
  'nsdap:cards:stamps': 'NsdapCardStamps',
  'nsdap:cards:queue': 'NsdapCardQueue',
  'nsdap:cards:frames': 'NsdapCardFrames',
  'nsdap:search:sync': 'NsdapSearchSync',
  'nsdap:seed': 'NsdapSeed',
  'nsdap:storage:setup': 'NsdapStorage',
  'nsdap:ocr:setup': 'NsdapOcrSetup',
  'nsdap:htr:samples': 'NsdapHtrSamples',
  'nsdap:htr:train': 'NsdapHtrTrain',
  'nsdap:htr:read': 'NsdapHtrRead',
  'nsdap:htr:auto': 'NsdapHtrAuto',
  'nsdap:htr:review': 'NsdapHtrReview',
  'nsdap:htr:recrop': 'NsdapHtrRecrop',
  'nsdap:htr:cite': 'NsdapHtrCite',
  'nsdap:htr:invite': 'NsdapHtrInvite',
} satisfies CommandRegistry
