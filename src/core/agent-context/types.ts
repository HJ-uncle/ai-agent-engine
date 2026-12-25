import type { Logger } from 'pino'
import type { ToolProfile } from '../../tools/tool-profile.js'
import type { RequestBudget } from '../subagent/budget.js'
import type { ResolvedModelConfig } from '../llm-adapter/resolve-model.js'
import type { LLMRequestAttemptEvent } from '../llm-adapter/types.js'
import type { RunObserver, SubagentWireEvent } from '../subagent/types.js'
import type { AuthContext } from '../../auth/types.js'
import type { RootRun } from '../../storage/root-runs/index.js'

// ─── JSON Schema ───────────────────────────────────────────────────────────────

export interface JSONSchema {
  type?: string | string[]
  properties?: Record<string, JSONSchema>
  required?: string[]
  description?: string
  enum?: unknown[]
  items?: JSONSchema
  [key: string]: unknown
}

// ─── Message Types ─────────────────────────────────────────────────────────────

export type MessageRole = 'user' | 'assistant' | 'tool' | 'system'

export interface ToolCall {
  /** Explicit turn-local association captured at announcement, never a tool argument. */
  planStepId?: string
  id: string
  name: string
  args: Record<string, unknown>
  /** Provider replay token; intentionally absent from public tool-call events. */
  thoughtSignature?: string
}

export interface ResponsesReasoningSummaryPart {
  type: 'summary_text'
  text: string
}

export interface ResponsesReasoningContentPart {
  type: 'reasoning_text'
  text: string
}

export interface ResponsesReasoningItem {
  type: 'reasoning'
  id?: string
  summary: ResponsesReasoningSummaryPart[]
  content?: ResponsesReasoningContentPart[]
  encrypted_content?: string
}

export type AnthropicThinkingReplayBlock =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string }

/** Provider-scoped opaque reasoning replay items; intentionally absent from public history/UI. */
export type ProviderReasoningReplay =
  | {
      protocol: 'openai-responses'
      /** Normalized route key (`baseUrl|model`); only replayed to the originating route and model. */
      route: string
      items: ResponsesReasoningItem[]
    }
  | {
      protocol: 'anthropic'
      /** Normalized route key (`baseUrl|model`); only replayed to the originating route and model. */
      route: string
      /** Chained SHA-256 digest of the stable request prefix at generation time. */
      prefixDigest: string
      blocks: AnthropicThinkingReplayBlock[]
    }

export function hasProviderReasoningReplay(message: Pick<Message, 'providerReasoning'> | undefined): boolean {
  const replay = message?.providerReasoning
  if (!replay) return false
  if (replay.protocol === 'openai-responses') return Array.isArray(replay.items) && replay.items.length > 0
  if (replay.protocol === 'anthropic') return Array.isArray(replay.blocks) && replay.blocks.length > 0
  return false
}

export interface Message {
  id?: string          // unique message ID
  role: MessageRole
  content: string | any[]
  /** Actual provider input after attachment extraction; UI content remains separate. */
  modelInputContent?: string | any[]
  reasoningContent?: string // for Deepseek R1 thinking mode
  /** Provider-scoped opaque reasoning replay items (e.g. Responses encrypted_content). */
  providerReasoning?: ProviderReasoningReplay
  toolCall?: ToolCall
  toolCallId?: string  // for tool result messages
  toolName?: string    // for tool result messages
  tokens?: number
  usage?: Record<string, number> | null
  createdAt?: number
  modelId?: string      // real model name used for this message
  clientMessageId?: string
  metadata?: any        // extra business metadata
  /** UI-only lazy tool body descriptor; never sent to a model provider. */
  deferredBody?: { sessionId: string; messageId: string; bytes: number }
  /** UI-only lazy user/assistant content descriptor; never sent to a model provider. */
  deferredContent?: { sessionId: string; messageIds: string[]; bytes: number }
  /** UI-only lazy reasoning descriptor for display history; never sent to a model provider. */
  deferredReasoning?: { sessionId: string; messageId: string; bytes: number }
}

// ─── Tool Types ────────────────────────────────────────────────────────────────

export interface ToolOutcomeMetadata extends Record<string, unknown> {
  deferred?: boolean
  waitingReason?: 'batch_waiting'
  notExecuted?: boolean
  notExecutedReason?: ToolNotExecutedReason
  guardianApproval?: import('../../security/guardian-config.js').GuardianDecisionMeta
}

