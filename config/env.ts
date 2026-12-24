import { defineEnv } from '@stacksjs/env'
import { schema } from '@stacksjs/validation'

/**
 * **Env Configuration & Validations**
 *
 * This configuration defines all of your Env validations. Because Stacks is fully-typed, you
 * may hover any of the options below and the definitions will be provided. In case you
 * have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export default defineEnv({
  APP_NAME: {
    validation: schema.string(),
    default: 'Stacks',
  },

  APP_ENV: {
    validation: schema.enum(['local', 'dev', 'development', 'test', 'testing', 'stage', 'staging', 'prod', 'production']),
    default: 'local',
  },

  APP_KEY: {
    validation: schema.string(),
    default: 'base64:1234567890',
  },

  TRANSCRIPTION_INVITE_TOKEN: {
    validation: schema.string(),
    default: '',
  },

  PORT: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_BACKEND: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_ADMIN: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_LIBRARY: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_DESKTOP: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_EMAIL: {
    validation: schema.number(),
    default: 3000,
  },
  PORT_DOCS: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_INSPECT: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_API: {
    validation: schema.number(),
    default: 3000,
  },

  PORT_SYSTEM_TRAY: {
    validation: schema.number(),
    default: 3000,
  },

  APP_MAINTENANCE: {
    validation: schema.boolean(),
    default: false,
  },

  APP_MAINTENANCE_SECRET: {
    validation: schema.string(),
    default: '',
  },

  APP_COMING_SOON: {
    validation: schema.boolean(),
    default: false,
  },

  APP_COMING_SOON_SECRET: {
    validation: schema.string(),
    default: '',
  },

  DEBUG: {
    validation: schema.boolean(),
    default: false,
  },

  API_PREFIX: {
    validation: schema.string(),
    default: '/api',
  },

  DOCS_PREFIX: {
    validation: schema.string(),
    default: '/docs',
  },

  DB_CONNECTION: {
    validation: schema.enum(['mysql', 'sqlite', 'postgres']),
    default: 'mysql',
  },

  DB_HOST: {
    validation: schema.string(),
    default: 'localhost',
  },

  DB_PORT: {
    validation: schema.number(),
    default: 3306,
  },

  AWS_ACCOUNT_ID: {
    validation: schema.string(),
    default: '',
  },

  AWS_ACCESS_KEY_ID: {
    validation: schema.string(),
    default: '',
  },

  AWS_SECRET_ACCESS_KEY: {
    validation: schema.string(),
    default: '',
  },

  AWS_DEFAULT_REGION: {
    validation: schema.string(),
    default: '',
  },

  AWS_DEFAULT_PASSWORD: {
    validation: schema.string(),
    default: '',
  },

  MAIL_MAILER: {
    validation: schema.enum(['ses', 'sendgrid', 'mailgun', 'mailtrap', 'smtp', 'postmark', 'sendmail', 'log']),
    default: 'ses',
  },

  MAIL_HOST: {
    validation: schema.string(),
    default: '',
  },

  MAIL_PORT: {
    validation: schema.number(),
    default: 465,
  },

  MAIL_USERNAME: {
    validation: schema.string(),
    default: '',
  },

  MAIL_PASSWORD: {
    validation: schema.string(),
    default: '',
  },

  MAIL_FROM_ADDRESS: {
    validation: schema.string(),
    default: '',
  },

  SEARCH_ENGINE_DRIVER: {
    validation: schema.enum(['meilisearch', 'algolia', 'typesense', 'zig-search', 'searchhq', 'database']),
    default: 'typesense',
  },

  SEARCHHQ_URL: {
    validation: schema.string(),
    default: 'https://pool.searchhq.org',
  },

  SEARCHHQ_KEY: {
    validation: schema.string(),
    default: '',
  },

  SEARCHHQ_READ_KEY: {
    validation: schema.string(),
    default: '',
  },

  SEARCHHQ_PROJECT_ID: {
    validation: schema.string(),
    default: '',
  },

  ZIG_SEARCH_HOST: {
    validation: schema.string(),
    default: '127.0.0.1',
  },

  ZIG_SEARCH_PORT: {
    validation: schema.number(),
    default: 8108,
  },

  ZIG_SEARCH_PROTOCOL: {
    validation: schema.enum(['http', 'https']),
    default: 'http',
  },

  ZIG_SEARCH_API_KEY: {
    validation: schema.string(),
    default: '',
  },

  ZIG_SEARCH_NAMESPACE: {
    validation: schema.string(),
    default: '',
  },

  STORAGE_S3_BUCKET: {
    validation: schema.string(),
    default: '',
  },

  STORAGE_S3_REGION: {
    validation: schema.string(),
    default: '',
  },

  STORAGE_S3_PREFIX: {
    validation: schema.string(),
    default: '',
  },

  STORAGE_S3_ACCESS_KEY_ID: {
    validation: schema.string(),
    default: '',
  },

  STORAGE_S3_SECRET_ACCESS_KEY: {
    validation: schema.string(),
    default: '',
  },

  STORAGE_S3_ENDPOINT: {
    validation: schema.string(),
    default: '',
  },

  NSDAP_HTR_ROOT: {
    validation: schema.string(),
    default: '',
  },

  NSDAP_HTR_MODEL: {
    validation: schema.string(),
    default: '',
  },

  NSDAP_CROP_DIR: {
    validation: schema.string(),
    default: '',
  },

  STRIPE_SECRET_KEY: {
    validation: schema.string(),
    default: '',
  },

  STRIPE_PUBLISHABLE_KEY: {
    validation: schema.string(),
    default: '',
  },

  MEILISEARCH_HOST: {
    validation: schema.string(),
    default: '',
  },

  MEILISEARCH_KEY: {
    validation: schema.string(),
    default: '',
  },

  FRONTEND_APP_ENV: {
    validation: schema.enum(['development', 'staging', 'production']),
    default: 'development',
  },

  FRONTEND_APP_URL: {
    validation: schema.string(),
    default: '',
  },
})
