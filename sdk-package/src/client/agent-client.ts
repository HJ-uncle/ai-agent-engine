/**
 * AgentClient — AI Agent Engine TypeScript / JavaScript 业务客户端
 *
 * 零第三方依赖，纯标准 Fetch API 实现，可在 Node 18+、浏览器、Electron Renderer 与 Edge 运行时直接使用。
 *
 * 命名空间稳定性分层（选项 A：全量保留、分层标注）：
 * - Core（核心稳定面）：health、request、chat / chatEvents / chatComplete / chatWithUsage、
 *   agents、conversation、sessions、messages、tools、models、settings、security、workspace、mcp、knowledge
 * - Experimental（扩展/实验面）：memory、tasks、todos、cron、lsp、performance、deepseek、terminal、getMetrics
 */

import { EngineTransport } from './transport.js'
import type {
  Agent,
  AgentClientOptions,
  AuditLogEntry,
  ChatOptions,
  ChatResult,
  ChatStreamEvent,
  ChatStreamOptions,
  CreateAgentInput,
  CreateCronJobInput,
  CreateKnowledgeBaseInput,
  CreateMcpServerInput,
  CreateModelInput,
  CreateTodoInput,
  CronJob,
  DeepSeekBalance,
  DeepSeekFimResult,
  DeepSeekJsonResult,
  DeepSeekModelsResult,
  DeepSeekPrefixResult,
  DeepSeekPricesConfig,
  DeepSeekStatus,
  ExternalSkill,
  FileContent,
  FileInfo,
  FileTreeNode,
  Job,
  KBDocument,
  KBSearchResult,
  KnowledgeBase,
  KnowledgeFormats,
  LspAdapter,
  LspDiagnosticResult,
  MCPTestResult,
  McpServerRecord,
  MemoryEntry,
  Message,
  ModelRecord,
  ModelTestResult,
  ModelWhitelistEntry,
  NetworkPolicy,
  PerformanceStats,
  PolicyRule,
  RecentWorkspace,
  RequestOptions,
  SessionBinding,
  SessionSummary,
  SettingsUpdate,
  TerminalCreateResult,
  Todo,
  TokenUsage,
  ToolSchema,
  ToolkitItem,
  UpdateAgentInput,
  UpdateCronJobInput,
  UpdateKnowledgeBaseInput,
  UpdateMcpServerInput,
  UpdateModelInput,
  UpdateTodoInput,
  WorkspaceUploadResult,
} from './types.js'

function compactQuery(
  entries: Record<string, string | number | boolean | undefined | null>,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined && value !== null && value !== '') {
      result[key] = String(value)
    }
  }
  return result
}

export class AgentClient {
  readonly baseUrl: string
  private readonly transport: EngineTransport

