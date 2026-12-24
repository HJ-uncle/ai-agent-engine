import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SecurityMode } from '../../security/policy-engine.js'
import type {
  ExtensionKind,
  ExtensionSandboxConfig,
  SandboxFsMode,
  SandboxNetworkMode,
  SandboxProxyEndpoint,
} from './types.js'

/**
 * Host runtime / injection / secret variables that MUST NEVER cross into any
 * sandboxed extension process — even if explicitly listed in `envAllowlist`.
 */
const FORBIDDEN_EXACT_ENV_KEYS = new Set([
  'AETHER_ASSOCIATED_DB',
  'AETHER_GLOBAL_DIR',
  'AETHER_HISTORY_DATA_DIR',
  'AETHER_ROLLBACK_JOURNAL_FILE',
  'AETHER_DESKTOP_OWNED',
  'AETHER_DESKTOP_PROJECT_CONFIG_ROOT',
  'AETHER_INSTANCE_TOKEN',
  'AETHER_ENGINE_HOST',
  'AETHER_ENGINE_NODE',
  'AETHER_WORKSPACE_ROOT',
  'DATA_DIR',
  'WORKSPACE_ROOT',
  'QA_LOG_DIR',
  'ENCRYPTION_KEY',
  'ENGINE_INSTANCE_TOKEN',
  // Dynamic loader / runtime code-injection vectors
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'IFS',
])

const FORBIDDEN_ENV_PATTERNS: readonly RegExp[] = [
  /^AETHER_.*(?:TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|COOKIE)/i,
  /^ENGINE_.*(?:TOKEN|SECRET|KEY|PASSWORD)/i,
  /^(?:OPENAI|ANTHROPIC|GEMINI|GOOGLE|AZURE_OPENAI|DEEPSEEK|OPENROUTER)_API_KEY$/i,
]

const SAFE_BASE_ENV_KEYS_POSIX = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ'] as const
const SAFE_BASE_ENV_KEYS_WIN32 = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'LANG',
  'LC_ALL',
] as const

export function isForbiddenSandboxEnvKey(key: string): boolean {
  const canonical = key.trim().toUpperCase()
  if (!canonical) return true
  if (FORBIDDEN_EXACT_ENV_KEYS.has(canonical)) return true
  return FORBIDDEN_ENV_PATTERNS.some(pattern => pattern.test(canonical))
}

export interface BuiltExtensionEnv {
  env: NodeJS.ProcessEnv
  /** Host variables actually forwarded via envAllowlist (for audit/diagnostics). */
  forwardedHostKeys: string[]
  /** Requested keys dropped because they matched forbidden runtime/secret guardrails. */
  rejectedKeys: string[]
}

export interface WorkspaceSandboxCacheLayout {
  rootDir: string
  npmCacheDir: string
  pipCacheDir: string
  xdgCacheDir: string
  tmpDir: string
  readOnly: boolean
}

function assertNotSymlink(targetPath: string): void {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false })
  if (stat?.isSymbolicLink()) {
    throw new Error(`Refusing symlinked sandbox cache directory: ${targetPath}`)
  }
}

/**
 * Create or reuse a workspace-scoped cache layout under `<workspaceRoot>/.ae/sandbox-cache/<kind>/<hash>`
 * (or under a fallback base dir when no workspace root is available).
 * Prevents cold-cache stalls for npm/pip/compilers while keeping host ~/.cache and %APPDATA% untouched.
 */
export function resolveWorkspaceSandboxCache(options: {
  kind: ExtensionKind | 'command'
  workspaceRoot?: string
  readOnly?: boolean
  baseDir?: string
}): WorkspaceSandboxCacheLayout {
  const readOnly = options.readOnly === true
  const workspaceKeySource = options.workspaceRoot
    ? path.resolve(options.workspaceRoot).toLowerCase()
    : 'ephemeral'
  const hash = crypto.createHash('sha256').update(workspaceKeySource).digest('hex').slice(0, 16)
  const parentBase = options.baseDir
    ? path.resolve(options.baseDir)
    : options.workspaceRoot
      ? path.join(path.resolve(options.workspaceRoot), '.ae', 'sandbox-cache')
      : path.join(os.tmpdir(), 'aether-sandbox-cache')

  const aeDir = path.dirname(parentBase)
  if (options.workspaceRoot && path.basename(aeDir) === '.ae') {
    if (fs.existsSync(aeDir)) assertNotSymlink(aeDir)
  }
  if (fs.existsSync(parentBase)) assertNotSymlink(parentBase)

  const kindDir = path.join(parentBase, options.kind)
  const rootDir = path.join(kindDir, hash)
  const npmCacheDir = path.join(rootDir, 'npm')
  const pipCacheDir = path.join(rootDir, 'pip')
  const xdgCacheDir = path.join(rootDir, 'xdg')
  const tmpDir = path.join(rootDir, 'tmp')

  for (const dir of [parentBase, kindDir, rootDir, npmCacheDir, pipCacheDir, xdgCacheDir, tmpDir]) {
    if (fs.existsSync(dir)) {
      assertNotSymlink(dir)
    } else if (!readOnly) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
  }

  return {
    rootDir,
    npmCacheDir,
    pipCacheDir,
    xdgCacheDir,
    tmpDir,
    readOnly,
  }
}