export interface ToolResult {
  success: boolean
  output: string
  status?: ToolOutcomeStatus
  error?: string
  durationMs?: number
  needsConfirmation?: boolean
  pendingAction?: PendingAction
  /**
   * 文件改动记录（write_file / delete_file 成功后附带）。
   * ReAct loop 会据此向客户端发 __file_change__ 帧，驱动 diff 视图与改动确认面板。
   * 结构见 storage/changes（FileChange），此处用 Record 避免核心类型反向依赖存储层。
   */
  metadata?: ToolOutcomeMetadata
  change?: Record<string, unknown>
  /** Commands can produce several independently reviewable file receipts. */
  changes?: Record<string, unknown>[]
}

export interface PendingAction {
  type: string
  guardianEligible?: boolean
  policyCategory?: import('../../security/policy-engine.js').PolicyCategory
  guardianReview?: import('../../security/guardian-config.js').GuardianDecisionMeta
  [key: string]: unknown
}

export type ToolOutcomeStatus = 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'waiting'
export type ToolExecutionMode = 'readonly' | 'subagent' | 'serial'
export type ToolNotExecutedReason = 'sibling_rejected' | 'user_input_pending' | 'collaboration_pending' | 'run_cancelled' | 'run_ended'

/** Unstarted siblings retain their original invocation across a parked attempt. */
export interface DeferredToolCall {
  toolCall: ToolCall
  messageId: string
  batchIndex: number
  parkedAttemptId?: string
}

export type PendingBatchCommit = (pending: Pending[], deferredToolCalls?: DeferredToolCall[]) => void | Promise<void>

/** Durable user interaction. requestId is the original toolCallId. */
export interface Pending {
  planStepId?: string
  requestId: string
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  messageId?: string
  kind: 'ask' | 'permission'
  pendingAction?: PendingAction
  question?: string
  options?: unknown[]
  status: 'pending' | 'answered'
  output?: string
  /** Public bounded source-guard wait projection; sealed pendingAction remains private. */
  sourceChangeWait?: Record<string, unknown>
}

export interface ResumeToolCall {
  toolCall: ToolCall
  messageId?: string
  decision: 'approved' | 'rejected' | 'answered'
  output?: string
  /** Frozen operation preview from the accepted durable permission request. */
  pendingAction?: PendingAction
}

export class ToolError extends Error {
  constructor(
    message: string,
    public readonly toolName: string,
    public readonly code: string = 'TOOL_ERROR',
  ) {
    super(message)
    this.name = 'ToolError'
  }
}

export class DuplicateToolError extends ToolError {
  constructor(toolName: string) {
    super(`Tool "${toolName}" is already registered`, toolName, 'DUPLICATE_TOOL')
    this.name = 'DuplicateToolError'
  }
}

export class ToolNotFoundError extends ToolError {
  constructor(toolName: string) {
    super(`Tool "${toolName}" not found`, toolName, 'TOOL_NOT_FOUND')
    this.name = 'ToolNotFoundError'
  }
}

// ─── Tool Interface ────────────────────────────────────────────────────────────

export interface Tool {
  readonly name: string
  readonly displayName?: string
  readonly description: string
  readonly parameters: JSONSchema
  readonly source?: string
  readonly pluginId?: string
  readonly outputSchema?: JSONSchema
  readonly executionMode?: ToolExecutionMode
  preflight?(args: unknown, ctx: AgentContext): Promise<ToolResult | undefined>
  execute(args: unknown, ctx: AgentContext): Promise<ToolResult>
}

// ─── Storage Interfaces (forward declarations) ────────────────────────────────

