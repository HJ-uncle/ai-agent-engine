import path from 'node:path'

const SHELL_WRAPPERS = new Set(['cmd', 'powershell', 'pwsh', 'sh', 'bash', 'zsh', 'fish', 'wsl'])
const SHELL_META_RE = /[|&;<>`$]|\r|\n/

const SAFE_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'tag', 'rev-parse', 'ls-files', 'blame', 'grep', 'describe',
])

const SAFE_NPM_SCRIPTS = new Set([
  'test', 'typecheck', 'build', 'lint', 'check', 'format:check', 'docs:check', 'docs:test',
])

const SAFE_NPX_TOOLS = new Set(['vitest', 'jest', 'tsc', 'eslint', 'prettier', 'playwright'])

/**
 * Normalizes an executable path to its lowercase bare name without Windows
 * script/binary extensions (.exe/.cmd/.bat/.ps1/.com).
 */
export function normalizeExecutableName(command: string): string {
  const trimmed = command.trim()
  if (!trimmed) return ''
  const base = path.win32.basename(trimmed.replace(/\//g, '\\')).toLowerCase()
  return base.replace(/\.(?:exe|cmd|bat|ps1|com)$/i, '')
}

/**
 * Computes a safe canonical prefix key for session-scoped approval reuse.
 * Returns `null` for shell wrappers, shell metacharacters, or any command not
 * explicitly recognized as a safe read-only / test / build prefix, so high-risk
 * or arbitrary commands never broaden approval scope.
 */
export function canonicalizeCommandPrefix(command: string, args: string[] = []): string | null {
  const exe = normalizeExecutableName(command)
  if (!exe || SHELL_WRAPPERS.has(exe)) return null
  if (args.some(arg => typeof arg !== 'string' || SHELL_META_RE.test(arg))) return null

  const first = args[0]?.trim().toLowerCase()
  const second = args[1]?.trim().toLowerCase()

  if (exe === 'git') {
    if (!first || !SAFE_GIT_SUBCOMMANDS.has(first)) return null
    // Block branch/tag deletion or mutation flags from prefix reuse
    if ((first === 'branch' || first === 'tag') && args.some(a => /^-(?:d|D|f|m|M|a|s)$/.test(a) || /^--(?:delete|force|move)$/.test(a))) {
      return null
    }
    return `prefix:git:${first}`
  }

  if (exe === 'npm' || exe === 'pnpm' || exe === 'yarn') {
    if (first === 'test') return `prefix:${exe}:test`
    if (first === 'run' && second && SAFE_NPM_SCRIPTS.has(second)) {
      return `prefix:${exe}:run:${second}`
    }
    return null
  }

  if (exe === 'npx') {
    if (!first || !SAFE_NPX_TOOLS.has(first)) return null
    if (first === 'vitest' && second === 'run') return 'prefix:npx:vitest:run'
    return `prefix:npx:${first}`
  }

  if (exe === 'tsc' || exe === 'vitest' || exe === 'jest' || exe === 'eslint') {
    return `prefix:${exe}`
  }

  return null
}
