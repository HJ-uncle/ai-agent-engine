import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootCache = new Map<string, string>()

/** True when the current module is executing directly from TypeScript sources (tsx / vitest). */
export function isSourceExecution(callerUrl: string): boolean {
  return fileURLToPath(callerUrl).endsWith('.ts')
}

/**
 * Resolve the engine runtime root (`src/`, `dist/`, `dist-bundle/`, or a deployed `dist/`),
 * independent of whether modules are laid out in deep directories or flattened into bundle chunks.
 */
export function resolveDistRoot(callerUrl: string): string {
  const cached = rootCache.get(callerUrl)
  if (cached) return cached

  const startDir = path.dirname(fileURLToPath(callerUrl))
  const sourceMode = isSourceExecution(callerUrl)

  const locate = (predicate: (dir: string) => boolean): string | undefined => {
    let dir = startDir
    for (let depth = 0; depth < 12; depth++) {
      if (predicate(dir)) return dir
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return undefined
  }

  let resolved: string | undefined
  if (sourceMode) {
    resolved = locate(dir => existsSync(path.join(dir, 'runtime/build-identity.ts')) && existsSync(path.join(dir, 'main.ts')))
  } else {
    resolved =
      locate(dir =>
        existsSync(path.join(dir, 'runtime/build-manifest.json')) ||
        existsSync(path.join(dir, 'runtime/bundle-manifest.json'))) ??
      locate(dir =>
        existsSync(path.join(dir, 'runtime/build-identity.js')) ||
        existsSync(path.join(dir, 'main.js')))
  }

  if (!resolved) {
    throw new Error(`Unable to resolve engine runtime root from ${callerUrl}`)
  }

  rootCache.set(callerUrl, resolved)
  return resolved
}

/** Resolve a runtime asset or entry path relative to the engine runtime root. */
export function resolveDistPath(callerUrl: string, ...segments: string[]): string {
  return path.join(resolveDistRoot(callerUrl), ...segments)
}