/**
 * Default sensitive host paths that sandboxed processes must never read
 * (enforced by macOS Seatbelt deny rules and Linux bwrap mount omission).
 */
export function defaultSensitiveDenyReadPaths(extraPaths: readonly string[] = []): string[] {
  const home = os.homedir()
  const candidates = home
    ? [
      path.join(home, '.ssh'),
      path.join(home, '.aws'),
      path.join(home, '.gnupg'),
      path.join(home, '.kube'),
      path.join(home, '.docker'),
      path.join(home, '.npmrc'),
      path.join(home, '.netrc'),
      path.join(home, '.pypirc'),
      path.join(home, '.git-credentials'),
      path.join(home, '.config', 'gcloud'),
      path.join(home, '.config', 'gh'),
      ...(process.platform === 'darwin'
        ? [path.join(home, 'Library', 'Keychains')]
        : []),
    ]
    : []
  const dataDir = process.env.DATA_DIR || process.env.AETHER_GLOBAL_DIR
  if (dataDir) candidates.push(path.resolve(dataDir))
  const seen = new Set<string>()
  const out: string[] = []
  for (const candidate of [...candidates, ...extraPaths]) {
    const resolved = candidate.trim()
    if (!resolved || seen.has(resolved)) continue
    seen.add(resolved)
    out.push(resolved)
  }
  return out
}

/**
 * Construct a minimal, sanitized environment for Skill / Plugin / MCP processes.
 * - Never leaks Aether tokens, encryption keys, LLM provider API keys, or loader injection vars.
 * - Supports explicit `envAllowlist` passthrough from host `source` (still guarded by forbidden list).
 * - Redirects cache/temp paths to `scratchDir` and optional `cacheLayout`.
 */
export function buildSandboxedExtensionEnv(options: {
  kind: ExtensionKind
  mode: SecurityMode
  source?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  scratchDir?: string
  cacheLayout?: WorkspaceSandboxCacheLayout
  envAllowlist?: readonly string[]
  envOverrides?: Record<string, string | undefined>
  preserveElectronNode?: boolean
}): BuiltExtensionEnv {
  const platform = options.platform ?? process.platform
  const windows = platform === 'win32'
  const source = options.source ?? process.env
  const env: NodeJS.ProcessEnv = {}
  const forwardedHostKeys: string[] = []
  const rejectedKeys: string[] = []

  const lookupSource = (name: string): { key: string; value: string } | undefined => {
    if (!windows) {
      const value = source[name]
      return value !== undefined ? { key: name, value } : undefined
    }
    const upper = name.toUpperCase()
    const match = Object.keys(source).find(k => k.toUpperCase() === upper)
    if (!match || source[match] === undefined) return undefined
    return { key: match, value: source[match]! }
  }

  // 1. Minimal OS baseline
  const baseKeys = windows ? SAFE_BASE_ENV_KEYS_WIN32 : SAFE_BASE_ENV_KEYS_POSIX
  for (const key of baseKeys) {
    const found = lookupSource(key)
    if (found) env[windows ? key : found.key] = found.value
  }

  // Windows UTF-8 defaults for Python / scripts so sandboxed stdout stays UTF-8.
  if (windows && options.kind === 'skill') {
    env.PYTHONUTF8 = '1'
    env.PYTHONIOENCODING = 'utf-8'
    env.LANG = env.LANG ?? 'C.UTF-8'
    env.LC_ALL = env.LC_ALL ?? 'C.UTF-8'
  }

  // 2. Redirect HOME / TEMP / cache dirs into isolated scratch or workspace cache.
  const effectiveTmp = options.scratchDir ?? options.cacheLayout?.tmpDir
  if (effectiveTmp) {
    if (windows) {
      env.TEMP = effectiveTmp
      env.TMP = effectiveTmp
      env.USERPROFILE = effectiveTmp
      env.HOME = effectiveTmp
      env.APPDATA = path.join(effectiveTmp, 'appdata-roaming')
      env.LOCALAPPDATA = path.join(effectiveTmp, 'appdata-local')
    } else {
      env.TMPDIR = effectiveTmp
      env.HOME = effectiveTmp
    }
  } else if (windows) {
    for (const key of ['TEMP', 'TMP']) {
      const found = lookupSource(key)
      if (found) env[key] = found.value
    }
  } else {
    const found = lookupSource('TMPDIR')
    if (found) env.TMPDIR = found.value
  }

  if (options.cacheLayout) {
    env.NPM_CONFIG_CACHE = options.cacheLayout.npmCacheDir
    env.PIP_CACHE_DIR = options.cacheLayout.pipCacheDir
    env.XDG_CACHE_HOME = options.cacheLayout.xdgCacheDir
  }

  // 3. Explicit host envAllowlist passthrough (still subject to forbidden list).
  const allowlist = options.envAllowlist ?? []
  for (const rawKey of allowlist) {
    const key = rawKey.trim()
    if (!key) continue
    if (isForbiddenSandboxEnvKey(key)) {
      rejectedKeys.push(key)
      continue
    }
    const found = lookupSource(key)
    if (found) {
      env[key] = found.value
      forwardedHostKeys.push(key)
    }
  }

  // 4. Static extension-declared overrides (e.g. SKILLS_ROOT or MCP config env), guarded against forbidden keys.
  for (const [rawKey, value] of Object.entries(options.envOverrides ?? {})) {
    const key = rawKey.trim()
    if (!key || value === undefined) continue
    if (isForbiddenSandboxEnvKey(key)) {
      rejectedKeys.push(key)
      continue
    }
    if (windows) {
      const existing = Object.keys(env).find(k => k.toUpperCase() === key.toUpperCase())
      env[existing ?? key] = value
    } else {
      env[key] = value
    }
  }

  // 5. Preserve Electron-as-Node host switch when spawning Node plugins under dev Electron.
  if (options.preserveElectronNode && process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }

  return { env, forwardedHostKeys, rejectedKeys }
}

