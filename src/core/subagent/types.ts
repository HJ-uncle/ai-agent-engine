import type { BuiltinAgentRole } from './builtin-roles.js'
import type { SubagentResultMetadata } from './result.js'

export type RunStatus = 'queued' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'blocked' | 'interrupted'

export interface RunError {
  code: string
  message: string
  retryable: boolean
}

export interface RunUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  estimated?: boolean
  unknown?: boolean
}

export interface SubagentToolCall {
  id: string
  name: string
  args: unknown
  status: 'running' | 'succeeded' | 'failed' | 'cancelled'
  output?: string
  error?: RunError
  startedAt?: number
  finishedAt?: number
  durationMs?: number
}

export interface SubagentContinuationProfile {
  /** Plugin-owned identity and explicit mounts; omitted scopes preserve the original SDK capability scope. */
  pluginAgent?: import('../../plugins/capability-contract.js').PluginAgentConfiguration
  /** Plugin-owned per-call model controls; omitted fields inherit on continuation. */
  pluginAgentParameters?: {
    thinking?: boolean
    reasoningEffort?: string
    temperature?: number
    maxTokens?: number
  }
  /** Server-created independent root; never a model-supplied execution identity. */
  pluginRootRunId?: string
  pluginRootAttemptId?: string
  pluginResponseRequestId?: string
  /** Frozen custom-Agent configuration; a follow-up must keep the same identity and permissions. */
  agent?: {
    id: string
    name: string
    description?: string
    systemPrompt?: string
    developerInstructions?: string
    model?: string
    reasoningEffort?: string
    temperature?: number
    skills: string[]
    mcpServers: string[]
    knowledgeBases: string[]
    allowedTools: string[]
    readOnly?: boolean
  }
  /** Only a server-validated, explicit user delegation may use its Agent's own tool catalog. */
  userDelegated?: boolean
  /** Frozen builtin template identity; multiple children may use the same template. */
  builtinRole?: BuiltinAgentRole
  builtinRoleVersion?: number
  role?: string
  readOnly: boolean
  systemPrompt: string
  toolNames: string[]
  /** Frozen explicit knowledge read scope; follow-ups may only narrow it under current authorization. */
  knowledgeReadScope?: string[]
  /** Server-verified immutable plugin code; names alone cannot recover an implementation. */
  pluginToolkits?: import('../../plugins/identity.js').PluginToolkitBinding[]
  workspacePaths: string[]
  projectRoot?: string
  cwd?: string
}

export interface SubagentRun extends Partial<SubagentResultMetadata> {
  schemaVersion: 1
  runId: string
  tenantId: string
  rootSessionId: string
  parentSessionId: string
  parentConversationId: string
  parentMessageId: string
  parentToolCallId: string
  /** Parent plan association only; never replaces dispatch or continuation anchors. */
  planStepId?: string
  /** Server-owned admission mode; async completion is a separate notification. */
  parentToolName?: 'subagent' | 'subagent_start'
  childSessionId: string
  resumeFromRunId?: string
  /** A continuation resumes the same task without manufacturing another user input. */
  continuationMode?: 'continue' | 'followup'
  /** Stable logical task grouping; parentConversationId still belongs to the current owner. */
  taskTurnId?: string
  agentId?: string
  agentName?: string
  continuation?: SubagentContinuationProfile
  task: string
  description: string
  modelId: string
  status: RunStatus
  lastSeq: number
  createdAt: number
  updatedAt: number
  startedAt?: number
  finishedAt?: number
  durationMs?: number
  stopReason?: string
  error?: RunError
  waitingFor?: 'root'
  resultSummary?: string
  partialOutput?: string
  /** Latest actual automatic reduction in this invocation; never inherited by a resumed run. */
  compaction?: CompactionState
  externalEffectStatus?: 'unknown'
  usage: RunUsage
  toolCalls: SubagentToolCall[]
  transcriptRef: string
}

export interface SubagentEvent {
  schemaVersion: 1
  kind: 'created' | 'started' | 'cancelling' | 'tool.started' | 'tool.completed' | 'usage.updated' | 'output.updated' | 'finished'
  runId: string
  seq: number
  snapshot: SubagentRun
}

