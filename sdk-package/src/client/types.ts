/**
 * agent-engine-sdk — 公共业务客户端类型定义
 *
 * 零 Node.js 内置模块依赖，可在 Node 18+、浏览器、Electron Renderer 与 Edge 运行时安全导入。
 */

// ═══════════════════════════════════════════════════════════════════════════════
// 客户端配置与传输选项
// ═══════════════════════════════════════════════════════════════════════════════

export interface AgentClientOptions {
  /** Agent Engine 基础 URL，默认 http://127.0.0.1:12323 */
  baseUrl?: string
  /** API Key，通过 X-API-Key 请求头发送 */
  apiKey?: string
  /** JWT 或账户会话 Token，通过 Authorization: Bearer <token> 请求头发送 */
  bearerToken?: string
  /** 实例级访问令牌（对应引擎 AETHER_INSTANCE_TOKEN），通过 X-Aether-Instance-Token 发送 */
  instanceToken?: string
  /** 附加自定义请求头（可用于透传链路追踪或网关头） */
  headers?: Record<string, string>
  /**
   * 非流式请求超时毫秒数（默认 60000）。
   * 注意：SSE 流式接口不会在响应体读取阶段强制按该值掐断长任务，请使用 signal 控制取消。
   */
  timeout?: number
  /** 自定义 fetch 实现（默认使用 globalThis.fetch） */
  fetch?: typeof globalThis.fetch
}

export interface RequestOptions {
  /** JSON 请求体或 FormData */
  body?: unknown
  /** URL 查询参数 */
  query?: Record<string, string | number | boolean | undefined | null>
  /** 仅返回纯文本而不按 JSON 解析（如 /metrics） */
  rawText?: boolean
  /** 仅本次请求的附加头 */
  headers?: Record<string, string>
  /** 单次请求覆盖超时（ms） */
  timeoutMs?: number
  /** 外部取消信号 */
  signal?: AbortSignal
}

export interface ChatStreamOptions {
  /** 外部取消信号（建议用于手动停止或自定义总超时） */
  signal?: AbortSignal
  /** 仅限 SSE 建连阶段（等待响应头返回）的超时毫秒数；省略则不限制 */
  connectTimeoutMs?: number
  /** 仅本次请求的附加头 */
  headers?: Record<string, string>
}

export interface StandardResponse<T = unknown> {
  code: number
  message: string
  data: T
}

export interface PaginatedResult<T> {
  list: T[]
  total: number
  current: number
  pageSize: number
  totalPages: number
}

// ═══════════════════════════════════════════════════════════════════════════════
// Chat / SSE 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface ChatOptions {
  /** 会话 ID（默认 'default'） */
  sessionId?: string
  /** 用户消息内容 */
  message: string
  /** 自定义系统提示词 */
  systemPrompt?: string
  /** Agent ID（使用特定 Agent 配置） */
  agentId?: string
  /** 启用流式输出（默认 true） */
  stream?: boolean
  /** 启用深度思考模式（仅支持思考模式的模型生效） */
  thinkingMode?: boolean
  /** 覆盖使用的模型 ID */
  modelId?: string
  /** 对话内最大 ask_user 次数 */
  maxAskUserCount?: number
  /** 附加元数据 */
  metadata?: Record<string, unknown>
}

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cacheHitTokens?: number
  cacheMissTokens?: number
  reasoningTokens?: number
}

export interface ChatResult {
  content: string
  usage?: TokenUsage
}

/**
 * 引擎 SSE 原始 JSON 帧。
 * 保留索引签名以向前兼容引擎新增事件类型（如 thinking、tool_call、tool_result、pending_action、error 等）。
 */
export interface ChatStreamEvent {
  type?: string
  content?: string
  thinking?: string
  usage?: TokenUsage
  error?: string | { code?: number | string; message?: string }
  [key: string]: unknown
}

// ═══════════════════════════════════════════════════════════════════════════════
// Message & Session 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface Message {
  id: string
  sessionId: string
  conversationId?: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  createdAt: string | number
  tokens?: number
  metadata?: Record<string, unknown>
}

export interface SessionSummary {
  sessionId: string
  messageCount: number
  firstMessageAt: string
  lastMessageAt: string
}

export interface SessionBinding {
  sessionId: string
  agentId: string | null
  locked: boolean
  boundAt?: number
}

// ═══════════════════════════════════════════════════════════════════════════════
// Agent 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface Agent {
  id: string
  tenantId: string
  name: string
  description: string
  systemPrompt: string
  model?: string
  maxIterations: number
  allowedTools?: string[] | null
  allowedSkills?: string[] | null
  allowedMcpServers?: string[] | null
  temperature?: number
  maxTokens?: number
  isBuiltIn: boolean
  createdAt: number
  updatedAt: number
}

