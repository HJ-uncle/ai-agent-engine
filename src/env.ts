import { readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { restoreEmbeddedProjectEnvironment } from './server-listen.js'
import { bootstrapRuntimeEnvironment, resolveRuntimeWorkspaceRoot, resolveStartupProjectConfigRoot } from './core/runtime-profile.js'

// This is main.ts's first import: restore before later imports and .env defaults.
restoreEmbeddedProjectEnvironment()

/**
 * 手动加载 .env 文件到 process.env
 * 必须在所有业务模块导入之前调用，以确保环境变量对所有模块可见
 */
export function loadEnv() {
  // The desktop-owned Engine is launched from its runtime/state directory,
  // while the CLI child is launched from the selected project.  Both must
  // discover the same project `.env` before the static module graph reads
  // profile-dependent stores.  Keep the launch cwd as a fallback for deploy
  // settings that intentionally live beside the Engine entry point.
  const roots = [...new Set([resolveStartupProjectConfigRoot(resolveRuntimeWorkspaceRoot()), resolve(process.cwd())])]
  for (const root of roots) {
    const envPath = join(root, '.env')
    if (!existsSync(envPath)) continue
    try {
      const env = readFileSync(envPath, 'utf8')
      for (const line of env.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed || trimmed.startsWith('#')) continue
        const eqIdx = trimmed.indexOf('=')
        if (eqIdx === -1) continue
        const key = trimmed.slice(0, eqIdx).trim()
        const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '')
        // Only the launcher can designate the project used for startup configuration.
        if (key.toUpperCase() === 'AETHER_DESKTOP_PROJECT_CONFIG_ROOT' || key.toUpperCase() === 'AETHER_DESKTOP_OWNED') continue
        // The desktop owns the key that encrypted its persisted model secrets.
        // A project .env must not replace it on the next launch.
        if (key === 'ENCRYPTION_KEY' && process.env.AETHER_DESKTOP_OWNED === '1' && process.env.ENCRYPTION_KEY) continue
        if (key && !(key in process.env)) process.env[key] = val
      }
    } catch {
      // Ignore one unreadable candidate and keep checking the other launch root.
    }
  }
}

// 立即执行加载；runtime profile must be available before static route imports
// instantiate their SQLite-backed compatibility stores.
loadEnv()
const workspaceRoot = resolveRuntimeWorkspaceRoot()
bootstrapRuntimeEnvironment(workspaceRoot, process.env, resolveStartupProjectConfigRoot(workspaceRoot))
