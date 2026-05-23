/**
 * Resolve `@stacksjs/bun-router` from the project root install.
 *
 * Workspace installs sometimes place a nested copy under
 * `storage/framework/core/router/node_modules/` (e.g. 0.0.14 without `dist/`).
 * Bun resolves bare specifiers from the importing file's directory, so
 * `router/src/index.ts` can hit that broken nested copy even when the app root
 * has a good hoisted install. Prefer the cwd `node_modules` tree first.
 */
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

function hasDist(root: string): boolean {
  return existsSync(join(root, 'dist', 'index.js'))
}

export function findHoistedPackageRoot(): string | null {
  const roots: string[] = [join(process.cwd(), 'node_modules', '@stacksjs', 'bun-router')]

  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 14; i++) {
    roots.push(join(dir, 'node_modules', '@stacksjs', 'bun-router'))
    dir = dirname(dir)
  }

  for (const root of roots) {
    if (hasDist(root))
      return root
  }

  return null
}

export function createBunRouterRequire() {
  const hoisted = findHoistedPackageRoot()
  if (hoisted)
    return createRequire(join(hoisted, 'package.json'))

  try {
    return createRequire(join(process.cwd(), 'package.json'))
  }
  catch {
    return createRequire(import.meta.url)
  }
}

export function requireBunRouter(): typeof import('@stacksjs/bun-router') {
  const req = createBunRouterRequire()
  return req('@stacksjs/bun-router') as typeof import('@stacksjs/bun-router')
}