export interface ConversationHistory {
  /** Compaction retains the complete, explicitly searchable transcript. */
  readonly retainsArchive?: boolean
  searchArchive?(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>, options: HistorySearchOptions): Promise<HistorySearchResult>
  append(message: Message, ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>): Promise<string>
  /** Persist an admitted user seed before acknowledging its durable outbox. */
  appendAdmissionUser?(message: Message, ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>,
    anchor: import('../../storage/root-admission/projection.js').AdmissionMessageAnchor): Promise<string>
  /** Conditional result persistence and replay receipt share the storage mutation boundary. */
  appendIfActiveToolCallAnchor?(message: Message, ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>,
    anchor: ConversationToolCallAnchor): Promise<ConversationConditionalAppend>
  /** Returns windowed messages for LLM context (applying token window). */
  getHistory(ctx: Pick<AgentContext, 'tenantId' | 'sessionId' | 'inheritContext'>): Promise<Message[]>
  /** Returns ALL stored messages without any windowing/truncation. */
  getFullHistory(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>, options?: ConversationHistoryReadOptions): Promise<Message[]>
  /** Whether the target session already contains durable history rows. */
  hasSessionHistory?(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>): Promise<boolean>
  /** Atomically populate a brand-new forked session with remapped messages. Rejects if target already has history. */
  writeForkedSession?(
    ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>,
    messages: Array<Message & { conversationId?: string }>,
  ): Promise<void>
  /** Only current model-projection anchors qualify; archived or deleted dispatches do not. */
  getActiveToolCallAnchor?(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>,
    key: ConversationToolCallAnchor): Promise<ConversationToolCallAnchor | null>
  /**
   * Returns the user-visible transcript, including messages hidden by a
   * JSONL compaction summary.  This is deliberately separate from
   * getFullHistory(): archive data must never be fed back into the model
   * context automatically.
   */
  getArchive?(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>, page?: { offset: number; limit: number }): Promise<ConversationArchive>
  /** Complete user-turn navigation and selected display bodies, independent of model compaction. */
  getDisplayHistory?(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>, options?: ConversationDisplayOptions): Promise<ConversationDisplayHistory>
  clear(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>, options?: { tombstone?: boolean }): Promise<void>
  summarize(ctx: AgentContext): Promise<void>
  /** 物理删除某条消息（及其对应的数据库行） */
  deleteMessage(messageId: string, tenantId: string): Promise<void>
  /** 更新消息内容（用于编辑） */
  updateMessageContent(messageId: string, tenantId: string, content: string | any[], tokens: number, metadata?: any): Promise<void>
  /** 删除某个 ID 之后的所有消息（用于回滚） */
  deleteMessagesAfterId(dbId: number, sessionId: string, tenantId: string): Promise<void>
  /** 删除一整轮（该 conversation_id 的所有行），返回删除条数 */
  deleteByConversationId(conversationId: string, tenantId: string, sessionId?: string): Promise<number>
  /** Exact message lookup, including archived evidence; a supplied sessionId confines reads to that tenant/session. */
  getMessageById(messageId: string, tenantId: string, sessionId?: string): Promise<(Message & { conversationId?: string; dbId: number }) | null>
  /** 按 conversationId 查询整轮消息 */
  getByConversationId(conversationId: string, tenantId: string): Promise<(Message & { conversationId?: string })[]>
  /** 会话列表（供历史面板展示） */
  listSessions(tenantId: string): Promise<Array<{ sessionId: string; lastMessage?: string; lastAt?: number; messageCount: number; title?: string; lastReply?: string }>>
  /** 会话 token 使用统计 */
  getSessionUsage(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>, conversationId?: string): Promise<Record<string, number>>
  /** Session and selected-turn billing totals from one durable read revision. */
  getUsageTotals?(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>, conversationId: string): Promise<{
    sessionUsage: Record<string, number>; turnUsage: Record<string, number>
  }>
  /** Returns the windowed token count (tokens in the messages returned by getHistory). */
  getTokenCount(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>): Promise<number>
  /** Returns the raw total token count across ALL stored messages (before windowing). */
  getRawTokenCount(ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>): Promise<number>
  /**
   * Compress old messages by replacing them with an LLM-generated summary.
   *
   * 第三参支持两种形态：
   * - `keepRecent?: number`（旧）：按条数保留最近 N 条原文
   * - `{ keepRecentTokens?: number, force?: boolean }`：按模型输入预算保留完整工具交换；
   *   force 在请求已超压缩阈值时保证摘要至少覆盖一部分历史。
   *
   * 返回值：压缩前后历史 token 估算（供自动压缩状态与审计日志使用）
   */
  compress(
    ctx: Pick<AgentContext, 'tenantId' | 'sessionId'> & Pick<Partial<AgentContext>, 'signal'> & { compressionReceipt?: { covered?: number } },
    summarizeFn: (messages: Message[], evidence?: CompactionArchiveEvidence, coverage?: string) => Promise<string>,
    keepRecent?: number | { keepRecentTokens?: number; force?: boolean },
  ): Promise<{ preTokens: number; postTokens: number }>
  /** Read-only snapshot. Only the subsequent compress callback can authorize reuse. */
  previewCompression?(ctx: Pick<AgentContext, 'tenantId' | 'sessionId' | 'signal'>,
    retention: { keepRecentTokens: number; force: boolean }): Promise<CompressionPreview>
  /**
   * Atomically replace only the captured prefix [..leafSeq] with a prepared summary while
   * preserving any newer messages appended after the snapshot (live suffix).
   * Refuses installation if the prefix was edited/deleted/microcompacted or another compaction/clear occurred.
   */
  installPrefixCompaction?(
    ctx: Pick<AgentContext, 'tenantId' | 'sessionId'> & Pick<Partial<AgentContext>, 'signal'> & { compressionReceipt?: { covered?: number } },
    input: { preview: CompressionPreview; summary: string },
  ): Promise<PrefixCompactionResult>
  /**
   * Micro-compact：清理旧的 tool 结果内容并替换为占位符（保留最近 keepRecent 条消息，
   * 或显式指定 keepRecentTools 时按 tool 消息条数保留；protectRecentTools 可保护最新
   * 若干条 tool 结果不被 maxChars 立即清空）。
   * 不动对话结构、不调 LLM，通常在全量压缩前先跑一次（对齐 Claude Code 的清理策略）。
   * 返回清理条数与释放的 token 数；无可清理内容时返回 { cleared: 0, freedTokens: 0 }。
   */
  microCompactToolResults(
    ctx: Pick<AgentContext, 'tenantId' | 'sessionId'>,
    opts?: { keepRecent?: number; keepRecentTools?: number; protectRecentTools?: number; maxChars?: number },
  ): Promise<{ cleared: number; freedTokens: number }>
}

