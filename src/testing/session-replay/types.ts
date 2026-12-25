import type { LLMStreamChunk } from '../../core/llm-adapter/types.js'

export type ReplayMode = 'replay' | 'refresh' | 'record'
export type ReplayWireMode = 'adapter' | 'anthropic-fetch'
export type ReplayActor = 'main' | 'subagent' | 'compaction' | 'any'

export interface ScenarioTurn {
  /** 用户消息内容 */
  message: string
  /** 可选覆盖 sessionId（默认复用 scenario.id） */
  sessionId?: string
  /** 可选覆盖系统提示词 */
  systemPrompt?: string
  /** 可选开启思考模式 */
  thinkingMode?: boolean
  /** 可选指定模型 ID */
  model?: string
  /** 可选覆盖本轮请求头 */
  headers?: Record<string, string>
  /** 可选覆盖本轮安全模式（写入 tenant_config / security_mode） */
  securityMode?: 'safe' | 'standard' | 'full-access'
  /** 可选覆盖本轮额外元数据 */
  metadata?: Record<string, unknown>
  /** 本轮发送前可选执行的确定性工作区/会话预设动作（例如模拟历史前缀变更） */
  beforeTurn?: {
    /** 仅用于验证 Anthropic 思考签名哈希链：修改系统默认身份或提示词改变上游前缀 */
    updateTenantDefaultIdentity?: string
    /** 仅用于验证乐观锁冲突：在两次模型轮次之间外部修改某工作区文件 */
    writeWorkspaceFile?: { path: string; content: string }
    /** 仅用于验证 MCP 按需加载：写入项目级 mcp.json 夹具 */
    writeMcpConfig?: Record<string, unknown>
  }
}

export interface ScenarioSpec {
  id: string
  description: string
  /** 安全模式，默认 standard */
  securityMode?: 'safe' | 'standard' | 'full-access'
  /** 工具档位，默认 general */
  toolProfile?: 'general' | 'code'
  /** 厂商类型，默认 openai */
  provider?: 'openai' | 'anthropic'
  /** 回放拦截层：adapter（默认，走 LLMAdapter）或 anthropic-fetch（走真实 AnthropicAdapter + 合成 SSE fetch） */
  wireMode?: ReplayWireMode
  /** 模型名，默认 replay-fixture-model */
  model?: string
  /** 配置的模型上下文窗口（用于验证 fitOutputCap） */
  contextWindow?: number
  /** 请求级默认 maxTokens */
  maxTokens?: number
  /** 是否声明模型支持 thinking */
  thinkingSupported?: boolean
  /** 场景级环境变量覆写（例如 TOOL_OUTPUT_MAX_CHARS） */
  env?: Record<string, string>
  /** 场景级 HTTP 请求头 */
  headers?: Record<string, string>
  /** 可选预设项目级 MCP 配置（写入隔离夹具中的 MCP_CONFIG_PATH） */
  mcpServers?: Array<Record<string, unknown>>
  /** 可选注册额外轻量确定性测试工具（仅用于触发超长 Spill 等受控场景） */
  registerLargeOutputTool?: boolean
  /** 多轮用户输入 */
  turns: ScenarioTurn[]
  /** 附加硬断言开关 */
  assertions?: {
    expectSpillFile?: boolean
    expectRollbackJournalOrChanges?: boolean
    expectPendingAction?: boolean
    expectSubagentRunCountAtLeast?: number
  }
}

export interface RecordedModelStep {
  step: number
  actor?: ReplayActor
  /** adapter 模式下回放的标准化 LLMStreamChunk 数组 */
  chunks?: LLMStreamChunk[]
  /** anthropic-fetch 模式下回放的原始 Anthropic SSE 事件数组 */
  anthropicEvents?: Array<Record<string, unknown>>
  /** 录制时顺带采集的脱敏请求特征（仅作诊断与 diff 参考） */
  capture?: {
    toolCount?: number
    maxTokens?: number
    messageCount?: number
  }
}

export interface ModelCallObservation {
  actor: ReplayActor
  toolCount: number
  hasLoadTools: boolean
  /** 相对本场景首次模型调用新增暴露的工具名（用于断言 load_tools / MCP 按需加载） */
  addedTools: string[]
  maxTokens?: number | null
  messageCount: number
  /** 仅 anthropic-fetch 模式采集：真实线级请求中的思考签名块计数与 thinking 开关 */
  wireThinkingBlockCount?: number
  wireThinkingEnabled?: boolean
}

export interface ToolCallObservation {
  name: string
  ok: boolean
  hasSpillNotice: boolean
  blocked: boolean
  summary: string
}

export interface PendingActionObservation {
  toolName: string
  category?: string
  sandboxEscalation: boolean
}

export interface NormalizedTurnSnapshot {
  turnIndex: number
  httpStatus: number
  finalContent: string
  toolCalls: ToolCallObservation[]
  pendingActions: PendingActionObservation[]
  modelCalls: ModelCallObservation[]
}

export interface NormalizedReplaySnapshot {
  schemaVersion: 1
  scenarioId: string
  turns: NormalizedTurnSnapshot[]
  spillFileCount: number
  fileChangeCount: number
  subagentRunCount: number
  workspaceFiles: Record<string, string>
}