export interface ExtensionNetworkDecision {
  allowed: boolean
  effectiveNetworkMode: SandboxNetworkMode
  requiresApproval: boolean
  reason: string
  proxyEndpoint?: SandboxProxyEndpoint
}

/**
 * Resolve effective network isolation policy for Skill / Plugin / MCP in safe / standard / full-access mode.
 *
 * - safe mode:
 *   - default: `none` (kernel-isolated offline execution)
 *   - `proxy-only`: allowed when a valid host proxyEndpoint is provided (subject to NetworkPolicy + blockPrivateIP)
 *   - `full`: requires BOTH explicit config `allowNetworkInSafeMode: true` AND runtime user approval (`networkApproved: true`)
 * - standard / full-access:
 *   - respects requested networkMode (defaulting to `full` for backwards compatibility unless explicitly restricted).
 */
export function resolveExtensionNetworkPolicy(input: {
  kind: ExtensionKind
  securityMode: SecurityMode
  config?: ExtensionSandboxConfig
  networkApproved?: boolean
  proxyEndpoint?: SandboxProxyEndpoint
}): ExtensionNetworkDecision {
  const requested: SandboxNetworkMode = input.config?.networkMode
    ?? (input.securityMode === 'safe' ? 'none' : 'full')

  if (input.securityMode !== 'safe') {
    return {
      allowed: true,
      effectiveNetworkMode: requested,
      requiresApproval: false,
      reason: `Security mode "${input.securityMode}" permits networkMode="${requested}" for ${input.kind}.`,
      ...(requested === 'proxy-only' && input.proxyEndpoint ? { proxyEndpoint: input.proxyEndpoint } : {}),
    }
  }

  if (requested === 'none') {
    return {
      allowed: true,
      effectiveNetworkMode: 'none',
      requiresApproval: false,
      reason: `Safe mode enforces offline execution (networkMode="none") for ${input.kind}.`,
    }
  }

  if (requested === 'proxy-only') {
    if (!input.proxyEndpoint) {
      return {
        allowed: false,
        effectiveNetworkMode: 'none',
        requiresApproval: false,
        reason: `Safe mode requires a configured host proxy endpoint for networkMode="proxy-only" (${input.kind}).`,
      }
    }
    return {
      allowed: true,
      effectiveNetworkMode: 'proxy-only',
      requiresApproval: false,
      proxyEndpoint: input.proxyEndpoint,
      reason: `Safe mode routes ${input.kind} through the host policy proxy (${input.proxyEndpoint.kind}).`,
    }
  }

  // requested === 'full' in safe mode
  if (!input.config?.allowNetworkInSafeMode) {
    return {
      allowed: false,
      effectiveNetworkMode: 'none',
      requiresApproval: true,
      reason: `Safe mode blocks unrestricted outbound network for ${input.kind}; set allowNetworkInSafeMode=true and approve this invocation to allow.`,
    }
  }

  if (!input.networkApproved) {
    return {
      allowed: false,
      effectiveNetworkMode: 'none',
      requiresApproval: true,
      reason: `Safe mode requires explicit user approval before granting outbound network access to ${input.kind}.`,
    }
  }

  return {
    allowed: true,
    effectiveNetworkMode: 'full',
    requiresApproval: false,
    reason: `Safe mode granted explicitly approved outbound network access to ${input.kind}.`,
  }
}

export function resolveExtensionFsMode(
  kind: ExtensionKind,
  securityMode: SecurityMode,
  config?: ExtensionSandboxConfig,
): SandboxFsMode {
  if (config?.fsMode) return config.fsMode
  if (securityMode !== 'safe') return 'none'
  // Plugins emit file changes through host-checked artifacts; keep plugin process FS read-only by default.
  if (kind === 'plugin') return 'read-only'
  return 'workspace-write'
}
