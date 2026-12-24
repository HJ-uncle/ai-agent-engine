import { FastifyInstance, FastifyRequest } from 'fastify'
import { success, fail } from '../response.js'
import { loadSecurityConfig, saveSecurityConfig, WebFetchConfig } from '../../../tools/web-fetch/security-config.js'
import { systemConfigStore, SECRET_KEYS, BOOT_PATH_KEYS, isTrustedStartupSetting } from '../../../storage/sqlite/system-config.js'
import { requireRoles, hasRoleAccess } from '../../../auth/guards.js'
import type { AuthContext } from '../../../auth/types.js'
import { clampToolConcurrency, DEFAULT_TOOL_CONCURRENCY, MAX_TOOL_CONCURRENCY, MIN_TOOL_CONCURRENCY, setGlobalToolPoolLimit } from '../../../core/utils/concurrency-pool.js'
import { resolveOSMMode, isValidMode, OSM_MODES, getOSMCompressRatio } from '../../../core/osm.js'
import { logger as engineLogger } from '../../../observability/index.js'
import { MANAGED_KEYS } from '../../../core/aether-config.js'
import { MAX_FILE_SIZE } from '../../../tools/file/constants.js'
import { configuredGovernanceMode, GOVERNANCE_MODES, isGovernanceMode } from '../../../core/agent-loop/execution-governor.js'
import { configuredContextWindowBudget, DEFAULT_CONTEXT_WINDOW_BUDGET, parseContextWindowBudget } from '../../../core/context-budget.js'
import { configuredSubagentConcurrency, DEFAULT_SUBAGENT_CONCURRENCY, MAX_SUBAGENT_CONCURRENCY, parseSubagentConcurrency } from '../../../core/subagent/concurrency.js'
import { getSubagentConcurrencyLimit, setSubagentConcurrencyLimit } from '../../../core/subagent/runner.js'

// ── Helpers ──────────────────────────────────────────────────────────────────
const getTenantId = (req: FastifyRequest) => (req as any).authContext?.tenantId ?? 'default'


let __legacyWriteWarned = false
let __legacyRuntimeSettingsWriteWarned = false

// These keys remain in the settings payload for clients that still render the
// old configuration form.  They are compatibility metadata only: the agent
// runtime no longer reads them as implicit iteration, token, or command
// deadlines.  Keep the set in one place so PUT cannot accidentally make an
// obsolete value live again through process.env.
const LEGACY_RUNTIME_LIMIT_KEYS = new Set(['MAX_ITERATIONS', 'TOKEN_BUDGET', 'CMD_TIMEOUT_MS'])