/** Narrow parent identity, deliberately excluding message content and tool arguments. */
export interface ConversationToolCallAnchor {
  messageId: string
  toolCallId: string
  conversationId: string
}

export interface ConversationConditionalAppend {
  messageId: string
  disposition: 'appended' | 'duplicate' | 'suppressed'
}

/** Storage-authenticated original messages covered by the next archive summary. */
export interface CompressionPreview {
  source: Message[]
  evidence?: CompactionArchiveEvidence
  coverage?: string
  /** Storage-issued prefix anchor enabling live-suffix-preserving installation. */
  anchor?: PrefixCompactionAnchor
}

export interface PrefixCompactionAnchor {
  backend: 'jsonl' | 'sqlite'
  coverage: string
  prefixDigest: string
  leafMessageId: string
  leafSeq: number
  retainedUuids: string[]
  olderCount: number
  floorSeq: number
}

export type PrefixCompactionResult =
  | { installed: true; preTokens: number; postTokens: number; suffixCount: number }
  | { installed: false; reason: 'prefix_mutated' | 'already_compacted' | 'maintenance_conflict' | 'empty' }

export interface CompactionArchiveEvidence {
  /** Actual system rows after edits/deletions; excludes generated summaries. */
  systemMessages: readonly Message[]
}

export interface HistorySearchOptions {
  query?: string
  messageId?: string
  messageIds?: readonly string[]
  role?: MessageRole
  offset?: number
  limit?: number
}

export interface HistorySearchResult {
  messages: Message[]
  totalMatches: number
  nextOffset: number | null
  backend: 'jsonl' | 'sqlite'
}

export interface ConversationHistoryReadOptions {
  /** Keep large content-addressed tool bodies out of the returned projection. */
  deferBodies?: boolean
  /** Keep large assistant reasoning out of the returned display projection. */
  deferReasoning?: boolean
}

export interface ConversationDisplayOptions {
  anchorMessageId?: string
  limit?: number
  /** Display controller followups inside their existing root turn; legacy user-message paging is the default. */
  groupRootFollowups?: boolean
  /** Return large tool bodies as validated deferred references for UI bootstrap. */
  deferBodies?: boolean
  /** Return large assistant reasoning as validated deferred references for UI bootstrap. */
  deferReasoning?: boolean
}

