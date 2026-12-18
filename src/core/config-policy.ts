/**
 * Trust boundary for workspace-owned configuration.
 *
 * A project file is useful for behavior that belongs to the repository, but it
 * must not be allowed to turn a project checkout into an operator policy file.
 * Keep this list deliberately small and share it between the early launch
 * bootstrap and the later runtime-config loader.
 */

import { normalizeReasoningEffort } from './model-capabilities/overrides.js'

const PROJECT_FIELDS = new Set([
  'runtimeProfile',
  'modelStore',
  'configStore',
  'historyBackend',
  'sqliteMode',
  'projectDocMaxBytes',
  'projectDocFallbackFilenames',
  'osmMode',
  'agent',
])

const PROJECT_AGENT_FIELDS = new Set([
  'maxIterations',
  'tokenBudget',
  'contextWindowBudget',
  'historyMaxTokens',
  'toolOutputMaxChars',
])

export const AETHER_CONFIG_ALLOWED_KEYS = [
  'runtimeProfile',
  'configProfile',
  'modelStore',
  'configStore',
  'historyBackend',
  'sqliteMode',
  'sqliteSchema',
  'projectConfigMode',
  'projectDocMaxBytes',
  'projectDocFallbackFilenames',
  'defaultSecurityMode',
  'osmMode',
  'skillsPath',
  'agent',
  'agents',
  'env',
] as const

export const AETHER_AGENT_ALLOWED_KEYS = [
  'maxIterations',
  'tokenBudget',
  'contextWindowBudget',
  'historyMaxTokens',
  'toolOutputMaxChars',
] as const

export const AETHER_AGENTS_ALLOWED_KEYS = [
  'enabled',
  'defaultModel',
  'defaultReasoningEffort',
  'interruptionMessage',
] as const

export const AETHER_PROJECT_ALLOWED_KEYS = [
  'runtimeProfile',
  'modelStore',
  'configStore',
  'historyBackend',
  'sqliteMode',
  'projectDocMaxBytes',
  'projectDocFallbackFilenames',
  'osmMode',
  'agent',
] as const

const AETHER_CONFIG_KEY_SET = new Set<string>(AETHER_CONFIG_ALLOWED_KEYS)
const AETHER_AGENT_KEY_SET = new Set<string>(AETHER_AGENT_ALLOWED_KEYS)
const AETHER_AGENTS_KEY_SET = new Set<string>(AETHER_AGENTS_ALLOWED_KEYS)

const STARTUP_TOP_LEVEL_KEYS = new Set<string>([
  'runtimeProfile',
  'configProfile',
  'modelStore',
  'configStore',
  'historyBackend',
  'sqliteMode',
  'sqliteSchema',
  'projectConfigMode',
  'projectDocMaxBytes',
  'projectDocFallbackFilenames',
  'skillsPath',
])

export const AETHER_CONFIG_FILE_MAX_BYTES = 64 * 1024

export type EditableAetherConfigScope = 'user' | 'project'

/**
 * Keep the file contract inspectable without exporting the mutable Sets. The
 * launch resolver uses the same predicates when it reports configuration
 * drift, so a typo cannot silently look like a valid project setting.
 */
export function isProjectConfigKeyAllowed(key: string): boolean {
  return PROJECT_FIELDS.has(key)
}

export function isProjectAgentConfigKeyAllowed(key: string): boolean {
  return PROJECT_AGENT_FIELDS.has(key)
}

/** Environment values that are behavior-only and safe to scope to a project. */
const PROJECT_ENV_KEYS = new Set([
  'MAX_ITERATIONS',
  'TOKEN_BUDGET',
  'CONTEXT_WINDOW_BUDGET',
  'HISTORY_MAX_TOKENS',
  'TOOL_OUTPUT_MAX_CHARS',
])

export type FileConfigEnvPhase = 'startup' | 'runtime'