/** 所有通过 PUT /settings 保存的字段都写数据库 */
export async function settingsRoutes(fastify: FastifyInstance) {
  fastify.get('/settings', async (request, reply) => {
    const securityConfig = loadSecurityConfig()

    // 从数据库读取全部配置，fallback 到 process.env，再 fallback 到默认值
    const dbConfig = await systemConfigStore.getAll()

    const getStr = (key: string, def: string) =>
      dbConfig[key] ?? process.env[key] ?? def

    const getOptionalNumber = (key: string): number | null => {
      const raw = getStr(key, '').trim()
      if (!raw) return null
      const value = parseInt(raw, 10)
      return Number.isFinite(value) ? value : null
    }
    const configuredIterations = getOptionalNumber('MAX_ITERATIONS')
    const configuredTokenBudget = getOptionalNumber('TOKEN_BUDGET')
    const configuredCommandTimeout = getOptionalNumber('CMD_TIMEOUT_MS')
    const configuredCompressRatio = parseFloat(getStr('COMPRESS_THRESHOLD_RATIO', '0.92'))
    const baseCompressRatio = Number.isFinite(configuredCompressRatio) && configuredCompressRatio > 0 ? configuredCompressRatio : 0.92
    const osmCompressRatio = getOSMCompressRatio(configuredCompressRatio)
    const effectiveCompressRatio = Number.isFinite(osmCompressRatio) && osmCompressRatio > 0
      ? Math.min(osmCompressRatio, 0.95) : 0.92

    const mask = (val: string) => {
      if (!val) return ''
      if (val.length < 8) return '...'
      return `${val.slice(0, 3)}...${val.slice(-4)}`
    }

    const settings = {
      permissions: { canManage: hasRoleAccess((request as FastifyRequest & { authContext?: AuthContext }).authContext, 'admin') },
      // ── LLM ──────────────────────────────────────────────────────────────
      LLM_PROVIDER:      getStr('LLM_PROVIDER',      'openai'),
      LLM_PRIMARY_MODEL: getStr('LLM_PRIMARY_MODEL',  'deepseek-chat'),
      LLM_REVIEW_MODEL: getStr('LLM_REVIEW_MODEL',  ''),
      LLM_SUMMARIZE_MODEL: getStr('LLM_SUMMARIZE_MODEL',  ''),
      AUTO_COMPACT_TOKEN_LIMIT: parseInt(getStr('AUTO_COMPACT_TOKEN_LIMIT', '500000'), 10),
      REASONING_EFFORT: getStr('REASONING_EFFORT', 'medium'),
      OPENAI_API_KEY:    mask(getStr('OPENAI_API_KEY',     '')),
      OPENAI_BASE_URL:   getStr('OPENAI_BASE_URL',    'https://api.openai.com/v1'),
      ANTHROPIC_API_KEY: mask(getStr('ANTHROPIC_API_KEY',  '')),
      OLLAMA_BASE_URL:   getStr('OLLAMA_BASE_URL',    'http://localhost:11434'),
      // ── DeepSeek 专有通道 ────────────────────────────────────────────────
      DEEPSEEK_API_KEY:               mask(getStr('DEEPSEEK_API_KEY',     '')),
      DEEPSEEK_BASE_URL:              getStr('DEEPSEEK_BASE_URL',    'https://api.deepseek.com'),
      DEEPSEEK_AUTO_THINKING:         getStr('DEEPSEEK_AUTO_THINKING', 'true') !== 'false',
      DEEPSEEK_THINKING_EFFORT:       getStr('DEEPSEEK_THINKING_EFFORT', 'medium'),
      DEEPSEEK_DEFAULT_JSON_MODE:     getStr('DEEPSEEK_DEFAULT_JSON_MODE', 'false') === 'true',
      DEEPSEEK_INCLUDE_STREAM_USAGE:  getStr('DEEPSEEK_INCLUDE_STREAM_USAGE', 'true') !== 'false',
      DEEPSEEK_LOG_CACHE_HITS:        getStr('DEEPSEEK_LOG_CACHE_HITS', 'true') !== 'false',
      // ── Agent ────────────────────────────────────────────────────────────
      // Keep these legacy keys in the schema for old clients, but never
      // return a number that could be mistaken for an active global cap.
      MAX_ITERATIONS:          null,
      TOKEN_BUDGET:            null,
      CONTEXT_WINDOW_BUDGET:   configuredContextWindowBudget(getStr('CONTEXT_WINDOW_BUDGET', '')),
      HISTORY_MAX_TOKENS:      parseInt(getStr('HISTORY_MAX_TOKENS',      '20000'),   10),
      TOOL_OUTPUT_MAX_CHARS:   parseInt(getStr('TOOL_OUTPUT_MAX_CHARS',   '4000'),    10),
      COMPRESS_THRESHOLD_RATIO: baseCompressRatio,
      // ── Skills ───────────────────────────────────────────────────────────
      // 路径类配置默认空 = 自动探测 .aether/ 约定目录（不要回填旧默认 './skills'）
      SKILLS_ROOT:   getStr('SKILLS_ROOT',   ''),
      BASH_PATH:     getStr('BASH_PATH',     ''),
      // ── Tools ────────────────────────────────────────────────────────────
      CMD_TIMEOUT_MS:      null,
      MAX_FILE_SIZE_BYTES: parseInt(getStr('MAX_FILE_SIZE_BYTES', String(MAX_FILE_SIZE)), 10),
      WEB_SEARCH_SERVER:   getStr('WEB_SEARCH_SERVER', 'http://127.0.0.1:8923'),
      // ── Workspace ────────────────────────────────────────────────────────
      WORKSPACE_ROOT: isTrustedStartupSetting('WORKSPACE_ROOT') ? process.env.WORKSPACE_ROOT ?? './workspace' : getStr('WORKSPACE_ROOT', './workspace'),
      // 空默认 = 自动探测 .aether/mcp.json（双层合并：项目级覆盖全局级）
      MCP_CONFIG_PATH: getStr('MCP_CONFIG_PATH', ''),
      // ── Observability ────────────────────────────────────────────────────
      QA_LOG_ENABLED: getStr('QA_LOG_ENABLED', 'false') === 'true',
      QA_LOG_DIR:     getStr('QA_LOG_DIR',     './logs/qa'),
      // ── Memory ───────────────────────────────────────────────────────────
      ENABLE_LONG_TERM_MEMORY: getStr('ENABLE_LONG_TERM_MEMORY', 'true') === 'true',
      MEMORY_CONSOLIDATION_INTERVAL_HOURS: parseInt(getStr('MEMORY_CONSOLIDATION_INTERVAL_HOURS', '24'), 10),
      MEMORY_DECAY_THRESHOLD: parseFloat(getStr('MEMORY_DECAY_THRESHOLD', '0.05')),
      EMBEDDING_BASE_URL: getStr('EMBEDDING_BASE_URL', ''),
      EMBEDDING_MODEL: getStr('EMBEDDING_MODEL', ''),
      EMBEDDING_API_KEY: mask(getStr('EMBEDDING_API_KEY', '')),
      EMBEDDING_DIMENSIONS: parseInt(getStr('EMBEDDING_DIMENSIONS', '1536') || '1536', 10),
      EMBEDDING_SEND_DIMENSIONS: getStr('EMBEDDING_SEND_DIMENSIONS', 'false') === 'true',
      // ── Performance ──────────────────────────────────────────────────────
      GOVERNANCE_MODE: configuredGovernanceMode(dbConfig.GOVERNANCE_MODE ?? undefined),
      TOOL_CONCURRENCY_LIMIT: clampToolConcurrency(parseInt(getStr('TOOL_CONCURRENCY_LIMIT', String(DEFAULT_TOOL_CONCURRENCY)), 10)),
      // Runtime queue capacity only. It is intentionally not a model field,
      // launch contract, or persisted setting.
      subagentConcurrency: {
        defaultLimit: DEFAULT_SUBAGENT_CONCURRENCY,
        min: 1,
        max: MAX_SUBAGENT_CONCURRENCY,
        effectiveLimit: getSubagentConcurrencyLimit() || configuredSubagentConcurrency(),
        scope: 'parent-session',
        hotReload: true,
      },
      SQLITE_CACHE_KB:        parseInt(getStr('SQLITE_CACHE_KB',        '20000'),  10),
      SQLITE_MMAP_BYTES:      parseInt(getStr('SQLITE_MMAP_BYTES',      '268435456'), 10),
      SQLITE_BUSY_TIMEOUT_MS: parseInt(getStr('SQLITE_BUSY_TIMEOUT_MS', '5000'),   10),
// ── OSM 增强模式 ──────────────────────────────────────────────
      // 新字段（推荐）：OSM_MODE。值由 resolveOSMMode() 统一决议，
      // 即使只存了 legacy SUPERPOWER_ENABLED 也能翻译过来返回。
      OSM_MODE: resolveOSMMode(engineLogger),
      // 兼容字段，便于旧前端切换
      SUPERPOWER_MODE: resolveOSMMode(engineLogger),
      // 保留 legacy 只读字段一个 minor 周期，便于旧前端兼容；不再是 source of truth。
      // TODO(remove-in-next-minor): 下个 minor 版本移除。
      SUPERPOWER_ENABLED: getStr('SUPERPOWER_ENABLED', 'false') === 'true',
      // ── WebFetch Security ────────────────────────────────────────────────
      webFetch: securityConfig.webFetch,
      // ── Managed Settings ────────────────────────────────────────────────
      managedKeys: Array.from(MANAGED_KEYS),
      // Read-only applicability.  The legacy keys above are kept for settings
      // round-trips, but no profile applies them as an implicit runtime cap.
      // Explicit per-request cancellation/timeout controls remain separate.
      runtimeLimits: {
        unlimited: true,
        ignoredByRuntime: true,
        code: { maxIterations: null, tokenBudget: null, commandTimeoutMs: null, unlimited: true },
        otherProfiles: {
          maxIterations: null,
          tokenBudget: null,
          commandTimeoutMs: null,
          unlimited: true,
          commandDefaults: { foregroundStandard: null, foregroundFullAccess: null, background: null },
        },
        // Preserve the old values so an older settings UI can display and
        // clear them, while making it explicit that they are not effective.
        legacy: {
          ignoredByRuntime: true,
          configured: {
            MAX_ITERATIONS: configuredIterations,
            TOKEN_BUDGET: configuredTokenBudget,
            CMD_TIMEOUT_MS: configuredCommandTimeout,
          },
        },
        compression: { configuredRatio: baseCompressRatio, effectiveRatio: effectiveCompressRatio },
        contextWindow: {
          defaultBudget: DEFAULT_CONTEXT_WINDOW_BUDGET,
          configuredBudget: configuredContextWindowBudget(getStr('CONTEXT_WINDOW_BUDGET', '')),
          effectiveBudget: configuredContextWindowBudget(),
          boundedByModel: true,
          appliesTo: ['code', 'work', 'subagent'],
        },
      },
    }

    return reply.code(200).send(success(settings))
  })

  fastify.put<{ Body: Record<string, string | number | boolean | WebFetchConfig | null> }>('/settings', { preHandler: requireRoles('admin') }, async (request, reply) => {
    const updates = request.body

    // Environment keys are case-insensitive on Windows. Only accept the canonical key.
    for (const key of Object.keys(updates)) {
      if (key.toUpperCase() === 'GOVERNANCE_MODE' && (key !== 'GOVERNANCE_MODE' || !isGovernanceMode(updates[key]))) {
        return reply.code(400).send(fail(400, `GOVERNANCE_MODE must be one of: ${GOVERNANCE_MODES.join(', ')}`))
      }
    }

    if (Object.prototype.hasOwnProperty.call(updates, 'SUBAGENT_CONCURRENCY_LIMIT')) {
      const raw = updates.SUBAGENT_CONCURRENCY_LIMIT
      const reset = raw === null || (typeof raw === 'string' && raw.trim() === '')
      if (!reset && parseSubagentConcurrency(raw) === undefined)
        return reply.code(400).send(fail(400, `SUBAGENT_CONCURRENCY_LIMIT must be a positive safe integer up to ${MAX_SUBAGENT_CONCURRENCY}`))
      setSubagentConcurrencyLimit(reset ? DEFAULT_SUBAGENT_CONCURRENCY : parseSubagentConcurrency(raw)!)
    }

    if (Object.prototype.hasOwnProperty.call(updates, 'CONTEXT_WINDOW_BUDGET')) {
      const budget = updates.CONTEXT_WINDOW_BUDGET
      const reset = budget === null || (typeof budget === 'string' && budget.trim() === '')
      if (!reset && parseContextWindowBudget(budget) === undefined) {
        return reply.code(400).send(fail(400, 'CONTEXT_WINDOW_BUDGET must be a positive safe integer, or null to restore the default'))
      }
    }

    if (Object.prototype.hasOwnProperty.call(updates, 'TOOL_CONCURRENCY_LIMIT')) {
      const rawLimit = updates.TOOL_CONCURRENCY_LIMIT
      const parsedLimit = typeof rawLimit === 'number'
        ? rawLimit
        : typeof rawLimit === 'string' && /^\d+$/.test(rawLimit.trim())
          ? Number(rawLimit.trim())
          : NaN
      if (!Number.isSafeInteger(parsedLimit) || parsedLimit < MIN_TOOL_CONCURRENCY || parsedLimit > MAX_TOOL_CONCURRENCY) {
        return reply.code(400).send(fail(400, `TOOL_CONCURRENCY_LIMIT must be an integer between ${MIN_TOOL_CONCURRENCY} and ${MAX_TOOL_CONCURRENCY}`))
      }
      updates.TOOL_CONCURRENCY_LIMIT = parsedLimit
    }

    if (updates.EMBEDDING_DIMENSIONS !== undefined) {
      const dimensions = Number(updates.EMBEDDING_DIMENSIONS)
      if (!Number.isSafeInteger(dimensions) || dimensions < 1) return reply.code(400).send(fail(400, 'EMBEDDING_DIMENSIONS must be a positive integer'))
    }
    if (typeof updates.EMBEDDING_BASE_URL === 'string' && updates.EMBEDDING_BASE_URL.trim()) {
      try {
        const url = new URL(updates.EMBEDDING_BASE_URL)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid URL')
      } catch { return reply.code(400).send(fail(400, 'EMBEDDING_BASE_URL must be an HTTP(S) service URL without credentials, query or fragment')) }
    }

    const protectedKeys = Object.keys(updates).filter((key) => isTrustedStartupSetting(key))
    if (protectedKeys.length > 0) {
      return reply.code(400).send(fail(400, `启动信任配置只能由引擎启动环境设置: ${protectedKeys.join(', ')}`))
    }

    // ── OSM 校验 ────────────────────────────────────────────────────
    // 同时传入 OSM_MODE 和 SUPERPOWER_ENABLED 视为冲突，防止语义歧义。
    const hasMode = Object.prototype.hasOwnProperty.call(updates, 'OSM_MODE') || Object.prototype.hasOwnProperty.call(updates, 'SUPERPOWER_MODE')
    const hasLegacy = Object.prototype.hasOwnProperty.call(updates, 'SUPERPOWER_ENABLED')
    if (hasMode && hasLegacy) {
      return reply.code(400).send(fail(
        400,
        'OSM_MODE 与 SUPERPOWER_ENABLED 不能同时写入；请只使用 OSM_MODE（legacy 字段已 deprecated）',
      ))
    }
    const modeValue = updates['OSM_MODE'] || updates['SUPERPOWER_MODE']
    if (hasMode && !isValidMode(modeValue)) {
      return reply.code(400).send(fail(
        400,
        `OSM_MODE 非法值；可选: ${OSM_MODES.join(' | ')}`,
      ))
    }
    if (hasLegacy && !__legacyWriteWarned) {
      __legacyWriteWarned = true
      engineLogger.warn(
        {},
        'DEPRECATION: PUT /settings with SUPERPOWER_ENABLED is deprecated; use OSM_MODE (off | balanced). Will be removed in the next minor release.',
      )
    }

    // webFetch 仍保存在 security config JSON 文件（结构复杂，不适合 kv 存储）
    if (updates.webFetch) {
      const securityConfig = loadSecurityConfig()
      securityConfig.webFetch = updates.webFetch as WebFetchConfig
      saveSecurityConfig(securityConfig)
      delete updates.webFetch
    }

    // 其余所有字段写入数据库
    for (const [k, v] of Object.entries(updates)) {
      // Runtime queue capacity is applied above and never persisted as a
      // product/model configuration field.
      if (k === 'SUBAGENT_CONCURRENCY_LIMIT') continue
      if (k === 'runtimeLimits' || k === 'managedKeys' || k === 'subagentConcurrency' || k === 'permissions') continue
      if (MANAGED_KEYS.has(k)) {
        engineLogger.warn({ key: k }, 'Attempted to modify a managed setting, ignoring.')
        continue
      }
      if (k === 'CONTEXT_WINDOW_BUDGET' && (v === null || (typeof v === 'string' && v.trim() === ''))) {
        await systemConfigStore.delete(k)
        delete process.env[k]
        continue
      }
      if (v === null && ['MAX_ITERATIONS', 'TOKEN_BUDGET', 'CMD_TIMEOUT_MS'].includes(k)) {
        await systemConfigStore.delete(k)
        delete process.env[k]
        continue
      }
      const strVal = String(v)
      // 敏感字段安全校验：如果是脱敏后的占位符（包含 ...），则忽略不更新，防止覆盖真实密钥
      if (SECRET_KEYS.has(k) && strVal.includes('...')) {
        continue
      }
      // 路径类配置：空值 = 恢复自动探测（删除 DB 行）；非空持久化但只在下次启动生效。
      // 禁止热写入 process.env —— SkillsRegistry/MCP 双层状态在启动时已定型，
      // 运行时改写会让「全局导入」等操作落盘到与界面显示不一致的目录。
      if (BOOT_PATH_KEYS.has(k)) {
        if (strVal === '') {
          await systemConfigStore.delete(k)
        } else {
          await systemConfigStore.set(k, strVal, false)
        }
        continue
      }
      await systemConfigStore.set(k, strVal, SECRET_KEYS.has(k))
      if (LEGACY_RUNTIME_LIMIT_KEYS.has(k)) {
        // Keep the value for backwards-compatible settings round-trips, but
        // never inject it into the live process environment.  The runtime
        // deliberately ignores these keys and uses only explicit per-request
        // controls, so an old client cannot reintroduce a global cap.
        if (!__legacyRuntimeSettingsWriteWarned) {
          __legacyRuntimeSettingsWriteWarned = true
          engineLogger.warn({ keys: [...LEGACY_RUNTIME_LIMIT_KEYS] },
            'DEPRECATION: legacy runtime limit settings are stored for compatibility but ignored by the runtime.')
        }
        continue
      }
      // 同步更新 process.env，保证当前进程内立即生效
      process.env[k] = strVal
    }

    // 立即应用：工具并发池大小可热更
    if (updates['TOOL_CONCURRENCY_LIMIT'] !== undefined && !MANAGED_KEYS.has('TOOL_CONCURRENCY_LIMIT')) {
      const n = parseInt(String(updates['TOOL_CONCURRENCY_LIMIT']), 10)
      if (!isNaN(n)) setGlobalToolPoolLimit(n)
    }

    return reply.code(200).send(success({ updated: true }))
  })
}