export interface CreateAgentInput {
  id?: string
  name: string
  description?: string
  systemPrompt: string
  model?: string
  maxIterations?: number
  allowedTools?: string[] | null
  allowedSkills?: string[] | null
  allowedMcpServers?: string[] | null
  temperature?: number
  maxTokens?: number
}

export type UpdateAgentInput = Partial<Omit<CreateAgentInput, 'id'>>

// ═══════════════════════════════════════════════════════════════════════════════
// Memory 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface MemoryEntry {
  id: string
  tenantId: string
  sessionId: string
  key: string
  value: string
  createdAt: number
  updatedAt: number
}

// ═══════════════════════════════════════════════════════════════════════════════
// Tool / Skill / Toolkit 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface ToolSchema {
  name: string
  description: string
  parameters?: Record<string, unknown>
  source?: string
  category?: string
}

export interface ExternalSkill {
  name: string
  description: string
  path?: string
  enabled?: boolean
  metadata?: Record<string, unknown>
}

export interface ToolkitItem {
  id: string
  name: string
  description?: string
  available: boolean
  reason?: string
  tools?: string[]
  [key: string]: unknown
}

// ═══════════════════════════════════════════════════════════════════════════════
// Task 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface Job {
  id?: string
  jobId?: string
  type: string
  payload: Record<string, unknown>
  status?: string
  result?: unknown
  error?: string
  createdAt?: number
  updatedAt?: number
}

// ═══════════════════════════════════════════════════════════════════════════════
// Model 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface ModelRecord {
  id: string
  tenantId: string
  provider: string
  modelId: string
  apiKey: string
  baseUrl: string
  displayName: string
  isEnabled: boolean
  version?: string
  createdAt: number
  updatedAt: number
}

export interface ModelWhitelistEntry {
  provider: string
  modelId: string
  displayName: string
  thinkingMode: boolean
  thinkingConfig?: Record<string, unknown>
  responseThinkingField?: string
}

export interface ModelTestResult {
  success: boolean
  latency?: number
  thinkingSupported?: boolean
  error?: string
}

export interface CreateModelInput {
  provider: string
  modelId: string
  apiKey: string
  baseUrl: string
  displayName?: string
  version?: string
}

export interface UpdateModelInput {
  apiKey?: string
  baseUrl?: string
  displayName?: string
  isEnabled?: boolean
  version?: string
}

// ═══════════════════════════════════════════════════════════════════════════════
// Settings 类型
// ═══════════════════════════════════════════════════════════════════════════════

export type SettingsUpdate = Record<string, string | number | boolean | null>

// ═══════════════════════════════════════════════════════════════════════════════
// Todo 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface Todo {
  id: string
  tenantId: string
  title: string
  description?: string
  priority: 'low' | 'medium' | 'high'
  status: 'pending' | 'in_progress' | 'done' | 'cancelled'
  dueAt?: number
  sessionId?: string
  createdAt: number
  updatedAt: number
}

export interface CreateTodoInput {
  title: string
  description?: string
  priority?: 'low' | 'medium' | 'high'
  dueAt?: string | number
  sessionId?: string
}

export interface UpdateTodoInput {
  title?: string
  description?: string
  priority?: 'low' | 'medium' | 'high'
  status?: 'pending' | 'in_progress' | 'done' | 'cancelled'
  dueAt?: string | number
}

// ═══════════════════════════════════════════════════════════════════════════════
// Cron 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface CronJob {
  id: string
  tenantId: string
  name: string
  cronExpr: string
  message: string
  sessionId: string
  agentId?: string
  description?: string
  enabled: boolean
  lastRunAt?: number
  createdAt: number
  updatedAt: number
}

export interface CreateCronJobInput {
  name: string
  cronExpr: string
  message: string
  sessionId: string
  agentId?: string
  description?: string
  enabled?: boolean
}

export type UpdateCronJobInput = Partial<Omit<CreateCronJobInput, 'sessionId'>>

// ═══════════════════════════════════════════════════════════════════════════════
// Security 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface PolicyRule {
  id?: number
  name: string
  pattern: string
  description: string
  enabled: boolean
  createdAt?: number
}

export interface NetworkPolicy {
  enabled: boolean
  blockPrivateIPs: boolean
  whitelist: string[]
  blacklist: string[]
  allowedProtocols?: string[]
}

export interface AuditLogEntry {
  id: number
  tenantId: string
  sessionId: string
  toolName: string
  args: string
  result: string
  blocked: boolean
  reason?: string
  createdAt: number
}

// ═══════════════════════════════════════════════════════════════════════════════
// LSP 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface LspAdapter {
  name: string
  available: boolean
  languages: string[]
  version?: string
}

export interface LspDiagnostic {
  severity: 'error' | 'warning' | 'info' | 'hint'
  message: string
  line: number
  column: number
  source: string
}

