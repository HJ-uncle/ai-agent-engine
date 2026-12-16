import type { SecurityMode } from '../../security/policy-engine.js'

const BASE_KEYS = ['PATH', 'PATHEXT', 'SystemRoot', 'COMSPEC']
const WINDOWS_DIRECTORY_KEYS = ['WINDIR', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP']
const PYTHON_MANAGER_AUTOMATIC_INSTALL = 'PYTHON_MANAGER_AUTOMATIC_INSTALL'
const INTERNAL_RUNTIME_KEYS = new Set([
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
])

const SNAPSHOT_TTL_MS = 60_000
const MAX_SNAPSHOTS_PER_SOURCE = 32

type EnvBinding = [name: string, sourceKey: string]
interface EnvironmentSnapshot {
  env: NodeJS.ProcessEnv
  bindings: EnvBinding[]
  sourceKeys: string[]
  expiresAt: number
}

let environmentSnapshots = new WeakMap<NodeJS.ProcessEnv, Map<string, EnvironmentSnapshot>>()

export function clearCommandEnvironmentCache(): void {
  environmentSnapshots = new WeakMap()
}

export function createCommandEnvironment(mode: SecurityMode, cwd: string, source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const windows = platform === 'win32'
  const fullAccess = mode === 'full-access'
  const key = JSON.stringify([mode, platform, fullAccess ? '' : cwd])
  const now = Date.now()
  let snapshots = environmentSnapshots.get(source)
  if (!snapshots) {
    snapshots = new Map()
    environmentSnapshots.set(source, snapshots)
  }
  const cached = snapshots.get(key)
  const sourceKeys = windows || fullAccess ? Object.keys(source) : []
  // TTL bounds reuse, but changed values (including removed credentials) must
  // take effect immediately. Hits skip sorting and filtering Windows aliases.
  if (cached && now < cached.expiresAt && sourceKeys.length === cached.sourceKeys.length
    && sourceKeys.every((name, index) => name === cached.sourceKeys[index])
    && cached.bindings.every(([name, sourceKey]) => cached.env[name] === source[sourceKey])) {
    return { ...cached.env }
  }

  const bindings: EnvBinding[] = []
  if (fullAccess) {
    for (const name of sourceKeys) {
      const canonical = windows ? name.toUpperCase() : name
      if (!INTERNAL_RUNTIME_KEYS.has(canonical) && !(windows && canonical === PYTHON_MANAGER_AUTOMATIC_INSTALL)) {
        bindings.push([name, name])
      }
    }
  } else if (windows) {
    const aliases = new Map<string, string>()
    // Preserve the previous lexicographic preference when aliases coexist.
    for (const name of sourceKeys) {
      const canonical = name.toUpperCase()
      const previous = aliases.get(canonical)
      if (previous === undefined || name < previous) aliases.set(canonical, name)
    }
    for (const name of [...BASE_KEYS, ...WINDOWS_DIRECTORY_KEYS]) {
      const alias = aliases.get(name.toUpperCase())
      if (alias !== undefined) bindings.push([name, alias])
    }
  } else {
    for (const name of BASE_KEYS) bindings.push([name, name])
  }

  const entries: [string, string | undefined][] = fullAccess ? [] : [['HOME', cwd]]
  for (const [name, sourceKey] of bindings) {
    const value = source[sourceKey]
    if (fullAccess || value !== undefined) entries.push([name, value])
  }
  if (windows) {
    // Python Manager 26.4 may otherwise install a missing runtime during a
    // read-only probe. Explicit `py install` does not use this flag.
    entries.push([PYTHON_MANAGER_AUTOMATIC_INSTALL, 'false'])
  }
  const env: NodeJS.ProcessEnv = Object.fromEntries(entries)
  snapshots.delete(key)
  if (snapshots.size >= MAX_SNAPSHOTS_PER_SOURCE) {
    const oldest = snapshots.keys().next().value
    if (oldest !== undefined) snapshots.delete(oldest)
  }
  snapshots.set(key, { env, bindings, sourceKeys, expiresAt: now + SNAPSHOT_TTL_MS })
  return { ...env }
}