export type ConversationDisplayTurnOrigin = 'human' | 'peer' | 'system'

export interface ConversationDisplayTurn {
  userMessageId: string
  conversationId?: string
  preview: string
  createdAt?: number
  origin?: ConversationDisplayTurnOrigin
}

export interface ConversationDisplayHistory {
  schemaVersion: 1
  grouping?: 'root'
  turns: ConversationDisplayTurn[]
  messages: Message[]
  loadedTurnIds: string[]
  revision: string
  /** Changes for edits/deletions/replacement, but not ordinary append or JSONL summarization. */
  mutationRevision: string
  backend: 'jsonl' | 'sqlite'
  completeness: 'complete' | 'sqlite_compacted'
  /** True when the lightweight page stopped before the requested turn count. */
  pageTruncated?: boolean
  /** Root-run metadata for the materialized turns; older clients may omit it. */
  rootRuns?: RootRun[]
}

export interface ConversationArchive {
  messages: Message[]
  /** Complete transcript count even when only one page is materialized. */
  totalMessageCount?: number
  /** Opaque snapshot identity used to refresh pages after same-count edits. */
  archiveRevision?: string
  /** True when the current context is a compacted projection of the archive. */
  compressed: boolean
  /** The latest summary marker, when the backend retained one. */
  summary?: {
    content: string
    leafSeq?: number
    preTokens?: number
    postTokens?: number
    transcriptPath?: string
  }
  /** Number of messages in the compacted context projection. */
  currentMessageCount: number
  /** Backend identifier, useful for diagnostics and UI copy. */
  backend: 'jsonl' | 'sqlite'
}

// ─── Tool Registry Interface ───────────────────────────────────────────────────

export interface IToolRegistry {
  register(tool: Tool): void
  unregister(name: string): void
  list(): Array<{ name: string; displayName?: string; description: string; parameters: JSONSchema; source?: string; pluginId?: string; outputSchema?: JSONSchema }>
  /** Trusted builtin descriptions may be compacted for model input; execution/catalogue stay canonical. */
  listForModel?(): ReturnType<IToolRegistry['list']>
  /** Request exposure may defer trusted builtin schemas; it never grants execution rights. */
  listForRequest?(history?: readonly Message[]): ReturnType<IToolRegistry['list']>
  loadForModel?(names: readonly string[]): string[]
  modelToolLoadingCandidates?(): readonly string[]
  /** Implementation identity checks stay server-side, never inferred from a tool name. */
  hasModelToolLoader?(): boolean
  modelToolRegistrationVersion?(name: string): number | undefined
  /** Trusted builtins that support recoverable, request-only write argument projection. */
  supportsHistoryProjection?(name: string): boolean
  /** Only authenticated builtins may mint compact Office receipts for archived results. */
  supportsOfficeEvidence?(name: string): boolean
  /** Saved screenshot receipts require the exact builtin implementation. */
  supportsScreenshotEvidence?(name: string): boolean
  /** Already-resolved, admitted skill descriptions; never rebuild from global discovery in children. */
  skillsForPrompt?(): readonly import('../../skills/external-loader.js').ExternalSkill[]
  execute(name: string, args: unknown, ctx: AgentContext): Promise<ToolResult>
  preflight?(name: string, args: unknown, ctx: AgentContext): Promise<ToolResult | undefined>
  executionMode?(name: string, args?: unknown): ToolExecutionMode
  has(name: string): boolean
}

// ─── AgentContext ──────────────────────────────────────────────────────────────

export type BrowserPrincipal = Pick<AuthContext, 'tenantId' | 'userId' | 'method'>

/** Runtime-owned fact after an explicit continuation admission; never a model argument. */
export interface ExecutionContinuation {
  kind: 'root' | 'child'
  previousAttemptId: string
  attemptId: string
  previousRunId?: string
}