  constructor(options: AgentClientOptions = {}) {
    this.transport = new EngineTransport(options)
    this.baseUrl = this.transport.baseUrl
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 0. 通用逃生舱（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * 发起任意引擎 HTTP 请求（用于调用尚未封装的新路由，如 plugins、command-jobs、codegraph、media 等）。
   * 自动附带鉴权头、条件 Content-Type 与标准响应 `{ code, message, data }` 解包。
   *
   * @stability core
   */
  request<T = unknown>(
    method: string,
    path: string,
    options?: RequestOptions,
  ): Promise<T> {
    return this.transport.request<T>(method, path, options)
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. 健康检查（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * 检查服务健康状态
   *
   * @stability core
   */
  async health(options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<{
    status: string
    uptime: number
    timestamp: string
    version?: string
  }> {
    return this.transport.request('GET', '/health', {
      signal: options?.signal,
      timeoutMs: options?.timeoutMs,
    })
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. 流式对话（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * 发起 SSE 流式对话，逐帧返回引擎原始结构化事件（支持 thinking、tool_call、tool_result、pending_action、content、usage、error 等）。
   *
   * @stability core
   */
  async *chatEvents(
    options: ChatOptions,
    streamOptions?: ChatStreamOptions,
  ): AsyncIterable<ChatStreamEvent> {
    yield* this.transport.streamSse(
      'POST',
      '/api/v1/chat',
      {
        sessionId: options.sessionId ?? 'default',
        message: options.message,
        systemPrompt: options.systemPrompt,
        agentId: options.agentId,
        stream: options.stream ?? true,
        thinkingMode: options.thinkingMode,
        modelId: options.modelId,
        maxAskUserCount: options.maxAskUserCount,
        metadata: options.metadata,
      },
      streamOptions,
    )
  }

  /**
   * 发起流式对话，返回异步文本块迭代器（仅产出 content 文本片段）。
   *
   * @stability core
   * @example
   * for await (const chunk of client.chat({ sessionId: 'demo', message: '你好' })) {
   *   process.stdout.write(chunk)
   * }
   */
  async *chat(
    options: ChatOptions,
    streamOptions?: ChatStreamOptions,
  ): AsyncIterable<string> {
    for await (const event of this.chatEvents(options, streamOptions)) {
      if (typeof event.content === 'string' && event.content.length > 0) {
        yield event.content
      }
    }
  }

  /**
   * 发起对话并等待完整响应文本
   *
   * @stability core
   */
  async chatComplete(
    options: ChatOptions,
    streamOptions?: ChatStreamOptions,
  ): Promise<string> {
    let full = ''
    for await (const chunk of this.chat(options, streamOptions)) {
      full += chunk
    }
    return full
  }

  /**
   * 发起对话并返回完整内容与 Token 使用统计
   *
   * @stability core
   */
  async chatWithUsage(
    options: ChatOptions,
    streamOptions?: ChatStreamOptions,
  ): Promise<ChatResult> {
    let content = ''
    let usage: TokenUsage | undefined
    for await (const event of this.chatEvents(options, streamOptions)) {
      if (typeof event.content === 'string' && event.content.length > 0) {
        content += event.content
      }
      if (event.usage) {
        usage = event.usage
      }
    }
    return { content, usage }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. Agent 管理（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability core */
  get agents() {
    const self = this
    const base = '/api/v1/agents'
    return {
      /** 获取所有 Agent 列表（支持分页） */
      list: (opts?: { current?: number; pageSize?: number }): Promise<Agent[]> =>
        self.request('GET', base, {
          query: compactQuery({ current: opts?.current, pageSize: opts?.pageSize }),
        }),

      /** 获取单个 Agent 详情 */
      get: (id: string): Promise<Agent> =>
        self.request('GET', `${base}/${encodeURIComponent(id)}`),

      /** 创建自定义 Agent */
      create: (input: CreateAgentInput): Promise<Agent> =>
        self.request('POST', base, { body: input }),

      /** 更新 Agent 配置 */
      update: (id: string, input: UpdateAgentInput): Promise<Agent> =>
        self.request('PUT', `${base}/${encodeURIComponent(id)}`, { body: input }),

      /** 删除自定义 Agent（内置 Agent 不可删除） */
      delete: (id: string): Promise<{ deleted: boolean }> =>
        self.request('DELETE', `${base}/${encodeURIComponent(id)}`),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. 会话 & 对话历史（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability core */
  get conversation() {
    const self = this
    return {
      /** 列出该租户下所有有对话记录的 session（支持分页） */
      getSessions: (opts?: { current?: number; pageSize?: number }): Promise<SessionSummary[]> =>
        self.request('GET', '/api/v1/conversation/sessions', {
          query: compactQuery({ current: opts?.current, pageSize: opts?.pageSize }),
        }),

      /** 查询指定会话的所有历史消息（支持分页） */
      getHistory: (
        sessionId: string,
        opts?: { current?: number; pageSize?: number },
      ): Promise<Message[]> =>
        self.request('GET', '/api/v1/conversation/history', {
          query: compactQuery({
            sessionId,
            current: opts?.current,
            pageSize: opts?.pageSize,
          }),
        }),

      /** 清空指定会话的历史消息记录 */
      clearHistory: (sessionId: string): Promise<{ success: boolean }> =>
        self.request('DELETE', '/api/v1/conversation/history', {
          query: { sessionId },
        }),

      /** 按 conversationId 查询单轮对话消息（支持分页） */
      getConversation: (
        conversationId: string,
        opts?: { current?: number; pageSize?: number },
      ): Promise<Message[]> =>
        self.request('GET', `/api/v1/conversations/${encodeURIComponent(conversationId)}`, {
          query: compactQuery({ current: opts?.current, pageSize: opts?.pageSize }),
        }),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 5. 会话管理（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability core */
  get sessions() {
    const self = this
    return {
      /** 查询会话的 Agent 绑定状态 */
      getBinding: (sessionId: string): Promise<SessionBinding> =>
        self.request('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/binding`),

      /** 硬删除整个会话记录及关联（可选 keepWorkspace） */
      delete: (
        sessionId: string,
        keepWorkspace?: boolean,
      ): Promise<{ success: boolean; sessionId: string }> =>
        self.request('DELETE', `/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
          query: keepWorkspace ? { keepWorkspace: 'true' } : undefined,
        }),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 6. 消息管理（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability core */
  get messages() {
    const self = this
    return {
      /** 获取单条消息的 Token 使用量 */
      getTokens: (messageId: string): Promise<{ messageId: string; tokens: number }> =>
        self.request('GET', `/api/v1/messages/${encodeURIComponent(messageId)}/tokens`),

      /** 获取指定会话的总 Token 消耗 */
      getSessionTokens: (sessionId: string): Promise<{ sessionId: string; totalTokens: number }> =>
        self.request('GET', `/api/v1/sessions/${encodeURIComponent(sessionId)}/tokens`),

      /** 硬删除单条消息 */
      delete: (messageId: string): Promise<{ success: boolean; messageId: string }> =>
        self.request('DELETE', `/api/v1/messages/${encodeURIComponent(messageId)}`),

      /** 编辑用户消息并重新生成响应（SSE 文本流） */
      async *edit(
        messageId: string,
        content: string,
        opts?: {
          systemPrompt?: string
          maxAskUserCount?: number
          thinkingMode?: boolean
          metadata?: Record<string, unknown>
        },
        streamOptions?: ChatStreamOptions,
      ): AsyncIterable<string> {
        for await (const event of self.transport.streamSse(
          'PUT',
          `/api/v1/messages/${encodeURIComponent(messageId)}`,
          { content, ...opts },
          streamOptions,
        )) {
          if (typeof event.content === 'string' && event.content.length > 0) {
            yield event.content
          }
        }
      },

      /** 对指定 AI 响应重新生成（SSE 文本流） */
      async *regenerate(
        messageId: string,
        opts?: {
          systemPrompt?: string
          maxAskUserCount?: number
          thinkingMode?: boolean
          metadata?: Record<string, unknown>
        },
        streamOptions?: ChatStreamOptions,
      ): AsyncIterable<string> {
        for await (const event of self.transport.streamSse(
          'POST',
          `/api/v1/messages/${encodeURIComponent(messageId)}/regenerate`,
          opts ?? {},
          streamOptions,
        )) {
          if (typeof event.content === 'string' && event.content.length > 0) {
            yield event.content
          }
        }
      },
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 7. 记忆管理（@stability experimental）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability experimental */
  get memory() {
    const self = this
    const base = '/api/v1/memory'
    return {
      /** 存储记忆 */
      remember: (key: string, value: string, sessionId: string): Promise<{ success: boolean }> =>
        self.request('POST', `${base}/remember`, { body: { key, value, sessionId } }),

      /** 读取记忆 */
      recall: (key: string, sessionId: string): Promise<{ key: string; value: string | null }> =>
        self.request('GET', `${base}/recall/${encodeURIComponent(key)}`, {
          query: { sessionId },
        }),

      /** 列出所有记忆条目（可选 sessionId 过滤、分页） */
      list: (opts?: {
        sessionId?: string
        current?: number
        pageSize?: number
      }): Promise<MemoryEntry[]> =>
        self.request('GET', `${base}/list`, {
          query: compactQuery({
            sessionId: opts?.sessionId,
            current: opts?.current,
            pageSize: opts?.pageSize,
          }),
        }),

      /** 删除记忆条目 */
      delete: (id: string): Promise<{ success: boolean }> =>
        self.request('DELETE', `${base}/${encodeURIComponent(id)}`),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 8. 工具管理（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability core */
  get tools() {
    const self = this
    return {
      /** 获取所有工具列表（含内置工具和技能工具，支持分页） */
      list: (opts?: {
        current?: number
        pageSize?: number
        agentId?: string
      }): Promise<ToolSchema[]> =>
        self.request('GET', '/api/v1/tools', {
          query: compactQuery({
            current: opts?.current,
            pageSize: opts?.pageSize,
            agentId: opts?.agentId,
          }),
        }),

      /** 获取系统内置工具列表（排除技能工具，支持分页） */
      listSystem: (opts?: {
        current?: number
        pageSize?: number
        agentId?: string
      }): Promise<ToolSchema[]> =>
        self.request('GET', '/api/v1/system-tools', {
          query: compactQuery({
            current: opts?.current,
            pageSize: opts?.pageSize,
            agentId: opts?.agentId,
          }),
        }),

      /** 获取自定义技能列表（支持分页） */
      listExternalSkills: (opts?: {
        current?: number
        pageSize?: number
      }): Promise<ExternalSkill[]> =>
        self.request('GET', '/api/v1/external-skills', {
          query: compactQuery({ current: opts?.current, pageSize: opts?.pageSize }),
        }),

      /** 获取可用工具包目录（含内置 Toolkit 与已安装插件工具包） */
      listToolkits: (opts?: {
        agentId?: string
        sessionId?: string
      }): Promise<{ toolkits: ToolkitItem[] }> =>
        self.request('GET', '/api/v1/toolkits', {
          query: compactQuery({ agentId: opts?.agentId, sessionId: opts?.sessionId }),
        }),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 9. 任务管理（@stability experimental）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability experimental */
  get tasks() {
    const self = this
    const base = '/api/v1/tasks'
    return {
      /** 创建异步任务 */
      submit: (type: string, payload: Record<string, unknown> = {}): Promise<{ jobId: string }> =>
        self.request('POST', base, { body: { type, payload } }),

      /** 获取任务列表（支持分页） */
      list: (opts?: { current?: number; pageSize?: number }): Promise<Job[]> =>
        self.request('GET', base, {
          query: compactQuery({ current: opts?.current, pageSize: opts?.pageSize }),
        }),

      /** 查询任务状态 */
      get: (jobId: string): Promise<Job> =>
        self.request('GET', `${base}/${encodeURIComponent(jobId)}`),

      /** 取消任务 */
      cancel: (jobId: string): Promise<{ cancelled: boolean }> =>
        self.request('DELETE', `${base}/${encodeURIComponent(jobId)}`),

      /** 等待任务完成（轮询） */
      waitFor: async (
        jobId: string,
        pollIntervalMs = 1000,
        timeoutMs = 60_000,
      ): Promise<Job> => {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
          const job = await self.request<Job>('GET', `${base}/${encodeURIComponent(jobId)}`)
          if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
            return job
          }
          await new Promise(resolve => setTimeout(resolve, pollIntervalMs))
        }
        throw new Error(`Task ${jobId} timed out after ${timeoutMs}ms`)
      },
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 10. 模型管理（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability core */
  get models() {
    const self = this
    const base = '/api/v1/models'
    return {
      /** 获取模型白名单列表 */
      getWhitelist: (): Promise<ModelWhitelistEntry[]> =>
        self.request('GET', `${base}/whitelist`),

      /** 获取当前租户已配置的模型列表 */
      list: (): Promise<ModelRecord[]> => self.request('GET', base),

      /** 添加新的模型配置（需要 admin 角色） */
      create: (input: CreateModelInput): Promise<ModelRecord> =>
        self.request('POST', base, { body: input }),

      /** 更新模型配置（需要 admin 角色） */
      update: (id: string, input: UpdateModelInput): Promise<ModelRecord> =>
        self.request('PUT', `${base}/${encodeURIComponent(id)}`, { body: input }),

      /** 删除模型配置（需要 admin 角色） */
      delete: (id: string): Promise<{ id: string }> =>
        self.request('DELETE', `${base}/${encodeURIComponent(id)}`),

      /**
       * 测试模型连接
       * @param id 模型 ID，传入 'new' 可测试未保存的配置
       */
      test: (
        id: string,
        params?: {
          provider?: string
          modelId?: string
          apiKey?: string
          baseUrl?: string
        },
      ): Promise<ModelTestResult> =>
        self.request('POST', `${base}/${encodeURIComponent(id)}/test`, {
          body: params ?? {},
        }),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 11. 系统设置（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability core */
  get settings() {
    const self = this
    return {
      /** 获取当前系统运行时配置 */
      get: (): Promise<Record<string, unknown>> =>
        self.request('GET', '/api/v1/settings'),

      /** 更新系统运行时配置 */
      update: (updates: SettingsUpdate): Promise<{ updated: boolean }> =>
        self.request('PUT', '/api/v1/settings', { body: updates }),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 12. 待办管理（@stability experimental）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability experimental */
  get todos() {
    const self = this
    const base = '/api/v1/todos'
    return {
      /** 获取待办列表（支持按 sessionId、status 过滤和分页） */
      list: (opts?: {
        sessionId?: string
        status?: 'pending' | 'in_progress' | 'done' | 'cancelled'
        current?: number
        pageSize?: number
      }): Promise<Todo[]> =>
        self.request('GET', base, {
          query: compactQuery({
            sessionId: opts?.sessionId,
            status: opts?.status,
            current: opts?.current,
            pageSize: opts?.pageSize,
          }),
        }),

      /** 创建待办 */
      create: (input: CreateTodoInput): Promise<Todo> =>
        self.request('POST', base, { body: input }),

      /** 更新待办 */
      update: (id: string, input: UpdateTodoInput): Promise<Todo> =>
        self.request('PUT', `${base}/${encodeURIComponent(id)}`, { body: input }),

      /** 删除待办 */
      delete: (id: string): Promise<{ deleted: boolean }> =>
        self.request('DELETE', `${base}/${encodeURIComponent(id)}`),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 13. 定时任务（@stability experimental）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability experimental */
  get cron() {
    const self = this
    const base = '/api/v1/cron'
    return {
      /** 获取定时任务列表（支持分页） */
      list: (opts?: { current?: number; pageSize?: number }): Promise<CronJob[]> =>
        self.request('GET', base, {
          query: compactQuery({ current: opts?.current, pageSize: opts?.pageSize }),
        }),

      /** 创建定时任务 */
      create: (input: CreateCronJobInput): Promise<CronJob> =>
        self.request('POST', base, { body: input }),

      /** 更新定时任务 */
      update: (id: string, input: UpdateCronJobInput): Promise<CronJob> =>
        self.request('PUT', `${base}/${encodeURIComponent(id)}`, { body: input }),

      /** 删除定时任务 */
      delete: (id: string): Promise<{ deleted: boolean }> =>
        self.request('DELETE', `${base}/${encodeURIComponent(id)}`),

      /** 启用定时任务 */
      enable: (id: string): Promise<CronJob> =>
        self.request('POST', `${base}/${encodeURIComponent(id)}/enable`, { body: {} }),

      /** 禁用定时任务 */
      disable: (id: string): Promise<CronJob> =>
        self.request('POST', `${base}/${encodeURIComponent(id)}/disable`, { body: {} }),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 14. 安全策略（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability core */
  get security() {
    const self = this
    const base = '/api/v1/security'
    return {
      /** 命令安全策略 */
      policies: {
        list: (opts?: { current?: number; pageSize?: number }): Promise<PolicyRule[]> =>
          self.request('GET', `${base}/policies`, {
            query: compactQuery({ current: opts?.current, pageSize: opts?.pageSize }),
          }),

        create: (input: Omit<PolicyRule, 'id' | 'createdAt'>): Promise<PolicyRule> =>
          self.request('POST', `${base}/policies`, { body: input }),

        update: (id: number, input: Partial<PolicyRule>): Promise<PolicyRule> =>
          self.request('PUT', `${base}/policies/${id}`, { body: input }),

        delete: (id: number): Promise<{ deleted: boolean }> =>
          self.request('DELETE', `${base}/policies/${id}`),

        reset: (): Promise<{ reset: boolean }> =>
          self.request('POST', `${base}/policies/reset`, { body: {} }),
      },

      /** 网络策略 */
      networkPolicy: {
        get: (): Promise<NetworkPolicy> =>
          self.request('GET', `${base}/network-policy`),

        update: (input: Partial<NetworkPolicy>): Promise<NetworkPolicy> =>
          self.request('PUT', `${base}/network-policy`, { body: input }),

        reset: (): Promise<NetworkPolicy> =>
          self.request('POST', `${base}/network-policy/reset`, { body: {} }),
      },

      /** 审计日志 */
      auditLog: {
        query: (opts?: {
          current?: number
          pageSize?: number
          category?: string
          decision?: string
          since?: number
        }): Promise<AuditLogEntry[]> =>
          self.request('GET', `${base}/audit-log`, {
            query: compactQuery({
              current: opts?.current ?? 1,
              pageSize: opts?.pageSize ?? 50,
              category: opts?.category,
              decision: opts?.decision,
              since: opts?.since,
            }),
          }),

        purge: (days?: number): Promise<{ removed: number; days: number }> =>
          self.request('DELETE', `${base}/audit-log`, {
            query: { days: days ?? 30 },
          }),
      },
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 15. LSP 诊断（@stability experimental）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability experimental */
  get lsp() {
    const self = this
    const base = '/api/v1/lsp'
    return {
      adapters: (): Promise<LspAdapter[]> => self.request('GET', `${base}/adapters`),

      diagnose: (
        filePath: string,
        opts?: {
          content?: string
          adapters?: string[]
          sessionId?: string
          useCache?: boolean
        },
      ): Promise<LspDiagnosticResult> =>
        self.request('POST', `${base}/diagnose`, { body: { filePath, ...opts } }),

      clearCache: (days?: number): Promise<{ removed: number; days: number }> =>
        self.request('DELETE', `${base}/cache`, { query: { days: days ?? 7 } }),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 16. 性能统计（@stability experimental）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability experimental */
  get performance() {
    const self = this
    const base = '/api/v1/performance'
    return {
      stats: (): Promise<PerformanceStats> => self.request('GET', `${base}/stats`),

      setToolPoolLimit: (limit: number): Promise<{ limit: number }> =>
        self.request('POST', `${base}/tool-pool`, { body: { limit } }),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 17. DeepSeek 专有通道（@stability experimental）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability experimental */
  get deepseek() {
    const self = this
    const base = '/api/v1/deepseek'
    return {
      status: (): Promise<DeepSeekStatus> => self.request('GET', `${base}/status`),

      fim: (
        prompt: string,
        suffix: string,
        opts?: { maxTokens?: number; model?: string },
      ): Promise<DeepSeekFimResult> =>
        self.request('POST', `${base}/fim`, { body: { prompt, suffix, ...opts } }),

      json: (
        prompt: string,
        opts?: { systemPrompt?: string; model?: string },
      ): Promise<DeepSeekJsonResult> =>
        self.request('POST', `${base}/json`, { body: { prompt, ...opts } }),

      prefix: (
        prompt: string,
        prefix: string,
        opts?: { systemPrompt?: string; model?: string },
      ): Promise<DeepSeekPrefixResult> =>
        self.request('POST', `${base}/prefix`, { body: { prompt, prefix, ...opts } }),

      prices: (): Promise<DeepSeekPricesConfig> => self.request('GET', `${base}/prices`),

      updatePrices: (config: DeepSeekPricesConfig): Promise<DeepSeekPricesConfig> =>
        self.request('PUT', `${base}/prices`, { body: config }),

      balance: (): Promise<DeepSeekBalance> => self.request('GET', `${base}/balance`),

      models: (): Promise<DeepSeekModelsResult> => self.request('GET', `${base}/models`),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 18. 终端（@stability experimental）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability experimental */
  get terminal() {
    const self = this
    const base = '/api/v1/terminal'
    return {
      create: (
        sessionId: string,
        opts?: { cwd?: string; cols?: number; rows?: number },
      ): Promise<TerminalCreateResult> =>
        self.request('POST', `${base}/create`, { body: { sessionId, ...opts } }),

      delete: (id: string): Promise<{ success: boolean }> =>
        self.request('DELETE', `${base}/${encodeURIComponent(id)}`),

      wsUrl: (id: string): string =>
        `${self.baseUrl}${base}/ws/${encodeURIComponent(id)}`.replace(/^http/, 'ws'),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 19. 工作区（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability core */
  get workspace() {
    const self = this
    const base = '/api/v1/workspace'
    return {
      files: (sessionId?: string): Promise<FileTreeNode> =>
        self.request('GET', `${base}/files`, {
          query: compactQuery({ sessionId }),
        }),

      recent: (): Promise<RecentWorkspace[]> => self.request('GET', `${base}/recent`),

      fileInfo: (sessionId: string, filePath: string): Promise<FileInfo> =>
        self.request('GET', `${base}/file/info`, {
          query: { sessionId, path: filePath },
        }),

      fileContent: (sessionId: string, filePath: string): Promise<FileContent> =>
        self.request('GET', `${base}/file/content`, {
          query: { sessionId, path: filePath },
        }),

      imageUrl: (sessionId: string, filePath: string): string =>
        `${self.baseUrl}${base}/image?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(filePath)}`,

      writeFile: (
        sessionId: string,
        filePath: string,
        content: string,
        encoding?: 'utf-8' | 'base64',
      ): Promise<{ path: string; size: number }> =>
        self.request('POST', `${base}/file`, {
          body: { sessionId, path: filePath, content, encoding },
        }),

      /** 通过 FormData 上传二进制文件（保留原始字节流） */
      uploadForm: (formData: FormData): Promise<WorkspaceUploadResult> =>
        self.request('POST', `${base}/upload`, { body: formData }),

      createFile: (sessionId: string, filePath: string): Promise<{ path: string }> =>
        self.request('POST', `${base}/file/create`, {
          body: { sessionId, path: filePath },
        }),

      createFolder: (sessionId: string, folderPath: string): Promise<{ path: string }> =>
        self.request('POST', `${base}/folder/create`, {
          body: { sessionId, path: folderPath },
        }),

      moveFile: (
        sessionId: string,
        srcPath: string,
        destPath: string,
      ): Promise<{ path: string }> =>
        self.request('POST', `${base}/file/move`, {
          body: { sessionId, srcPath, destPath },
        }),

      trashFile: (sessionId: string, filePath: string): Promise<{ success: boolean }> =>
        self.request('POST', `${base}/file/trash`, {
          body: { sessionId, path: filePath },
        }),

      formatFile: (
        sessionId: string,
        filePath: string,
        content: string,
      ): Promise<{ content: string }> =>
        self.request('POST', `${base}/file/format`, {
          body: { sessionId, path: filePath, content },
        }),

      streamUrl: (sessionId: string, filePath: string): string =>
        `${self.baseUrl}${base}/file/stream?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(filePath)}`,

      downloadUrl: (sessionId: string, filePath: string): string =>
        `${self.baseUrl}${base}/file/download?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(filePath)}`,

      deleteRecentWorkspace: (sessionId: string): Promise<boolean> =>
        self.request('DELETE', `${base}/recent/${encodeURIComponent(sessionId)}`),

      renameWorkspace: (oldName: string, newName: string): Promise<boolean> =>
        self.request('POST', `${base}/rename`, { body: { oldName, newName } }),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 20. MCP 服务器配置 CRUD（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability core */
  get mcp() {
    const self = this
    const base = '/api/v1/mcp/servers'
    return {
      list: (opts?: {
        current?: number
        pageSize?: number
        scope?: 'project' | 'global'
      }): Promise<McpServerRecord[]> =>
        self.request('GET', base, {
          query: compactQuery({
            current: opts?.current,
            pageSize: opts?.pageSize,
            scope: opts?.scope,
          }),
        }),

      get: (id: string): Promise<McpServerRecord> =>
        self.request('GET', `${base}/${encodeURIComponent(id)}`),

      create: (data: CreateMcpServerInput): Promise<McpServerRecord> =>
        self.request('POST', base, { body: data }),

      update: (id: string, data: UpdateMcpServerInput): Promise<McpServerRecord> =>
        self.request('PUT', `${base}/${encodeURIComponent(id)}`, { body: data }),

      patch: (id: string, data: UpdateMcpServerInput): Promise<McpServerRecord> =>
        self.request('PATCH', `${base}/${encodeURIComponent(id)}`, { body: data }),

      delete: (id: string): Promise<void> =>
        self.request('DELETE', `${base}/${encodeURIComponent(id)}`),

      enable: (id: string): Promise<McpServerRecord> =>
        self.request('POST', `${base}/${encodeURIComponent(id)}/enable`, { body: {} }),

      disable: (id: string): Promise<McpServerRecord> =>
        self.request('POST', `${base}/${encodeURIComponent(id)}/disable`, { body: {} }),

      test: (id: string): Promise<MCPTestResult> =>
        self.request('POST', `${base}/${encodeURIComponent(id)}/test`, { body: {} }),

      restart: (name: string): Promise<McpServerRecord> =>
        self.request('POST', `${base}/${encodeURIComponent(name)}/restart`, { body: {} }),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 21. 知识库 (RAG)（@stability core）
  // ═══════════════════════════════════════════════════════════════════════════

  /** @stability core */
  get knowledge() {
    const self = this
    const base = '/api/v1/knowledge'
    return {
      /** 查询支持上传解析的知识库文件格式 */
      formats: (): Promise<KnowledgeFormats> =>
        self.request('GET', `${base}/formats`),

      /** 知识库分组（Bases）管理 */
      bases: {
        list: (): Promise<KnowledgeBase[]> =>
          self.request('GET', `${base}/bases`),

        get: (id: string): Promise<KnowledgeBase> =>
          self.request('GET', `${base}/bases/${encodeURIComponent(id)}`),

        create: (input: CreateKnowledgeBaseInput): Promise<KnowledgeBase> =>
          self.request('POST', `${base}/bases`, { body: input }),

        update: (id: string, input: UpdateKnowledgeBaseInput): Promise<KnowledgeBase> =>
          self.request('PUT', `${base}/bases/${encodeURIComponent(id)}`, { body: input }),

        delete: (id: string): Promise<{ deleted: boolean }> =>
          self.request('DELETE', `${base}/bases/${encodeURIComponent(id)}`),
      },

      /** 上传文本文档（向后兼容 2 参旧签名，也支持可选 knowledgeBaseId / contentType） */
      upload: (
        filename: string,
        content: string,
        opts?: { knowledgeBaseId?: string; contentType?: string },
      ): Promise<KBDocument> =>
        self.request('POST', `${base}/documents`, {
          body: {
            filename,
            content,
            ...(opts?.knowledgeBaseId !== undefined
              ? { knowledgeBaseId: opts.knowledgeBaseId }
              : {}),
            ...(opts?.contentType !== undefined ? { contentType: opts.contentType } : {}),
          },
        }),

      /** 通过 FormData 上传二进制/办公文档至知识库 */
      uploadForm: (formData: FormData, knowledgeBaseId?: string): Promise<KBDocument> =>
        self.request('POST', `${base}/documents`, {
          body: formData,
          query: compactQuery({ knowledgeBaseId }),
        }),

      /** 列出当前租户的文档（支持按知识库与分页过滤） */
      list: (opts?: {
        knowledgeBaseId?: string
        current?: number
        pageSize?: number
      }): Promise<KBDocument[]> =>
        self.request('GET', `${base}/documents`, {
          query: compactQuery({
            knowledgeBaseId: opts?.knowledgeBaseId,
            current: opts?.current,
            pageSize: opts?.pageSize,
          }),
        }),

      /** 获取单个文档详情 */
      get: (id: string): Promise<KBDocument> =>
        self.request('GET', `${base}/documents/${encodeURIComponent(id)}`),

      /** 删除文档 */
      delete: (id: string): Promise<{ deleted?: boolean } | void> =>
        self.request('DELETE', `${base}/documents/${encodeURIComponent(id)}`),

      /** 全文/语义搜索知识库（可选限定 knowledgeBaseIds） */
      search: (
        query: string,
        limit = 5,
        knowledgeBaseIds?: string[],
      ): Promise<KBSearchResult[]> =>
        self.request('POST', `${base}/search`, {
          body: {
            query,
            limit,
            ...(knowledgeBaseIds ? { knowledgeBaseIds } : {}),
          },
        }),
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 22. 指标统计（@stability experimental）
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * 获取 Prometheus 格式的监控指标（纯文本）
   *
   * @stability experimental
   */
  async getMetrics(): Promise<string> {
    return this.request('GET', '/metrics', { rawText: true })
  }
}

/** 指向默认本地引擎地址（http://127.0.0.1:12323）的便捷客户端实例 */
export const agent = new AgentClient()

export default AgentClient
