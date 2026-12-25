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
  /^AETHER_/i,
  /^ENGINE_.*(?:TOKEN|SECRET|KEY|PASSWORD)/i,
  /^DYLD_/i,
  /_API_KEY$/i,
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

function isBroadOrSensitiveToolchainDir(
  dir: string,
  platform: NodeJS.Platform,
  sensitiveRoots: readonly string[],
): boolean {
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  const resolved = pathMod.resolve(dir).replace(/[\\/]+$/, '') || (platform === 'win32' ? dir : '/')
  const cmp = platform === 'win32' ? resolved.toLowerCase() : resolved
  const sep = platform === 'win32' ? '\\' : '/'

  if (platform === 'win32') {
    if (/^[a-z]:$/i.test(cmp)) return true
    const systemRoot = (process.env.SystemRoot || 'C:\\Windows').replace(/[\\/]+$/, '').toLowerCase()
    if (cmp === systemRoot || cmp.startsWith(`${systemRoot}\\`)) return true
    const home = os.homedir().replace(/[\\/]+$/, '').toLowerCase()
    if (home && cmp === home) return true
    const usersDir = home ? path.win32.dirname(home).toLowerCase() : ''
    if (usersDir && cmp === usersDir) return true
    const programFiles = (process.env.ProgramFiles || 'C:\\Program Files').replace(/[\\/]+$/, '').toLowerCase()
    const programFilesX86 = (process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)').replace(/[\\/]+$/, '').toLowerCase()
    const programData = (process.env.ProgramData || 'C:\\ProgramData').replace(/[\\/]+$/, '').toLowerCase()
    if (cmp === programFiles || cmp === programFilesX86 || cmp === programData) return true
    const appData = (process.env.APPDATA || '').replace(/[\\/]+$/, '').toLowerCase()
    const localAppData = (process.env.LOCALAPPDATA || '').replace(/[\\/]+$/, '').toLowerCase()
    if ((appData && cmp === appData) || (localAppData && cmp === localAppData)) return true
  } else {
    const broadPosix = new Set([
      '/',
      '/home',
      '/Users',
      '/root',
      '/etc',
      '/var',
      '/tmp',
      '/private',
      '/private/tmp',
      '/private/var',
      '/private/etc',
      '/dev',
      '/proc',
      '/sys',
    ])
    if (broadPosix.has(cmp)) return true
    const home = os.homedir().replace(/\/+$/, '')
    if (home && cmp === home) return true
  }

  for (const sensitive of sensitiveRoots) {
    const normSens = (platform === 'win32' ? sensitive.toLowerCase() : sensitive).replace(/[\\/]+$/, '')
    if (!normSens) continue
    if (cmp === normSens || cmp.startsWith(`${normSens}${sep}`)) return true
  }
  return false
}

function expandNarrowToolchainDir(dir: string, platform: NodeJS.Platform): string {
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  const norm = pathMod.resolve(dir).replace(/[\\/]+$/, '')
  if (platform !== 'win32') return norm
  const lower = norm.toLowerCase()
  const base = path.win32.basename(lower)
  const parent = path.win32.dirname(norm)
  const parentBase = path.win32.basename(parent).toLowerCase()

  if (parentBase === 'win32-x64' && path.win32.basename(path.win32.dirname(parent)).toLowerCase() === 'toolchains') {
    return parent
  }
  if (
    (base === 'cmd' || base === 'bin') &&
    (fs.existsSync(path.win32.join(parent, 'mingw64')) ||
      fs.existsSync(path.win32.join(parent, 'ucrt64')) ||
      fs.existsSync(path.win32.join(parent, 'usr')))
  ) {
    return parent
  }
  if (base === 'scripts' && fs.existsSync(path.win32.join(parent, 'python.exe'))) {
    return parent
  }
  return norm
}

function tryRealpath(target: string): string | undefined {
  try {
    return fs.realpathSync(target)
  } catch {
    return undefined
  }
}