export interface AgentContext {
  /** Active primary Agent ID (e.g., builtin:developer for Aether Code). */
  agentId?: string
  /** Descriptive UI capabilities; never used to grant execution authority. */
  clientCapabilities?: import('../client-capabilities.js').ClientCapabilityManifest
  /** Trusted server capability; never copied into model metadata or continuation. */
  executionOwner?: import('../collaboration/execution-owner.js').ExecutionOwner
  /** Runtime-minted attempt identity for durable transcript segmentation. */
  executionAttemptId?: string
  executionContinuation?: Readonly<ExecutionContinuation>
  /** Candidate notification is separate from the answerable durable commit. */
  commitPending?: (pending: Pending) => void | Promise<void>
  /** Atomic batch commit when multiple calls in one batch wait for user input. */
  commitPendingBatch?: PendingBatchCommit
  /** A current trusted HTTP authority snapshot; not persisted in continuation profiles. */
  browserAuthority?: import('../browser-authority.js').BrowserHostAuthority
  /** Native host routing uses server authentication; never accept this from model/user args. */
  browserPrincipal?: Readonly<BrowserPrincipal>
  /** Current authenticated root actor; never copied into child contexts or model arguments. */
  managementPrincipal?: Readonly<AuthContext>
  /** Bound Agent's original knowledge permissions; request/RAG selections cannot widen this management ceiling. */
  managementKnowledgeScope?: readonly string[] | null
  /** Request-resolved resource ceiling for ordinary model-created children; explicit user-selected collaborators use their own bindings. */
  resourceScope?: { skills?: readonly string[] | null; mcpServers?: readonly string[] | null; knowledgeBases?: readonly string[] | null }
  rootRunId?: string
  turnId?: string
  userMessageId?: string
  assistantMessageId?: string
  onPending?: (pending: Pending) => void | Promise<void>
  onPendingBatch?: PendingBatchCommit
  resumeToolCall?: ResumeToolCall
  resumeToolCalls?: ResumeToolCall[]
  resumeDeferredToolCalls?: DeferredToolCall[]
  approvedToolCallId?: string
  /** Host-initiated command restarts must be checked without any earlier session grant. */
  ignoreSessionCommandApproval?: boolean
  cwd?: string
  projectRoot?: string
  scratchDir?: string
  resolvedModel?: ResolvedModelConfig
  onRequestAttempt?: (event: LLMRequestAttemptEvent) => void | Promise<void>
  toolProfile?: ToolProfile
  /** Memory mode is selected by the root request; each context uses its own sessionId boundary. */
  memoryScope?: import('../../storage/memory/settings.js').MemoryMode
  memoryScopes?: readonly import('../../storage/memory/types.js').MemoryScope[]
  requestBudget?: RequestBudget
  finalizationReserveTokens?: number
  runObserver?: Partial<RunObserver>
  subagentEventVersion?: 2
  emitSubagentEvent?: (event: SubagentWireEvent) => void | Promise<void>
  emitCommandOutputDelta?: (event: import('../command-jobs/types.js').CommandOutputDeltaEvent) => void
  emitCommandJob?: (job: import('../command-jobs/types.js').CommandJobSnapshot) => void
  emitMcpElicitation?: (event: import('../../tools/mcp/types.js').McpElicitationWireEvent) => void
  emitMcpEvent?: (event: import('../../tools/mcp/types.js').McpServerWireEvent) => void
  emitGuardianReview?: (event: import('../stream-pipeline/stream-projection.js').GuardianReviewEvent) => void
  emitImageResult?: (result: import('../final-result.js').FinalResult) => void | Promise<void>
  emitRootActivity?: (run: import('../../storage/root-runs/index.js').RootRun) => void | Promise<void>
  rootSessionId?: string
  parentSessionId?: string
  parentConversationId?: string
  parentMessageId?: string
  parentToolCallId?: string
  conversationId?: string
  currentMessageId?: string
  runId?: string