export interface FileConfigEnvPolicy {
  key: string
  phase: FileConfigEnvPhase
  /** The value must never be copied from a user/profile file. */
  secret: boolean
  /** A trusted project may set this key; user/profile files may also set it. */
  projectSafe: boolean
}

/**
 * Versioned allowlist for `env` blocks in ~/.aether and profiles.
 *
 * Unknown keys are ignored rather than injected into the Engine process. This
 * keeps a JSON config file from becoming an unrestricted `process.env` write
 * primitive (`NODE_OPTIONS`, `PATH`, preload hooks, credentials, and roots are
 * deliberately absent). Managed settings are an operator boundary and are
 * handled separately by the launch resolver.
 */
const FILE_ENV_POLICIES: readonly FileConfigEnvPolicy[] = [
  // Launch/runtime behavior.
  ...[
    'AETHER_MODEL_STORE', 'AETHER_CONFIG_STORE', 'HISTORY_BACKEND', 'AETHER_SQLITE_MODE',
    'ENABLE_LONG_TERM_MEMORY', 'AETHER_CRON_ENABLED', 'AUDIT_MAINTENANCE_ENABLED',
    'HISTORY_MAINTENANCE_ENABLED', 'AETHER_PROJECT_DOC_MAX_BYTES', 'AETHER_PROJECT_DOC_FALLBACK_FILENAMES',
  ].map(key => ({ key, phase: 'startup' as const, secret: false, projectSafe: false })),
  ...[
    'DEFAULT_SECURITY_MODE', 'OSM_MODE', 'MAX_ITERATIONS', 'TOKEN_BUDGET', 'CONTEXT_WINDOW_BUDGET',
    'HISTORY_MAX_TOKENS', 'TOOL_OUTPUT_MAX_CHARS', 'CMD_TIMEOUT_MS', 'CODE_TOOL_OUTPUT_MAX_CHARS',
    'SUBAGENT_ENABLED', 'SUBAGENT_DEFAULT_MODEL', 'SUBAGENT_REASONING_EFFORT',
    'SUBAGENT_INTERRUPTION_MESSAGE', 'REASONING_EFFORT', 'AUTO_COMPACT_THRESHOLD_RATIO',
    'AUTO_COMPACT_TOKEN_LIMIT', 'COMPRESS_THRESHOLD_RATIO', 'LLM_PROVIDER', 'LLM_PRIMARY_MODEL',
    'LLM_MODEL', 'LLM_SUMMARIZE_MODEL', 'VISION_PROXY_MODEL', 'MODEL_NAME', 'SKILLS_ROOT',
  ].map(key => ({ key, phase: 'runtime' as const, secret: false, projectSafe: PROJECT_ENV_KEYS.has(key) })),
  // Provider endpoints are not credentials, but project files should not be
  // able to redirect a trusted workspace to an arbitrary external service.
  ...[
    'OPENAI_BASE_URL', 'ANTHROPIC_BASE_URL', 'DEEPSEEK_BASE_URL', 'OLLAMA_BASE_URL', 'EMBEDDING_BASE_URL',
  ].map(key => ({ key, phase: 'runtime' as const, secret: false, projectSafe: false })),
] as const

const FILE_ENV_POLICY_BY_KEY = new Map(FILE_ENV_POLICIES.map(policy => [policy.key, policy]))