/** A resident sample is deliberately distinct from the canonical v1 archive. */
export interface SubagentToolSummary extends SubagentToolCall {
  revisionSeq: number
  ordinal: number
  detailRef: string
  detailTruncated: boolean
  argsPreview?: string
  outputPreview?: string
}

export interface SubagentCoverage {
  asOfSeq: number
  toolCount: number
  includedToolCount: number
  activeToolCount: number
  includedActiveToolCount: number
  ids: string[]
  hasMore: boolean
  truncated: boolean
  completeness: 'complete' | 'partial' | 'unknown'
  nextCursor?: string
}

export interface SubagentRunView extends Omit<SubagentRun, 'schemaVersion' | 'toolCalls' | 'continuation'> {
  schemaVersion: 2
  view: 'summary'
  continuation?: Pick<SubagentContinuationProfile, 'role' | 'readOnly' | 'builtinRole' | 'builtinRoleVersion'>
  toolCalls: SubagentToolSummary[]
  toolCount: number
  activeToolCount: number
  coverage: SubagentCoverage
  latestActivity?: SubagentToolSummary
  recoveryRequired?: boolean
  residentToolCount?: number
  residentBytes?: number
}

export type SubagentIdentity = Pick<SubagentRun, 'tenantId' | 'rootSessionId' | 'parentSessionId' | 'parentConversationId' | 'parentMessageId' | 'parentToolCallId' | 'childSessionId' | 'planStepId'>
export type SubagentViewHeader = Omit<SubagentRunView, 'toolCalls' | 'coverage'>
export interface SubagentDeltaEvent {
  schemaVersion: 2
  kind: SubagentEvent['kind']
  runId: string
  seq: number
  baseSeq: number
  identity: SubagentIdentity
  header?: SubagentViewHeader
  headerPatch: Partial<Omit<SubagentViewHeader, 'schemaVersion' | 'view'>>
  toolUpsert?: SubagentToolSummary
  coverage?: SubagentCoverage
}
/** Exact bounded checkpoint for negotiated recovery and legacy stream conversion. */
export interface SubagentViewEvent {
  schemaVersion: 2
  kind: 'snapshot'
  runId: string
  seq: number
  view: SubagentRunView
}
export type SubagentWireEvent = SubagentEvent | SubagentDeltaEvent | SubagentViewEvent
/** Immutable permissions stay in the server record, never in live deltas. */
export interface SubagentRunHeader extends Omit<SubagentRun, 'toolCalls'> {
  toolCount: number
  activeToolCount: number
  latestActivity?: SubagentToolSummary
  nonPlanToolCount: number
  /** A display-only read never pretends to contain executable permissions. */
  continuationDisplay?: Pick<SubagentContinuationProfile, 'role' | 'readOnly' | 'builtinRole' | 'builtinRoleVersion'>
}
export interface SubagentMutation {
  event: SubagentWireEvent
  header: SubagentRunHeader
  view: SubagentRunView
}

export type CreateSubagentRun = Pick<SubagentRun, 'tenantId' | 'rootSessionId' | 'parentSessionId' | 'parentConversationId' | 'parentMessageId' | 'parentToolCallId' | 'planStepId' | 'task' | 'description' | 'modelId'> & {
  parentToolName?: SubagentRun['parentToolName']
  runId?: string
  childSessionId?: string
  resumeFromRunId?: string
  continuationMode?: 'continue' | 'followup'
  agentId?: string
  agentName?: string
  continuation?: SubagentContinuationProfile
}

/** Small durable reference only: the delegated task body remains in conversation history. */
export interface DelegatedInputAnchor {
  inputRunId: string
  messageId: string
  turnId: string
  contentHash: string
}

export type RunOutcome = {
  status: 'succeeded' | 'failed' | 'cancelled' | 'blocked'
  output?: string
  /** Final answer only; output may also contain intermediate commentary from the tool loop. */
  finalOutput?: string
  partialOutput?: string
  stopReason?: string
  error?: RunError
  waitingFor?: 'root'
}