  tenantId: string
  sessionId: string
  workspaceDir: string
  workspacePaths?: string[] // 自定义工作区路径列表
  tools: IToolRegistry
  history: ConversationHistory
  logger: Logger
  /** 本地 token 预算；未配置（env/调用方都没给）时不设本地上限，由模型窗口/服务端决定 */
  tokenBudget?: number
  requestId?: string
  signal?: AbortSignal
  /** 当前正在执行的工具调用 ID（ReAct 循环执行前注入），供子代理等工具按调用粒度注册取消句柄 */
  currentToolCallId?: string
  inheritContext?: boolean
  /** 当前请求绑定的模型名（供工具按模型能力做不同处理） */
  modelName?: string
  /** 当前模型的能力集（来自 model-capabilities 注册表） */
  modelCaps?: import('../model-capabilities/index.js').ModelCapabilities
  /** 模型上下文窗口是否由用户/请求显式配置（全局预算未显式配置时不被默认预算压制） */
  modelContextWindowConfigured?: boolean
  /** 按用途指派：子代理默认模型（客户端设置下发；空 = 跟随 modelName） */
  subagentModel?: string
  /** 按用途指派：轻任务模型（vision-proxy 等旁路调用；空 = env/主模型回退） */
  utilityModel?: string
  /** Single-use toolCallIds approved by Guardian semantic review (never pollutes session whitelist). */
  guardianApprovedCallIds?: Set<string>
  /** Optional Guardian reviewer override for dependency injection / testing. */
  guardianReviewer?: (
    req: import('../../security/guardian-reviewer.js').GuardianReviewRequest,
  ) => Promise<import('../../security/guardian-config.js').GuardianDecisionMeta>
}

// ─── AgentContext Factory Options ─────────────────────────────────────────────

export interface CreateAgentContextOptions {
  agentId?: string
  clientCapabilities?: import('../client-capabilities.js').ClientCapabilityManifest
  executionOwner?: import('../collaboration/execution-owner.js').ExecutionOwner
  executionAttemptId?: string
  executionContinuation?: Readonly<ExecutionContinuation>
  commitPending?: (pending: Pending) => void | Promise<void>
  commitPendingBatch?: PendingBatchCommit
  browserAuthority?: import('../browser-authority.js').BrowserHostAuthority
  browserPrincipal?: Readonly<BrowserPrincipal>
  managementPrincipal?: Readonly<AuthContext>
  managementKnowledgeScope?: readonly string[] | null
  resourceScope?: AgentContext['resourceScope']
  rootRunId?: string
  turnId?: string
  userMessageId?: string
  assistantMessageId?: string
  onPending?: (pending: Pending) => void | Promise<void>
  onPendingBatch?: PendingBatchCommit
  resumeToolCall?: ResumeToolCall
  resumeToolCalls?: ResumeToolCall[]
  resumeDeferredToolCalls?: DeferredToolCall[]
  approvedToolCallId?: string
  cwd?: string
  projectRoot?: string
  scratchDir?: string
  resolvedModel?: ResolvedModelConfig
  onRequestAttempt?: (event: LLMRequestAttemptEvent) => void | Promise<void>
  toolProfile?: ToolProfile
  memoryScope?: import('../../storage/memory/settings.js').MemoryMode
  memoryScopes?: readonly import('../../storage/memory/types.js').MemoryScope[]
  requestBudget?: RequestBudget
  finalizationReserveTokens?: number
  runObserver?: Partial<RunObserver>
  subagentEventVersion?: 2
  emitSubagentEvent?: (event: SubagentWireEvent) => void | Promise<void>
  emitCommandOutputDelta?: (event: import('../command-jobs/types.js').CommandOutputDeltaEvent) => void
  emitCommandJob?: (job: import('../command-jobs/types.js').CommandJobSnapshot) => void
  emitMcpElicitation?: (event: import('../../tools/mcp/types.js').McpElicitationWireEvent) => void
  emitMcpEvent?: (event: import('../../tools/mcp/types.js').McpServerWireEvent) => void
  emitGuardianReview?: (event: import('../stream-pipeline/stream-projection.js').GuardianReviewEvent) => void
  emitRootActivity?: (run: import('../../storage/root-runs/index.js').RootRun) => void | Promise<void>
  rootSessionId?: string
  parentSessionId?: string
  parentConversationId?: string
  parentMessageId?: string
  parentToolCallId?: string
  conversationId?: string
  currentMessageId?: string
  runId?: string
  modelName?: string
  modelCaps?: import('../model-capabilities/index.js').ModelCapabilities
  modelContextWindowConfigured?: boolean
  subagentModel?: string
  guardianApprovedCallIds?: Set<string>
  guardianReviewer?: AgentContext['guardianReviewer']
  utilityModel?: string
  sessionId: string
  tenantId?: string
  workspacePaths?: string[] // 自定义工作区路径列表
  tools: IToolRegistry
  history: ConversationHistory
  logger: Logger
  tokenBudget?: number
  requestId?: string
  signal?: AbortSignal
  inheritContext?: boolean
}