export interface LspDiagnosticResult {
  file: string
  diagnostics: LspDiagnostic[]
  cached?: boolean
}

// ═══════════════════════════════════════════════════════════════════════════════
// Performance 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface PerformanceStats {
  sqlite: {
    journal_mode: string
    synchronous: number
    cache_size: number
    temp_store: number
    mmap_size: number
    busy_timeout: number
    foreign_keys: number
  }
  toolPool: {
    size: number
    active: number
    pending: number
  }
  toolStats: Array<{
    tool: string
    count: number
    avgMs: number
    successRate: number
  }>
}

// ═══════════════════════════════════════════════════════════════════════════════
// DeepSeek 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface DeepSeekStatus {
  enabled: boolean
  hasApiKey: boolean
  baseUrl: string
  currentModel: string
  isReasoner: boolean
  features: Record<string, string>
}

export interface DeepSeekFimResult {
  content: string
  promptTokens: number
  completionTokens: number
}

export interface DeepSeekJsonResult {
  raw: string
  parsed: unknown
  usage: {
    promptTokens: number
    completionTokens: number
    cacheHitTokens: number
    cacheMissTokens: number
    reasoningTokens: number
  }
}

export interface DeepSeekPrefixResult {
  content: string
  continuation: string
  usage: {
    promptTokens: number
    completionTokens: number
    cacheHitTokens: number
    cacheMissTokens: number
  }
}

export interface DeepSeekPricesConfig {
  models: Array<{
    modelId: string
    normalPrice: { input: number; output: number; cacheHit: number }
    discountPrice?: { input: number; output: number; cacheHit: number }
    discountUntil?: string
    effectivePrice?: {
      input: number
      output: number
      cacheHit: number
      isDiscounted: boolean
    }
  }>
  lowBalanceThreshold: number
  updatedAt: string
}

export interface DeepSeekBalance {
  balance: number
  currency: string
  isAvailable: boolean
  lowBalance: boolean
  lowBalanceThreshold: number
  updatedAt: string
}

export interface DeepSeekModelsResult {
  models: string[]
  fallback: boolean
  cached?: boolean
  reason?: string
}

// ═══════════════════════════════════════════════════════════════════════════════
// Terminal 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface TerminalCreateResult {
  terminalId: string
  cwd: string
}

// ═══════════════════════════════════════════════════════════════════════════════
// Workspace 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface FileTreeNode {
  name: string
  type: 'file' | 'dir'
  children?: FileTreeNode[]
  size?: number
  path?: string
}

export interface RecentWorkspace {
  name: string
  path: string
  hasSession: boolean
}

export interface FileInfo {
  name: string
  path: string
  size: number
  type: string
  mtime: number
  isImage: boolean
  workspacePath: string
}

export interface FileContent {
  content: string
  isBinary?: boolean
  totalSize?: number
  originalLength?: number
}

export interface WorkspaceUploadResult {
  path: string
  size: number
  filename: string
}

// ═══════════════════════════════════════════════════════════════════════════════
// Knowledge Base 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface KnowledgeBase {
  id: string
  tenantId: string
  name: string
  description: string
  documentCount?: number
  createdAt: number
  updatedAt: number
}

export interface CreateKnowledgeBaseInput {
  name: string
  description?: string
}

export interface UpdateKnowledgeBaseInput {
  name?: string
  description?: string
}

export interface KnowledgeFormats {
  extensions: string[]
  description: string
}

export interface KBDocument {
  id: string
  tenantId: string
  knowledgeBaseId?: string | null
  filename: string
  contentType: string
  chunkCount: number
  createdAt: number
}

export interface KBSearchResult {
  chunkId: string
  documentId: string
  knowledgeBaseId?: string | null
  filename: string
  content: string
  score: number
  chunkIndex: number
}

// ═══════════════════════════════════════════════════════════════════════════════
// MCP 类型
// ═══════════════════════════════════════════════════════════════════════════════

export interface McpServerRecord {
  id: string
  name: string
  description: string
  enabled: boolean
  transportType: 'stdio' | 'sse' | 'http' | 'streamableHttp'
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  timeoutMs?: number
  disabledTools?: string[]
  scope?: 'project' | 'global'
  isBuiltIn: boolean
  githubUrl?: string
  registryId?: string
  createdAt: number
  updatedAt: number
}

export type CreateMcpServerInput = Omit<McpServerRecord, 'createdAt' | 'updatedAt'>
export type UpdateMcpServerInput = Partial<Omit<McpServerRecord, 'id' | 'createdAt' | 'updatedAt'>>

export interface MCPTestResult {
  success: boolean
  toolCount?: number
  tools?: Array<{ name: string; description: string }>
  error?: string
}