/**
 * Cross-platform collector for narrow read-only toolchain directories required by
 * sandboxed commands (from PATH, process.execPath, and resolved command including realpathSync).
 * Strictly excludes `/`, drive roots, `$HOME`, sensitive directories, and broad system directories.
 */
export function collectToolchainRoDirs(
  env: NodeJS.ProcessEnv,
  command?: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const windows = platform === 'win32'
  const pathMod = windows ? path.win32 : path.posix
  const delimiter = windows ? ';' : ':'
  const sensitiveRoots = defaultSensitiveDenyReadPaths()
  const candidates: string[] = []

  const addFileOrDirWithRealpath = (raw: string | undefined, isFileHint = false): void => {
    if (!raw || !raw.trim()) return
    const cleaned = raw.trim().replace(/^"(.*)"$/, '$1')
    if (!pathMod.isAbsolute(cleaned)) return
    const baseDir = isFileHint ? pathMod.dirname(cleaned) : cleaned
    candidates.push(expandNarrowToolchainDir(baseDir, platform))
    const real = tryRealpath(cleaned)
    if (real && real !== cleaned) {
      const realDir = isFileHint ? pathMod.dirname(real) : real
      candidates.push(expandNarrowToolchainDir(realDir, platform))
    }
  }

  if (process.execPath) {
    addFileOrDirWithRealpath(process.execPath, true)
  }

  const lookupEnv = (name: string): string | undefined => {
    if (!windows) return env[name]
    const key = Object.keys(env).find(k => k.toUpperCase() === name.toUpperCase())
    return key ? env[key] : undefined
  }

  const officeRoot = lookupEnv('AETHER_OFFICE_RUNTIME_ROOT')
  if (officeRoot) addFileOrDirWithRealpath(officeRoot, false)
  const rgPath = lookupEnv('AETHER_RG_PATH')
  if (rgPath) addFileOrDirWithRealpath(rgPath, true)

  const rawPath = lookupEnv('PATH')
  const pathEntries: string[] = []
  if (rawPath) {
    for (const rawEntry of rawPath.split(delimiter)) {
      const cleaned = rawEntry.trim().replace(/^"(.*)"$/, '$1')
      if (!cleaned || !pathMod.isAbsolute(cleaned)) continue
      pathEntries.push(cleaned)
      addFileOrDirWithRealpath(cleaned, false)
    }
  }

  if (command && command.trim()) {
    const trimmedCmd = command.trim()
    if (pathMod.isAbsolute(trimmedCmd)) {
      addFileOrDirWithRealpath(trimmedCmd, true)
    } else if (pathEntries.length > 0) {
      const exts = windows
        ? (/\.(?:com|exe|cmd|bat)$/i.test(trimmedCmd)
          ? ['']
          : (lookupEnv('PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(ext => /^\.(?:com|exe|cmd|bat)$/i.test(ext)))
        : ['']
      outer: for (const dir of pathEntries) {
        for (const ext of exts) {
          const probe = pathMod.join(dir, trimmedCmd + ext)
          try {
            if (fs.statSync(probe).isFile()) {
              addFileOrDirWithRealpath(probe, true)
              break outer
            }
          } catch {
            // continue probing PATH
          }
        }
      }
    }
  }

  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of candidates) {
    if (!raw) continue
    let resolved: string
    try {
      resolved = pathMod.resolve(raw).replace(/[\\/]+$/, '')
    } catch {
      continue
    }
    if (!resolved || isBroadOrSensitiveToolchainDir(resolved, platform, sensitiveRoots)) continue
    if (!fs.existsSync(resolved)) continue
    try {
      const st = fs.statSync(resolved)
      if (!st.isDirectory()) resolved = pathMod.dirname(resolved)
    } catch {
      continue
    }
    if (isBroadOrSensitiveToolchainDir(resolved, platform, sensitiveRoots)) continue
    const key = windows ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    result.push(resolved)
  }
  return result
}

export interface ApplyCommandSandboxEnvOptions {
  workspaceRoot?: string
  readOnly: boolean
  cacheLayout?: WorkspaceSandboxCacheLayout
  platform?: NodeJS.Platform
  scratchDir?: string
  proxyEnv?: Record<string, string>
}

/**
 * Prepare a sanitized, cache-redirected environment for OS-sandboxed shell commands:
 * - Filters out forbidden runtime/injection/secret keys via `isForbiddenSandboxEnvKey()`.
 * - Redirects package/toolchain caches into workspace-scoped `.ae/sandbox-cache/command/<hash>`.
 * - Sets `GIT_OPTIONAL_LOCKS=0` in read-only mode to prevent spurious index lock failures.
 * - On Windows, redirects `HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA` into the isolated cache/scratch dir.
 */
export function applyCommandSandboxEnv(
  baseEnv: NodeJS.ProcessEnv,
  opts: ApplyCommandSandboxEnvOptions,
): NodeJS.ProcessEnv {
  const platform = opts.platform ?? process.platform
  const windows = platform === 'win32'
  const pathMod = windows ? path.win32 : path.posix
  const env: NodeJS.ProcessEnv = {}

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (isForbiddenSandboxEnvKey(key)) continue
    env[key] = value
  }

  const setEnv = (name: string, value: string): void => {
    if (windows) {
      const upper = name.toUpperCase()
      for (const existing of Object.keys(env)) {
        if (existing.toUpperCase() === upper && existing !== name) {
          delete env[existing]
        }
      }
    }
    env[name] = value
  }

  const cacheLayout = opts.cacheLayout ?? resolveWorkspaceSandboxCache({
    kind: 'command',
    workspaceRoot: opts.workspaceRoot,
    readOnly: opts.readOnly,
  })

  setEnv('NPM_CONFIG_CACHE', cacheLayout.npmCacheDir)
  setEnv('PIP_CACHE_DIR', cacheLayout.pipCacheDir)
  setEnv('XDG_CACHE_HOME', cacheLayout.xdgCacheDir)
  setEnv('COREPACK_HOME', pathMod.join(cacheLayout.xdgCacheDir, 'corepack'))
  setEnv('UV_CACHE_DIR', pathMod.join(cacheLayout.xdgCacheDir, 'uv'))
  setEnv('TS_NODE_CACHE_DIRECTORY', pathMod.join(cacheLayout.xdgCacheDir, 'ts-node'))

  if (opts.readOnly) {
    setEnv('GIT_OPTIONAL_LOCKS', '0')
  }

  if (windows) {
    const isolatedRoot = opts.scratchDir ?? cacheLayout.tmpDir
    const appDataRoaming = pathMod.join(isolatedRoot, 'appdata-roaming')
    const appDataLocal = pathMod.join(isolatedRoot, 'appdata-local')
    setEnv('HOME', isolatedRoot)
    setEnv('USERPROFILE', isolatedRoot)
    setEnv('APPDATA', appDataRoaming)
    // Redirect LOCALAPPDATA only when we own a writable persistent cache dir;
    // in read-only or runner-managed --sandbox-temp-dir modes, keep host LOCALAPPDATA intact
    // so AppContainer's AC\Temp and runner-owned temp directory remain writable and cleanly removable.
    if (!opts.readOnly && !opts.scratchDir) {
      for (const dir of [appDataRoaming, appDataLocal]) {
        if (!fs.existsSync(dir)) {
          try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch { /* best-effort */ }
        }
      }
      setEnv('LOCALAPPDATA', appDataLocal)
    }
  }

  if (opts.proxyEnv) {
    for (const [key, value] of Object.entries(opts.proxyEnv)) {
      if (value === undefined || isForbiddenSandboxEnvKey(key)) continue
      setEnv(key, value)
    }
  }

  return env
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
