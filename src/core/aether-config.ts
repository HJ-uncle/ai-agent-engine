/**
 * Aether Engine 统一项目配置目录（.ae/）加载器
 *
 * 目录约定（对标 Claude Code 的 .claude/、Codex 的 .codex/）：
 *
 *   <project>/.ae/
 *   ├── aether.json   项目级配置基线（可 git 提交，团队共享）
 *   ├── mcp.json      项目级 MCP servers
 *   ├── skills/       项目级技能包
 *   └── AE.md         项目上下文说明（自动注入 system prompt）
 *
 *   ~/.aether/        用户级配置（全局技能/AE.md/aether.json，优先级低于项目级）
 *
 * 稳定启动配置按字段合并：受管 requirement 是不可降级的约束，受管
 * default 允许显式 CLI/环境覆盖；其余普通值按以下顺序（低 → 高）解析：
 *   内置默认 → ~/.aether/aether.json → ~/.aether/profiles/<name>.json
 *   → <project>/.ae/aether.json → 显式 CLI/环境变量
 *
 * 运行中的 settings.json 只承载可变运行设置；它不能重定向启动契约，
 * 也不能覆盖受管或显式启动值。这样配置文件、Engine、CLI 和 Desktop
 * 对同一个字段会有唯一且可解释的来源。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { logger } from '../observability/index.js'
import { firstExistingProjectDataPath, projectDataPath } from './project-storage.js'
import { DEFAULT_PROJECT_DOC_FALLBACK_FILENAMES, MANAGED_KEYS } from './runtime-profile.js'
import type { ProjectConfigMode, RuntimeConfigStore, RuntimeHistoryBackend, RuntimeModelStore, RuntimeProfile, RuntimeSqliteSchema, SqliteMode } from './runtime-profile.js'
import { isFileConfigEnvKeyAllowed, isManagedConfigEnvKeyAllowed, restrictProjectConfig, restrictProjectEnv, restrictUserEnv } from './config-policy.js'

// ─── 配置结构 ─────────────────────────────────────────────────────────────────

export interface AetherAgentConfig {
  /** 单次会话最大 ReAct 迭代数（→ MAX_ITERATIONS） */
  maxIterations?: number
  /** 单次请求 Token 预算（→ TOKEN_BUDGET） */
  tokenBudget?: number
  /** 单次上下文窗口预算，默认 268000（→ CONTEXT_WINDOW_BUDGET）；不修改模型能力 */
  contextWindowBudget?: number
  /** 历史消息保留 Token 上限（→ HISTORY_MAX_TOKENS） */
  historyMaxTokens?: number
  /** 工具输出截断长度（→ TOOL_OUTPUT_MAX_CHARS） */
  toolOutputMaxChars?: number
}

export interface AetherAgentsConfig {
  /** Disable all subagent creation while keeping existing runs inspectable. */
  enabled?: boolean
  /** Default model and reasoning level for children without an explicit choice. */
  defaultModel?: string
  defaultReasoningEffort?: string
  /** Optional operator/user-facing interruption guidance. */
  interruptionMessage?: string
}

export interface AetherDesktopCuaConfig {
  /** Enable controlled Windows Desktop CUA tools (default: false; win32 only). */
  enabled?: boolean
  /** Optional process name allowlist (e.g. ['notepad.exe', 'code.exe']) for action tools. */
  allowedProcesses?: string[]
  /** Minimum interval in milliseconds between desktop action tool calls (default: 250). */
  minIntervalMs?: number
  /** Maximum desktop action tool calls per 60s sliding window (default: 30). */
  maxActionsPerMinute?: number
}

