import { existsSync, mkdirSync } from 'node:fs'
import { projectPath } from '@stacksjs/path'

const DEFAULT_PORT = 8108
const HEALTH_TIMEOUT_MS = 2500
const STARTUP_WAIT_MS = 8000

let startPromise: Promise<boolean> | null = null
let child: ReturnType<typeof Bun.spawn> | null = null

function typesenseBinary(): string | null {
  const candidates = [
    projectPath('pantry/typesense.org/typesense-server'),
    projectPath('pantry/.bin/typesense-server'),
  ]
  for (const path of candidates) {
    if (existsSync(path))
      return path
  }
  return null
}

function typesenseDataDir(): string {
  return projectPath('storage/typesense-data')
}

function typesenseConfig() {
  return {
    host: process.env.TYPESENSE_HOST || '127.0.0.1',
    port: Number(process.env.TYPESENSE_PORT || DEFAULT_PORT),
    protocol: process.env.TYPESENSE_PROTOCOL || 'http',
    apiKey: process.env.TYPESENSE_API_KEY || 'xyz',
  }
}

async function isTypesenseHealthy(): Promise<boolean> {
  const { protocol, host, port } = typesenseConfig()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS)
  try {
    const res = await fetch(`${protocol}://${host}:${port}/health`, {
      signal: controller.signal,
    })
    if (!res.ok)
      return false
    const body = await res.json().catch(() => ({})) as { ok?: boolean }
    return body.ok === true
  }
  catch {
    return false
  }
  finally {
    clearTimeout(timer)
  }
}

async function waitForHealthy(maxMs: number): Promise<boolean> {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    if (await isTypesenseHealthy())
      return true
    await Bun.sleep(200)
  }
  return false
}

export function stopTypesenseDev(): void {
  if (child) {
    try {
      child.kill()
    }
    catch {
      // Already exited
    }
    child = null
  }
  startPromise = null
}

/**
 * Start the Pantry-provisioned Typesense server for local development when
 * SEARCH_ENGINE_DRIVER=typesense and nothing is listening yet.
 */
export async function ensureTypesenseRunning(): Promise<boolean> {
  if ((process.env.SEARCH_ENGINE_DRIVER || 'typesense') !== 'typesense')
    return false

  if (await isTypesenseHealthy())
    return true

  if (!startPromise) {
    startPromise = (async () => {
      const binary = typesenseBinary()
      if (!binary) {
        console.warn('[typesense] typesense-server not found — run `pantry install` or `./buddy search-engine:update` after starting Typesense')
        return false
      }

      const { apiKey, port } = typesenseConfig()
      const dataDir = typesenseDataDir()
      mkdirSync(dataDir, { recursive: true })

      child = Bun.spawn([
        binary,
        `--data-dir=${dataDir}`,
        `--api-key=${apiKey}`,
        `--api-port=${String(port)}`,
        '--enable-cors',
      ], {
        stdout: 'ignore',
        stderr: 'pipe',
      })

      const ready = await waitForHealthy(STARTUP_WAIT_MS)
      if (ready) {
        console.log(`[typesense] dev server ready on port ${port}`)
        return true
      }

      stopTypesenseDev()
      console.warn(`[typesense] failed to start within ${STARTUP_WAIT_MS / 1000}s — search will use the database fallback until Typesense is up`)
      return false
    })()

    startPromise.then((ok) => {
      if (!ok)
        startPromise = null
    })
  }

  return startPromise
}

export async function typesenseHealth(): Promise<{ ok: boolean, message?: string }> {
  if ((process.env.SEARCH_ENGINE_DRIVER || 'typesense') !== 'typesense')
    return { ok: true, message: 'driver not typesense' }

  const ok = await isTypesenseHealthy()
  return ok
    ? { ok: true }
    : { ok: false, message: 'Typesense is not reachable — run `./buddy search-engine:update` after it starts' }
}