/** File configuration must never redirect the process's own roots, trust boundary, or credentials. */
const FILE_ENV_FORBIDDEN_KEYS = new Set([
  'WORKSPACE_ROOT',
  'DATA_DIR',
  'AETHER_GLOBAL_DIR',
  'AETHER_ASSOCIATED_DB',
  'AETHER_HISTORY_DATA_DIR',
  'AETHER_ROLLBACK_JOURNAL_FILE',
  'AETHER_CONFIG_PROFILE',
  'AETHER_RUNTIME_PROFILE',
  'AETHER_SQLITE_SCHEMA',
  'AETHER_PROJECT_CONFIG_MODE',
  'AETHER_WORKSPACE_RUNTIME',
  'AETHER_WORKSPACE_IMAGE',
  'AETHER_INSTANCE_TOKEN',
  'AETHER_API_KEY',
  'AUTH_ENABLED',
  'JWT_SECRET',
  'ENCRYPTION_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DEEPSEEK_API_KEY',
  'GEMINI_API_KEY',
  'EMBEDDING_API_KEY',
  'AETHER_DESKTOP_OWNED',
  'AETHER_DESKTOP_PROJECT_CONFIG_ROOT',
  'NODE_OPTIONS',
  'NODE_PATH',
  'PATH',
  'Path',
  'PYTHONPATH',
  'PYTHONHOME',
  'LD_PRELOAD',
  'DYLD_INSERT_LIBRARIES',
  'BASH_ENV',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Strip provider/authentication/path/operator keys from project config. */
export function restrictProjectConfig(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {}
  const result: Record<string, unknown> = {}
  for (const key of PROJECT_FIELDS) {
    if (value[key] === undefined) continue
    if (key === 'agent') {
      if (!isRecord(value.agent)) continue
      const agent: Record<string, unknown> = {}
      for (const agentKey of PROJECT_AGENT_FIELDS) {
        if (value.agent[agentKey] !== undefined) agent[agentKey] = value.agent[agentKey]
      }
      if (Object.keys(agent).length) result.agent = agent
      continue
    }
    result[key] = value[key]
  }
  return result
}



/** Return the schema entry for a file-configurable environment key. */
export function fileConfigEnvPolicy(key: string): FileConfigEnvPolicy | undefined {
  return FILE_ENV_POLICY_BY_KEY.get(key)
}

/** Keep only declared, non-secret user/profile environment overrides. */
export function restrictUserEnv(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => {
    const [key, item] = entry
    return typeof item === 'string' && !FILE_ENV_FORBIDDEN_KEYS.has(key) && FILE_ENV_POLICY_BY_KEY.has(key)
  }))
}

/** Keep only declared behavior keys for a trusted project. */
export function restrictProjectEnv(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => {
    const policy = FILE_ENV_POLICY_BY_KEY.get(entry[0])
    return policy?.projectSafe === true && typeof entry[1] === 'string'
  }))
}

const MANAGED_ENV_FORBIDDEN_KEYS = new Set([
  'WORKSPACE_ROOT', 'DATA_DIR', 'AETHER_GLOBAL_DIR', 'AETHER_ASSOCIATED_DB',
  'AETHER_HISTORY_DATA_DIR', 'AETHER_ROLLBACK_JOURNAL_FILE', 'AETHER_WORKSPACE_BINDINGS_FILE',
  'AETHER_DESKTOP_OWNED', 'AETHER_DESKTOP_PROJECT_CONFIG_ROOT', 'AETHER_ALLOWED_WORKSPACE_ROOTS', 'NODE_OPTIONS', 'NODE_PATH',
  'PATH', 'Path', 'PYTHONPATH', 'PYTHONHOME', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES',
])

/**
 * Operator settings are more capable than a user/project file because they
 * are installed outside the workspace, but they are still a typed contract.
 * Keeping this list explicit prevents `settings.json` from becoming an
 * unrestricted process.env injection point when a new environment variable is
 * added elsewhere in the codebase.
 */