export interface AetherConfig {
  /** Shared Engine launch profile: full or cli-lite. */
  runtimeProfile?: RuntimeProfile
  /** File or SQLite model backend. */
  modelStore?: RuntimeModelStore
  /** File or SQLite mutable system settings backend. */
  configStore?: RuntimeConfigStore
  /** JSONL or SQLite conversation history backend. */
  historyBackend?: RuntimeHistoryBackend
  /** Optional in-memory mode for legacy/optional SQLite adapters. */
  sqliteMode?: SqliteMode
  /** Physical schema for the associated SQLite store; not a project-owned setting. */
  sqliteSchema?: RuntimeSqliteSchema
  /** Trust mode for workspace-owned aether.json. User/operator controlled only. */
  projectConfigMode?: ProjectConfigMode
  /** Named user profile under ~/.aether/profiles/<name>.json. */
  configProfile?: string
  /** Maximum combined bytes loaded from layered project instruction files. */
  projectDocMaxBytes?: number
  /** Fallback instruction filenames after AE.md at each directory level. */
  projectDocFallbackFilenames?: string[]
  /** 默认安全模式：safe | standard | full-access（→ DEFAULT_SECURITY_MODE） */
  defaultSecurityMode?: 'safe' | 'standard' | 'full-access'
  /** OSM 能力档位：off | balanced | methodology | max（→ OSM_MODE） */
  osmMode?: 'off' | 'balanced' | 'methodology' | 'max'
  /** 技能根目录覆盖（→ SKILLS_ROOT），默认自动探测 .ae/skills → .aether/skills → SKILLs/ */
  skillsPath?: string
  agent?: AetherAgentConfig
  agents?: AetherAgentsConfig
  desktopCua?: AetherDesktopCuaConfig
  /** 任意额外的环境变量覆盖（常用于企业受管配置强制注入 API_KEY 等） */
  env?: Record<string, string>
}

// ─── 文件定位 ─────────────────────────────────────────────────────────────────

export function getProjectAetherDir(projectRoot = process.cwd()): string {
  return projectDataPath(projectRoot)
}

export function getUserAetherDir(): string {
  // Packaged hosts provide an installation-owned writable global directory so
  // the engine never reads a developer's home configuration from a read-only
  // application launch. Development keeps the historical ~/.aether default.
  return process.env.AETHER_GLOBAL_DIR
    ? path.resolve(process.env.AETHER_GLOBAL_DIR)
    : path.join(os.homedir(), '.aether')
}

export function getManagedAetherDir(): string {
  if (process.platform === 'win32') {
    return path.join(process.env.PROGRAMDATA || 'C:\\ProgramData', 'Aether')
  } else if (process.platform === 'darwin') {
    return '/Library/Application Support/Aether'
  } else {
    return '/etc/aether'
  }
}

function readAetherJson(dir: string, filename = 'aether.json'): Partial<AetherConfig> | null {
  const file = path.join(dir, filename)
  if (!fs.existsSync(file)) return null
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<AetherConfig>
  } catch {
    // A JSON parser error can quote a fragment of the file, including credentials.
    logger.warn({ file }, `aether-config: failed to parse ${filename}, ignored`)
    return null
  }
}

function profileName(value: string | undefined): string | undefined {
  const name = value?.trim()
  return name && /^[A-Za-z0-9_-]{1,64}$/.test(name) ? name : undefined
}

function readUserProfile(dir: string): Partial<AetherConfig> | null {
  const selected = profileName(process.env.AETHER_CONFIG_PROFILE)
  if (!selected) return null
  const candidates = [
    path.join(dir, 'profiles', `${selected}.json`),
    path.join(dir, `${selected}.config.json`),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return readAetherJson(path.dirname(candidate), path.basename(candidate))
  }
  return null
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function sanitizeFileConfig(value: Partial<AetherConfig>, env: Record<string, string>): Partial<AetherConfig> {
  if (Object.keys(env).length === 0) {
    const { env: _ignored, ...rest } = value
    return rest
  }
  return { ...value, env }
}

/** 深合并（仅一层 agent 子对象；undefined 字段不覆盖） */
function mergeConfig(base: Partial<AetherConfig>, override: Partial<AetherConfig>): Partial<AetherConfig> {
  const merged: Partial<AetherConfig> = { ...base }
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue
    if ((k === 'agent' || k === 'agents' || k === 'desktopCua') && isPlainObject(v) && isPlainObject(merged[k])) {
      ;(merged as Record<string, unknown>)[k] = { ...(merged[k] as Record<string, unknown>), ...v }
    } else {
      ;(merged as Record<string, unknown>)[k] = v
    }
  }
  return merged
}