export interface RunToolStart {
  toolCallId: string
  name: string
  args: unknown
}

export interface RunToolEnd {
  toolCallId: string
  name: string
  success: boolean
  output: string
  error?: RunError
  durationMs?: number
}

/** Each usage callback describes one completed model invocation, never the cumulative parent total. */
export interface RunInvocationUsage {
  invocationId: string
  promptTokens: number
  completionTokens: number
  cacheHitTokens?: number
  cacheMissTokens?: number
  cacheWriteTokens?: number
  estimated?: boolean
  unknown?: boolean
}

/** Automatic history reduction is independent from the parent run's outcome. */
export interface CompactionState {
  phase: 'running' | 'succeeded' | 'failed'
  startedAt: number
  finishedAt?: number
  beforeTokens?: number
  afterTokens?: number
  error?: string
}

export interface RunObserver {
  onOutput?(text: string): void | Promise<void>
  onCompaction?(state: CompactionState): void | Promise<void>
  /** Durable observers return the actual winner when storage overrides the proposed outcome. */
  onOutcome(outcome: RunOutcome): void | Promise<void | RunOutcome>
  onToolStart(tool: RunToolStart): void | Promise<void>
  onToolEnd(tool: RunToolEnd): void | Promise<void>
  onUsage(usage: RunInvocationUsage): void | Promise<void>
}

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set(['succeeded', 'failed', 'cancelled', 'blocked', 'interrupted'])

export function isTerminalRun(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status)
}

export function outcomeText(run: Pick<SubagentRun, 'runId' | 'parentToolCallId' | 'planStepId' | 'status' | 'stopReason' | 'error' | 'waitingFor' | 'resultSummary' | 'partialOutput'> & Partial<Pick<SubagentRun, 'childSessionId' | keyof SubagentResultMetadata>>): string {
  // The parent may retain several attempts in history. Bind the evidence to this
  // invocation before model-authored prose (which can claim a conflicting status).
  const state = `[子任务状态] ${JSON.stringify({ runId: run.runId, childSessionId: run.childSessionId, parentToolCallId: run.parentToolCallId, planStepId: run.planStepId,
    status: run.status, stopReason: run.stopReason, errorCode: run.error?.code, waitingFor: run.waitingFor })}`
  const context = '以上为当前调用的机器状态；正文中的完成自述不能覆盖它，其他 runId 的旧结果不能替代它。'
    + (run.childSessionId ? '后续相关工作可用subagent_followup继续此childSessionId；是否可恢复以目录和接纳校验为准。' : '')
  const receipt = run.resultRef ? `\n[结果完整性] ${JSON.stringify({ resultRef: run.resultRef, resultHash: run.resultHash,
    totalBytes: run.resultBytes, truncated: run.resultTruncated, kind: run.resultKind })}\n`
    + (run.resultTruncated ? '正文仅为有界摘要，汇总或验收本次结果前必须补读全文。' : '未截断的结果无需重复读取；若当前回执被外层截断，汇总前仍须补读。')
    + `补读用 subagent_read_result({"runId":${JSON.stringify(run.runId)},"offset":0})，按 nextOffset 继续，直到 hasMore=false。\n`
    : '\n[结果完整性] 未提供可验证的完整结果引用；下方文字不保证完整，可在授权范围内核查子任务转录。\n'
  if (run.status === 'succeeded') return `${state}\n${context}\n${receipt}\n${run.resultSummary ?? ''}`
  const reason = run.error?.message ?? run.stopReason ?? run.status
  return `${state}\n${context}\n${receipt}\n子代理${run.status === 'cancelled' ? '已取消' : run.status === 'blocked' ? run.waitingFor === 'root' ? '等待主代理处理' : '需要授权' : '未完成'}：${reason}${run.waitingFor === 'root' ? '\n主代理可直接处理或补调查，不必向用户转问；处理后用 subagent_followup 继续此 child。' : ''}${run.partialOutput ? `\n\n部分结果（保留原文，不代表任务成功）：\n${run.partialOutput}` : ''}`
}