const MANAGED_ENV_ALLOWED_KEYS = new Set([
  ...FILE_ENV_POLICY_BY_KEY.keys(),
  // Launch and server contract.
  'AETHER_RUNTIME_PROFILE', 'AETHER_CONFIG_PROFILE', 'AETHER_SQLITE_SCHEMA',
  'AETHER_PROJECT_CONFIG_MODE', 'AETHER_WORKSPACE_RUNTIME', 'AETHER_WORKSPACE_IMAGE',
  'AETHER_ALLOWED_WORKSPACE_ROOTS', 'AETHER_ENGINE_HOST', 'AETHER_ENGINE_PORT', 'HOST', 'PORT',
  // Authentication, account and provider secrets are operator-only values.
  'AUTH_ENABLED', 'JWT_SECRET', 'ENCRYPTION_KEY', 'AETHER_INSTANCE_TOKEN', 'AETHER_API_KEY',
  'AETHER_ACCOUNT_REGISTRATION', 'AETHER_ACCOUNT_PROVIDERS_JSON', 'AETHER_ACCOUNT_PUBLIC_URL',
  'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY', 'GEMINI_API_KEY',
  'DASHSCOPE_API_KEY', 'QWEN_API_KEY', 'EMBEDDING_API_KEY',
  // Operator-owned integrations and diagnostics.
  'MCP_CONFIG_PATH', 'BASH_PATH', 'LOG_LEVEL', 'QA_LOG_ENABLED', 'QA_LOG_DIR',
  'KNOWLEDGE_DATA_DIR', 'KNOWLEDGE_OCR_LANGUAGE', 'KNOWLEDGE_PDF_OCR_PAGES',
])

export function isFileConfigEnvKeyAllowed(key: string): boolean {
  return !FILE_ENV_FORBIDDEN_KEYS.has(key) && FILE_ENV_POLICY_BY_KEY.has(key)
}

/** Managed settings may inject declared operator variables, but not redirect roots or preload code. */
export function isManagedConfigEnvKeyAllowed(key: string): boolean {
  return !MANAGED_ENV_FORBIDDEN_KEYS.has(key) && MANAGED_ENV_ALLOWED_KEYS.has(key)
}

export function listAllowedFileConfigEnvKeys(scope: EditableAetherConfigScope): string[] {
  if (scope === 'project') return []
  return FILE_ENV_POLICIES
    .filter(policy => isFileConfigEnvKeyAllowed(policy.key))
    .map(policy => policy.key)
    .sort()
}

export interface AetherConfigValidationIssue {
  path: string
  code:
    | 'invalid-root'
    | 'payload-too-large'
    | 'unknown-key'
    | 'disallowed-key'
    | 'invalid-type'
    | 'invalid-value'
    | 'forbidden-env-key'
    | 'unknown-env-key'
  message: string
}

export type AetherConfigValidationResult =
  | { ok: true; value: Record<string, unknown>; requiresRestart: boolean; restartKeys: string[] }
  | { ok: false; issues: AetherConfigValidationIssue[] }

const ENUM_VALUES: Record<string, readonly string[]> = {
  runtimeProfile: ['full', 'cli-lite'],
  modelStore: ['sqlite', 'file', 'file-fallback'],
  configStore: ['sqlite', 'file'],
  historyBackend: ['sqlite', 'jsonl'],
  sqliteMode: ['persistent', 'memory'],
  sqliteSchema: ['full', 'coordination-only'],
  projectConfigMode: ['trusted', 'instructions-only', 'disabled'],
  defaultSecurityMode: ['safe', 'standard', 'full-access'],
  osmMode: ['off', 'balanced', 'methodology', 'max'],
}

const AGENT_INTEGER_BOUNDS: Record<string, readonly [number, number]> = {
  maxIterations: [1, 10_000],
  tokenBudget: [1_000, 100_000_000],
  contextWindowBudget: [4_096, 10_000_000],
  historyMaxTokens: [512, 10_000_000],
  toolOutputMaxChars: [256, 1_000_000],
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/

function validateIntegerInRange(
  value: unknown,
  min: number,
  max: number,
  fieldPath: string,
  issues: AetherConfigValidationIssue[],
): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    issues.push({ path: fieldPath, code: 'invalid-type', message: `${fieldPath} must be an integer` })
    return undefined
  }
  if (value < min || value > max) {
    issues.push({ path: fieldPath, code: 'invalid-value', message: `${fieldPath} must be between ${min} and ${max}` })
    return undefined
  }
  return value
}

