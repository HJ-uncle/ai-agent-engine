/**
 * Trust boundary for workspace-owned configuration.
 *
 * A project file is useful for behavior that belongs to the repository, but it
 * must not be allowed to turn a project checkout into an operator policy file.
 * Keep this list deliberately small and share it between the early launch
 * bootstrap and the later runtime-config loader.
 */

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