// ─── 对外 API ─────────────────────────────────────────────────────────────────

/**
 * 加载并合并用户级 + 项目级 aether.json（项目级优先）。
 * 文件不存在时返回空对象，零配置即可启动。
 */
export function loadAetherConfig(projectRoot = process.cwd(), userDir = getUserAetherDir()): Partial<AetherConfig> {
  const userCfg = readAetherJson(userDir)
  const profileCfg = readUserProfile(userDir)
  const projectCfg = projectConfigAllowsLaunchConfig(userCfg, profileCfg)
    ? readAetherJson(path.dirname(firstExistingProjectDataPath(projectRoot, 'aether.json')))
    : null
  const safeProjectCfg = projectCfg ? restrictProjectConfig(projectCfg) as Partial<AetherConfig> : null
  if (!userCfg && !profileCfg && !safeProjectCfg) return {}
  let cfg: Partial<AetherConfig> = {}
  if (userCfg) cfg = mergeConfig(cfg, sanitizeFileConfig(userCfg, restrictUserEnv(userCfg.env)))
  if (profileCfg) cfg = mergeConfig(cfg, sanitizeFileConfig(profileCfg, restrictUserEnv(profileCfg.env)))
  if (safeProjectCfg) cfg = mergeConfig(cfg, sanitizeFileConfig(safeProjectCfg, restrictProjectEnv(safeProjectCfg.env)))
  return cfg
}

/**
 * 将 aether.json 的显式字段写入 process.env（覆盖 .env，被 DB 同步覆盖）。
 * 必须在 skillsRegistry.start() 与 systemConfigStore DB 同步之前调用。
 */
/** 记录受管配置覆盖了哪些键，防止 UI 篡改（与 runtime-profile 共享同一集合） */
export { MANAGED_KEYS }