/**
 * Strictly validate an editable user or project `aether.json` document before
 * writing it to disk. Keeps the same key/env trust boundaries as runtime launch.
 */
export function validateAetherConfigDocument(
  scope: EditableAetherConfigScope,
  value: unknown,
): AetherConfigValidationResult {
  const issues: AetherConfigValidationIssue[] = []
  if (!isRecord(value)) {
    return {
      ok: false,
      issues: [{ path: '$', code: 'invalid-root', message: 'aether.json root must be a JSON object' }],
    }
  }

  let serializedBytes = 0
  try {
    serializedBytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
  } catch {
    return {
      ok: false,
      issues: [{ path: '$', code: 'invalid-root', message: 'aether.json must be JSON-serializable' }],
    }
  }
  if (serializedBytes > AETHER_CONFIG_FILE_MAX_BYTES) {
    return {
      ok: false,
      issues: [{ path: '$', code: 'payload-too-large', message: `aether.json exceeds ${AETHER_CONFIG_FILE_MAX_BYTES} bytes` }],
    }
  }

  const normalized: Record<string, unknown> = {}
  const restartKeys: string[] = []

  for (const [key, raw] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      issues.push({ path: key, code: 'disallowed-key', message: `Key ${key} is not allowed` })
      continue
    }
    if (!AETHER_CONFIG_KEY_SET.has(key)) {
      issues.push({ path: key, code: 'unknown-key', message: `Unknown config key: ${key}` })
      continue
    }
    if (scope === 'project' && !isProjectConfigKeyAllowed(key)) {
      issues.push({ path: key, code: 'disallowed-key', message: `Project aether.json does not allow key: ${key}` })
      continue
    }
    if (raw === undefined) continue

    if (STARTUP_TOP_LEVEL_KEYS.has(key)) restartKeys.push(key)

    if (key in ENUM_VALUES) {
      if (typeof raw !== 'string') {
        issues.push({ path: key, code: 'invalid-type', message: `${key} must be a string` })
        continue
      }
      const trimmed = raw.trim()
      const allowed = ENUM_VALUES[key]
      if (!allowed.includes(trimmed)) {
        issues.push({ path: key, code: 'invalid-value', message: `${key} must be one of: ${allowed.join(', ')}` })
        continue
      }
      normalized[key] = trimmed
      continue
    }

    if (key === 'configProfile') {
      if (typeof raw !== 'string') {
        issues.push({ path: key, code: 'invalid-type', message: 'configProfile must be a string' })
        continue
      }
      const trimmed = raw.trim()
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(trimmed)) {
        issues.push({ path: key, code: 'invalid-value', message: 'configProfile must match /^[A-Za-z0-9_-]{1,64}$/' })
        continue
      }
      normalized[key] = trimmed
      continue
    }

    if (key === 'projectDocMaxBytes') {
      const parsed = validateIntegerInRange(raw, 1024, 1024 * 1024, key, issues)
      if (parsed !== undefined) normalized[key] = parsed
      continue
    }

    if (key === 'projectDocFallbackFilenames') {
      if (!Array.isArray(raw)) {
        issues.push({ path: key, code: 'invalid-type', message: 'projectDocFallbackFilenames must be an array of .md filenames' })
        continue
      }
      if (raw.length === 0 || raw.length > 16) {
        issues.push({ path: key, code: 'invalid-value', message: 'projectDocFallbackFilenames must contain 1 to 16 filenames' })
        continue
      }
      const cleaned: string[] = []
      for (let i = 0; i < raw.length; i++) {
        const entry = raw[i]
        if (typeof entry !== 'string') {
          issues.push({ path: `${key}[${i}]`, code: 'invalid-type', message: `${key}[${i}] must be a string` })
          continue
        }
        const trimmed = entry.trim()
        if (!/^[A-Za-z0-9_.-]{1,128}\.md$/i.test(trimmed)) {
          issues.push({ path: `${key}[${i}]`, code: 'invalid-value', message: `${key}[${i}] must be a valid .md filename` })
          continue
        }
        if (!cleaned.includes(trimmed)) cleaned.push(trimmed)
      }
      if (cleaned.length > 0) normalized[key] = cleaned
      continue
    }

    if (key === 'skillsPath') {
      if (typeof raw !== 'string') {
        issues.push({ path: key, code: 'invalid-type', message: 'skillsPath must be a string' })
        continue
      }
      const trimmed = raw.trim()
      if (!trimmed || trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) {
        issues.push({ path: key, code: 'invalid-value', message: 'skillsPath must be a non-empty path string (<= 512 chars)' })
        continue
      }
      normalized[key] = trimmed
      continue
    }

    if (key === 'agent') {
      if (!isRecord(raw)) {
        issues.push({ path: 'agent', code: 'invalid-type', message: 'agent must be a JSON object' })
        continue
      }
      const agentOut: Record<string, number> = {}
      for (const [agentKey, agentVal] of Object.entries(raw)) {
        const fieldPath = `agent.${agentKey}`
        if (!AETHER_AGENT_KEY_SET.has(agentKey)) {
          issues.push({ path: fieldPath, code: 'unknown-key', message: `Unknown agent config key: ${fieldPath}` })
          continue
        }
        if (scope === 'project' && !isProjectAgentConfigKeyAllowed(agentKey)) {
          issues.push({ path: fieldPath, code: 'disallowed-key', message: `Project aether.json does not allow key: ${fieldPath}` })
          continue
        }
        if (agentVal === undefined) continue
        const [min, max] = AGENT_INTEGER_BOUNDS[agentKey]
        const parsed = validateIntegerInRange(agentVal, min, max, fieldPath, issues)
        if (parsed !== undefined) agentOut[agentKey] = parsed
      }
      if (Object.keys(agentOut).length > 0) normalized.agent = agentOut
      continue
    }

    if (key === 'agents') {
      if (!isRecord(raw)) {
        issues.push({ path: 'agents', code: 'invalid-type', message: 'agents must be a JSON object' })
        continue
      }
      const agentsOut: Record<string, unknown> = {}
      for (const [agentsKey, agentsVal] of Object.entries(raw)) {
        const fieldPath = `agents.${agentsKey}`
        if (!AETHER_AGENTS_KEY_SET.has(agentsKey)) {
          issues.push({ path: fieldPath, code: 'unknown-key', message: `Unknown agents config key: ${fieldPath}` })
          continue
        }
        if (agentsVal === undefined) continue
        if (agentsKey === 'enabled') {
          if (typeof agentsVal !== 'boolean') {
            issues.push({ path: fieldPath, code: 'invalid-type', message: `${fieldPath} must be a boolean` })
          } else {
            agentsOut.enabled = agentsVal
          }
        } else if (agentsKey === 'defaultModel') {
          if (typeof agentsVal !== 'string' || !agentsVal.trim() || agentsVal.trim().length > 256 || CONTROL_CHAR_RE.test(agentsVal)) {
            issues.push({ path: fieldPath, code: 'invalid-value', message: `${fieldPath} must be a non-empty model string` })
          } else {
            agentsOut.defaultModel = agentsVal.trim()
          }
        } else if (agentsKey === 'defaultReasoningEffort') {
          const effort = normalizeReasoningEffort(agentsVal)
          if (!effort) {
            issues.push({ path: fieldPath, code: 'invalid-value', message: `${fieldPath} must be 1–64 chars of letters, digits, or . _ : -` })
          } else {
            agentsOut.defaultReasoningEffort = effort
          }
        } else if (agentsKey === 'interruptionMessage') {
          if (typeof agentsVal !== 'string' || agentsVal.length > 2000) {
            issues.push({ path: fieldPath, code: 'invalid-value', message: `${fieldPath} must be a string (<= 2000 chars)` })
          } else {
            agentsOut.interruptionMessage = agentsVal
          }
        }
      }
      if (Object.keys(agentsOut).length > 0) normalized.agents = agentsOut
      continue
    }

    if (key === 'env') {
      if (!isRecord(raw)) {
        issues.push({ path: 'env', code: 'invalid-type', message: 'env must be a JSON object of string key/value pairs' })
        continue
      }
      const envOut: Record<string, string> = {}
      for (const [envKey, envVal] of Object.entries(raw)) {
        const fieldPath = `env.${envKey}`
        if (FILE_ENV_FORBIDDEN_KEYS.has(envKey)) {
          issues.push({ path: fieldPath, code: 'forbidden-env-key', message: `${fieldPath} is forbidden in aether.json (credentials, roots, or runtime hooks cannot be configured here)` })
          continue
        }
        if (!isFileConfigEnvKeyAllowed(envKey)) {
          issues.push({ path: fieldPath, code: 'unknown-env-key', message: `${fieldPath} is not in the aether.json env allowlist` })
          continue
        }
        if (typeof envVal !== 'string') {
          issues.push({ path: fieldPath, code: 'invalid-type', message: `${fieldPath} must be a string` })
          continue
        }
        if (envVal.length > 4096 || envVal.includes('\0')) {
          issues.push({ path: fieldPath, code: 'invalid-value', message: `${fieldPath} must be a valid string (<= 4096 chars, no NUL bytes)` })
          continue
        }
        envOut[envKey] = envVal
        if (fileConfigEnvPolicy(envKey)?.phase === 'startup') {
          restartKeys.push(fieldPath)
        }
      }
      if (Object.keys(envOut).length > 0) normalized.env = envOut
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues }
  }

  const dedupedRestartKeys = [...new Set(restartKeys)].sort()
  return {
    ok: true,
    value: normalized,
    requiresRestart: dedupedRestartKeys.length > 0,
    restartKeys: dedupedRestartKeys,
  }
}

/** Return startup-phase keys that differ between previous and next aether.json documents. */
export function collectChangedStartupKeys(
  previous: Record<string, unknown> | null,
  next: Record<string, unknown>,
): string[] {
  const prev = previous ?? {}
  const changed = new Set<string>()
  for (const key of STARTUP_TOP_LEVEL_KEYS) {
    if (JSON.stringify(prev[key]) !== JSON.stringify(next[key])) {
      changed.add(key)
    }
  }
  const prevEnv = isRecord(prev.env) ? prev.env : {}
  const nextEnv = isRecord(next.env) ? next.env : {}
  const envKeys = new Set([...Object.keys(prevEnv), ...Object.keys(nextEnv)])
  for (const envKey of envKeys) {
    if (fileConfigEnvPolicy(envKey)?.phase !== 'startup') continue
    if (prevEnv[envKey] !== nextEnv[envKey]) {
      changed.add(`env.${envKey}`)
    }
  }
  return [...changed].sort()
}

/** Strip forbidden/secret env entries before returning a hand-edited file to the UI. */
export function sanitizeAetherConfigForRead(raw: Record<string, unknown>): {
  config: Record<string, unknown>
  redactedEnvKeys: string[]
} {
  const redactedEnvKeys: string[] = []
  const out: Record<string, unknown> = { ...raw }
  if (isRecord(raw.env)) {
    const safeEnv: Record<string, unknown> = {}
    for (const [envKey, envVal] of Object.entries(raw.env)) {
      if (!isFileConfigEnvKeyAllowed(envKey)) {
        redactedEnvKeys.push(envKey)
      } else {
        safeEnv[envKey] = envVal
      }
    }
    if (Object.keys(safeEnv).length > 0) {
      out.env = safeEnv
    } else {
      delete out.env
    }
  }
  return { config: out, redactedEnvKeys: redactedEnvKeys.sort() }
}