export function applyAetherConfigToEnv(cfg: Partial<AetherConfig>, isManaged = false): string[] {
  const applied: string[] = []
  const setEnv = (key: string, value: string | undefined, force = isManaged) => {
    if (value === undefined) return
    // Explicit launcher values are the highest local authority. Managed
    // settings are the only layer allowed to intentionally replace them.
    if (!force && process.env[key] !== undefined && process.env[key] !== '') return
    process.env[key] = value
    applied.push(key)
    if (isManaged) {
      MANAGED_KEYS.add(key)
    }
  }

  // Runtime profile is a launch contract. A caller that explicitly selected
  // one (for example the CLI child process) must not be silently changed by a
  // project file loaded later in startup.
  if (process.env.AETHER_RUNTIME_PROFILE === undefined) setEnv('AETHER_RUNTIME_PROFILE', cfg.runtimeProfile)
  setEnv('AETHER_MODEL_STORE', cfg.modelStore)
  setEnv('AETHER_CONFIG_STORE', cfg.configStore)
  setEnv('HISTORY_BACKEND', cfg.historyBackend)
  setEnv('AETHER_SQLITE_MODE', cfg.sqliteMode)
  setEnv('AETHER_SQLITE_SCHEMA', cfg.sqliteSchema)
  setEnv('AETHER_PROJECT_CONFIG_MODE', cfg.projectConfigMode)
  setEnv('AETHER_CONFIG_PROFILE', cfg.configProfile)
  if (cfg.projectDocMaxBytes !== undefined && Number.isInteger(cfg.projectDocMaxBytes)) {
    setEnv('AETHER_PROJECT_DOC_MAX_BYTES', String(Math.min(Math.max(cfg.projectDocMaxBytes, 1024), 1024 * 1024)))
  }
  if (cfg.projectDocFallbackFilenames !== undefined) {
    const filenames = cfg.projectDocFallbackFilenames
      .filter((value): value is string => typeof value === 'string')
      .map(value => value.trim())
      .filter(value => /^[A-Za-z0-9_.-]{1,128}\.md$/i.test(value))
    setEnv('AETHER_PROJECT_DOC_FALLBACK_FILENAMES', JSON.stringify(filenames.length ? [...new Set(filenames)] : [...DEFAULT_PROJECT_DOC_FALLBACK_FILENAMES]))
  }
  setEnv('DEFAULT_SECURITY_MODE', cfg.defaultSecurityMode)
  setEnv('OSM_MODE', cfg.osmMode)
  setEnv('SKILLS_ROOT', cfg.skillsPath)
  setEnv('MAX_ITERATIONS', cfg.agent?.maxIterations?.toString())
  setEnv('TOKEN_BUDGET', cfg.agent?.tokenBudget?.toString())
  setEnv('CONTEXT_WINDOW_BUDGET', cfg.agent?.contextWindowBudget?.toString())
  setEnv('HISTORY_MAX_TOKENS', cfg.agent?.historyMaxTokens?.toString())
  setEnv('TOOL_OUTPUT_MAX_CHARS', cfg.agent?.toolOutputMaxChars?.toString())
  if (cfg.desktopCua?.enabled !== undefined) {
    setEnv('AETHER_DESKTOP_CUA_ENABLED', cfg.desktopCua.enabled ? '1' : '0')
  }
  if (Array.isArray(cfg.desktopCua?.allowedProcesses)) {
    const processes = cfg.desktopCua.allowedProcesses
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map(value => value.trim().toLowerCase())
    setEnv('AETHER_DESKTOP_CUA_ALLOWED_PROCESSES', JSON.stringify([...new Set(processes)]))
  }
  if (cfg.desktopCua?.minIntervalMs !== undefined && Number.isFinite(cfg.desktopCua.minIntervalMs)) {
    setEnv('AETHER_DESKTOP_CUA_MIN_INTERVAL_MS', String(Math.min(Math.max(Math.floor(cfg.desktopCua.minIntervalMs), 0), 60_000)))
  }
  if (cfg.desktopCua?.maxActionsPerMinute !== undefined && Number.isFinite(cfg.desktopCua.maxActionsPerMinute)) {
    setEnv('AETHER_DESKTOP_CUA_MAX_ACTIONS_PER_MINUTE', String(Math.min(Math.max(Math.floor(cfg.desktopCua.maxActionsPerMinute), 1), 600)))
  }

  if (cfg.env) {
    for (const [k, v] of Object.entries(cfg.env)) {
      if (isManaged ? !isManagedConfigEnvKeyAllowed(k) : !isFileConfigEnvKeyAllowed(k)) continue
      setEnv(k, v)
    }
  }

  if (applied.length > 0) {
    const label = isManaged ? 'managed settings' : 'project/user aether.json'
    logger.info({ keys: applied }, `aether-config: applied ${label} overrides to process.env`)
  }
  return applied
}

/**
 * 加载受管配置 (Managed Settings)
 * 返回解析后的配置对象。
 */
export function loadManagedConfig(): Partial<AetherConfig> {
  const managedCfg = readAetherJson(getManagedAetherDir(), 'settings.json')
  return managedCfg || {}
}

/**
 * Project instructions remain available in all modes, but workspace-owned
 * launch configuration is only loaded when the resolved trust mode is
 * `trusted`. The runtime resolver sets this before calling this function in
 * the Engine process; defaulting to trusted preserves the zero-config local
 * developer experience for direct callers and older integrations.
 */
function projectConfigAllowsLaunchConfig(userCfg: Partial<AetherConfig> | null, profileCfg: Partial<AetherConfig> | null): boolean {
  const managedCfg = readAetherJson(getManagedAetherDir(), 'settings.json')
  const mode = String(
    managedCfg?.projectConfigMode
      ?? process.env.AETHER_PROJECT_CONFIG_MODE
      ?? profileCfg?.projectConfigMode
      ?? userCfg?.projectConfigMode
      ?? 'trusted',
  ).trim().toLowerCase()
  return mode !== 'instructions-only' && mode !== 'disabled'
}
