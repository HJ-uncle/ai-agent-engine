import { schedulerFor } from '../../../core/agent-loop/compaction-scheduler.js'
import { IMAGE_TURN_CANNOT_CONTINUE, INVALID_IMAGE_EDIT_BASE, modelKindOf, requireImageEditBaseAttachment, requireImageEditBaseRoute, storedImageEditBase, type ImageEditBase } from '../../../core/model-kind.js'
import { ImageGenerationError, MAX_IMAGE_REFERENCES } from '../../../core/image-generation/client.js'
import { createDelegatedImageTool, resolveDelegatedImageConnection } from '../../../core/image-generation/delegated-tool.js'
import {
  createDelegatedVideoTool,
  createDelegatedAudioTtsTool,
  createDelegatedAudioTranscriptionTool,
  createDelegatedAudioMusicTool,
  resolveDelegatedVideoConnection,
  resolveDelegatedAudioTtsConnection,
  resolveDelegatedAudioTranscriptionConnection,
  resolveDelegatedAudioMusicConnection,
} from '../../../core/media-generation/delegated-tools.js'
import { isSupportedImageAttachment, verifyImageEditBaseAttachment } from '../../../core/image-generation/references.js'
import { directMediaForChat, readDirectMedia, type DirectMediaRoute } from '../../../shared/direct-media-contract.js'
import { mediaTurnOverridesForChat } from '../../../shared/media-turn-overrides-contract.js'
import { runDirectMediaTurn } from '../../../core/media-generation/direct-turn.js'
import { trustBuiltinTool } from '../../../security/tool-policy.js'
import { runImageTurn } from '../../../core/image-generation/turn.js'
import { directPlan, type DirectImageBatch } from '../../../core/image-generation/batch-plan.js'
import { isManagedChildTenant } from '../../../auth/account-scope.js'
import { attachmentDescription, attachmentHistoryMetadata, type ChatAttachmentInput } from '../../../core/attachment-input.js'
// TODO: LLM response caching is not implemented for streaming (SSE) endpoints.
// For non-streaming complete() calls, a cache layer could be added here keyed on
// (message, sessionId, systemPrompt) to avoid redundant LLM roundtrips.
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { DeferredToolCall, Pending } from '../../../core/agent-context/types.js'
import type { AuthContext } from '../../../auth/types.js'
import { browserPrincipalFromAuth } from '../../../core/browser-execution.js'
import { browserAuthorityFromRequest, controllerSubjectFromRequest } from '../middleware.js'
import { browserBridge } from '../../../tools/browser/browser-bridge.js'
import { mcpSessionPool } from '../../../tools/mcp/session-pool.js'

import { v4 as uuidv4 } from 'uuid'
import { ReActStrategy } from '../../../core/agent-loop/index.js'
import { effectiveContextWindow, hasConfiguredContextWindow } from '../../../core/context-budget.js'
import { isDisableReasoningEffort, normalizeReasoningEffort } from '../../../core/model-capabilities/overrides.js'
import { createPipeline, sseStream } from '../../../core/stream-pipeline/index.js'
import { createAgentContext, Message } from '../../../core/agent-context/index.js'
import { SQLiteConversationHistory } from '../../../storage/conversation/index.js'
import { createConversationHistory, routeConversationHistory } from '../../../storage/conversation/factory.js'
import { createLLMAdapterWithDbConfig } from '../../../core/llm-adapter/index.js'
import { resolveModelConfig, createAdapterFromResolved } from '../../../core/llm-adapter/resolve-model.js'
import { ModelCredentialError } from '../../../utils/encryption.js'
import type { ApiFormat } from '../../../core/llm-adapter/protocol.js'
import { RequestBudget } from '../../../core/subagent/budget.js'
import { logRequestDispatch } from '../../../core/llm-adapter/dispatch-diagnostics.js'
import { createRequestLogger, QALogger, type QALogEntry } from '../../../observability/index.js'
import { buildSkillsSystemPrompt } from '../../../skills/index.js'
import { buildOfficeExecutionPrompt, needsOfficeHistory } from '../../../core/office-prompt.js'
import { buildWorkspaceDownloadPrompt } from '../../../core/workspace-download-prompt.js'
import { getRequestToolProfile, getRequestRunLifetime } from '../tool-profile.js'
import { createToolRegistry } from '../../../tools/registry-factory.js'
import { assertToolkitPermissions, normalizeToolkits, TOOLKIT_IDS, toolkitToolNames } from '../../../tools/toolkits.js'
import { normalizeToolName } from '../../../tools/tool-profile.js'
import { forkLineageStore, type SessionForkOrigin } from '../../../storage/session/fork-lineage.js'
import { getSessionToolkits } from '../../../storage/session/toolkits.js'
import { resolveOSMMode } from '../../../core/osm.js'
import { success, fail } from '../response.js'
import { mainAgentToolkitTools } from '../../../core/builtin-agents.js'
import { withHistoryLock, withSessionHistoryLock, isSessionHistoryMutating, isCompressionPreemptedError } from '../../../storage/conversation/serialization.js'
import { rootRunStore, type RootRun, type RootPending } from '../../../storage/root-runs/index.js'
import { readPluginRootProvenance } from '../../../storage/root-admission/plugin-owner.js'
import { persistedTurnProjection } from '../chat-snapshot.js'
import { continuedTurnUsage, sessionUsageAtWatermark, sessionSubagentUsage } from '../chat-usage.js'
import { SubagentStore } from '../../../core/subagent/store.js'
import { ParentPublicationAuthority } from '../../../core/subagent/parent-publication.js'
import { PublishedTurnBootstraps, type TurnBootstrap } from '../../../core/subagent/turn-bootstrap.js'
import { COLLABORATOR_LIMITS, CollaboratorError, prepareCollaborators, createCollaboratorDispatch, type CollaboratorInput } from '../../../core/subagent/collaborators.js'
import { buildSubagentTeamContext } from '../../../tools/subagent/team-tools.js'
import { TodoStore } from '../../../storage/todo/index.js'
import { resolveThinkingFamily } from '../../../core/llm-adapter/thinking-family.js'
import { ChangeStore } from '../../../storage/changes/index.js'
import { commandJobs, type CommandScopeCapture } from '../../../core/command-jobs/index.js'
import { normalizeClientCapabilities, type ClientCapabilityManifest } from '../../../core/client-capabilities.js'
import { activeDisplayPage, matchesActiveDisplay, boundDisplayPageBytes, DISPLAY_INLINE_BYTES, displayRunSelectors, DISPLAY_PAGE_BYTE_BUDGET, INITIAL_WINDOW_BYTES, INITIAL_WINDOW_TURNS, executionRecoveryRuns, hasUnfinishedRun, initialDisplayRuns, publicDisplayPage } from '../initial-display.js'
import { publicSessionHistoryMessages } from '../history-projection.js'
import { getExecutionOwners, serviceForOwner, type ExecutionOwner } from '../../../core/collaboration/execution-owner.js'
import { prepareUserAdmission, type UserAdmissionSelector } from '../../../storage/root-admission/index.js'
import { prepareRootContinuation, switchedModelRequest, type RootContinuationSelector } from '../../../storage/root-admission/continuation.js'
import { admissionProjectingHistory, projectTerminalAdmissionUsers, readAdmissionSeed } from '../../../storage/root-admission/projection.js'
import { buildUserAdmissionReceiptPayload, registerUserAdmissionRoutes } from './chat-admission.js'
import { registerChildRecoveryPages, checkedChildEnvelope, childProjectionReferences, sendChildRecoveryFailure } from './live-child-recovery.js'
import { ChildRecoveryRequiredError, requireChildRecovery } from '../../../core/subagent/child-usage-authority.js'
import { publishRootAgentEvent } from '../root-agent-events.js'
import { resolveSourceChangeChoice, type SourceChangePendingAction } from '../../../runtime/source-change-protocol.js'
import { APPROVE_NPM_BUILD, offersNpmBuildApproval } from '../../../runtime/npm-build-approval.js'
import { scheduleSourceChangeContinuation, cancelSourceChangeContinuations } from '../source-change-continuation.js'
import { getSourceChangeWaitStatus } from '../../../runtime/source-change-wait.js'
import { registerWorkspaceRebindChatState, withWorkspaceRebindGate } from './workspace-rebind-coordinator.js'

import { buildChatSystemPrompts } from '../../../core/chat-system-prompt.js'
import { buildKnowledgeReadContext, knowledgeSearchQuery } from '../../../core/knowledge-context.js'
import { getProjectContextBlock } from '../../../core/project-context.js'
import { SQLiteAgentStore } from '../../../storage/agent/index.js'
import { BUILTIN_DEVELOPER_AGENT_ID, resolveMainAgent } from '../../../core/builtin-agents.js'
import { recommendedAgentTools } from '../../../core/agent-management.js'
import { SessionStore } from '../../../storage/session/index.js'
import { tenantConfigStore } from '../../../storage/sqlite/tenant-config.js'
import { estimateTokens } from '../../../core/utils/tokens.js'
import { searchChunks } from '../../../storage/knowledge/kb-repo.js'
import { ModelsStore } from '../../../storage/sqlite/models.js'
import { readCatalogSnapshot } from '../../../storage/models/capability-discovery.js'
import { findModelForUse } from '../../../storage/models/credential-view.js'
import { ModelGatewayStore, resolveModelGatewayCredential } from '../../../storage/models/model-gateways.js'
import { resolveCapabilities, loadDbCapabilityOverrides } from '../../../core/model-capabilities/index.js'
import { extractAndStoreMemories, reserveMemoryExtraction, buildMemoryRecallBlock, maintainMemoryEmbeddings } from '../../../middleware/memory/index.js'
import { getSessionMemorySettings, setSessionMemoryScope, type MemoryMode } from '../../../storage/memory/settings.js'
import { createMemoryUsageObserver } from '../../../middleware/memory/usage.js'

interface ChatBody {
  directMedia?: unknown
  mediaTurnOverrides?: unknown
  clientCapabilities?: ClientCapabilityManifest
  admission?: UserAdmissionSelector
  continuation?: RootContinuationSelector
  automationRunId?: string
  cronJobId?: string
  cronTimeoutSeconds?: number
  /** Explicit @Agent/continue selections; never changes the bound main Agent. */
  collaborators?: CollaboratorInput[]
  message: string
  sessionId?: string
  /** Per-conversation memory policy. Omitted means the stored session policy/default. */
  memoryScope?: MemoryMode
  /** Root-session opt-in tools. Omitted inherits the saved selection; [] disables it. */
  toolkits?: string[]
  agentId?: string
  systemPrompt?: string
  maxAskUserCount?: number
  /**
   * 思考模式控制：
   *  - boolean：false=强制关闭；true=强制开启（优先沿用模型默认档位，否则走 high）
   *  - 字符串档位：任意合法推理档位（如 minimal / low / medium / high / xhigh 或自定义字符串）；'none'/'disabled' 等价于关闭
   *  - 不传：由引擎按模型能力与默认档位决定（支持则开，缺省 medium）
   */
  thinkingMode?: boolean | string
  inheritContext?: boolean
  workspacePaths?: string[]
  /** Canonical session binding returned by /workspace/bind. */
  workspaceRoot?: string
  workspaceBindingEpoch?: string
  toolResponse?: { toolCallId: string, name: string, output: string, requestId: string, runId: string }
  /**
   * 附件清单。
   *
   * 约定：客户端先把文件落盘到工作区（`POST /workspace/upload`），
   * 再把**相对工作区的路径**放进 `name` —— 引擎据此从磁盘读回并自动处理
   * （图片走视觉 image_url / OCR，文本走 smart_read）。
   * `type` 为 MIME，仅作提示；`content`/`encoding` 保留给内联上传场景。
   */
  attachments?: ChatAttachmentInput[]
  ragTopK?: number
  /**
   * 请求级模型覆盖（可选）
   * 优先级：body.model > agent.model > env.LLM_PRIMARY_MODEL
   * 用于桌面客户端等需要按会话即时切换模型的场景。
   */
  model?: string
  /** Exact gateway model configuration; never replaces legacy model/modelId. */
  modelRef?: string
  /** Reject a changed connection before invoking any provider; client intent cannot make a chat model image-capable. */
  requiredModelKind?: 'image'
  imageBatch?: DirectImageBatch
  requiredImageHostModel?: string
  /** Separate tenant-owned connection used only if the ordinary model calls generate_image. */
  imageGenerationModelRef?: string
  /** Separate tenant-owned connections used only if the ordinary model calls generate_video / generate_audio / transcribe_audio / generate_music. */
  videoGenerationModelRef?: string
  audioTtsModelRef?: string
  audioTranscriptionModelRef?: string
  audioMusicModelRef?: string
  /** Explicit first-frame base attachment identity and exact byte digest for this turn. */
  imageEditBase?: ImageEditBase
  /**
   * 子代理专用模型（可选）：subagent 工具未显式指定 model 时优先用它，
   * 再回退到主会话模型。用于「主对话强模型 + 子任务便宜模型」的省钱组合。
   */
  subagentModel?: string
  /**
   * 轻任务专用模型（可选）：图片理解（vision-proxy）等旁路调用优先用它，
   * 再回退到 env.VISION_PROXY_MODEL / 主模型。
   */
  utilityModel?: string
  /**
   * 请求级 LLM 凭证覆盖（可选 —— 桌面客户端把自己的 model 配置直接下发，
   * agent-engine 以最高优先级使用这些凭证，避免去自身 DB / .env 取过期 key）
   *
   * 优先级：body.modelApiKey > DB.apiKey > env.OPENAI_API_KEY
   * 当三者均空时由对应 LLM 适配器自身报错。
   */
  modelApiKey?: string
  modelBaseUrl?: string
  /** provider 短名：'deepseek' | 'openai' | 'qwen' | 'anthropic' | 'openrouter' | ... */
  modelProvider?: string
  /**
   * 模型能力 override（可选；最高优先级，覆盖内置规则和 db override）
   * 用于陌生模型或 SDK/API 调用方明确告知模型能力。
   * 例：{ vision: true, toolCalling: true, thinking: false }
   */
  capabilities?: {
    vision?: boolean
    video?: boolean
    audio?: boolean
    thinking?: boolean
    toolCalling?: boolean
    jsonMode?: boolean
    search?: boolean
    caching?: boolean
    parallelTools?: boolean
    streamUsage?: boolean
    prefix?: boolean
  }

  // ────────────────────────────────────────────────────────────────────────
  // 项目资源透传（请求级；以最高优先级覆盖 agent-store / env 默认）
  // 所有字段均可选，未传时走原有 agent-store / env fallback —— 旧调用方零影响。
  // ────────────────────────────────────────────────────────────────────────
  /** Skill ID 白名单：覆盖 agent.skills */
  skills?: string[]
  /** MCP server ID 白名单：覆盖 agent.mcpServers */
  mcpServers?: string[]
  /** 知识库 ID 白名单：覆盖 agent.knowledgeBases */
  knowledgeBases?: string[]
  /** 工具白名单：覆盖 agent.allowedTools */
  allowedTools?: string[]
  /**
   * Skill 完整内联 payload（含 SKILL.md 内容）
   * 当本地 SKILLS_ROOT 没有同 ID 的 skill 时，这些 inlineSkills 会被拼接到
   * systemPrompt 的"外部技能能力"章节，让 LLM 即时知晓能力描述。
   * 注意：这些 inline skill 不会真正注册为可调用工具，仅做能力告知；
   * 若需调用真实工具实现，需配合 SKILLS_ROOT 同步（待 Phase 2）。
   */
  inlineSkills?: Array<{
    id: string
    name: string
    description?: string
    version?: string
    promptContent?: string
    skillPath?: string
  }>
  /**
   * MCP server 完整内联配置
   * Phase 1 仅记录到日志做诊断；Phase 2 计划支持运行时临时挂载。
   */
  inlineMcpServers?: Array<{
    id: string
    name: string
    description?: string
    transportType: 'stdio' | 'sse' | 'http' | 'streamableHttp'
    command?: string
    args?: string[]
    env?: Record<string, string>
    url?: string
    headers?: Record<string, string>
    timeoutMs?: number
  }>
  /**
   * 客户端透传的用户 Agent 列表（请求级）。
   * agent_list / agent_get 工具会将这些 agent 与引擎本地 DB 中的 agent 合并返回，
   * 让 AI 可通过工具查询到客户端侧的所有 agent（无需在引擎 DB 中预注册）。
   * 本地 DB agent 优先（按 id 去重）；inline agents 为只读，不参与写操作。
   */
  inlineAgents?: Array<{
    id: string
    name: string
    description?: string
    model?: string
    systemPrompt?: string
    skills?: string[]
    mcpServers?: string[]
    knowledgeBases?: string[]
    allowedTools?: string[]
  }>
  /**
   * Agent 完整内联配置
   * 当 agentId 未在 agent-engine DB 中找到（或客户端不希望预注册）时，
   * 用 inlineAgent 提供 name / systemPrompt / variables / knowledgeBaseIds 即时生效。
   */
  inlineAgent?: {
    name: string
    description?: string
    systemPrompt?: string
    variables?: Array<{ name: string; value: string }>
    knowledgeBaseIds?: string[]
    agentId?: string
  }
  /**
   * 客户端透传的知识库文档元数据（id / title / sourceType / chunkCount / scope / tags）。
   * agent-engine 端会把这份列表渲染成 systemPrompt 中的"客户端可用知识库"章节，
   * 让 LLM 至少能感知客户端项目里有哪些 KB 文档存在；不携带正文，节省 prompt 容量。
   */
  inlineKnowledgeBases?: Array<{
    id: string
    title: string
    sourceType?: string
    chunkCount?: number
    scope?: string
    scopeId?: string
    tags?: string[]
  }>
  /**
   * 客户端透传的用户长期记忆 XML（已经是 <userMemories>...</userMemories> 形态）。
   * agent-engine* 收到后整段拼接到 systemPrompt 末尾，
   * 让 LLM 在跨引擎模式下也能看见用户在 端积累的记忆。
   */
  inlineMemoriesXml?: string
  /**
   * 业务元数据（可选）
   * 存储在 sessions（初次对话时）和 conversations（每条消息）中。
   * 用于第三方引擎透传业务字段，如 userId, appId, traceId 等。
   */
  metadata?: any
  /**
   * 透传给上游 LLM 请求的自定义 HTTP 头（可选）。
   * 由调用方按需注入，agent-engine 通过 SDK defaultHeaders 携带到实际 LLM 请求。
   */
  extraHeaders?: Record<string, string>
}

import { StreamBus, activeStreams, busToIterable } from '../../../core/stream-pipeline/stream-bus.js'
import { observePublication } from '../../../core/stream-pipeline/observe-publication.js'
import { getRequestSubagentProtocol, publishedSubagentRuns, subagentProjectionForViewer } from '../chat-subagent-protocol.js'
import { subagentProtocolStream } from '../../../core/subagent/stream-protocol.js'
import { CronRunStore, validateAutomationAdmission, ensureCronRunSchema, type CronAutomationRun } from '../../../storage/cron/runs.js'
import { HEARTBEAT_SYSTEM_INSTRUCTION, isHeartbeatOkOutput } from '../../../scheduler/cron-schedule.js'
import { buildCronMemorySystemPrompt, createCronMemoryWriteTool } from '../../../scheduler/cron-memory.js'
import { getDb } from '../../../storage/sqlite/db.js'

// ── 全局会话级 AbortController 注册表 ──────────────────────────────────────────
// 用于支持前端通过 POST /chat/cancel 主动终止某个会话的流式生成。
// key = `${tenantId}:${sessionId}`，value = 当前正在运行的 AbortController。
// 同一会话同时只允许有一个流（新流开始前会先 abort 旧流）。
const activeChatAborters = new Map<string, AbortController>()
/** Discovery owns a controller before durable root admission; concurrent preparations stay separate. */
const preparingChatAborters = new Map<string, Set<AbortController>>()

function makeAbortKey(tenantId: string, sessionId: string): string {
  return `${tenantId}:${sessionId}`
}
// Also cancel requests still preparing their model/registry before a controller exists.
const cancellationEpochs = new Map<string, number>()
const pendingAdmissions = new Map<string, Set<Promise<void>>>()
const ownedRootPreparations = new Map<string, { sessionId: string; controller: AbortController; done: Promise<void>; attemptId: string }>()
const requestPreparationRoots = new WeakMap<Promise<void>, Map<string, string>>()
const preparationRootKey = (tenantId: string, runId: string) => JSON.stringify([tenantId, runId])
registerWorkspaceRebindChatState(pendingAdmissions, preparingChatAborters)

export function hasChatActivity(): boolean {
  return !!(pendingAdmissions.size || preparingChatAborters.size || activeChatAborters.size || ownedRootPreparations.size
    || getExecutionOwners().unreleasedRoots().length)
}

/**
 * Wait until a previous tool batch has durably settled before accepting a
 * pending answer.  A waiting frame can reach the client before sibling tool
 * results have been persisted, so resuming immediately could race the old
 * batch and duplicate or reorder history.
 *
 * Wait for the producer's terminal event. A fixed wait here
 * used to turn a healthy long command into a spurious 409 and force a retry.
 */
export async function waitForPriorToolBatch(
  prior: Pick<StreamBus, 'finished' | 'emitter'>,
): Promise<void> {
  if (prior.finished) return
  await new Promise<void>(resolve => {
    let settled = false
    const cleanup = () => {
      prior.emitter.off('end', finish)
      prior.emitter.off('error', failed)
    }
    const finish = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const failed = () => finish()

    prior.emitter.once('end', finish)
    prior.emitter.once('error', failed)
    // The producer can finish between the initial check and listener setup.
    if (prior.finished) finish()
  })
}

export function registerActiveChat(tenantId: string, sessionId: string, controller: AbortController) {
  const key = makeAbortKey(tenantId, sessionId)
  // 如果已有同会话的旧流，先终止它
  const prev = activeChatAborters.get(key)
  if (prev && !prev.signal.aborted) {
    try { prev.abort(new Error('Superseded by a new chat request')) } catch { /* noop */ }
  }
  activeChatAborters.set(key, controller)
}

export function unregisterActiveChat(tenantId: string, sessionId: string, controller: AbortController) {
  const key = makeAbortKey(tenantId, sessionId)
  // 仅当注册的还是同一个 controller 时才删除（避免误删后续新流）
  if (activeChatAborters.get(key) === controller) {
    activeChatAborters.delete(key)
  }
}

// Only the user stop endpoint creates this reason; shutdown, disconnect and storage errors
// must remain distinguishable even when they race with a cancellation request.
class UserChatStop extends Error {}
function stopError(stop: string | Error): Error { return typeof stop === 'string' ? new Error(stop) : stop }
function throwIfUserStopped(signal: AbortSignal): void { if (signal.reason instanceof UserChatStop) throw signal.reason }

export function abortActiveChat(tenantId: string, sessionId: string, stop: string | Error = 'User cancelled'): boolean {
  const key = makeAbortKey(tenantId, sessionId)
  let cancelled = false
  for (const controller of preparingChatAborters.get(key) ?? []) {
    if (!controller.signal.aborted) { controller.abort(stopError(stop)); cancelled = true }
  }
  const controller = activeChatAborters.get(key)
  if (!controller || controller.signal.aborted) return cancelled
  try { controller.abort(stopError(stop)) } catch { /* noop */ }
  activeChatAborters.delete(key)
  return true
}

/** Exact owned stop joins the producer; viewer disconnect is never this API. */
export async function stopOwnedRoot(tenantId: string, sessionId: string, runId: string, stop: string | Error = 'Owned run cancelled', expectedAttemptId?: string,
  commandsAtBoundary?: CommandScopeCapture | null): Promise<boolean> {
  const cause = stopError(stop), reason = cause.message
  // The precise preparation identity is registered before its root write. Do
  // not wait for a held history/commit lease before revoking that dispatch.
  const currentPreparation = ownedRootPreparations.get(preparationRootKey(tenantId, runId))
  const preparationAtBoundary = currentPreparation?.sessionId === sessionId && (!expectedAttemptId || currentPreparation.attemptId === expectedAttemptId) ? currentPreparation : undefined
  const commands = commandsAtBoundary === undefined ? commandJobs.captureScope({ tenantId, sessionId, runId }) : commandsAtBoundary
  preparationAtBoundary?.controller.abort(cause)
  for (const cap of getExecutionOwners().ownedRoots()) {
    const binding = serviceForOwner(cap).record(cap).binding
    if (binding.tenantId === tenantId && binding.rootSessionId === sessionId && binding.rootRunId === runId
      && (!expectedAttemptId || binding.rootAttemptId === expectedAttemptId)) serviceForOwner(cap).fence(cap, 'cancel', reason)
  }
  const captured = await withHistoryLock(tenantId, async () => {
    const run = await rootRunStore.get(tenantId, runId)
    if (!run || run.sessionId !== sessionId || !['running','waiting'].includes(run.status)
      || expectedAttemptId && run.attemptId !== expectedAttemptId) return null
    const owner = getExecutionOwners().find(tenantId, runId, run.attemptId)
    const service = owner ? serviceForOwner(owner) : undefined
    const record = owner ? service!.record(owner) : undefined
    if (owner) service!.fence(owner, 'cancel', reason)
    const preparation = preparationAtBoundary
    if (preparation && !preparation.controller.signal.aborted) preparation.controller.abort(cause)
    const bus = activeStreams.get(makeAbortKey(tenantId, sessionId))
    const busRun = bus?.snapshot().projection.find(frame => frame.run)?.run as RootRun | undefined
    if (busRun?.runId === runId && !bus?.abortController.signal.aborted) bus?.abortController.abort(cause)
    return { run, owner, service, record, preparation, completion: record?.completion, bus: busRun?.runId === runId ? bus : undefined }
  })
  if (!captured) return false
  if (!captured.owner && captured.preparation) {
    await captured.preparation.done
    const current = await rootRunStore.get(tenantId, runId)
    if (!current || !['running','waiting'].includes(current.status)) return true
    return stopOwnedRoot(tenantId, sessionId, runId, cause, captured.run.attemptId, commands)
  }
  // Tools may be waiting on independent command job completion. Cancel that
  // exact scope before awaiting the child executor, without a history lease.
  if (commands) await commandJobs.cancelCaptured(commands, reason)
  let updated: RootRun | null
  if (captured.owner) {
    if (captured.record!.phase === 'closed') {
      // The producer may release its cap while command exit persistence is
      // held. Read its exact attempt/generation close; never use latest run.
      await captured.record!.final
      updated = await rootRunStore.terminalReceipt(captured.record!.binding, captured.service!.db, captured.record!.epoch)
      if (updated.status !== 'cancelled') throw new Error('ROOT_CANCEL_RECEIPT_UNKNOWN')
    } else {
      updated = captured.record!.phase === 'parked'
        ? await rootRunStore.cancelParked(captured.owner, reason)
        : await rootRunStore.finishOwned(captured.owner, { status: 'cancelled', stopReason: reason })
    }
    await captured.completion
  } else {
    // This is an unstarted admission or a parked run recovered on startup.
    // Recovery must already have interrupted any prior process executors.
    updated = await rootRunStore.update(tenantId, runId, { status: 'cancelled', stopReason: reason }, captured.run.attemptId)
  }
  if (updated) publishRootAgentEvent(tenantId, updated)
  if (updated && captured.bus) await observePublication(captured.bus, () => captured.bus!.publishRunStateOrdered(updated!))
  return true
}

export async function stopOwnedSession(tenantId: string, sessionId: string, stop: string | Error, onStoppedRoot?: (runId: string) => void): Promise<boolean> {
  const cause = stopError(stop), reason = cause.message
  const sessionKey = makeAbortKey(tenantId, sessionId)
  // Freeze in-memory identities before waiting for a held history lease. A
  // manual turn registered after this boundary belongs to a different stop.
  const pending = [...(pendingAdmissions.get(sessionKey) ?? [])]
  const commands = commandJobs.captureScope({ tenantId, sessionId })
  const hadCommands = commandJobs.hasCapturedWork(commands)
  const commandCompletion = commandJobs.cancelCaptured(commands, reason)
  const owners = getExecutionOwners().ownedRoots().filter(cap => {
    const binding = serviceForOwner(cap).record(cap).binding
    return binding.tenantId === tenantId && binding.rootSessionId === sessionId
  })
  const identities = new Map(owners.map(cap => {
    const binding = serviceForOwner(cap).record(cap).binding
    return [binding.rootRunId, binding.rootAttemptId] as const
  }))
  cancellationEpochs.set(sessionKey, (cancellationEpochs.get(sessionKey) ?? 0) + 1)
  const preparationCancelled = abortActiveChat(tenantId, sessionId, cause)
  for (const cap of owners) serviceForOwner(cap).fence(cap, 'cancel', reason)
  // create/answer enqueue their writes on this same queue. Enqueue the DB-only
  // recovered/parked snapshot now, before the first await: later manual writes
  // cannot cross this fence, even while the prior history lease is held.
  const rootsAtBoundary = withHistoryLock(tenantId, async () => {
    const roots = (await rootRunStore.list(tenantId, sessionId)).filter(run => ['running','waiting'].includes(run.status))
    const stored = await Promise.all(roots.map(run => rootRunStore.get(tenantId, run.runId)))
    return stored.filter((run): run is NonNullable<typeof run> => run !== null)
  })
  const preparationResults = await Promise.allSettled([rootsAtBoundary, ...pending])
  const rootSnapshot = preparationResults[0]
  if (rootSnapshot.status === 'fulfilled' && Array.isArray(rootSnapshot.value)) {
    for (const run of rootSnapshot.value) if (!identities.has(run.runId)) identities.set(run.runId, run.attemptId)
  }
  for (const preparation of pending) for (const [id, attemptId] of requestPreparationRoots.get(preparation) ?? []) {
    if (!identities.has(id)) identities.set(id, attemptId)
  }
  const outcomes = await Promise.allSettled([commandCompletion, ...[...identities].map(async ([runId, attemptId]) => {
    if (await stopOwnedRoot(tenantId, sessionId, runId, cause, attemptId, null)) onStoppedRoot?.(runId)
  })])
  const failures = [...preparationResults, ...outcomes].filter((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'SESSION_CLEANUP_UNKNOWN')
  return preparationCancelled || identities.size > 0 || pending.length > 0 || hadCommands
}

export async function stopAllOwnedExecutions(reason = 'Engine shutdown'): Promise<void> {
  const service = getExecutionOwners()
  service.stopAdmission()
  for (const controllers of preparingChatAborters.values()) for (const controller of controllers) controller.abort(new Error(reason))
  await service.joinPreparations()
  const captured = service.unreleasedRoots().map(owner => ({ owner, record: service.record(owner) }))
  const results = await Promise.allSettled(captured.map(async ({ owner, record }) => {
    const binding = record.binding
    // A durable terminal may precede its transport ACK or compaction. Always
    // join the captured producer even when the root stop sees a terminal row.
    const stopping = record.phase === 'closed'
      ? Promise.resolve(service.stopMaintenance(owner, reason))
      : stopOwnedRoot(binding.tenantId, binding.rootSessionId, binding.rootRunId, reason, binding.rootAttemptId)
    const joined = await Promise.allSettled([stopping, record.completion])
    const failures = joined.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'ROOT_PRODUCER_CLEANUP_UNKNOWN')
  }))
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'ROOT_CLEANUP_UNKNOWN')
}

// ── Helpers ──────────────────────────────────────────────────────────────────
const getTenantId = (req: FastifyRequest) => (req as any).authContext?.tenantId ?? 'default'

export interface ChatRouteOptions {
  /** Trusted registration only. New-stream evidence is not a public capability
   * until resume, snapshot and client authority contracts are integrated. */
  newStreamPublication?: boolean
  /** Module contracts only until persisted/approval and client authority exist. */
  liveChildRecovery?: boolean
  /** Trusted candidate integration only. Public capabilities stay disabled. */
  durableChildRecovery?: boolean
}

export async function chatRoutes(fastify: FastifyInstance, options: ChatRouteOptions = {}) {
  const compactionScheduler = schedulerFor(fastify.server)
  fastify.addHook('onClose', async () => compactionScheduler.close())
  await rootRunStore.initialize()
  fastify.addHook('preClose', async () => { cancelSourceChangeContinuations(fastify) })
  // Reuse bounded revision caches across frequent snapshot refreshes.
  const snapshotHistory = routeConversationHistory(fastify.server)
  await registerUserAdmissionRoutes(fastify, rootRunStore, snapshotHistory)
  const modernChildren = options.liveChildRecovery === true && options.newStreamPublication === true
  const durableChildren = modernChildren && options.durableChildRecovery === true
  registerChildRecoveryPages(fastify, modernChildren)
  const liveChildAuthorities = new WeakMap<StreamBus, ParentPublicationAuthority>()
  const snapshotSubagents = new SubagentStore()
  const compactionSnapshots = new Map<string, {
    runId: string
    history: Message[]
    totals: { sessionUsage: Record<string, number>; turnUsage: Record<string, number> }
  }>()
  // Initialize agent store
  const agentStore = new SQLiteAgentStore()

  // ── 取消正在运行的会话 ────────────────────────────────────────────────────
  // POST /chat/cancel  body: { sessionId, runId?, waitForCleanup? }
  // 即使前端 SSE 连接异常未触发 close，前端也可主动调用此接口终止后端运行。
  // waitForCleanup=false 时立即触发中断并在短宽限期后返回，不阻塞界面等待后台进程/落盘清理。
  fastify.post<{ Body: { sessionId: string; runId?: string; waitForCleanup?: boolean } }>('/chat/cancel', {
    schema: {
      body: {
        type: 'object',
        required: ['sessionId'],
        properties: {
          sessionId: { type: 'string', minLength: 1 },
          runId: { type: 'string', minLength: 1 },
          waitForCleanup: { type: 'boolean' },
        },
      },
    },
  }, async (request, reply) => {
    const { sessionId, runId, waitForCleanup = true } = request.body
    const tenantId = getTenantId(request)
    const browserAuthority = browserAuthorityFromRequest(request)
    const stopPromise = runId
      ? stopOwnedRoot(tenantId, sessionId, runId, new UserChatStop('Owned run cancelled')).then(cancelled => {
          if (cancelled && browserAuthority) browserBridge.hostDemands.releaseRoot(browserAuthority, sessionId, runId)
          return cancelled
        })
      : stopOwnedSession(tenantId, sessionId, new UserChatStop('Cancelled by user via /chat/cancel'), run => {
          if (browserAuthority) browserBridge.hostDemands.releaseRoot(browserAuthority, sessionId, run)
        })
    if (!waitForCleanup) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const outcome = await Promise.race([
        stopPromise.then(cancelled => ({ done: true as const, cancelled })),
        new Promise<{ done: false }>(resolve => { timer = setTimeout(() => resolve({ done: false }), 400) }),
      ]).finally(() => { if (timer) clearTimeout(timer) })
      if (!outcome.done) {
        void stopPromise.catch(err => {
          request.log.warn({ err, sessionId, runId }, 'Background chat cancellation cleanup failed')
        })
        return reply.code(200).send({ code: 200, message: 'OK',
          data: { sessionId, ...(runId ? { runId } : {}), cancelled: true, settled: false }, timestamp: Date.now() })
      }
      return reply.code(200).send({ code: 200, message: outcome.cancelled ? 'OK' : 'No active owned run',
        data: { sessionId, ...(runId ? { runId } : {}), cancelled: outcome.cancelled, settled: outcome.cancelled }, timestamp: Date.now() })
    }
    const cancelled = await stopPromise
    return reply.code(200).send({ code: 200, message: cancelled ? 'OK' : 'No active owned run',
      data: { sessionId, ...(runId ? { runId } : {}), cancelled, settled: cancelled }, timestamp: Date.now() })
  })

  // ── 单独停止某个子代理 ────────────────────────────────────────────────────
  // POST /subagent/cancel  body: { sessionId, toolCallId }
  // 只中断对应 subagent 工具调用的内层 ReAct，主会话与其余并行子代理继续运行。
  fastify.post<{ Body: { sessionId: string; toolCallId: string } }>('/subagent/cancel', {
    schema: {
      body: {
        type: 'object',
        required: ['sessionId', 'toolCallId'],
        properties: {
          sessionId: { type: 'string', minLength: 1 },
          toolCallId: { type: 'string', minLength: 1 },
        },
      },
    },
  }, async (request, reply) => {
    const { sessionId, toolCallId } = request.body
    const { cancelSubagent } = await import('../../../tools/subagent/subagent-tool.js')
    const cancelled = await cancelSubagent(getTenantId(request), sessionId, toolCallId, 'Stopped by user via /subagent/cancel')
    return reply.code(200).send({
      code: 200,
      message: cancelled ? 'OK' : 'Subagent not running or already finished',
      data: { sessionId, toolCallId, cancelled },
      timestamp: Date.now(),
    })
  })

  fastify.post<{ Body: ChatBody }>('/chat', {
    schema: {
      body: {
        type: 'object',
        // message 不再强制要求 minLength: 1，因为在 toolResponse 场景下可能为空
        properties: {
          message: { type: ['string', 'null', 'array'] },
          directMedia: {},
          sessionId: { type: 'string' },
          agentId: { type: 'string' },
          collaborators: { type: 'array', maxItems: 8, items: { type: 'object', properties: {
            agentId: { type: 'string', minLength: 1 }, resumeRunId: { type: 'string', minLength: 1 },
            builtinRole: { type: 'string', enum: ['research', 'executor', 'general'] },
            instanceKey: { type: 'string', minLength: 1, maxLength: COLLABORATOR_LIMITS.instanceKey },
            task: { type: 'string', minLength: 1, maxLength: COLLABORATOR_LIMITS.task }, description: { type: 'string', minLength: 1, maxLength: COLLABORATOR_LIMITS.description },
          }, additionalProperties: false } },
          systemPrompt: { type: 'string' },
          maxAskUserCount: { type: 'number' },
          thinkingMode: {
            anyOf: [
              { type: 'boolean' },
              { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$' },
            ],
          },
          inheritContext: { type: 'boolean' },
          workspacePaths: { type: 'array', items: { type: 'string' } },
          workspaceRoot: { type: 'string' },
          workspaceBindingEpoch: { type: 'string' },
          ragTopK: { type: 'number' },
          model: { type: 'string' },
          modelRef: { type: 'string' },
          imageBatch: { type: 'object', additionalProperties:false,required:['count'],properties:{count:{type:'integer',minimum:1},mode:{type:'string',enum:['independent','sequence']}} },
          imageGenerationModelRef: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' },
          videoGenerationModelRef: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' },
          audioTtsModelRef: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' },
          audioTranscriptionModelRef: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' },
          audioMusicModelRef: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' },
          requiredModelKind: { type: 'string', enum: ['image'] },
          requiredImageHostModel: { type: 'string', minLength: 1, maxLength: 256, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' },
          subagentModel: { type: 'string' },
          utilityModel: { type: 'string' },
          modelApiKey: { type: 'string' },
          modelBaseUrl: { type: 'string' },
          modelProvider: { type: 'string' },
          toolResponse: {
            type: 'object',
            properties: {
              requestId: { type: 'string' },
              runId: { type: 'string' },
              toolCallId: { type: 'string' },
              name: { type: 'string' },
              output: { type: 'string' }
            }
          },
          attachments: { type: 'array' },
          capabilities: { type: 'object' },
          skills: { type: 'array' },
          mcpServers: { type: 'array' },
          knowledgeBases: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 128 }, maxItems: 100, uniqueItems: true },
          allowedTools: { type: 'array' },
          toolkits: {},
          inlineSkills: { type: 'array' },
          inlineMcpServers: { type: 'array' },
          inlineAgents: { type: 'array' },
          inlineAgent: { type: 'object' },
          inlineKnowledgeBases: { type: 'array' },
          inlineMemoriesXml: { type: 'string' },
          memoryScope: { type: 'string', enum: ['off', 'global', 'session'] },
          metadata: { type: 'object' },
          extraHeaders: { type: 'object' }
        },
        additionalProperties: true, // 允许扩展字段
      },
    },
  }, async (request, reply) => {
    let directMedia: ReturnType<typeof directMediaForChat>
    try {
      directMedia = directMediaForChat(request.body)
    } catch (error) {
      return reply.code(400).send(fail(40001, (error as Error).message))
    }
    const subagentProtocol = getRequestSubagentProtocol(request)
    const toolProfile = getRequestToolProfile(request)
    const continuationAuth = (request as FastifyRequest & { authContext?: AuthContext }).authContext
      ?? { tenantId: getTenantId(request), method: 'none' as const }
    try { if (!directMedia) normalizeToolkits(request.body.toolkits, toolProfile) }
    catch (error) { return reply.code(400).send(fail(40001, (error as Error).message)) }
    const runLifetime = getRequestRunLifetime(request)
    if (request.body.imageEditBase !== undefined) {
      if (request.body.toolResponse !== undefined || request.body.continuation !== undefined) {
        return reply.code(400).send(fail(40001, INVALID_IMAGE_EDIT_BASE))
      }
      const parsedBase = storedImageEditBase(request.body.imageEditBase)
      if (!parsedBase || typeof request.body.message !== 'string' || !Array.isArray(request.body.attachments)) {
        return reply.code(400).send(fail(40001, INVALID_IMAGE_EDIT_BASE))
      }
      try {
        requireImageEditBaseRoute(request.body.requiredModelKind, request.body.imageGenerationModelRef)
        requireImageEditBaseAttachment(parsedBase, request.body.attachments)
      } catch (error) {
        return reply.code(400).send(fail(40001, error instanceof Error ? error.message : INVALID_IMAGE_EDIT_BASE))
      }
    }
    const continuation = prepareRootContinuation(request.body as unknown as Record<string, unknown>, { toolProfile, runLifetime, subagentProtocol })
    const continuationSubject = continuation ? controllerSubjectFromRequest(request) : undefined
    if (continuation && !continuationSubject) return reply.code(403).send(fail(40300, 'A verified user controller is required to continue this task'))
    const keyedAdmission = prepareUserAdmission(request.body as unknown as Record<string, unknown>, { toolProfile, runLifetime, subagentProtocol })
    const requestId = uuidv4()
    const admissionSessionId = request.body.sessionId ??= uuidv4()
    const admissionKey = makeAbortKey(getTenantId(request), admissionSessionId)
    const admissionEpoch = cancellationEpochs.get(admissionKey) ?? 0
    const abortController = new AbortController()
    const executionService = getExecutionOwners()
    const preparation = executionService.reservePreparation(abortController)
    let finishAdmission!: () => void
    const pendingAdmission = new Promise<void>(resolve => { finishAdmission = resolve })
    const admissions = pendingAdmissions.get(admissionKey) ?? new Set<Promise<void>>()
    admissions.add(pendingAdmission); pendingAdmissions.set(admissionKey, admissions)
    const preparedRootIds = new Map<string, string>()
    requestPreparationRoots.set(pendingAdmission, preparedRootIds)
    let preparationFinished = false
    const registerRootPreparation = (runId: string, attemptId: string) => {
      preparedRootIds.set(runId, attemptId)
      ownedRootPreparations.set(preparationRootKey(getTenantId(request), runId), { sessionId: admissionSessionId, controller: abortController, done: pendingAdmission, attemptId })
    }
    const finishPreparation = () => {
      if (preparationFinished) return
      preparationFinished = true
      admissions.delete(pendingAdmission)
      if (!admissions.size && pendingAdmissions.get(admissionKey) === admissions) pendingAdmissions.delete(admissionKey)
      for (const id of preparedRootIds.keys()) if (ownedRootPreparations.get(preparationRootKey(getTenantId(request), id))?.controller === abortController)
        ownedRootPreparations.delete(preparationRootKey(getTenantId(request), id))
      executionService.finishPreparation(preparation); finishAdmission()
    }
    const earlyPreparers = preparingChatAborters.get(admissionKey) ?? new Set<AbortController>()
    earlyPreparers.add(abortController); preparingChatAborters.set(admissionKey, earlyPreparers)
    // Serialize from the first preparation await through durable admission; execution never holds this gate.
    let releaseWorkspaceRebind = () => {}
    let markWorkspaceRebindEntered!: () => void
    const workspaceRebindEntered = new Promise<void>(resolve => { markWorkspaceRebindEntered = resolve })
    void withWorkspaceRebindGate(getTenantId(request), admissionSessionId, async () => {
      markWorkspaceRebindEntered()
      await new Promise<void>(resolve => { releaseWorkspaceRebind = resolve })
    })
    try {
    await workspaceRebindEntered
    // Matching receipts replay before collaborator, memory or model resolution.
    const wantsJsonAdmission = typeof request.headers.accept === 'string' && request.headers.accept.includes('application/json') && !request.headers.accept.includes('text/event-stream')
    if (continuation) {
      const previous = await rootRunStore.findContinuation(getTenantId(request), continuation.sessionId, continuation, continuationSubject)
      if (previous) {
        if (wantsJsonAdmission) return reply.send({ ok: true, data: { protocolVersion: 1, status: 'accepted', run: previous.run, receipt: previous.receipt } })
        async function* duplicateContinuation() { yield '\x00__run__' + JSON.stringify(previous!.run) }
        await sseStream(duplicateContinuation(), reply)
        return
      }
    }
    if (keyedAdmission) {
      const previous = await rootRunStore.findUserAdmission(getTenantId(request), keyedAdmission.sessionId, keyedAdmission)
      if (previous) {
        if (wantsJsonAdmission) {
          const scope = { tenantId: getTenantId(request), sessionId: keyedAdmission.sessionId }
          return reply.send({ ok: true, data: await withHistoryLock(scope.tenantId, async () => {
            const current = await rootRunStore.findUserAdmission(scope.tenantId, scope.sessionId, keyedAdmission) ?? previous
            return buildUserAdmissionReceiptPayload(rootRunStore, snapshotHistory, scope, { ...current, run: rootRunStore.public(current.run) })
          }) })
        }
        await projectTerminalAdmissionUsers(await rootRunStore.admissionDatabase(), snapshotHistory, { tenantId: getTenantId(request), sessionId: keyedAdmission.sessionId }, previous.run.runId)
        async function* duplicateAdmission() { yield '\x00__run__' + JSON.stringify(rootRunStore.public(previous!.run)) }
        await sseStream(duplicateAdmission(), reply)
        return
      }
    }
    // Preserve the dispatch boundary before deriving memory/workspace defaults.
    // A claim cannot turn arbitrary inline resources or model overrides into an automation.
    const automationDispatchRequest = { ...request.body, toolProfile }
    let validatedAutomationRun: CronAutomationRun | null = null
    if (request.body.automationRunId !== undefined && !request.body.toolResponse) {
      if (typeof request.body.automationRunId !== 'string' || !request.body.automationRunId.trim())
        return reply.code(400).send(fail(40001, 'automationRunId must be a non-empty string'))
      const db = getDb()
      await ensureCronRunSchema(db)
      validatedAutomationRun = await validateAutomationAdmission(db, getTenantId(request), request.body.sessionId,
        automationDispatchRequest, { runId: request.body.automationRunId })
    } else if (!request.body.toolResponse && request.body.sessionId) {
      // Human intervention in an auto-archived automation session immediately restores it.
      void new CronRunStore(getDb()).unarchiveAutoArchivedBySession(getTenantId(request), request.body.sessionId).catch(() => undefined)
    }
    let selectedCollaborators: Awaited<ReturnType<typeof prepareCollaborators>> = []
    if (!request.body.toolResponse && !continuation) {
      try {
        selectedCollaborators = await prepareCollaborators(getTenantId(request), request.body.sessionId, request.body.collaborators,
          { workspaceContext: { tenantId: getTenantId(request), sessionId: request.body.sessionId, workspacePaths: request.body.workspacePaths },
            requestMessage: request.body.message ?? null })
      } catch (error) {
        if (error instanceof CollaboratorError) return reply.code(error.statusCode).send(fail(error.statusCode === 400 ? 40001 : error.statusCode === 404 ? 40400 : 40900, error.message))
        throw error
      }
    }
    let resumeRecord = null as Awaited<ReturnType<typeof rootRunStore.get>>
    let predecessorBootstrap: TurnBootstrap | undefined
    if (continuation) {
      resumeRecord = await rootRunStore.get(getTenantId(request), continuation.predecessor.runId)
      if (!resumeRecord || resumeRecord.sessionId !== continuation.sessionId) return reply.code(404).send(fail(40400, 'Run not found'))
      if (resumeRecord.request.toolProfile && resumeRecord.request.toolProfile !== toolProfile) return reply.code(409).send(fail(40900, 'Continue must use the original tool profile'))
      // Join outside storage locks. A closed business result can precede the
      // old producer's final maintenance/child cleanup and authority release.
      const priorOwner = getExecutionOwners().find(getTenantId(request), resumeRecord.runId, continuation.predecessor.attemptId)
      if (priorOwner) {
        const service = serviceForOwner(priorOwner), state = service.record(priorOwner)
        if (state.phase !== 'closed' || !state.completionRegistered) return reply.code(409).send(fail(40900, 'CONTINUATION_OWNER_NOT_DRAINED'))
        await service.joinRoot(priorOwner)
      }
      await rootRunStore.validateContinuation(getTenantId(request), continuation, continuationSubject)
      await projectTerminalAdmissionUsers(await rootRunStore.admissionDatabase(), snapshotHistory,
        { tenantId: getTenantId(request), sessionId: continuation.sessionId }, resumeRecord.runId)
      if (continuation.childRunId) {
        selectedCollaborators = await prepareCollaborators(getTenantId(request), continuation.sessionId, [{ resumeRunId: continuation.childRunId }],
          { workspaceContext: { tenantId: getTenantId(request), sessionId: continuation.sessionId, workspacePaths: resumeRecord.workspacePaths }, requestMessage: null })
      }
      const prior = activeStreams.get(makeAbortKey(getTenantId(request), resumeRecord.sessionId))
      if (durableChildren) {
        try {
          const authority = prior && liveChildAuthorities.get(prior)
          predecessorBootstrap = authority && prior?.currentRunId === resumeRecord.runId
            ? await authority.captureBootstrap(prior)
            : await new PublishedTurnBootstraps(getDb()).latestForRun({ tenantId: getTenantId(request), parentSessionId: resumeRecord.sessionId,
              rootSessionId: resumeRecord.sessionId, parentTurnId: resumeRecord.turnId, rootRunId: resumeRecord.runId, attemptId: resumeRecord.attemptId })
          if (predecessorBootstrap.fence.attemptId !== continuation.predecessor.attemptId) requireChildRecovery('scope_changed')
        } catch (error) {
          // Only an admission that never reached execution can lack a stream.
          // Existing child evidence still requires an exact published handoff.
          if (!(error instanceof ChildRecoveryRequiredError) || error.reason !== 'bootstrap_unavailable') return sendChildRecoveryFailure(reply, error)
          const children = resumeRecord.startedAt === undefined
            ? await snapshotSubagents.listRunViewsForParent(getTenantId(request), resumeRecord.sessionId) : undefined
          if (!children || children.some(child => child.parentConversationId === resumeRecord!.turnId)) return sendChildRecoveryFailure(reply, error)
        }
      }
      const stored = continuation.model ? switchedModelRequest(resumeRecord.request, continuation.model) : resumeRecord.request
      request.body = { ...stored, message: '', sessionId: resumeRecord.sessionId,
        model: continuation.model ?? resumeRecord.modelId, workspacePaths: resumeRecord.workspacePaths, continuation } as ChatBody
    }
    if (resumeRecord?.request.directMedia !== undefined) {
      try { directMedia = readDirectMedia(resumeRecord.request.directMedia) }
      catch { return reply.code(409).send(fail(40900, '原媒体请求无法恢复，请用新消息明确开始一次生成。')) }
    }
    if (request.body.toolResponse) {
      const response = request.body.toolResponse
      if (!response.runId || !response.requestId || !request.body.sessionId) {
        return reply.code(400).send(fail(40001, 'runId, requestId and sessionId are required to answer a pending request'))
      }
      resumeRecord = await rootRunStore.get(getTenantId(request), response.runId)
      if (!resumeRecord || resumeRecord.sessionId !== request.body.sessionId) return reply.code(404).send(fail(40400, 'Run not found'))
      if (readPluginRootProvenance(resumeRecord.request) || resumeRecord.serverAdmissionReceipt?.provenance.kind === 'plugin-agent')
        return reply.code(403).send(fail(40300, '插件 Agent 的待处理请求必须由原插件宿主继续'))
      if (resumeRecord.request.toolProfile && resumeRecord.request.toolProfile !== toolProfile) return reply.code(409).send(fail(40900, 'Resume must use the original tool profile'))
      const pending = resumeRecord.pending.find(item => item.requestId === response.requestId)
      if (!pending || pending.toolCallId !== response.toolCallId || pending.toolName !== response.name) return reply.code(404).send(fail(40400, 'Pending request not found'))
      if (pending.status === 'answered') {
        const accepted = await rootRunStore.answer(getTenantId(request), resumeRecord.sessionId, response.runId, response.requestId, response.toolCallId, response.name, response.output, undefined, undefined, controllerSubjectFromRequest(request))
        async function* duplicate() { yield '\x00__run__' + JSON.stringify(accepted.run) }
        await sseStream(duplicate(), reply)
        return
      }
      // The waiting frame may arrive before sibling result persistence finishes.
      const prior = activeStreams.get(makeAbortKey(getTenantId(request), resumeRecord.sessionId))
      if (prior && !prior.finished) await waitForPriorToolBatch(prior)
      if (durableChildren) {
        try {
          // Save the private predecessor attempt before answer() changes owner.
          // Missing durable evidence rejects before accepting that transition.
          const authority = prior && liveChildAuthorities.get(prior)
          predecessorBootstrap = authority && prior?.currentRunId === resumeRecord.runId
            ? await authority.captureBootstrap(prior)
            : await new PublishedTurnBootstraps(getDb()).latestForRun({ tenantId: getTenantId(request),parentSessionId: resumeRecord.sessionId,
              rootSessionId: resumeRecord.sessionId,parentTurnId: resumeRecord.turnId,rootRunId: resumeRecord.runId,attemptId: resumeRecord.attemptId })
          if (predecessorBootstrap.fence.attemptId !== resumeRecord.attemptId) requireChildRecovery('scope_changed')
        } catch (error) { return sendChildRecoveryFailure(reply,error) }
      }
      request.body = { ...resumeRecord.request, message: '', sessionId: resumeRecord.sessionId,
        model: resumeRecord.modelId, workspacePaths: resumeRecord.workspacePaths, toolResponse: response } as ChatBody
    }
    const { 
      message, 
      sessionId = uuidv4(), 
      memoryScope: requestedMemoryScope,
      agentId, 
      systemPrompt, 
      maxAskUserCount, 
      thinkingMode, 
      inheritContext = true, 
      workspacePaths, 
      toolResponse, 
      attachments, 
      ragTopK = 3, 
      model: requestedModel,
      modelRef: requestedModelRef,
      subagentModel: requestedSubagentModel,
      utilityModel: requestedUtilityModel,
      modelApiKey: requestedApiKey,
      modelBaseUrl: requestedBaseUrl, 
      modelProvider: requestedProvider, 
      capabilities: requestedCapabilities, 
      skills: requestedSkills, 
      mcpServers: requestedMcpServers, 
      knowledgeBases: requestedKnowledgeBases, 
      allowedTools: requestedAllowedTools, 
      toolkits: requestedToolkits,
      inlineSkills: requestedInlineSkills, 
      inlineMcpServers: requestedInlineMcpServers, 
      inlineAgents: requestedInlineAgents,
      inlineAgent: requestedInlineAgent, 
      inlineKnowledgeBases: requestedInlineKnowledgeBases, 
      inlineMemoriesXml: requestedInlineMemoriesXml,
      metadata: rawRequestedMetadata,
      extraHeaders: requestedExtraHeaders
    } = request.body
    const imageEditBase = request.body.imageEditBase === undefined ? undefined : (storedImageEditBase(request.body.imageEditBase) ?? undefined)
    const requestedMetadata = rawRequestedMetadata && typeof rawRequestedMetadata === 'object'
      ? (({ imageEditBase: _ignored, ...rest }) => rest)(rawRequestedMetadata as Record<string, unknown>) as ChatBody['metadata']
      : rawRequestedMetadata

    // Get tenant from auth context (set by auth middleware)
    const tenantId = getTenantId(request)
    const reqLogger = createRequestLogger(requestId, tenantId, sessionId)
    // A parked run keeps its admitted selection; a later UI choice cannot grant
    // old pending work new capabilities. Automations never inherit this UI opt-in.
    const selectedToolkits = directMedia ? [] : normalizeToolkits(requestedToolkits, toolProfile)
      ?? (resumeRecord || request.body.automationRunId ? [] : await getSessionToolkits(tenantId, sessionId))

    // A fresh legacy request may update the session override. A parked run's
    // saved selector is historical, so replay must preserve any newer choice.
    // The tenant's independent global gate always comes from current settings.
    if (!resumeRecord && requestedMemoryScope !== undefined) {
      await setSessionMemoryScope(tenantId, sessionId, requestedMemoryScope)
    }
    const storedMemorySettings = await getSessionMemorySettings(tenantId, sessionId, toolProfile)
    const effectiveMemoryScope = storedMemorySettings.effectiveScope
    const effectiveMemoryScopes = storedMemorySettings.effectiveScopes
    reqLogger.info({ effectiveMemoryScopes }, 'Conversation memory policy resolved')

    // ── 会话 Agent 绑定与续聊切换 ───────────────────────────────────────────────
    // 首次请求绑定 agentId；已开始的会话在续聊显式传入 agentId 时允许切换（空字符串表示切回默认 Aether Work），
    // 未传 agentId 时沿用当前会话已绑定的身份。
    const sessionStore = new SessionStore()
    const binding = await sessionStore.getBinding(sessionId, tenantId)

    const hasExplicitAgentId = agentId !== undefined
    const requestedAgentId = hasExplicitAgentId ? (agentId.trim() || null) : null
    let effectiveAgentId: string | null = requestedAgentId
    let effectiveAgentName: string | undefined

    if (binding === undefined) {
      // 首次请求：绑定当前 agentId（可为 null）及元数据
      await sessionStore.bindAgent(sessionId, tenantId, effectiveAgentId, requestedMetadata)
      reqLogger.info({ sessionId, agentId: effectiveAgentId }, 'Session agent binding created')
    } else if (hasExplicitAgentId) {
      effectiveAgentId = requestedAgentId
      if (binding.agentId !== effectiveAgentId) {
        await sessionStore.updateAgentBinding(sessionId, tenantId, effectiveAgentId)
        reqLogger.info(
          { sessionId, previousAgentId: binding.agentId, agentId: effectiveAgentId },
          'Session agent binding updated for next turn'
        )
      }
    } else {
      // 续聊未显式传 agentId：沿用已有绑定
      effectiveAgentId = binding.agentId
    }

    const usesBuiltinDeveloperIdentity = effectiveAgentId === BUILTIN_DEVELOPER_AGENT_ID

    // Apply agent configuration if provided
    let effectiveSystemPrompt = systemPrompt
    let effectiveModel: string | undefined = undefined
    let effectiveTemperature: number | undefined = undefined
    let allowedSkills: string[] | null = null
    let allowedMcpServers: string[] | null = null
    let boundKnowledgeBases: string[] | null = null
    // Knowledge management is constrained by the stored Agent binding even when
    // the request deliberately overrides the legacy RAG retrieval selection.
    let managementKnowledgeScope: readonly string[] | null = null
    let allowedTools: string[] | null = null
    let toolkitAllowedTools: readonly string[] | null = null

    if (effectiveAgentId) {
      toolkitAllowedTools = []
      managementKnowledgeScope = []
      const agent = await resolveMainAgent(effectiveAgentId, tenantId, () => recommendedAgentTools(toolProfile), agentStore)
      if (agent) {
        effectiveAgentName = agent.name
        effectiveSystemPrompt = usesBuiltinDeveloperIdentity ? agent.systemPrompt : systemPrompt ?? agent.systemPrompt
        effectiveModel = agent.model
        effectiveTemperature = agent.temperature
        allowedSkills = agent.skills
        allowedMcpServers = agent.mcpServers
        boundKnowledgeBases = agent.knowledgeBases
        managementKnowledgeScope = Object.freeze([...agent.knowledgeBases])
        // allowedTools 语义：
        //   undefined / null = 未配置 Agent，加载全部工具
        //   []              = Agent 明确未选择任何工具，禁用全部
        //   ['tool_a', ...] = 只允许指定工具
        allowedTools = agent.allowedTools
        toolkitAllowedTools = mainAgentToolkitTools(agent, toolProfile, selectedToolkits) ?? null
      } else {
        reqLogger.warn({ agentId }, 'Agent not found, falling back to defaults')
      }
    }

    // ── inlineAgent 兜底：当客户端未在 DB 注册 agent 但本地有自定义 agent 配置时 ─
    // 用 inlineAgent 提供的字段补齐 effectiveSystemPrompt / boundKnowledgeBases。
    // 非内置角色的提示词优先级：body.systemPrompt > agent.systemPrompt > inlineAgent.systemPrompt > 空。
    // 关键约束：仅在对应"上层"字段为空时才生效，绝不覆盖 DB agent 已有配置。
    if (requestedInlineAgent) {
      if (!usesBuiltinDeveloperIdentity && !effectiveSystemPrompt && requestedInlineAgent.systemPrompt) {
        effectiveSystemPrompt = requestedInlineAgent.systemPrompt
      }
      if ((!boundKnowledgeBases || boundKnowledgeBases.length === 0) &&
          requestedInlineAgent.knowledgeBaseIds && requestedInlineAgent.knowledgeBaseIds.length > 0) {
        boundKnowledgeBases = requestedInlineAgent.knowledgeBaseIds
      }
      reqLogger.info(
        { agentName: requestedInlineAgent.name, hasSystemPrompt: !!requestedInlineAgent.systemPrompt },
        'Inline agent configuration applied (request-level)'
      )
    }

    // ── 项目资源白名单：请求级覆盖 agent 配置（最高优先级）─────────────
    // 仅当客户端显式传入数组（含空数组语义"明确禁用"）时才覆盖。
    if (Array.isArray(requestedSkills)) {
      allowedSkills = requestedSkills
      reqLogger.info({ count: requestedSkills.length }, 'Request-level skills whitelist applied')
    }
    if (Array.isArray(requestedMcpServers)) {
      allowedMcpServers = requestedMcpServers
      reqLogger.info({ count: requestedMcpServers.length }, 'Request-level mcpServers whitelist applied')
    }
    if (Array.isArray(requestedKnowledgeBases)) {
      boundKnowledgeBases = requestedKnowledgeBases
      reqLogger.info({ count: requestedKnowledgeBases.length }, 'Request-level knowledgeBases whitelist applied')
    }
    if (Array.isArray(requestedAllowedTools)) {
      allowedTools = requestedAllowedTools
      reqLogger.info({ count: requestedAllowedTools.length }, 'Request-level allowedTools whitelist applied')
    }
    try {
      if (usesBuiltinDeveloperIdentity && !Array.isArray(requestedAllowedTools)) {
        allowedTools = [...(allowedTools ?? []), ...toolkitToolNames(selectedToolkits)]
      }
      assertToolkitPermissions(selectedToolkits, toolkitAllowedTools, allowedTools)
    } catch (error) { return reply.code(403).send(fail(40301, (error as Error).message)) }

    // 内置开发角色的身份不与租户默认人设混用。
    const tenantIdentity = usesBuiltinDeveloperIdentity ? null : await tenantConfigStore.get(tenantId, 'default_identity')
    if (tenantIdentity) {
      effectiveSystemPrompt = effectiveSystemPrompt
        ? `${tenantIdentity}\n\n${effectiveSystemPrompt}`
        : tenantIdentity
      reqLogger.info('Tenant-level default identity applied')
    }

    // Shared execution/delegation rules are injected once by ReAct for the actual registry.

    // ── inlineAgents 诊断日志 ─────────────────────────────────────────────────
    if (Array.isArray(requestedInlineAgents) && requestedInlineAgents.length > 0) {
      reqLogger.info(
        {
          count: requestedInlineAgents.length,
          ids: requestedInlineAgents.map(a => a.id),
          names: requestedInlineAgents.map(a => a.name)
        },
        'Inline agents received from client'
      )
    }

    // ── inlineSkills 诊断日志 ──────────────────────────────────────────────────
    if (Array.isArray(requestedInlineSkills) && requestedInlineSkills.length > 0) {
      reqLogger.info(
        {
          count: requestedInlineSkills.length,
          ids: requestedInlineSkills.map(s => s.id),
          names: requestedInlineSkills.map(s => s.name)
        },
        'Inline skills received from client'
      )
    }

    // ── inlineMcpServers 诊断日志（Phase 1：仅记录，Phase 2 计划支持运行时挂载）─
    if (Array.isArray(requestedInlineMcpServers) && requestedInlineMcpServers.length > 0) {
      reqLogger.info(
        {
          count: requestedInlineMcpServers.length,
          ids: requestedInlineMcpServers.map(s => s.id)
        },
        'Inline MCP servers received (Phase 1: logged only; runtime mount pending)'
      )
    }

    // 请求级 model 覆盖（用于桌面客户端按会话即时切换模型）
    // 注意：仅在显式传入时才覆盖；保持 agent 配置作为默认值。
    if (typeof requestedModel === 'string' && requestedModel.trim()) {
      effectiveModel = requestedModel.trim()
      reqLogger.info({ requestedModel: effectiveModel }, 'Request-level model override applied')
    }

    if (directMedia) effectiveModel = directMedia.connectionId

    // Persisted selection is authoritative even when a reconnect omits or sends
    // stale request paths. Use one captured binding for project skill discovery,
    // AE.md and context construction; scratch remains a separate output location.
    const { workspaceManager } = await import('../../../workspace/index.js')
    const requestedWorkspaceRoot = request.body.workspaceRoot
    const requestedBindingEpoch = request.body.workspaceBindingEpoch
    if ((requestedWorkspaceRoot === undefined) !== (requestedBindingEpoch === undefined)) {
      return reply.code(409).send(fail(40900, 'workspaceRoot and workspaceBindingEpoch must be provided together'))
    }
    const expectedWorkspace = requestedWorkspaceRoot === undefined ? undefined : {
      root: requestedWorkspaceRoot,
      epoch: requestedBindingEpoch!,
    }
    const preparingWorkspace = workspaceManager.bindingReadGuard({ tenantId, sessionId, workspacePaths }, expectedWorkspace)
    // Project ownership follows the operator binding, not reconnect hints or
    // the implicit scratch directory. Legacy no-auth callers may still select
    // their project explicitly through workspacePaths.
    const boundWorkspace = workspaceManager.getBoundDirectory({ tenantId, sessionId })
    const admittedWorkspacePaths = boundWorkspace ? [preparingWorkspace.snapshot.root]
      : process.env.AUTH_ENABLED === 'false' && !isManagedChildTenant(tenantId) && workspacePaths?.length
        ? [preparingWorkspace.snapshot.root, ...workspacePaths.slice(1)] : []
    preparingWorkspace.assertCurrent()
    // Build tool registry（统一工厂，含所有内置工具 + MCP + Skills）
    // 把客户端透传的 inline 资源（桌面端本地 skill / mcp）一并注入，
    // 让 list_skills / get_skill / MCP 工具都能即时看到 + 调用。
    const preparing = preparingChatAborters.get(admissionKey) ?? new Set<AbortController>()
    preparing.add(abortController); preparingChatAborters.set(admissionKey, preparing)
    // Before root admission there is no durable producer to reconnect to.
    // Stop only this preparation on disconnect; the requested lifetime applies
    // once a root has actually started below.
    const onPreparationClose = () => {
      if (!reply.raw.writableEnded) abortController.abort(new Error('Client disconnected during tool discovery'))
    }
    reply.raw.once('close', onPreparationClose)
    request.raw.once('aborted', onPreparationClose)
    let prepared: Awaited<ReturnType<typeof createToolRegistry>>
    try {
      if (reply.raw.destroyed || request.raw.aborted || (cancellationEpochs.get(admissionKey) ?? 0) !== admissionEpoch) onPreparationClose()
      prepared = await createToolRegistry({
        signal: abortController.signal,
        toolProfile,
        toolkits: selectedToolkits,
        toolkitAllowedTools,
        knowledgeReadScope: boundKnowledgeBases,
        ownedCollaboration: selectedCollaborators.length > 0,
        securityContext: { tenantId, sessionId, toolProfile },
        delegatedImageRequested: Boolean(request.body.imageGenerationModelRef),
        delegatedVideoRequested: Boolean(request.body.videoGenerationModelRef),
        delegatedAudioTtsRequested: Boolean(request.body.audioTtsModelRef),
        delegatedAudioTranscriptionRequested: Boolean(request.body.audioTranscriptionModelRef),
        delegatedAudioMusicRequested: Boolean(request.body.audioMusicModelRef),
        memoryScope: effectiveMemoryScope,
        memoryScopes: effectiveMemoryScopes,
        allowedSkills,
        allowedTools,
        allowedMcpServers,
        inlineSkills: requestedInlineSkills,
        inlineMcpServers: requestedInlineMcpServers,
        inlineAgents: requestedInlineAgents,
        workspaceRoot: preparingWorkspace.snapshot.root
      })
    } catch (error) {
      if (abortController.signal.aborted) return reply.code(499).send(fail(49900, 'Chat preparation cancelled'))
      throw error
    } finally {
      reply.raw.removeListener('close', onPreparationClose)
      request.raw.removeListener('aborted', onPreparationClose)
      preparing.delete(abortController)
      if (!preparing.size && preparingChatAborters.get(admissionKey) === preparing) preparingChatAborters.delete(admissionKey)
    }
    const { registry, externalSkills, toolCategories } = prepared

    // Durable root jobs continue when an SSE viewer disconnects. Capability
    // selection must not silently change this ownership/replay contract.
    let publicationAuthority: ParentPublicationAuthority | undefined
    const newStreamEvidence = options.newStreamPublication === true && (!toolResponse || durableChildren)
    const streamBus = new StreamBus(abortController, {
      retainOnDisconnect: runLifetime === 'durable',
      maxPublicationBytes: 8 * 1024 * 1024,
      ...(newStreamEvidence && durableChildren ? { childSequenceSource: 'published-store' as const } : {}),
      ...(newStreamEvidence ? { publication: {
        beforeAppend: async (sequence: number, chunk: string, streamId: string) => {
          if (!publicationAuthority) throw new Error('PARENT_PUBLICATION_AUTHORITY_NOT_ADMITTED')
          await publicationAuthority.hooks.beforeAppend(sequence, chunk, streamId)
        },
        beforeTerminal: async (sequence: number, streamId: string) => {
          if (!publicationAuthority) throw new Error('PARENT_PUBLICATION_AUTHORITY_NOT_ADMITTED')
          await publicationAuthority.hooks.beforeTerminal(sequence, streamId)
        },
        beforeVisible: async (prepare, chunk, sequence) => {
          if (!publicationAuthority) throw new Error('PARENT_PUBLICATION_AUTHORITY_NOT_ADMITTED')
          await publicationAuthority.hooks.beforeVisible?.(prepare,chunk,sequence)
        },
        beforeClose: async snapshot => {
          if (!publicationAuthority) throw new Error('PARENT_PUBLICATION_AUTHORITY_NOT_ADMITTED')
          await publicationAuthority.hooks.beforeClose?.(snapshot)
        },
      } } : {}),
    })
    const publishObserved = (publication: () => Promise<unknown>): Promise<void> => observePublication(streamBus, publication,
      error => reqLogger.warn({ error, streamId: streamBus.streamId }, 'Stream observation requires recovery; durable execution continues'))
    // Published only after the root run has been claimed below.

    // ── 客户端断开检测：给予重连宽限期 ───────────────────────────────────────
    let aborted = false
    const onClientClose = () => {
      if (aborted || streamBus.finished) return
      aborted = true
      if (streamBus.retainOnDisconnect) {
        reqLogger.info({ sessionId }, 'Client connection closed; retaining durable run for replay')
        return
      }
      reqLogger.info({ sessionId }, 'Client connection closed, entering grace period')
      streamBus.disconnectTimeout = setTimeout(() => {
        if (streamBus.emitter.listenerCount('data') > 0) return
        try { abortController.abort(new Error('Client disconnected timeout')) } catch { /* noop */ }
      }, 15000) // 15s grace period
    }
    reply.raw.on('close', onClientClose)
    request.raw.on('aborted', onClientClose)
    const cleanupRequestListeners = (options: { clearDisconnectTimeout?: boolean } = {}) => {
      reply.raw.off('close', onClientClose)
      request.raw.off('aborted', onClientClose)
      // An attached viewer disconnect starts a grace timer.  The SSE sink
      // returns immediately after the socket closes, so keep that timer alive
      // until the producer finishes or the timer aborts it.  Clearing it here
      // would turn a transient disconnect into an unbounded background run.
      if (options.clearDisconnectTimeout !== false && streamBus.disconnectTimeout) {
        clearTimeout(streamBus.disconnectTimeout)
        streamBus.disconnectTimeout = null
      }
    }

    preparingWorkspace.assertCurrent()
    // Build agent context
    const ctx = createAgentContext({
      agentId: effectiveAgentId ?? undefined,
      clientCapabilities: normalizeClientCapabilities(request.body.clientCapabilities),
      browserAuthority: browserAuthorityFromRequest(request),
      browserPrincipal: browserPrincipalFromAuth((request as FastifyRequest & { authContext?: AuthContext }).authContext),
      managementPrincipal: (request as FastifyRequest & { authContext?: AuthContext }).authContext,
      managementKnowledgeScope,
      toolProfile,
      memoryScope: effectiveMemoryScope,
      memoryScopes: effectiveMemoryScopes,
      sessionId,
      tenantId,
      // The persisted binding is authoritative after a workspace switch. Do
      // not carry a stale client hint into the agent context, especially in
      // desktop no-auth mode where workspacePaths also participates in the
      // tool path allow-list.
      workspacePaths: admittedWorkspacePaths,
      projectRoot: preparingWorkspace.snapshot.root,
      cwd: preparingWorkspace.snapshot.root,
      tools: registry,
      history: createConversationHistory(),
      logger: reqLogger,
      requestId,
      signal: abortController.signal,
      inheritContext,
    })

    // Shared producers always publish bounded deltas; each viewer negotiates its own conversion.
    ctx.subagentEventVersion = 2
    ctx.emitSubagentEvent = event => publishObserved(() => streamBus.publish('\x00__subagent_event__' + JSON.stringify(event)))
    ctx.emitCommandOutputDelta = event => {
      try {
        streamBus.publishTransient('\x00__command_output_delta__' + JSON.stringify(event))
      } catch {
        // Best-effort transient live output must never interrupt a turn.
      }
    }
    ctx.emitCommandJob = job => {
      try {
        streamBus.publishTransient('\x00__command_job__' + JSON.stringify(job))
      } catch {
        // Best-effort live command snapshot must never interrupt a turn.
      }
    }
    ctx.emitMcpElicitation = event => {
      try {
        streamBus.publishTransient('\x00__mcp_elicitation__' + JSON.stringify(event))
      } catch {
        // Best-effort transient MCP elicitation frame must never interrupt a turn.
      }
    }
    ctx.emitMcpEvent = event => {
      try {
        streamBus.publishTransient('\x00__mcp_event__' + JSON.stringify(event))
      } catch {
        // Best-effort transient MCP server event must never interrupt a turn.
      }
    }
    ctx.emitGuardianReview = event => {
      try {
        streamBus.publishTransient('\x00__guardian_review__' + JSON.stringify(event))
      } catch {
        // Best-effort transient Guardian review frame must never interrupt a turn.
      }
    }
    mcpSessionPool.bindSessionEventSink(tenantId, sessionId, ctx.emitMcpEvent)
    ctx.emitImageResult = result => publishObserved(() => streamBus.publish('\x00__final_result__' + JSON.stringify(result)))
    ctx.emitRootActivity = run => publishObserved(() => streamBus.publishRunStateOrdered(run))
    ctx.rootSessionId = sessionId
    ctx.resourceScope = { skills: allowedSkills?.length ? allowedSkills : null,
      mcpServers: allowedMcpServers, knowledgeBases: boundKnowledgeBases ?? null }
    // Spend accounting is shared by parent/children and independent of context capacity.
    // Usage is recorded without a product-level cumulative cap.
    const requestBudget = new RequestBudget(Infinity)
    ctx.requestBudget = requestBudget
    ctx.onRequestAttempt = (event) => {
      requestBudget.observe(event)
      logRequestDispatch(event, reqLogger)
    }
    const memoryUsage = createMemoryUsageObserver(reqLogger, ctx.onRequestAttempt)
    const skillsPrompt = buildSkillsSystemPrompt(externalSkills)

    // 注：客户端透传的 inlineSkills 已经在 createToolRegistry 内被合并到
    // externalSkills 列表，因此 buildSkillsSystemPrompt 自然会把它们渲染进
    // "Available Skills Index"，同时 list_skills / get_skill 工具也能看到它们 ——
    // 无需在此再单独拼接 inlineSkillsBlock，避免上下文重复。

    // ── 客户端透传知识库目录（仅元数据，让 AI 感知有哪些 KB 可用）──────────────
    let inlineKbBlock = ''
    if (Array.isArray(requestedInlineKnowledgeBases) && requestedInlineKnowledgeBases.length > 0) {
      const lines = requestedInlineKnowledgeBases
        .filter(kb => kb && kb.id && kb.title)
        .slice(0, 100) // 双重保护：客户端已限 100 条，这里再兜底
        .map((kb, i) => {
          const tagPart = kb.tags?.length ? `, tags=${kb.tags.join('|')}` : ''
          const scopePart = kb.scope ? ` [${kb.scope}]` : ''
          const chunkPart = typeof kb.chunkCount === 'number' ? `, chunks=${kb.chunkCount}` : ''
          return `${i + 1}. ${kb.title}${scopePart} (id=${kb.id}, source=${kb.sourceType ?? 'unknown'}${chunkPart}${tagPart})`
        })
      if (lines.length > 0) {
        inlineKbBlock =
          '\n\n## 客户端可用知识库（Client Knowledge Bases）\n' +
          '以下是客户端提供的知识资料目录（仅元数据；已选资料由引擎检索，目录和原文通过知识工具读取；目录本身不代表已读取正文）：\n' +
          lines.join('\n')
        reqLogger.info({ count: lines.length }, 'Inline KB index injected into systemPrompt')
      }
    }

    // ── 客户端透传用户长期记忆（lobster-core buildAllMemoriesXml 直出）──────────
    let inlineMemoriesBlock = ''
    if (effectiveMemoryScopes.length > 0 && typeof requestedInlineMemoriesXml === 'string' && requestedInlineMemoriesXml.trim()) {
      inlineMemoriesBlock = requestedInlineMemoriesXml.trim()
      reqLogger.info(
        { byteLen: requestedInlineMemoriesXml.length },
        'Inline memory references admitted for bounded request context'
      )
    }

    // ── 项目上下文（AE.md）注入 ────────────────────────────────────────────────
    // .aether/AE.md / ~/.aether/AE.md 的内容作为项目说明追加到系统提示词末尾
    const projectContextBlock = getProjectContextBlock(ctx.projectRoot ?? ctx.cwd, ctx.cwd)
    if (projectContextBlock) {
      reqLogger.info('Project context (AE.md) injected into systemPrompt')
    }

    const knowledgeReadBlock = await buildKnowledgeReadContext(tenantId, boundKnowledgeBases, registry.has('knowledge_document_get'))
    const heartbeatInstructionBlock = validatedAutomationRun?.snapshot.configuration.notificationPolicy === 'on_alert'
      ? HEARTBEAT_SYSTEM_INSTRUCTION
      : ''
    const cronMemoryBlock = validatedAutomationRun && validatedAutomationRun.snapshot.configuration.target.kind !== 'session'
      ? buildCronMemorySystemPrompt(tenantId, validatedAutomationRun.jobId)
      : ''
    const baseSystemPrompt = [effectiveSystemPrompt, skillsPrompt, projectContextBlock, heartbeatInstructionBlock, cronMemoryBlock].filter(Boolean).join('\n\n')
      + inlineKbBlock

    // 从 message 中提取纯文本用于 RAG 搜索
    function extractPlainText(msg: any): string {
      if (typeof msg === 'string') return msg
      if (Array.isArray(msg)) {
        return msg
          .filter((part: any) => part.type === 'text' && typeof part.text === 'string')
          .map((part: any) => part.text)
          .join(' ')
      }
      return ''
    }

    const plainTextQuery = knowledgeSearchQuery(extractPlainText(message))

    const rejectContinuationModel = (message = '所选模型不可用，请检查模型配置或重新选择后继续。') =>
      reply.code(422).send(fail(42201, message))
    const gatewayStore = new ModelGatewayStore()
    const gatewayRef = continuation?.model ?? requestedModelRef
    const gatewayModel = gatewayRef ? await gatewayStore.getModelById(gatewayRef, tenantId) : null
    if (continuation?.model && gatewayModel && !gatewayModel.isEnabled) return rejectContinuationModel()
    let currentModelName = gatewayModel?.modelId ?? effectiveModel ?? process.env.LLM_PRIMARY_MODEL ?? process.env.LLM_MODEL ?? '当前配置 of AI'
    if (requestedModelRef && (gatewayModel && !gatewayModel.isEnabled || !gatewayModel && !directMedia)) return reply.code(409).send(fail(40900, '所选网关模型已不可用，请重新选择模型。'))
    // Check thinking mode support
    let finalThinkingConfig: Record<string, unknown> | null = null
    let finalResponseThinkingField: string | null = null
    let modelApiKey: string | undefined = undefined
    let modelBaseUrl: string | undefined = undefined
    let modelProvider: string | undefined = undefined
    let modelApiFormat: ApiFormat | undefined
    // An explicit gateway stays bound to its configuration ID until adapter resolution.
    let resolvedModel: string | undefined = effectiveModel

    const modelsStore = new ModelsStore()
    let modelInfo: Awaited<ReturnType<typeof findModelForUse>>
    let gatewayCredential: Awaited<ReturnType<typeof resolveModelGatewayCredential>> | undefined
    try {
      if (gatewayModel) gatewayCredential = await resolveModelGatewayCredential(gatewayStore.store, gatewayModel)
      else modelInfo = directMedia ? await modelsStore.getModelById(currentModelName, tenantId) ?? undefined
        : await findModelForUse(modelsStore, tenantId, currentModelName)
    } catch (error) {
      if (continuation?.model) return rejectContinuationModel()
      if (error instanceof ModelCredentialError) {
        reqLogger.warn({ code: error.code }, 'Selected model credential is unavailable')
        return reply.code(503).send(fail(50301, error.message, { reason: error.code }))
      }
      throw error
    }
    const selectedRecord = gatewayModel ?? modelInfo
    if (selectedRecord?.modelId) {
      currentModelName = selectedRecord.modelId
    }
    const selectedKind = selectedRecord ? modelKindOf(selectedRecord) : undefined
    if (continuation?.model) {
      if (!selectedRecord?.isEnabled) return rejectContinuationModel()
      if (selectedKind !== 'chat') return rejectContinuationModel('所选模型不能用于对话，请选择对话模型后继续。')
    }
    if (directMedia && (!selectedRecord || !selectedRecord.isEnabled || selectedRecord.id !== directMedia.connectionId ||
      selectedKind !== (directMedia.slot === 'video' ? 'video' : 'audio'))) {
      return reply.code(409).send(fail(40900, '所选媒体连接已变化或不可用，请重新选择，未发送生成请求。'))
    }
    if (directMedia) {
      try {
        directMedia = readDirectMedia(directMedia, { ...request.body, mediaConfig: (selectedRecord?.mediaConfig ?? undefined) as DirectMediaRoute['mediaConfig'] })
      } catch (error) {
        return reply.code(400).send(fail(40001, (error as Error).message))
      }
      const limit = directMedia.slot === 'video' ? 32000 : directMedia.slot === 'audioTts' ? 20000 : 8000
      const prompt = extractPlainText(message).trim()
      if (!prompt || prompt.length > limit) return reply.code(400).send(fail(40001, `请提供 1 至 ${limit} 字的媒体描述。`))
    }
    if (!directMedia && (selectedKind === 'video' || selectedKind === 'audio')) {
      return reply.code(409).send(fail(40900, `所选模型属于${selectedKind === 'video' ? '视频' : '音频'}生成连接，不能用于普通对话，请在画布媒体节点中使用或切换对话模型。`))
    }
    const imageModel = selectedRecord && selectedKind === 'image' ? selectedRecord : undefined
    let mediaTurnOverrides: ReturnType<typeof mediaTurnOverridesForChat>
    try { mediaTurnOverrides = mediaTurnOverridesForChat(request.body as unknown as Record<string, unknown>) }
    catch (error) { return reply.code(400).send(fail(40001, error instanceof Error ? error.message : '本轮媒体参数无效。')) }
    if (mediaTurnOverrides && (!imageModel || Object.keys(mediaTurnOverrides).some(slot => slot !== 'version' && slot !== 'image'))) {
      return reply.code(409).send(fail(40900, '当前仅支持独立生图主模型的本轮参数，未发送生成请求。'))
    }
    // The catalog can change after the client's final check. Confirm the exact selected connection in this request.
    if (request.body.requiredModelKind === 'image' && (!imageModel || imageModel.id !== (requestedModelRef ?? requestedModel) ||
      (requestedModelRef && imageModel.modelId !== requestedModel))) {
      return reply.code(409).send(fail(40900, '所选连接已变化或不再用于出图。请重新选择图像模型，未发送生成请求。'))
    }
    if (request.body.requiredImageHostModel !== undefined && (request.body.requiredModelKind !== 'image' || !imageModel ||
      request.body.requiredImageHostModel !== imageModel.imageHostModel || request.body.requiredImageHostModel === imageModel.modelId)) {
      return reply.code(409).send(fail(40900, '出图接口或调用模型已变化。请重新选择图像模型，未发送生成请求。'))
    }
    // Explicit selection never sends image IDs or prompts to a fallback text provider.
    if (!selectedRecord && effectiveModel && modelKindOf({ modelId: effectiveModel }) === 'image') return reply.code(409).send(fail(40900, '找不到所选图像模型，请在设置中添加或重新选择。'))
    if (imageModel) {
      try { directPlan(extractPlainText(message), request.body.imageBatch) } catch(error) { return reply.code(400).send(fail(40001,error instanceof Error ? error.message : '图片数量或描述无效。')) }
      if (!imageModel.isEnabled) return reply.code(409).send(fail(40900, '所选图像模型未启用，请在设置中启用或重新选择。'))
      if (continuation || toolResponse) return reply.code(409).send(fail(40900, IMAGE_TURN_CANNOT_CONTINUE))
      if (attachments?.some(file => !isSupportedImageAttachment(file)) || Array.isArray(message) && message.some(part => !part || part.type !== 'text') || request.body.collaborators?.length || requestedMetadata?.mentions?.length) return reply.code(400).send(fail(40001, '此出图连接仅支持文字及 PNG、JPEG、WebP 参考图片，请移除其他附件或引用。'))
      if ((attachments?.length ?? 0) > MAX_IMAGE_REFERENCES) return reply.code(400).send(fail(40001, `最多添加 ${MAX_IMAGE_REFERENCES} 张参考图。`))
      const prompt = extractPlainText(message).trim()
      if (!prompt || prompt.length > 32000) return reply.code(400).send(fail(40001, '请提供 1 至 32000 字的图片描述。'))
    }
    const whitelists = imageModel ? [] : await modelsStore.getWhitelists()
    const whitelistInfo = whitelists.find(m => m.modelId === currentModelName)

    if (gatewayModel) {
      modelApiKey = gatewayCredential?.apiKey
      modelBaseUrl = gatewayModel.baseUrl
      modelProvider = gatewayModel.provider
      modelApiFormat = gatewayModel.apiFormat
      resolvedModel = gatewayModel.id
    } else if (modelInfo) {
      modelApiKey = modelInfo.apiKey
      modelBaseUrl = modelInfo.baseUrl
      modelProvider = modelInfo.provider
      modelApiFormat = modelInfo.apiFormat
      reqLogger.info({ model: currentModelName, provider: modelInfo.provider }, 'Using selected model configuration')
    } else {
      reqLogger.warn(
        { model: currentModelName, fallbackBaseUrl: process.env.OPENAI_BASE_URL ? 'env:OPENAI_BASE_URL' : 'none' },
        'Model not found in DB, falling back to env variables. If 401 errors occur, please add the model config in the Models management page.'
      )
    }

    // ── 请求级凭证覆盖（最高优先级）──────────────────────────────────────────
    // 客户端把自己 UI 上选中的 (apiKey/baseUrl/provider) 直接随
    // 请求下发，agent-engine 以请求级凭证完全覆盖 DB / env，避免后端配置漂移导致 401。
    // 仅当传入字段为非空字符串时覆盖；任何字段缺失则保留 DB / env 的回退。
    if (typeof requestedApiKey === 'string' && requestedApiKey.trim() && !gatewayModel) {
      modelApiKey = requestedApiKey.trim()
    }
    if (typeof requestedBaseUrl === 'string' && requestedBaseUrl.trim() && !gatewayModel) {
      modelBaseUrl = requestedBaseUrl.trim()
    }
    if (typeof requestedProvider === 'string' && requestedProvider.trim() && !gatewayModel) {
      modelProvider = requestedProvider.trim()
    }
    // 当客户端显式传 model 且与 DB resolved 不同时，确保我们用客户端版本调用 LLM
    if (typeof requestedModel === 'string' && requestedModel.trim() && !gatewayModel) {
      resolvedModel = requestedModel.trim()
    }
    if (
      (typeof requestedApiKey === 'string' && requestedApiKey.trim()) ||
      (typeof requestedBaseUrl === 'string' && requestedBaseUrl.trim()) ||
      (typeof requestedProvider === 'string' && requestedProvider.trim())
    ) {
      reqLogger.info(
        {
          model: resolvedModel,
          provider: modelProvider,
          hasApiKey: Boolean(modelApiKey),
          baseUrl: modelBaseUrl
        },
        'Request-level credential override applied (highest priority)'
      )
    }

    // ── 模型 provider 自动路由（仅决定走哪个 LLM Adapter） ──────────────────
    const effectiveBaseUrl = modelBaseUrl || process.env.OPENAI_BASE_URL || ''
    const thinkingFamily = resolveThinkingFamily(selectedRecord?.modelId ?? resolvedModel ?? currentModelName, modelProvider, effectiveBaseUrl)
    const isQwenModel = thinkingFamily === 'qwen'
    const isDeepSeekModel = thinkingFamily === 'deepseek'

    if (isDeepSeekModel && !modelProvider) {
      modelProvider = 'deepseek'
      reqLogger.info(
        { model: currentModelName, baseUrl: effectiveBaseUrl },
        'DeepSeek 模型检测到，自动切换到 DeepSeek 专有通道',
      )
    } else if (isQwenModel && !modelProvider) {
      modelProvider = 'qwen'
      reqLogger.info(
        { model: currentModelName, baseUrl: effectiveBaseUrl },
        'Qwen 模型检测到，自动切换到 Qwen 专有通道',
      )
    }

    // ── 统一能力检测（vision/thinking/toolCalling/...） ────────────────────
    // Only an explicit window changes the budget policy; a directory value is a model limit.
    const catalogSnapshot = await readCatalogSnapshot(selectedRecord, {
      model: resolvedModel, provider: modelProvider, apiKey: modelApiKey, baseUrl: modelBaseUrl,
      apiFormat: modelApiFormat, extraHeaders: requestedExtraHeaders,
    })
    const discovered = catalogSnapshot?.facts
    const dbCapOverrides = gatewayModel?.capabilities ?? modelInfo?.capabilities ?? await loadDbCapabilityOverrides(currentModelName)
    const modelWindowConfigured = hasConfiguredContextWindow(requestedCapabilities) || hasConfiguredContextWindow(dbCapOverrides)
    const modelCaps = resolveCapabilities({
      model: currentModelName,
      baseUrl: effectiveBaseUrl,
      provider: modelProvider,
      apiFormat: modelApiFormat,
      overrides: requestedCapabilities ?? null,
      dbOverrides: dbCapOverrides, discovered,
    })
    reqLogger.info({ model: currentModelName, caps: modelCaps }, '解析模型能力')

    if (continuation?.model && modelCaps.toolCalling === false) return rejectContinuationModel('所选模型不支持工具调用，请选择支持工具调用的对话模型后继续。')
    // 把模型名 + 能力注入 ctx，让下游工具（smart-read 等）按能力分支
    ctx.modelName = currentModelName
    ctx.modelCaps = modelCaps
    ctx.modelContextWindowConfigured = modelWindowConfigured
    if (validatedAutomationRun && validatedAutomationRun.snapshot.configuration.target.kind !== 'session' && modelCaps.toolCalling !== false) {
      const memoryTool = createCronMemoryWriteTool(tenantId, validatedAutomationRun.jobId)
      registry.register(trustBuiltinTool(memoryTool, 'serial'))
      if (registry.has(memoryTool.name)) toolCategories.builtinTools.push(memoryTool.name)
    }
    if (!imageModel && modelCaps.toolCalling !== false && request.body.imageGenerationModelRef) {
      const ref = request.body.imageGenerationModelRef
      const connection = await resolveDelegatedImageConnection(tenantId, ref)
      if (connection) {
        const tool = createDelegatedImageTool(tenantId, ref, connection, preparingWorkspace.snapshot, attachments, imageEditBase)
        registry.register(trustBuiltinTool(tool, 'serial'))
        if (registry.has(tool.name)) toolCategories.builtinTools.push(tool.name)
      }
    }
    if (!imageModel && modelCaps.toolCalling !== false && request.body.videoGenerationModelRef) {
      const ref = request.body.videoGenerationModelRef
      const connection = await resolveDelegatedVideoConnection(tenantId, ref)
      if (connection) {
        const tool = createDelegatedVideoTool(tenantId, ref, connection, preparingWorkspace.snapshot, attachments)
        registry.register(trustBuiltinTool(tool, 'serial'))
        if (registry.has(tool.name)) toolCategories.builtinTools.push(tool.name)
      }
    }
    if (!imageModel && modelCaps.toolCalling !== false && request.body.audioTtsModelRef) {
      const ref = request.body.audioTtsModelRef
      const connection = await resolveDelegatedAudioTtsConnection(tenantId, ref)
      if (connection) {
        const tool = createDelegatedAudioTtsTool(tenantId, ref, connection, preparingWorkspace.snapshot)
        registry.register(trustBuiltinTool(tool, 'serial'))
        if (registry.has(tool.name)) toolCategories.builtinTools.push(tool.name)
      }
    }
    if (!imageModel && modelCaps.toolCalling !== false && request.body.audioTranscriptionModelRef) {
      const ref = request.body.audioTranscriptionModelRef
      const connection = await resolveDelegatedAudioTranscriptionConnection(tenantId, ref)
      if (connection) {
        const tool = createDelegatedAudioTranscriptionTool(tenantId, ref, connection, preparingWorkspace.snapshot, attachments)
        registry.register(trustBuiltinTool(tool, 'serial'))
        if (registry.has(tool.name)) toolCategories.builtinTools.push(tool.name)
      }
    }
    if (!imageModel && modelCaps.toolCalling !== false && request.body.audioMusicModelRef) {
      const ref = request.body.audioMusicModelRef
      const connection = await resolveDelegatedAudioMusicConnection(tenantId, ref)
      if (connection) {
        const tool = createDelegatedAudioMusicTool(tenantId, ref, connection, preparingWorkspace.snapshot)
        registry.register(trustBuiltinTool(tool, 'serial'))
        if (registry.has(tool.name)) toolCategories.builtinTools.push(tool.name)
      }
    }
    if (imageEditBase && !resumeRecord) {
      if (!imageModel && !registry.has('generate_image')) {
        return reply.code(409).send(fail(40900, '当前对话未启用可用的出图连接，无法使用已指定的本轮底图。请检查模型设置或解除底图。'))
      }
      let baseFile: ChatAttachmentInput
      try {
        baseFile = requireImageEditBaseAttachment(imageEditBase, attachments ?? []) as ChatAttachmentInput
      } catch (error) {
        return reply.code(400).send(fail(40001, error instanceof Error ? error.message : INVALID_IMAGE_EDIT_BASE))
      }
      try {
        await verifyImageEditBaseAttachment({ tenantId, sessionId, workspacePaths }, preparingWorkspace.snapshot, baseFile, imageEditBase, abortController.signal)
      } catch (error) {
        if (error instanceof ImageGenerationError) return reply.code(400).send(fail(40001, error.message))
        throw error
      }
    }
    // 按用途指派的模型（客户端设置「子代理/轻任务模型」）：请求级下发，
    // 空字符串等价于未指定 —— 回退到主模型（subagent）或 env（vision-proxy）。
    ctx.subagentModel = requestedSubagentModel?.trim() || undefined
    ctx.utilityModel = requestedUtilityModel?.trim() || undefined

    // ── 图片可见性：给模型一个明确、唯一、与事实一致的信号 ────────────────────
    // 转录实证：当提示词一方面说「图片已内嵌，你看得到」，另一方面又引导
    // 「用 smart_read 读」，模型会陷入「我到底看不看得到图片」的反复自我怀疑，
    // 白白烧掉大量 token 却始终无法自证。
    //
    // 因此这里根据模型真实视觉能力给出**互斥**的两句话，绝不两头都说：
    //   - 视觉模型按实际图片块判断，路径和延迟标记不能作为视觉证据。
    //   - 非视觉模型 → 明确告知「你无法直接看图」，只依据实际提供的文字与描述，
    //                 并**明确封死**「自己动手解码图片」这条死路
    const hasGenerateImage = registry.has('generate_image')
    const deferVisionImageInlining = modelCaps.vision === true && modelCaps.toolCalling !== false && registry.has('read_file')
    const imageEditing = !modelCaps.vision && hasGenerateImage
      ? registry.has('read_file') ? 'with-reader' : 'without-reader' : undefined
    const visionCapabilityNote = modelCaps.vision === true
      ? deferVisionImageInlining
        ? `\n本机当前模型具备视觉能力：为避免多轮请求体超限，必要图片会在预算内随首次请求发送。直接分析收到的图片块，不要重复读取；只有路径不代表看到了图片。未送达且确需查看时用 \`read_file\` 按需读取。若还要继续查代码或使用工具，请在当前回复中简要保留与任务相关的视觉事实和待确认项。旧图像素卸载后优先复用已有结论，不因切换工具反复看图。仅在图片尚未送达、缺少新细节、内容变化或用户要求复核时再读。`
        : `\n本机当前模型具备视觉能力：请直接分析实际收到的图片块。只有路径或未送达的图片不能作为视觉证据，请明确说明缺少的内容。`
      : `\n当前模型不具备视觉能力，附件像素不会进入你的上下文。如有提取的文字或描述，只依据实际提供的内容作答，不要猜测画面或自行解码图片。`

    // ── Thinking Mode 注入：根据能力 + 模型族 决定具体 thinking 参数 ────────
    // thinkingMode 支持布尔与可扩展档位字符串两种形态：
    //   true / 合法 effort 字符串 → 强制开启（字符串档位同时指定 effort；'none'/'disabled' 等价于关闭）
    //   false → 强制关闭；不传 → 遵循模型默认档位（若默认档位为 none/disabled 则关闭，否则模型声明支持即开）
    const normalizedThinkingEffort = typeof thinkingMode === 'string'
      ? normalizeReasoningEffort(thinkingMode)
      : undefined
    const explicitDisableEffort = normalizedThinkingEffort !== undefined
      && isDisableReasoningEffort(normalizedThinkingEffort)
    const effortTier = normalizedThinkingEffort && !explicitDisableEffort
      ? normalizedThinkingEffort
      : undefined
    const defaultModelEffort = normalizeReasoningEffort(modelCaps.defaultReasoningEffort)
    const defaultModelEffortDisabled = defaultModelEffort !== undefined
      && isDisableReasoningEffort(defaultModelEffort)
    const thinkingEnabled =
      thinkingMode === false || explicitDisableEffort || (thinkingMode === undefined && defaultModelEffortDisabled)
        ? false
        : thinkingMode === true || effortTier !== undefined
          ? true
          : undefined
    const wantThinking =
      thinkingMode === true ||
      effortTier !== undefined ||
      (thinkingEnabled !== false && modelCaps.thinking === true)
    const envReasoningEffort = normalizeReasoningEffort(process.env.REASONING_EFFORT)
    // 请求级 effort 优先；未指定时优先遵循模型默认档位，其次 env 配置，最后缺省 high（强制开启）/ medium（自动）
    const effectiveReasoningEffort: string | undefined =
      thinkingEnabled === false || !modelCaps.thinking
        ? undefined
        : effortTier
          ?? (!defaultModelEffortDisabled ? defaultModelEffort : undefined)
          ?? envReasoningEffort
          ?? (thinkingMode === true ? 'high' : 'medium')
    if (wantThinking && modelCaps.thinking) {
      if (isQwenModel) {
        finalThinkingConfig = { enable_thinking: true }
        finalResponseThinkingField = 'reasoning_content'
        reqLogger.info({ model: currentModelName }, 'Qwen 思考模式启用 (enable_thinking=true)')
      } else if (isDeepSeekModel) {
        finalThinkingConfig = { reasoning_effort: effectiveReasoningEffort }
        finalResponseThinkingField = 'reasoning_content'
        reqLogger.info({ model: currentModelName, effort: effectiveReasoningEffort }, 'DeepSeek 思考模式启用')
      } else if (whitelistInfo && whitelistInfo.thinkingMode) {
        finalThinkingConfig = whitelistInfo.thinkingConfig
        finalResponseThinkingField = whitelistInfo.responseThinkingField
        reqLogger.info({ model: currentModelName, thinkingConfig: finalThinkingConfig }, 'Thinking mode enabled via whitelist')
      } else if (effectiveReasoningEffort) {
        reqLogger.info({ model: currentModelName, apiFormat: modelApiFormat, effort: effectiveReasoningEffort }, '思考模式启用')
      } else {
        reqLogger.warn({ model: currentModelName }, 'Thinking mode requested 但当前模型族未实现具体注入逻辑，跳过')
      }
    } else if (
      (thinkingMode === true || effortTier !== undefined) &&
      !modelCaps.thinking
    ) {
      reqLogger.warn({ model: currentModelName }, 'Thinking mode 已请求但能力注册表声明该模型不支持 thinking')
    }

    const resolveChatModel = () => resolveModelConfig({ tenantId, model: resolvedModel, catalogSnapshot, overrides: {
      apiKey: modelApiKey, baseUrl: modelBaseUrl, provider: modelProvider, apiFormat: modelApiFormat,
      // Do not turn an automatic catalog window into an explicit child-agent override.
      capabilities: discovered ? requestedCapabilities : modelCaps, extraHeaders: gatewayModel ? undefined : requestedExtraHeaders,
      thinkingEnabled, reasoningEffort: effectiveReasoningEffort, thinkingConfig: finalThinkingConfig, responseThinkingField: finalResponseThinkingField,
    } })
    // Bind the verified connection before consuming a continuation key. Never re-resolve it after admission.
    let switchedModel: Awaited<ReturnType<typeof resolveChatModel>> | undefined
    let switchedAdapter: ReturnType<typeof createAdapterFromResolved> | undefined
    if (continuation?.model) {
      try {
        switchedModel = await resolveChatModel()
        if (switchedModel.connectionId !== selectedRecord?.id || switchedModel.model !== selectedRecord?.modelId) return rejectContinuationModel()
        switchedAdapter = createAdapterFromResolved(switchedModel)
      } catch { return rejectContinuationModel() }
    }

    const memoryLlmModel = selectedRecord?.modelId ?? resolvedModel
    // 并行执行 RAG 和 记忆检索
    const enableMemory = !imageModel && effectiveMemoryScopes.length > 0
    const [ragChunks, memoryRecallBlock] = await Promise.all([
      (async () => {
        if (imageModel) return []
        return await searchChunks(tenantId, plainTextQuery, ragTopK, boundKnowledgeBases ?? undefined)
      })(),
      enableMemory ? buildMemoryRecallBlock(tenantId, plainTextQuery, {
        model: memoryLlmModel,
        contextWindow: effectiveContextWindow(modelCaps.contextWindow, undefined, { modelWindowConfigured }),
        apiKey: modelApiKey,
        baseUrl: modelBaseUrl,
        provider: modelProvider,
        apiFormat: modelApiFormat,
        signal: ctx.signal,
        onRequestAttempt: memoryUsage.observe,
      }, { sessionId, scopes: effectiveMemoryScopes }) : Promise.resolve('')
    ])
    
    let ragPrompt = ''
    if (ragChunks.length > 0) {
      const context = ragChunks
        .map((c, i) => `[${i + 1}] (from: ${c.filename})\n${c.content}`)
        .join('\n\n')
      ragPrompt = `\n\n---\n# Relevant Knowledge Base Context\n\nUse the following retrieved context to answer the user's question:\n\n${context}\n---`
    }

    const officeExecutionPrompt = buildOfficeExecutionPrompt(toolProfile, registry, externalSkills, {
      text: plainTextQuery, attachments,
      history: resumeRecord || needsOfficeHistory(plainTextQuery) ? await ctx.history.getHistory(ctx) : undefined,
    })
    const editNote = (imageEditing || (deferVisionImageInlining && hasGenerateImage)) && attachments?.some(isSupportedImageAttachment)
      ? '\n用户要求编辑或合成图片时，直接调用 generate_image；它会读取、校验当前图片附件，无需先识图。若后续轮次或连续多帧需继续固定引用某张角色/三视图或工作区原图，请在 generate_image 的 referencePaths 中传入其工作区路径。' : ''
    const baseNote = imageEditBase && registry.has('generate_image')
      ? '\n本轮用户已明确指定底图，generate_image 的首帧会固定以该底图为基准，其余图片附件按顺序作为参考。' : ''
    const mediaToolNotes: string[] = []
    if (registry.has('generate_video')) {
      mediaToolNotes.push('本会话已配置默认视频模型并挂载 generate_video 工具：当用户要求生成视频（文生视频、图生视频、首尾帧生成视频）时，必须直接调用 generate_video，切勿用 ffmpeg/Python 拼静态图幻灯片替代；基于单张图传 firstFramePath 或 useLastImage:true，基于两张图传 firstFramePath 和 lastFramePath。')
    }
    if (registry.has('generate_audio')) {
      mediaToolNotes.push('本会话已配置默认配音模型并挂载 generate_audio 工具：当用户要求生成配音、朗读文本或旁白音频时，直接调用 generate_audio。')
    }
    if (registry.has('transcribe_audio')) {
      mediaToolNotes.push('本会话已配置默认音频转写模型并挂载 transcribe_audio 工具：当用户要求把音频转为文字或字幕时，直接调用 transcribe_audio。')
    }
    if (registry.has('generate_music')) {
      mediaToolNotes.push('本会话已配置默认音乐模型并挂载 generate_music 工具：当用户要求生成音乐、歌曲、配乐或 BGM 纯音频时，必须直接调用 generate_music，切勿用视频模型或本地脚本合成替代；需要歌词时传入 lyrics，纯器乐可省略 lyrics 或按需传入 [Instrumental]。')
    }
    const mediaToolPrompt = mediaToolNotes.length
      ? '\n\n## 可用的默认媒体工具\n以下工具的完整定义已在本轮请求中直接提供，可直接调用、无需通过 load_tools 加载；即使历史对话中曾提示工具不可用，也请以本轮实际挂载为准：\n' + mediaToolNotes.map(line => '- ' + line).join('\n')
      : ''
    const attachmentPrompt = attachments?.length
      ? '\n\n## 本次消息已附带以下文件\n' + attachments.map(a => '- ' + attachmentDescription(a)).join('\n') + visionCapabilityNote + editNote + baseNote
      : ''
    const { fullSystemPrompt, pureSystemPrompt, requestContext: memoryRequestContext } = buildChatSystemPrompts({
      base: baseSystemPrompt, rag: ragPrompt, memory: memoryRecallBlock, modelName: currentModelName,
      inlineMemories: inlineMemoriesBlock, contextWindow: effectiveContextWindow(modelCaps.contextWindow, undefined, { modelWindowConfigured }),
      download: buildWorkspaceDownloadPrompt(sessionId, registry.has('deliver_files') ? 'cards' : 'links'),
      mediaTools: mediaToolPrompt, attachments: attachmentPrompt,
      mode: '', office: officeExecutionPrompt,
      memoryScopes: effectiveMemoryScopes,
    })

    // Skills are embedded in base, while RAG travels only in full. Count the same strings sent.
    const skillTokens = estimateTokens(skillsPrompt)
    // Skills are already embedded in baseSystemPrompt, but have their own
    // usage category. Each input section must be counted exactly once.
    const ragTokens = estimateTokens(ragPrompt)

    // Tool definitions: estimate separately for builtin vs MCP
    const allToolsList = registry.listForModel?.() ?? registry.list()
    const builtinToolNames = new Set(toolCategories.builtinTools)
    const mcpToolNames = new Set(toolCategories.mcpTools)
    const builtinToolDefsText = allToolsList.filter(t => builtinToolNames.has(t.name))
      .map(t => `${t.name}: ${t.description} ${JSON.stringify(t.parameters ?? {})}`)
      .join('\n')
    const mcpToolDefsText = allToolsList.filter(t => mcpToolNames.has(t.name))
      .map(t => `${t.name}: ${t.description} ${JSON.stringify(t.parameters ?? {})}`)
      .join('\n')
    const builtinToolsTokens = estimateTokens(builtinToolDefsText)
    const mcpToolsTokens = estimateTokens(mcpToolDefsText)
    const systemToolsTokens = builtinToolsTokens + mcpToolsTokens

    let rootRun!: RootRun
    let terminalAttempt: Promise<RootRun> | undefined
    let publishedSettlementVersion: number | undefined
    let attemptId = ''
    let executionOwner: ExecutionOwner | undefined
    let admittedInputContent: import('../../../core/agent-context/types.js').Message['content'] | undefined
    let pendingCandidates: Array<Omit<RootPending, 'status'>> = []
    let deferredCandidates: DeferredToolCall[] = []
    const finishRoot = (change: Partial<Pick<RootRun, 'status' | 'error' | 'stopReason' | 'heartbeatSilent'>>, pending?: Omit<RootPending, 'status'> | Array<Omit<RootPending, 'status'>>, deferredToolCalls?: DeferredToolCall[]): Promise<RootRun> => {
      if (!executionOwner) throw new Error('ROOT_EXECUTION_OWNER_MISSING')
      // All producer error paths join the same attempt. Only the store may reconcile a lost ACK.
      return terminalAttempt ??= rootRunStore.finishOwned(executionOwner, change, pending, deferredToolCalls)
    }
    let conversationId = ''
    let precedingTurnUsage: Record<string, number> = {}
    let resumedPendingBatch: RootPending[] = []
    const publishRun = async (run: RootRun | null): Promise<void> => {
      if (!run) return
      // Execution state advances from its durable receipt even if the viewer
      // has already entered recovery and cannot accept the matching frame.
      rootRun = run
      if (run.status !== 'running') {
        if (publishedSettlementVersion === run.version) return
        publishedSettlementVersion = run.version
      }
      publishRootAgentEvent(tenantId, run)
      await publishObserved(() => streamBus.publish('\x00__run__' + JSON.stringify(run)))
    }
    // The request preparation ticket was reserved before its first await.
    // A queued same-session admission is cancellable before it owns a bus.
    const waitingControllers = preparingChatAborters.get(admissionKey) ?? new Set<AbortController>()
    waitingControllers.add(abortController); preparingChatAborters.set(admissionKey, waitingControllers)
    let admission: 'receipt' | 'stopped' | 'started'
    try {
      admission = await (async () => {
      try {
        preparingWorkspace.assertCurrent()
        // The gate remains held through durable root admission and execution ownership.
        // A future resume must use this turn's server-resolved kind, not a flag from the client or a changed catalog.
        const admittedRequest = { ...request.body, metadata: requestedMetadata, mediaTurnOverrides, modelKind: imageModel ? 'image' : undefined, workspacePaths: admittedWorkspacePaths, toolProfile, toolkits: selectedToolkits, ...(imageEditBase ? { imageEditBase } : {}) }
        if (continuation) {
          const accepted = await rootRunStore.continue(tenantId, continuation, continuationSubject, abortController.signal, registerRootPreparation, gatewayModel?.modelId)
          rootRun = accepted.run
          if (accepted.duplicate) return 'receipt' as const
          ctx.executionContinuation = { kind: 'root', previousAttemptId: accepted.receipt.previousAttemptId, attemptId: accepted.receipt.attemptId }
        } else if (toolResponse) {
          const accepted = await rootRunStore.answer(tenantId, sessionId, toolResponse.runId, toolResponse.requestId, toolResponse.toolCallId, toolResponse.name, toolResponse.output, abortController.signal, registerRootPreparation, controllerSubjectFromRequest(request))
          rootRun = accepted.run
          if (accepted.duplicate) return 'receipt' as const
          if (!accepted.readyToResume) {
            publishRootAgentEvent(tenantId, rootRun)
            const prior = activeStreams.get(makeAbortKey(tenantId, sessionId))
            if (prior?.currentRunId === rootRun.runId) {
              await observePublication(prior, () => prior.publishRunStateOrdered(rootRun))
            }
            return 'receipt' as const
          }
          resumedPendingBatch = accepted.batchAnswers
          if (resumeRecord?.status === 'cancelled' && rootRun.attemptId) ctx.executionContinuation = {
            kind: 'root', previousAttemptId: resumeRecord.attemptId, attemptId: rootRun.attemptId,
          }
        } else if (keyedAdmission) {
          const accepted = await rootRunStore.createUserAdmission(tenantId, resolvedModel ?? ctx.modelName ?? '', admittedWorkspacePaths,
            admittedRequest, keyedAdmission, abortController.signal, registerRootPreparation, controllerSubjectFromRequest(request))
          rootRun = accepted.run
          if (accepted.duplicate) return 'receipt' as const
        } else {
          rootRun = await rootRunStore.create(tenantId, sessionId, resolvedModel ?? ctx.modelName ?? '', admittedWorkspacePaths,
            admittedRequest,
            request.body.automationRunId ? { runId: request.body.automationRunId, dispatchRequest: automationDispatchRequest,
              effectiveAgentId: effectiveAgentId ?? undefined, effectiveAgentName } : undefined, abortController.signal, registerRootPreparation, controllerSubjectFromRequest(request))
        }
        attemptId = rootRun.attemptId ?? (await rootRunStore.get(tenantId, rootRun.runId))!.attemptId
        throwIfUserStopped(abortController.signal)
        ctx.executionAttemptId = attemptId
        executionOwner = await getExecutionOwners().admitRoot({ tenantId, rootRunId: rootRun.runId, rootAttemptId: attemptId,
          controller: abortController, controllerSubject: controllerSubjectFromRequest(request) })
        throwIfUserStopped(abortController.signal)
        ctx.executionOwner = executionOwner
        if (newStreamEvidence) publicationAuthority = new ParentPublicationAuthority(getDb(), {
          tenantId, parentSessionId: sessionId, rootSessionId: sessionId,
          parentTurnId: rootRun.turnId, rootRunId: rootRun.runId, attemptId,
        }, { enabled: durableChildren, ...(durableChildren ? { childSequenceSource: 'published-store' as const } : {}) })
        if (publicationAuthority) liveChildAuthorities.set(streamBus, publicationAuthority)
        conversationId = rootRun.turnId
        ctx.rootRunId = rootRun.runId
        ctx.turnId = rootRun.turnId
        ctx.userMessageId = rootRun.userMessageId
        ctx.assistantMessageId = rootRun.assistantMessageId
        ctx.conversationId = rootRun.turnId
        // The persisted seed, rather than readable IDs or the mutable request,
        // anchors the production mailbox and the user transcript projection.
        if (rootRun.admissionReceipt || rootRun.serverAdmissionReceipt) {
          const seed = await readAdmissionSeed(getDb(), { tenantId, sessionId }, rootRun.runId)
          ctx.history = admissionProjectingHistory(ctx.history, seed.anchor)
          admittedInputContent = seed.message.content
        }
        if (resumedPendingBatch.length) {
          // Validate the original pending identity above; only execution maps old
          // names to canonical tools. Stored receipts keep their original identity.
          const resumedIds = new Set<string>()
          ctx.resumeToolCalls = resumedPendingBatch.map(resumedPending => {
            if (resumedIds.has(resumedPending.toolCallId)) throw new Error('PENDING_RESUME_DUPLICATE_TOOL_CALL')
            resumedIds.add(resumedPending.toolCallId)
            const sourceChoice = resumedPending.pendingAction?.type === 'source_change'
              ? resolveSourceChangeChoice(resumedPending.pendingAction, resumedPending.output) !== undefined : false
            const npmBuild = resumedPending.output === APPROVE_NPM_BUILD && offersNpmBuildApproval(resumedPending.toolName, resumedPending.pendingAction)
            return {
              toolCall: { id: resumedPending.toolCallId, name: normalizeToolName(resumedPending.toolName), args: resumedPending.args,
                ...('planStepId' in resumedPending && typeof resumedPending.planStepId === 'string' ? { planStepId: resumedPending.planStepId } : {}) },
              messageId: resumedPending.messageId ?? '',
              decision: resumedPending.kind === 'permission' ? (resumedPending.output === 'approved' || sourceChoice || npmBuild ? 'approved' : 'rejected') : 'answered',
              output: resumedPending.output,
              pendingAction: resumedPending.pendingAction,
            }
          })
          ctx.resumeToolCall = ctx.resumeToolCalls[0]
        }
        // Pending answers are only execution receipts. Unstarted siblings retain
        // their durable invocation, including args, identity and batch position.
        ctx.resumeDeferredToolCalls = []
        const storedDeferred: DeferredToolCall[] = resumeRecord?.deferredToolCalls ?? []
        if (resumedPendingBatch.length && storedDeferred.length) {
          const anchors = new Set(resumedPendingBatch.map(pending => pending.parkedAttemptId))
          if (anchors.size !== 1 || !resumedPendingBatch[0]?.parkedAttemptId)
            throw new Error('DEFERRED_TOOL_BATCH_AMBIGUOUS')
          const parkedAttemptId = resumedPendingBatch[0].parkedAttemptId
          const ids = new Set(resumedPendingBatch.map(pending => pending.toolCallId))
          ctx.resumeDeferredToolCalls = storedDeferred.filter(item => item.parkedAttemptId === parkedAttemptId).map(item => {
            if (ids.has(item.toolCall.id)) throw new Error('DEFERRED_TOOL_CALL_DUPLICATE')
            ids.add(item.toolCall.id)
            const name = normalizeToolName(item.toolCall.name)
            if (!ctx.tools.has(name)) throw new Error('DEFERRED_TOOL_UNAVAILABLE')
            return { toolCall: { ...item.toolCall, name }, messageId: item.messageId, batchIndex: item.batchIndex, parkedAttemptId: item.parkedAttemptId }
          })
        }
        ctx.onPending = pending => { pendingCandidates = [structuredClone(pending)]; deferredCandidates = [] }
        ctx.onPendingBatch = (pendingList, deferredToolCalls = []) => {
          pendingCandidates = pendingList.map(item => structuredClone(item))
          deferredCandidates = structuredClone(deferredToolCalls)
        }
        const commitPendingList = async (pendingList: Pending[], deferredToolCalls: DeferredToolCall[] = []) => {
          if (pendingCandidates.length !== pendingList.length || pendingList.some((item, index) => pendingCandidates[index]?.requestId !== item.requestId)) {
            throw new Error('PENDING_CANDIDATE_MISMATCH')
          }
          if (deferredCandidates.length !== deferredToolCalls.length
            || deferredToolCalls.some((item, index) => deferredCandidates[index]?.toolCall.id !== item.toolCall.id))
            throw new Error('DEFERRED_TOOL_CANDIDATE_MISMATCH')
          const ids = new Set(pendingList.map(item => item.toolCallId))
          for (const item of deferredToolCalls) {
            if (ids.has(item.toolCall.id)) throw new Error('DEFERRED_TOOL_CALL_DUPLICATE')
            ids.add(item.toolCall.id)
            if (!ctx.tools.has(normalizeToolName(item.toolCall.name))) throw new Error('DEFERRED_TOOL_UNAVAILABLE')
          }
          const parked = await finishRoot({ status: 'waiting' }, pendingCandidates, deferredToolCalls)
          await publishRun(parked)
          if (parked.status !== 'waiting') throw new Error('PENDING_EXECUTION_CANCELLED')
          for (const pending of pendingList) {
            const wait = pending.pendingAction?.type === 'source_change' &&
              pending.pendingAction.wait && typeof pending.pendingAction.wait === 'object'
            if (wait) scheduleSourceChangeContinuation({ app: fastify, tenantId, sessionId, runId: parked.runId,
              requestId: pending.requestId, auth: continuationAuth })
          }
        }
        ctx.commitPending = pending => commitPendingList([pending])
        ctx.commitPendingBatch = (pendingList, deferredToolCalls = []) => commitPendingList(pendingList, deferredToolCalls)
        ctx.runObserver = {
          onCompaction: async compaction => {
            const key = makeAbortKey(tenantId, sessionId)
            if (compaction.phase === 'running') {
              if (abortController.signal.aborted || activeStreams.get(key) !== streamBus) return
              const history = await snapshotHistory.getFullHistory({ tenantId, sessionId })
              const totals = snapshotHistory.getUsageTotals
                ? await snapshotHistory.getUsageTotals({ tenantId, sessionId }, rootRun.turnId)
                : { sessionUsage: await snapshotHistory.getSessionUsage({ tenantId, sessionId }),
                  turnUsage: await snapshotHistory.getSessionUsage({ tenantId, sessionId }, rootRun.turnId) }
              if (abortController.signal.aborted || activeStreams.get(key) !== streamBus) return
              compactionSnapshots.set(key, { runId: rootRun.runId, history, totals })
            }
            await publishRun(await rootRunStore.update(tenantId, rootRun.runId, { compaction }, attemptId))
            if (compaction.phase !== 'running' && compactionSnapshots.get(key)?.runId === rootRun.runId) compactionSnapshots.delete(key)
          },
          onOutcome: async outcome => {
            const waiting = outcome.status === 'blocked' && rootRun.pending.some(item => item.status === 'pending')
            const nextStatus = waiting ? 'waiting' : outcome.stopReason === 'incomplete' ? 'interrupted' : outcome.status === 'blocked' ? 'failed' : outcome.status
            let heartbeatSilent: boolean | undefined
            if (nextStatus === 'succeeded' && validatedAutomationRun?.snapshot.configuration.notificationPolicy === 'on_alert') {
              let assistantText: string | undefined = typeof outcome.partialOutput === 'string' && outcome.partialOutput.trim()
                ? outcome.partialOutput
                : undefined
              try {
                const persisted = await ctx.history.getFullHistory(ctx)
                const finalMsg = persisted.find(m => m.id === rootRun.assistantMessageId)
                  ?? [...persisted].reverse().find(m => m.role === 'assistant' && (m as { conversationId?: string }).conversationId === rootRun.turnId)
                if (finalMsg) {
                  const extracted = extractPlainText(finalMsg.content)
                  if (extracted.trim()) assistantText = extracted
                }
              } catch { /* fallback to partialOutput when history is unavailable */ }
              heartbeatSilent = isHeartbeatOkOutput(assistantText)
            }
            try {
              const receipt = await finishRoot({ status: nextStatus,
                error: outcome.error, stopReason: outcome.stopReason,
                ...(heartbeatSilent ? { heartbeatSilent: true } : {}) })
              await publishRun(receipt)
              if (receipt.status === 'cancelled') return { status: 'cancelled' as const, stopReason: 'cancelled', partialOutput: outcome.partialOutput }
              if (outcome.status === 'succeeded' && receipt.status !== 'succeeded') throw new Error('ROOT_OUTCOME_NOT_CONFIRMED')
            } catch (persistenceError) {
              reqLogger.error({ persistenceError, status: outcome.status, runId: rootRun.runId }, 'Chat outcome could not be persisted')
              throw persistenceError
            }
          },
        }
        if (toolResponse || continuation) {
          if (durableChildren) {
            if (continuation && resumeRecord?.startedAt === undefined && !predecessorBootstrap) {
              // A crash between durable admission and first execution has no
              // predecessor stream. Its immutable seed is sufficient only if
              // this turn has never published or admitted a child.
              const priorChildren = await snapshotSubagents.listRunViewsForParent(tenantId, sessionId)
              if (priorChildren.some(child => child.parentConversationId === rootRun.turnId)) requireChildRecovery('bootstrap_unavailable')
              streamBus.seedProjection(persistedTurnProjection(await ctx.history.getFullHistory(ctx), resumeRecord ?? rootRun))
            } else {
              if (!predecessorBootstrap || !publicationAuthority) requireChildRecovery('bootstrap_unavailable')
              const authority=publicationAuthority,predecessor=predecessorBootstrap
              await publishObserved(()=>authority.resumeBootstrap(streamBus,predecessor))
            }
          } else {
          const prior = activeStreams.get(makeAbortKey(tenantId, sessionId))
          const priorSnapshot = prior?.snapshot()
          const priorRun = priorSnapshot?.projection.find(payload => payload.run)?.run as RootRun | undefined
          if (priorRun?.runId === rootRun.runId) streamBus.seedProjection(priorSnapshot!.projection, priorSnapshot!.subagentWatermarks, priorSnapshot!.projectionTruncated)
          else {
            const precedingChildren = await snapshotSubagents.listRunViewsForParent(tenantId, sessionId)
            streamBus.seedProjection(persistedTurnProjection(await ctx.history.getFullHistory(ctx), resumeRecord ?? rootRun),
              precedingChildren.filter(child => child.parentConversationId === rootRun.turnId)
                .map(child => ({ runId: child.runId, seq: child.lastSeq })))
          }
          }
        } else {
          await publishObserved(() => streamBus.publish('\x00__user_message__' + JSON.stringify({ id: rootRun.userMessageId, role: 'user', content: message,
            conversationId: rootRun.turnId, createdAt: rootRun.createdAt,
            metadata: { ...requestedMetadata, rootRunId: rootRun.runId, turnId: rootRun.turnId,
              attachments: attachments?.map(attachmentHistoryMetadata),
              ...(imageEditBase ? { imageEditBase } : {}) } })))
        }
        const started = await withHistoryLock(tenantId, async () => {
          const current = await rootRunStore.get(tenantId, rootRun.runId)
          throwIfUserStopped(abortController.signal)
          const cancelledBeforeStart = (cancellationEpochs.get(admissionKey) ?? 0) !== admissionEpoch
          if (!current || current.status !== 'running' || current.attemptId !== attemptId || isSessionHistoryMutating(tenantId, sessionId) || cancelledBeforeStart) {
            abortController.abort(new Error('Run stopped before execution'))
            if (current) await publishRun(rootRunStore.public(current))
            await publishObserved(() => streamBus.endOrdered())
            return false
          }
          if (toolResponse || continuation) {
            precedingTurnUsage = await ctx.history.getSessionUsage(ctx, rootRun.turnId)
            const precedingSnapshot = streamBus.snapshot()
            const projection = precedingSnapshot.projection
            const priorUsage = projection.find(frame => frame.usage)?.usage as Record<string, unknown> | undefined
            // Earlier calls may have been compacted out of the persisted UI
            // projection. Seed their billing once, keeping occupancy paired
            // with the last actual input snapshot when one remains available.
            if (!durableChildren) streamBus.seedProjection([...projection.filter(frame => !frame.usage), { usage: {
              ...priorUsage, ...precedingTurnUsage, sessionId, runId: rootRun.runId,
              turnId: rootRun.turnId, attemptId, usageScope: 'turn',
            } }], precedingSnapshot.subagentWatermarks, precedingSnapshot.projectionTruncated)
          }
          activeStreams.set(makeAbortKey(tenantId, sessionId), streamBus)
          registerActiveChat(tenantId, sessionId, abortController)
          let startedRun: RootRun | null
          try {
            // Persist only after the execution owner and live stream exist.
            // A replay or pending continuation keeps the original start time.
            startedRun = current.startedAt === undefined
              ? await rootRunStore.update(tenantId, rootRun.runId, { startedAt: Date.now() }, attemptId)
              : rootRunStore.public(current)
            if (!startedRun) throw new Error('ROOT_START_ATTEMPT_CHANGED')
          } catch (error) {
            // No producer will run after a failed start receipt. Do not leave
            // an unstarted stream looking live to status/recovery readers.
            unregisterActiveChat(tenantId, sessionId, abortController)
            if (activeStreams.get(makeAbortKey(tenantId, sessionId)) === streamBus) activeStreams.delete(makeAbortKey(tenantId, sessionId))
            throw error
          }
          await publishRun(startedRun)
          return true
        })
        if (!started && rootRun.status === 'running') await publishRun(await finishRoot({ status: 'cancelled', stopReason: 'Cancelled before execution started' }))
        if (!started && executionOwner) serviceForOwner(executionOwner).registerCompletion(executionOwner, Promise.resolve())
        return started ? 'started' as const : 'stopped' as const
      } finally {
        waitingControllers.delete(abortController)
        if (!waitingControllers.size && preparingChatAborters.get(admissionKey) === waitingControllers) preparingChatAborters.delete(admissionKey)
        // Real ownership is handed off only after producer completion registration.
      }
      })()
    } catch (error) {
      // Admission can fail before the SSE producer is attached (for example
      // after a restart or a database error). Do not leave request listeners or
      // a disconnect timer retaining the request and stream bus indefinitely.
      cleanupRequestListeners()
      const userStop = error instanceof UserChatStop && error === abortController.signal.reason
      if (!rootRun) {
        if (userStop) return reply.code(499).send(fail(49900, 'Chat preparation cancelled'))
        throw error
      }
      const expectedAttempt = attemptId || rootRun.attemptId
      if (userStop && !expectedAttempt) throw new Error('ROOT_CANCEL_RECEIPT_UNKNOWN')
      const status = abortController.signal.aborted ? 'cancelled' : 'failed'
      let settled: RootRun | null
      if (executionOwner) {
        serviceForOwner(executionOwner).registerCompletion(executionOwner, Promise.resolve())
        settled = await finishRoot(userStop ? { status: 'cancelled', stopReason: error.message } : { status, stopReason: 'Root admission failed',
          error: { code: 'ROOT_ADMISSION_FAILED', message: error instanceof Error ? error.message : String(error), retryable: false } })
      } else settled = await rootRunStore.update(tenantId, rootRun.runId,
        { status, stopReason: userStop ? error.message : 'Unstarted root admission failed' }, expectedAttempt)
      if (userStop && (!settled || settled.status !== 'cancelled' || settled.runId !== rootRun.runId || settled.sessionId !== sessionId || settled.attemptId !== expectedAttempt))
        throw new Error('ROOT_CANCEL_RECEIPT_UNKNOWN')
      await publishRun(settled)
      if (!userStop) throw error
      // No producer will run its finally block; release this exact settled capability here.
      if (executionOwner) serviceForOwner(executionOwner).releaseRoot(executionOwner)
      // Return only this durable receipt, never a previous bus or its answer.
      admission = 'receipt'
    }
    preparingWorkspace.assertCurrent()
    releaseWorkspaceRebind()
    const inlineJsonAdmissionPayload = async () => {
      if (continuation || !keyedAdmission) {
        return { protocolVersion: 1 as const, status: 'accepted' as const, run: rootRun, receipt: continuation ? rootRun.continuationReceipt : rootRun.admissionReceipt }
      }
      const scope = { tenantId, sessionId: keyedAdmission.sessionId }
      return withHistoryLock(tenantId, async () => {
        const accepted = await rootRunStore.findUserAdmission(tenantId, scope.sessionId, keyedAdmission)
        if (accepted) return buildUserAdmissionReceiptPayload(rootRunStore, snapshotHistory, scope, { ...accepted, run: rootRunStore.public(accepted.run) })
        return buildUserAdmissionReceiptPayload(rootRunStore, snapshotHistory, scope, {
          run: rootRun,
          receipt: rootRun.admissionReceipt,
          attemptId: attemptId || rootRun.attemptId || ''
        })
      })
    }
    if (admission === 'receipt') {
      if (wantsJsonAdmission) {
        cleanupRequestListeners({ clearDisconnectTimeout: true })
        return reply.send({ ok: true, data: await inlineJsonAdmissionPayload() })
      }
      async function* receipt() { yield '\x00__run__' + JSON.stringify(rootRun) }
      try { await sseStream(receipt(), reply) } finally { cleanupRequestListeners() }
      return
    }
    if (admission === 'stopped') {
      if (wantsJsonAdmission) {
        cleanupRequestListeners({ clearDisconnectTimeout: true })
        return reply.send({ ok: true, data: await inlineJsonAdmissionPayload() })
      }
      try { await sseStream(subagentProtocolStream(busToIterable(streamBus), { protocol: subagentProtocol, tenantId, store: snapshotSubagents }), reply) } finally { cleanupRequestListeners() }
      return
    }
    let assistantResponse = ''
    let reasoningContent = ''
    let finalUsage: any = null

    async function* runAgent(): AsyncIterable<string> {
      const memoryReservation = enableMemory ? reserveMemoryExtraction({ tenantId, sessionId, memoryScopes: effectiveMemoryScopes }) : undefined
      let memoryExtractionScheduled = false
      try {
        // 提取消息中的纯文本部分（message 可能是数组格式）
        const messageText = extractPlainText(message)
        if (directMedia) {
          await publishRun(await rootRunStore.update(tenantId, rootRun.runId, { actualModelId: selectedRecord!.modelId }, attemptId))
          yield* runDirectMediaTurn(ctx, messageText.trim(), directMedia,
            admittedInputContent ?? (keyedAdmission ? keyedAdmission.userContent : message) ?? messageText,
            requestedMetadata, preparingWorkspace.snapshot)
          return
        }
        if (imageModel) {
          // A generation is one durable user turn with no ReAct loop or secondary model/utility call.
          await publishRun(await rootRunStore.update(tenantId, rootRun.runId, { actualModelId: imageModel.modelId }, attemptId))
          const connection = { model: imageModel.modelId, ...(imageModel.displayName?.trim() ? { displayName: imageModel.displayName.trim() } : {}), imageHostModel: imageModel.imageHostModel, baseUrl: imageModel.baseUrl, apiFormat: imageModel.apiFormat,
            mediaConfig: (() => { const { connectionId: _, ...overrides } = mediaTurnOverrides?.image ?? {}; return { ...(imageModel.mediaConfig ?? {}), ...overrides } })(),
            apiKey: gatewayModel ? gatewayCredential?.apiKey : imageModel.apiKey, extraHeaders: gatewayModel ? gatewayCredential?.extraHeaders : modelInfo?.extraHeaders }
          yield* runImageTurn(ctx, messageText.trim(), connection, admittedInputContent ?? (keyedAdmission ? keyedAdmission.userContent : message) ?? messageText,
            { ...requestedMetadata, ...(attachments?.length ? { attachments: attachments.map(attachmentHistoryMetadata) } : {}), ...(imageEditBase ? { imageEditBase } : {}) }, preparingWorkspace.snapshot, attachments, request.body.imageBatch, imageEditBase)
          return
        }

        // 视觉能力来自统一注册表（已在前面解析过）
        const isVisionModel = modelCaps.vision === true

        let initialVisionImages: Array<{ path: string; expectedHash: string }> | undefined
        let prompt: string | any[] | null = toolResponse || continuation ? null : messageText || null

        if (!toolResponse && !continuation) {
          const { autoProcessAttachments } = await import('./attachment-auto-processor.js')
          const result = await autoProcessAttachments(ctx, message, messageText, attachments, {
            messageText,
            isVisionModel,
            deferVisionImageInlining,
            autoVisionInput: isVisionModel,
            hasImageGeneration: hasGenerateImage,
            imageEditing,
          })
          prompt = result.prompt
          initialVisionImages = result.initialVisionImages
          // 记录「图片是否真的进了多模态上下文」，便于线上排查视觉相关死循环
          if (attachments && attachments.length > 0) {
            reqLogger.info(
              { visionInlined: result.visionInlined, isVisionModel, processedFiles: result.processedFiles },
              '附件处理完成'
            )
          }
        }

        ctx.resolvedModel = switchedModel ?? await resolveChatModel()
        const llm = switchedAdapter ?? createAdapterFromResolved(ctx.resolvedModel)
        let teamContext = ''
        try { teamContext = await buildSubagentTeamContext(ctx) }
        catch (error) { reqLogger.warn({ err: error }, 'Existing child directory could not be included; explicit discovery remains available') }
        const collaboration = createCollaboratorDispatch(selectedCollaborators, prompt, ctx)
        const collaboratorToolTokens = collaboration.pendingDispatch ? estimateTokens(`${collaboration.pendingDispatch.name}: ${collaboration.pendingDispatch.description} ${JSON.stringify(collaboration.pendingDispatch.parameters)}`) : 0
        if (collaboration.pendingDispatch) {
          ctx.tools.register(collaboration.pendingDispatch)
          if (!ctx.tools.has(collaboration.pendingDispatch.name)) throw new Error('Selected collaborator planning tool could not be installed')
        }
        const collaboratorPrompt = selectedCollaborators.length
          ? collaboration.planningPrompt
          : !request.body.toolResponse && request.body.collaborators?.length ? '\n\n本轮协作者选择未附带实际任务，因此未启动或续跑子代理。正常回应当前消息；需要明确任务时简短询问，不把纯标点、引用或附件内容推断为继续指令。' : ''
        const collaborationContext = [teamContext.trim(), collaboratorPrompt.trim()].filter(Boolean).join('\n\n')
        const strategySystemPrompt = fullSystemPrompt
        const measuredSystemPrompt = pureSystemPrompt
        const systemPromptTokens = Math.max(0, estimateTokens(measuredSystemPrompt) - skillTokens)
        const strategy = new ReActStrategy(llm, {
          compactionScheduler,
          delegatedTools: collaboration.delegatedTools,
          takeDelegatedTools: collaboration.takeDelegatedTools,
          hasPendingDelegations: collaboration.hasPendingDelegations,
          systemPrompt: strategySystemPrompt || undefined,
          requestContext: [memoryRequestContext, knowledgeReadBlock, collaborationContext].filter(Boolean).join('\n\n') || undefined,
          temperature: effectiveTemperature ?? ctx.resolvedModel.capabilities.defaultTemperature,
          modelMaxOutputTokens: ctx.resolvedModel.capabilities.maxOutputTokens,
          includeStreamUsage: ctx.resolvedModel.capabilities.streamUsage,
          extraParams: ctx.resolvedModel.capabilities.extraParams,
          conversationId,
          promptBreakdown: { systemPromptTokens, systemToolsTokens: systemToolsTokens + collaboratorToolTokens, skillTokens, ragTokens, builtinToolsTokens: builtinToolsTokens + collaboratorToolTokens, mcpToolsTokens },
          thinkingEnabled,
          thinkingConfig: finalThinkingConfig,
          responseThinkingField: finalResponseThinkingField,
          reasoningEffort: ctx.resolvedModel.reasoningEffort,
          initialVisionImages,
          displayContent: admittedInputContent ?? (keyedAdmission ? keyedAdmission.userContent : message || null),
          metadata: { ...requestedMetadata,
            attachments: attachments?.map(attachmentHistoryMetadata),
            ...(imageEditBase ? { imageEditBase } : {}) },
        })
        const pipeline = createPipeline([])

        const generator = pipeline.pipe(strategy.run(prompt, ctx))
        for await (let chunk of generator) {
          if (chunk.startsWith('\x00__assistant_msg_id__')) {
            const assistantMessageId = chunk.slice('\x00__assistant_msg_id__'.length)
            if (assistantMessageId !== rootRun.assistantMessageId) await publishRun(await rootRunStore.update(tenantId, rootRun.runId, { assistantMessageId }, attemptId))
          }
          if (chunk.includes('\x00__thinking__')) {
            reasoningContent += chunk.split('\x00__thinking__')[1]
          } else if (chunk.includes('\x00__usage__')) {
            try {
              const usageStr = chunk.split('\x00__usage__')[1]
              const usage: Record<string, unknown> = { ...continuedTurnUsage(precedingTurnUsage, JSON.parse(usageStr)),
                sessionId, runId: rootRun.runId, turnId: rootRun.turnId, attemptId, usageScope: 'turn',
                memoryUsage: memoryUsage.snapshot() }
              if (typeof usage.currentPromptTokens === 'number' || typeof usage.promptTokens === 'number') {
                usage.contextModelId = typeof usage.modelId === 'string' && usage.modelId
                  ? usage.modelId : rootRun.actualModelId ?? rootRun.modelId
              }
              // The stream remains cumulative for one durable turn, even
              // though the resumed ReAct strategy starts its counters at zero.
              chunk = '\x00__usage__' + JSON.stringify(usage)
              finalUsage = { ...finalUsage, ...usage }
              if (typeof usage.modelId === 'string' && usage.modelId && usage.modelId !== rootRun.actualModelId) {
                await publishRun(await rootRunStore.update(tenantId, rootRun.runId, { actualModelId: usage.modelId }, attemptId))
              }
            } catch (e) {
              reqLogger.error({ err: e, chunk }, 'Failed to parse usage chunk')
            }
          } else if (chunk.includes('\x00')) {
            // 所有包含 \x00 的帧（控制帧）均视为元数据，不计入消息正文
          } else {
            // 只有纯净的文本块才累加到正文
            assistantResponse += chunk
          }
          yield chunk
        }

        // Fetch history and tool calls from history to include in the log
        const fullHistory = await (ctx.history as any).getByConversationId(conversationId, tenantId)
        const sessionHistory = await ctx.history.getHistory(ctx)
        
        // Exclude the current conversation's messages from the "historical" list to avoid duplication
        const historicalMessages = sessionHistory.filter(m => {
          const isCurrentInHistory = fullHistory.some((curr: any) => curr.id === m.id)
          return !isCurrentInHistory
        }).map(m => ({
          role: m.role,
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
          tokens: m.tokens
        }))

        const toolCalls: QALogEntry['toolCalls'] = []
        
        // Match assistant tool calls with their tool results
        for (const msg of fullHistory) {
          if (msg.role === 'assistant' && msg.toolCall) {
            const resultMsg = fullHistory.find((m: any) => m.role === 'tool' && m.toolCallId === msg.toolCall?.id)
            toolCalls.push({
              name: msg.toolCall.name,
              arguments: msg.toolCall.args,
              output: typeof resultMsg?.content === 'string' ? resultMsg.content : JSON.stringify(resultMsg?.content ?? ''),
              success: !(typeof resultMsg?.content === 'string' ? resultMsg.content : JSON.stringify(resultMsg?.content ?? '')).includes('[Error:')
            })
          }
        }

        // Log the completed Q&A
        QALogger.getInstance().log({
          sessionId,
          conversationId,
          requestId,
          tenantId,
          userMessage: message,
          assistantResponse,
          reasoningContent: reasoningContent || undefined,
          systemPromptContent: measuredSystemPrompt || undefined,
          ragContent: ragPrompt || undefined,
          skillPromptContent: skillsPrompt || undefined,
          builtinToolsContent: builtinToolDefsText || undefined,
          mcpToolsContent: mcpToolDefsText || undefined,
          history: historicalMessages,
          toolCalls,
          usage: finalUsage,
          createdAt: Date.now()
        })

        memoryExtractionScheduled = enableMemory
        setImmediate(() => {
          // Reuse the request's capability decision; an explicit conversation
          // memory policy also applies to code-profile runs.
          if (enableMemory) {
            extractAndStoreMemories({
              extractionTracker: memoryReservation,
              sourceTurnId: conversationId,
              messages: fullHistory.map((m: any) => ({
                role: m.role as string,
                content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
                toolCall: m.toolCall, toolCallId: m.toolCallId, metadata: m.metadata,
              })),
              sessionId,
              tenantId,
              memoryScopes: effectiveMemoryScopes,
              llm: {
                model: memoryLlmModel,
                contextWindow: effectiveContextWindow(modelCaps.contextWindow, undefined, { modelWindowConfigured }),
                apiKey: modelApiKey,
                baseUrl: modelBaseUrl,
                provider: modelProvider,
                apiFormat: modelApiFormat,
                signal: ctx.signal,
                onRequestAttempt: memoryUsage.observe,
              },
              minImportance: 0.3,
            }).then(async (res) => {
              if (res.stored > 0) {
                reqLogger.info({ extracted: res.extracted, stored: res.stored }, 'Memories auto-extracted')
              }
              if (res.errors.length > 0) {
                reqLogger.warn({ errors: res.errors }, 'Memory extraction had errors')
              }
              await maintainMemoryEmbeddings(tenantId, { sessionId, scopes: effectiveMemoryScopes }, ctx.signal)
            }).catch((err) => {
              reqLogger.warn({ err: (err as Error)?.message }, 'Memory extraction failed silently')
            }).finally(() => memoryReservation?.close())
          }

        })
        // Keep the producer open through post-turn maintenance so viewers receive
        // durable start/result states instead of a detached job's log messages.
        const autoCompactRatio = parseFloat(process.env.AUTO_COMPACT_THRESHOLD_RATIO ?? '0.92')
        const contextWindow = effectiveContextWindow(modelCaps?.contextWindow
          ?? parseInt(process.env.AUTO_COMPACT_TOKEN_LIMIT ?? '500000', 10),
          ctx.tokenBudget,
          { modelWindowConfigured })
        const currentPromptTokens = (finalUsage as any)?.currentPromptTokens ?? 0
        if (!abortController.signal.aborted && currentPromptTokens > Math.floor(contextWindow * autoCompactRatio)) {
          reqLogger.info({ currentPromptTokens, contextWindow }, 'Context usage exceeded, triggering auto-compaction')
          try {
            const { autoCompactSession } = await import('./conversation.js')
            await autoCompactSession(tenantId, sessionId, reqLogger, ctx.resolvedModel, {
              onCommit: () => compactionScheduler.invalidate(tenantId, sessionId),
              runId: ctx.runId ?? ctx.rootRunId,
              onCompaction: ctx.runObserver?.onCompaction, signal: abortController.signal,
            })
          } catch (err) {
            if (isCompressionPreemptedError(err)) reqLogger.info({ err, runId: rootRun.runId }, 'Post-turn auto-compaction preempted by incoming turn')
            else reqLogger.error({ err }, 'Auto-compaction failed; original history was preserved')
          }
        }
      } catch (err: any) {
        const cancelled = abortController.signal.aborted
        const imageError = !cancelled && imageModel ? err instanceof ImageGenerationError ? err : new ImageGenerationError(
          /workspace binding|binding changed|workspace.*mismatch/i.test(err instanceof Error ? err.message : '')
            ? '生成期间工作区已切换，本次图片没有交付。请在目标工作区重新生成。'
            : '未能将图片保存为会话成果，请检查工作区目录和写入权限。') : undefined
        if (cancelled) reqLogger.info({ agentId, runId: rootRun.runId }, 'Agent execution cancelled')
        else if (imageError) reqLogger.error({ code: imageError.code, message: imageError.message, runId: rootRun.runId }, 'Image generation failed')
        else reqLogger.error({ err, agentId }, 'Agent execution error')
        try {
          await publishRun(await finishRoot(cancelled
            ? { status: 'cancelled', stopReason: abortController.signal.reason instanceof Error ? abortController.signal.reason.message : 'Execution cancelled' }
            : { status: 'failed', error: { code: imageError?.code ?? (directMedia ? 'DIRECT_MEDIA_FAILED' : 'CHAT_FAILED'), message: imageError?.message ?? (err.message || String(err)), retryable: false } }))
        } catch (persistenceError) {
          if (imageModel) {
            reqLogger.error({ runId: rootRun.runId }, 'Image generation outcome could not be persisted')
            throw new ImageGenerationError('未能保存本次出图的结果状态，请检查工作区后重试。')
          }
          reqLogger.error({ err, persistenceError, runId: rootRun.runId }, 'Agent failure could not be persisted')
          throw new AggregateError([err, persistenceError], 'Agent failure could not be persisted')
        }
        // The durable settlement above, not the requested abort alone, confirms
        // cancellation. Expected stops must not become assistant error text.
        if (cancelled) return
        // DeepSeek 特有错误：附加 errorType 以便前端分级处理
        if (directMedia) { yield err instanceof Error ? err.message : '媒体生成失败，未自动重试。'; return }
        if (imageError) { yield imageError.message; return }
        const dsErrorType: string | null =
          err?.constructor?.name?.startsWith('DeepSeek') ? err.constructor.name : null
        const errPayload = dsErrorType
          ? JSON.stringify({ errorType: dsErrorType, message: err.message, rechargeUrl: err.rechargeUrl })
          : null
        yield `\n\n[System Error: ${err.message || String(err)}]${errPayload ? `\n__DS_ERR__${errPayload}` : ''}`
      } finally {
        if (!memoryExtractionScheduled) memoryReservation?.close()
      }
    }

    reqLogger.info({ message: typeof message === 'string' ? message.slice(0, 100) : 'Multimodal message', agentId }, 'Chat request received')

    // 后台运行 Agent
    const producer = (async () => {
      let producerFailed = false
      try {
        for await (const chunk of runAgent()) {
          await publishObserved(() => streamBus.publish(chunk))
        }
        if (rootRun.status === 'running') await publishRun(await finishRoot({ status: abortController.signal.aborted ? 'cancelled' : 'interrupted', stopReason: 'Execution ended without an outcome' }))
        await publishObserved(() => streamBus.endOrdered())
      } catch (err) {
        producerFailed = true
        let failure = err
        try {
          await publishRun(await finishRoot({ status: abortController.signal.aborted ? 'cancelled' : 'failed',
            error: { code: 'CHAT_FAILED', message: err instanceof Error ? err.message : String(err), retryable: false } }))
        } catch (persistenceError) {
          // Producer cleanup cannot depend on a successful disk write. Preserve
          // both failures and close the live stream even when recovery also fails.
          reqLogger.error({ err, persistenceError, runId: rootRun.runId }, 'Chat terminal state could not be persisted')
          failure = new AggregateError([err, persistenceError], 'Chat terminal state could not be persisted')
        } finally {
          await publishObserved(() => streamBus.errorOrdered(failure))
        }
      } finally {
        // Only a healthy producer parked on durable user input owns a future
        // continuation; a failed producer may still have a stale running row.
        if (ctx.browserAuthority && (producerFailed || rootRun.status !== 'waiting')) {
          browserBridge.hostDemands.releaseRoot(ctx.browserAuthority, sessionId, rootRun.runId)
        }
        // A producer error does not by itself mean ownership cleanup failed.
        // The catch path first attempts to persist the exact terminal receipt;
        // when that succeeds, the owner is closed and must be released just
        // like the normal path.  Keeping this conditional on !producerFailed
        // retained closed owners, child tickets and collaboration capabilities
        // for every recoverable provider/stream failure.
        if (executionOwner) {
          try { serviceForOwner(executionOwner).releaseRoot(executionOwner) }
          catch (error) { reqLogger.error({ error, runId: rootRun.runId }, 'Execution owner cleanup remains unknown') }
        }
        if (compactionSnapshots.get(makeAbortKey(tenantId, sessionId))?.runId === rootRun.runId) {
          compactionSnapshots.delete(makeAbortKey(tenantId, sessionId))
        }
        if (streamBus.disconnectTimeout) {
          clearTimeout(streamBus.disconnectTimeout)
          streamBus.disconnectTimeout = null
        }
        unregisterActiveChat(tenantId, sessionId, abortController)
        setTimeout(() => {
          const key = makeAbortKey(tenantId, sessionId)
          if (activeStreams.get(key) === streamBus) activeStreams.delete(key)
        }, 60000) // 运行结束后保留 1 分钟
      }
    })()
    if (executionOwner) serviceForOwner(executionOwner).registerCompletion(executionOwner, producer)
    finishPreparation()

    if (wantsJsonAdmission) {
      cleanupRequestListeners({ clearDisconnectTimeout: true })
      return reply.send({ ok: true, data: await inlineJsonAdmissionPayload() })
    }

    try {
      await sseStream(subagentProtocolStream(busToIterable(streamBus), { protocol: subagentProtocol, tenantId, store: snapshotSubagents }), reply)
    } finally {
      // The stream bus owns the durable producer; these request-local listeners
      // must still be detached after every viewer disconnects or completes.
      cleanupRequestListeners({ clearDisconnectTimeout: !aborted })
    }
    } finally {
      releaseWorkspaceRebind()
      earlyPreparers.delete(abortController)
      if (!earlyPreparers.size && preparingChatAborters.get(admissionKey) === earlyPreparers) preparingChatAborters.delete(admissionKey)
      finishPreparation()
    }
  })

  fastify.get<{ Querystring: { sessionId: string; childRecoveryProtocol?: string; initialDisplay?: string; displayMode?: string; liveDisplay?: string } }>('/chat/snapshot', async (request, reply) => {
    const subagentProtocol = getRequestSubagentProtocol(request)
    const { sessionId } = request.query
    if (!sessionId) return reply.code(400).send(fail(40001, 'sessionId is required'))
    const tenantId = getTenantId(request)
    const loadForkOrigin = async (): Promise<(SessionForkOrigin & { sourceExists: boolean }) | undefined> => {
      const origin = await forkLineageStore.getOrigin(tenantId, sessionId)
      if (!origin) return undefined
      const [sourceHistory, sourceRuns] = await Promise.all([
        snapshotHistory.getFullHistory({ tenantId, sessionId: origin.sourceSessionId }).catch(() => []),
        rootRunStore.list(tenantId, origin.sourceSessionId).catch(() => []),
      ])
      return { ...origin, sourceExists: sourceHistory.length > 0 || sourceRuns.length > 0 }
    }
    // Resolve parent fork existence outside the child's session history lock so
    // reading sourceSessionId never attempts a cross-session lock switch.
    let forkOriginPromise: Promise<(SessionForkOrigin & { sourceExists: boolean }) | undefined> | undefined
    const readForkOrigin = () => (forkOriginPromise ??= loadForkOrigin())
    const key = makeAbortKey(tenantId, sessionId)
    const earlyBus = activeStreams.get(key)
    if (earlyBus?.disconnectTimeout) { clearTimeout(earlyBus.disconnectTimeout); earlyBus.disconnectTimeout = null }
    if (request.query.childRecoveryProtocol !== undefined) {
      try {
        if (typeof sessionId !== 'string') requireChildRecovery('invalid_selector')
        if (request.query.childRecoveryProtocol !== '1') requireChildRecovery('invalid_selector')
        if (!modernChildren) requireChildRecovery('protocol_unavailable')
        const capture = async (
          cached?: { runId: string; history: Message[]; totals: { sessionUsage: Record<string, number>; turnUsage: Record<string, number> } },
          forkOrigin?: SessionForkOrigin & { sourceExists: boolean },
        ) => {
          if (isSessionHistoryMutating(tenantId, sessionId)) requireChildRecovery('history_mutating')
          const bus = activeStreams.get(key), authority = bus && liveChildAuthorities.get(bus)
          if (durableChildren) {
            const [storedHistory,runs,todos,changes,jobs] = await Promise.all([
              cached ? Promise.resolve(cached.history) : snapshotHistory.getFullHistory({tenantId,sessionId}),
              rootRunStore.list(tenantId,sessionId),new TodoStore().list(tenantId,sessionId),new ChangeStore().list(tenantId,sessionId),commandJobs.list({tenantId,sessionId}),
            ])
            const latest = runs.at(-1), owned = latest && await rootRunStore.get(tenantId,latest.runId)
            if (!owned) requireChildRecovery('bootstrap_unavailable')
            // An active legacy bus cannot supply a durable owner. A restarted
            // reader selects only the indexed current root/attempt checkpoint.
            if (bus && !authority) requireChildRecovery('live_owner_unavailable')
            const store = new PublishedTurnBootstraps(getDb())
            const checkpoint = bus && authority ? await authority.captureBootstrap(bus)
              : await store.latestForRun({tenantId,parentSessionId:sessionId,rootSessionId:sessionId,parentTurnId:owned.turnId,
                rootRunId:owned.runId,attemptId:owned.attemptId})
            const fence = checkpoint.fence, run = checkpoint.snapshot.projection.find(frame=>frame.run)?.run as RootRun | undefined
            const stillOwned = await rootRunStore.get(tenantId,owned.runId)
            if (!run || run.runId!==owned.runId || run.turnId!==owned.turnId || fence.attemptId!==owned.attemptId ||
              stillOwned?.attemptId!==owned.attemptId || bus && activeStreams.get(key)!==bus || isSessionHistoryMutating(tenantId,sessionId) ||
              cached && (cached.runId!==run.runId || compactionSnapshots.get(key)!==cached || run.compaction?.phase!=='running')) requireChildRecovery('scope_changed')
            // The durable current-turn body is exact; history has a separate
            // authority. Until an anchored compaction archive exists, a restart
            // cannot present a newer summary as the original pre-compaction view.
            if (!bus && storedHistory.some(item=>item.role==='system' && item.metadata?.isCompactSummary===true)) requireChildRecovery('history_anchor_unavailable')
            const recovery = await store.recovery(fence,checkpoint.checkpointId)
            const closure = await store.lifecycle(fence,checkpoint.checkpointId)
            const totals = cached?.totals ?? (snapshotHistory.getUsageTotals
              ? await snapshotHistory.getUsageTotals({tenantId,sessionId},run.turnId)
              : {sessionUsage:await snapshotHistory.getSessionUsage({tenantId,sessionId}),turnUsage:await snapshotHistory.getSessionUsage({tenantId,sessionId},run.turnId)})
            const publishedUsage = checkpoint.snapshot.projection.find(frame=>frame.usage)?.usage as Record<string,unknown>|undefined
            return checkedChildEnvelope(success({...checkpoint.snapshot,finished:closure.closed,...(closure.error?{error:closure.error}:{}),
              source:'persisted-published',sessionId,run,executionRun:rootRunStore.public(stillOwned!),
              runs:[...runs.filter(item=>item.runId!==run.runId),run].sort((a,b)=>a.seq-b.seq),history:await publicSessionHistoryMessages(tenantId, storedHistory, sessionId),
              historySource:cached?'pre-compaction-cache':'current-history',historyCompacted:storedHistory.some(item=>item.role==='system' && item.metadata?.isCompactSummary===true),
              ...(forkOrigin ? { forkOrigin } : {}),
              todos,changes,commandJobs:jobs,sessionUsage:sessionUsageAtWatermark(totals.sessionUsage,totals.turnUsage,publishedUsage),
              currentTurnComplete:checkpoint.currentTurnComplete,bootstrap:{checkpointId:checkpoint.checkpointId,fence,currentTurnComplete:checkpoint.currentTurnComplete},
              subagentRecovery:{source:'persisted-published',...recovery.recovery.data},
              subagentProjectionArchive:{protocolVersion:1,snapshotId:recovery.recovery.data.snapshotId,totalCount:checkpoint.projectionReferenceCount,
                originalProjectionCount:checkpoint.originalProjectionCount,endpoint:'/chat/snapshot/projection'}}))
          }
          // Persisted/legacy buses and resumed attempts need their own durable
          // bootstrap. Never synthesize an old published prefix from child latest.
          if (!bus || !authority) requireChildRecovery('live_owner_unavailable')
          const [storedHistory, runs, todos, changes, jobs] = await Promise.all([
            cached ? Promise.resolve(cached.history) : snapshotHistory.getFullHistory({ tenantId, sessionId }),
            rootRunStore.list(tenantId, sessionId), new TodoStore().list(tenantId, sessionId),
            new ChangeStore().list(tenantId, sessionId), commandJobs.list({ tenantId, sessionId }),
          ])
          const { snapshot, recovery } = await authority.captureSnapshot(bus)
          const run = snapshot.projection.find(frame => frame.run)?.run as RootRun | undefined
          const fence = recovery.data.fence
          const owned = await rootRunStore.get(tenantId, fence.rootRunId)
          if (!run || run.runId !== fence.rootRunId || run.turnId !== fence.parentTurnId || runs.at(-1)?.runId !== run.runId ||
            owned?.attemptId !== fence.attemptId || activeStreams.get(key) !== bus || isSessionHistoryMutating(tenantId, sessionId) ||
            cached && (cached.runId !== run.runId || compactionSnapshots.get(key) !== cached || run.compaction?.phase !== 'running')) requireChildRecovery('scope_changed')
          const { projection, projectionIndices, entries } = childProjectionReferences(snapshot)
          await authority.leases.retainProjection({ tenantId, parentSessionId: sessionId }, recovery.data.snapshotId, entries, snapshot.projection.length,
            bus.childSequenceSource === 'published-store' ? { childSequenceSource: 'published-store' } : undefined)
          const totals = cached?.totals ?? (snapshotHistory.getUsageTotals
            ? await snapshotHistory.getUsageTotals({ tenantId, sessionId }, run.turnId)
            : { sessionUsage: await snapshotHistory.getSessionUsage({ tenantId, sessionId }), turnUsage: await snapshotHistory.getSessionUsage({ tenantId, sessionId }, run.turnId) })
          const publishedUsage = snapshot.projection.find(frame => frame.usage)?.usage as Record<string, unknown> | undefined
          const { subagentWatermarks: _legacyWatermarks, ...header } = snapshot
          return checkedChildEnvelope(success({ ...header, projection, projectionIndices, source: 'live', sessionId, run, executionRun: rootRunStore.public(owned!),
            runs: [...runs.filter(item => item.runId !== run.runId), run].sort((a, b) => a.seq - b.seq),
            history: await publicSessionHistoryMessages(tenantId, storedHistory, sessionId), historyCompacted: storedHistory.some(message => message.role === 'system' && message.metadata?.isCompactSummary === true),
            ...(forkOrigin ? { forkOrigin } : {}),
            todos, changes, commandJobs: jobs, sessionUsage: sessionUsageAtWatermark(totals.sessionUsage, totals.turnUsage, publishedUsage),
            subagentRecovery: { source: 'live-published', ...recovery.data },
            subagentProjectionArchive: { protocolVersion: 1, snapshotId: recovery.data.snapshotId, totalCount: entries.length,
              originalProjectionCount: snapshot.projection.length, endpoint: '/chat/snapshot/projection' } }))
        }
        const cached = compactionSnapshots.get(key)
        if (cached && activeStreams.get(key) && !isSessionHistoryMutating(tenantId, sessionId)) return reply.send(await capture(cached, await readForkOrigin()))
        await Promise.all(pendingAdmissions.get(key) ?? [])
        const forkOrigin = await readForkOrigin()
        return reply.send(await withSessionHistoryLock(tenantId, sessionId, () => capture(undefined, forkOrigin)))
      } catch (error) { return sendChildRecoveryFailure(reply, error) }
    }
    try {
    while (true) {
      // A summarizer can hold the history lock while waiting on its provider.
      // Replay the pre-compaction view plus current durable events immediately,
      // so switching away and back does not hide or wait out the busy state.
      const cache = compactionSnapshots.get(key)
      const currentBus = activeStreams.get(key)
      if (cache && currentBus && !isSessionHistoryMutating(tenantId, sessionId)) {
        const [runs, todos, changes, jobs, childRuns, forkOrigin] = await Promise.all([
          rootRunStore.list(tenantId, sessionId), new TodoStore().list(tenantId, sessionId),
          new ChangeStore().list(tenantId, sessionId), commandJobs.list({ tenantId, sessionId }), (subagentProtocol === 2 ? snapshotSubagents.listRunViewsForParent(tenantId, sessionId) : snapshotSubagents.listRunsForParent(tenantId, sessionId)), readForkOrigin(),
        ])
        const snapshot = currentBus.snapshot()
        const run = snapshot.projection.find(payload => payload.run)?.run as RootRun | undefined
        if (run?.runId === cache.runId && run.compaction?.phase === 'running' && runs.at(-1)?.runId === run.runId
          && compactionSnapshots.get(key) === cache && !isSessionHistoryMutating(tenantId, sessionId)) {
          const publishedUsage = snapshot.projection.find(frame => frame.usage)?.usage as Record<string, unknown> | undefined
          const projectedRuns = [...runs.filter(item => item.runId !== run.runId), run].sort((a, b) => a.seq - b.seq)
          const watermarks = snapshot.subagentWatermarks ?? []
          const publishedChildren = await (subagentProtocol === 2
            ? snapshotSubagents.getViewsAtSequences(tenantId, watermarks)
            : snapshotSubagents.getSnapshotsAtSequences(tenantId, watermarks))
          if (watermarks.some(mark => !publishedChildren.some(child => child.runId === mark.runId && child.lastSeq === mark.seq)))
            throw Object.assign(new Error('SUBAGENT_RECOVERY_REQUIRED: Published child checkpoint is unavailable'), { statusCode: 409 })
          const subagentRuns = publishedSubagentRuns(childRuns, publishedChildren, { tenantId, sessionId }, subagentProtocol, run.turnId)
          const projection = subagentProjectionForViewer(snapshot.projection, publishedChildren, subagentProtocol)
          return reply.send(success({ ...snapshot, projection, source: 'live', sessionId, run, executionRun: runs.find(item => item.runId === run.runId), runs: projectedRuns,
            history: await publicSessionHistoryMessages(tenantId, cache.history, sessionId), historyCompacted: cache.history.some(message => message.role === 'system' && message.metadata?.isCompactSummary === true),
            ...(forkOrigin ? { forkOrigin } : {}),
            todos, changes, commandJobs: jobs, subagentRuns,
            sessionUsage: sessionUsageAtWatermark(cache.totals.sessionUsage, cache.totals.turnUsage, publishedUsage),
            sessionSubagentUsage: sessionSubagentUsage(subagentRuns, { tenantId, sessionId }) }))
        }
      }
      await Promise.all(pendingAdmissions.get(key) ?? [])
      const forkOrigin = await readForkOrigin()
      const result = await withSessionHistoryLock(tenantId, sessionId, async () => {
        // An admission can begin while this reader was queued for the history lock.
        if (pendingAdmissions.get(key)?.size) return null
        await projectTerminalAdmissionUsers(await rootRunStore.admissionDatabase(), snapshotHistory, { tenantId, sessionId })
        const [runs, todos, jobs] = await Promise.all([
          rootRunStore.list(tenantId, sessionId), new TodoStore().list(tenantId, sessionId),
          commandJobs.list({ tenantId, sessionId }),
        ])
        const latest = runs.at(-1)
        const changesStore = new ChangeStore()
        const usageTotals = async () => latest && snapshotHistory.getUsageTotals
          ? snapshotHistory.getUsageTotals({ tenantId, sessionId }, latest.turnId)
          : { sessionUsage: await snapshotHistory.getSessionUsage({ tenantId, sessionId }),
            turnUsage: latest ? await snapshotHistory.getSessionUsage({ tenantId, sessionId }, latest.turnId) : {} }
        // Completed streams stay available for SSE replay for a minute. A reader
        // opting into display history does not need to replay that finished turn.
        const displayBus = activeStreams.get(key)
        const initialDisplayEligible = request.query.initialDisplay === '1' && !hasUnfinishedRun(runs) &&
          (!displayBus || displayBus.matchesCompletedRun(latest))
        if (initialDisplayEligible && snapshotHistory.getDisplayHistory) {
          try {
            // The display page is the first-paint transcript. Keep the full turn
            // directory for navigation, but defer older message bodies and RootRun
            // details until the anchored page is requested; ordinary snapshots
            // still retain the complete-history contract.
            const windowed = request.query.displayMode === 'window'
            const options = { limit: windowed ? INITIAL_WINDOW_TURNS : 10, groupRootFollowups: true, groupSteers: true,
              deferBodies: true, deferReasoning: true, ...(windowed ? { processPage: 'summary' as const } : {}) }
            const page = await snapshotHistory.getDisplayHistory({ tenantId, sessionId }, options)
            const publicDisplay = await publicDisplayPage(tenantId, sessionId, page, true, undefined, jobs)
            // Keep an older, indivisible turn off the critical path. It is
            // still reachable by anchor, with its original identity intact.
            const displayPage = boundDisplayPageBytes(publicDisplay, windowed ? INITIAL_WINDOW_BYTES : DISPLAY_PAGE_BYTE_BUDGET)
            // A successful run row alone does not prove its answer reached the
            // history file. Never replace the last available live answer with a gap.
            if (!displayBus || displayPage.messages.some(message =>
              message.role === 'assistant' && message.id === latest?.assistantMessageId)) {
              const [rootRuns, changes, totals, childUsage] = await Promise.all([
                rootRunStore.listForDisplay(tenantId, sessionId, displayRunSelectors(displayPage)),
                changesStore.listForDisplay(tenantId, sessionId, DISPLAY_INLINE_BYTES), usageTotals(),
                snapshotSubagents.currentChildUsage(tenantId, sessionId),
              ])
              const subagentUsage = childUsage ?? sessionSubagentUsage(
                await snapshotSubagents.listRunViewsForParent(tenantId, sessionId), { tenantId, sessionId })
              // If a new stream appeared, read its durable run and live tail together.
              const owner = activeStreams.get(key)
              if ((owner && owner !== displayBus) || pendingAdmissions.get(key)?.size) return null
              const visibleRuns = initialDisplayRuns(runs, displayPage.messages)
              return { schemaVersion: 1, source: 'persisted', sessionId, eventId: null, finished: true,
                projection: [], run: latest, runs: visibleRuns, history: displayPage.messages,
                historyCompacted: page.completeness === 'sqlite_compacted', ...(forkOrigin ? { forkOrigin } : {}),
                todos, changes, commandJobs: jobs, sessionUsage: totals.sessionUsage, sessionSubagentUsage: subagentUsage,
                // Visible cards carry lazy child references; older turns fetch their own run metadata by anchor.
                subagentRuns: [], displayHistory: { ...displayPage, rootRuns,
                  // Opt-in clients resolve these rows from this same envelope, never a previous snapshot.
                  ...(windowed ? { messages: undefined, messagesFromHistory: true,
                    pageTruncated: displayPage.loadedTurnIds.length < Math.min(10, displayPage.turns.length) } : {}) },
                executionRecovery: { schemaVersion: 1, runs: executionRecoveryRuns(visibleRuns) } }
            }
          } catch (error) {
            // Older archive rows may be unavailable even when ordinary recovery is intact.
            request.log.warn({ err: error, sessionId }, 'Initial display unavailable; returning original snapshot')
          }
        }
        const fullHistory = async () => publicSessionHistoryMessages(tenantId,
          await snapshotHistory.getFullHistory({ tenantId, sessionId }), sessionId)
        const loadTranscript = async () => {
          // Older clients discard an unfinished snapshot's directory. Require a separate opt-in.
          // Plan ownership may depend on tools from prior turns; keep those transcripts whole.
          if (request.query.liveDisplay === '1' && request.query.initialDisplay === '1' && request.query.displayMode === 'window' &&
            (displayBus || latest?.status === 'waiting') && !todos.length && !isSessionHistoryMutating(tenantId, sessionId)) {
            try {
              const page = await activeDisplayPage(snapshotHistory, { tenantId, sessionId }, runs)
              if (page) {
                const history = await publicSessionHistoryMessages(tenantId, page.messages, sessionId)
                return { history, displayHistory: { ...page, messages: undefined, messagesFromHistory: true,
                  pageTruncated: page.loadedTurnIds.length < page.turns.length } }
              }
            } catch (error) {
              request.log.warn({ err: error, sessionId }, 'Active display unavailable; returning original snapshot')
            }
          }
          return { history: await fullHistory(), displayHistory: undefined }
        }
        const [transcript, changes, childRuns] = await Promise.all([
          loadTranscript(), changesStore.list(tenantId, sessionId),
          subagentProtocol === 2 ? snapshotSubagents.listRunViewsForParent(tenantId, sessionId) : snapshotSubagents.listRunsForParent(tenantId, sessionId),
        ])
        let { history, displayHistory } = transcript
        const totals = await usageTotals()
        // Capture the projection and cursor together, after the asynchronous history read.
        let snapshot = activeStreams.get(key)?.snapshot()
        if (displayHistory) {
          if (pendingAdmissions.get(key)?.size || activeStreams.get(key) !== displayBus) return null
          if (childRuns.length || !latest || !matchesActiveDisplay(latest, snapshot)) {
            displayHistory = undefined
            history = await fullHistory()
            snapshot = activeStreams.get(key)?.snapshot()
          }
        }
        const visibleRuns = displayHistory ? initialDisplayRuns(runs, history) : runs
        const historyCompacted = history.some(message => message.role === 'system' && message.metadata?.isCompactSummary === true)
        if (snapshot) {
          const run = snapshot.projection.find(payload => payload.run)?.run as RootRun | undefined
          if (run && latest?.runId === run.runId) {
            const projectedRuns = [...visibleRuns.filter(item => item.runId !== run.runId), run].sort((a, b) => a.seq - b.seq)
            const publishedUsage = snapshot.projection.find(frame => frame.usage)?.usage as Record<string, unknown> | undefined
            const watermarks = snapshot.subagentWatermarks ?? []
            const publishedChildren = await (subagentProtocol === 2
              ? snapshotSubagents.getViewsAtSequences(tenantId, watermarks)
              : snapshotSubagents.getSnapshotsAtSequences(tenantId, watermarks))
            if (watermarks.some(mark => !publishedChildren.some(child => child.runId === mark.runId && child.lastSeq === mark.seq)))
              throw Object.assign(new Error('SUBAGENT_RECOVERY_REQUIRED: Published child checkpoint is unavailable'), { statusCode: 409 })
            const subagentRuns = publishedSubagentRuns(childRuns, publishedChildren, { tenantId, sessionId }, subagentProtocol, run.turnId)
            const projection = subagentProjectionForViewer(snapshot.projection, publishedChildren, subagentProtocol)
            // Publication can stop at a bounded prefix while the owned task
            // continues. Keep that prefix/cursor exact and expose execution
            // separately so recovery can observe its eventual terminal state.
            return { ...snapshot, projection, source: 'live', sessionId, run, executionRun: latest, runs: projectedRuns, history, displayHistory, historyCompacted, ...(forkOrigin ? { forkOrigin } : {}), todos, changes, commandJobs: jobs,
              sessionUsage: sessionUsageAtWatermark(totals.sessionUsage, totals.turnUsage, publishedUsage),
              sessionSubagentUsage: sessionSubagentUsage(subagentRuns, { tenantId, sessionId }), subagentRuns }
          }
        }
        return { schemaVersion: 1, source: 'persisted', sessionId, eventId: null, finished: true,
          projection: [], run: latest, runs: visibleRuns, history, displayHistory, historyCompacted, ...(forkOrigin ? { forkOrigin } : {}), todos, changes, commandJobs: jobs,
          sessionUsage: totals.sessionUsage, sessionSubagentUsage: sessionSubagentUsage(childRuns, { tenantId, sessionId }),
          subagentRuns: publishedSubagentRuns(childRuns, [], { tenantId, sessionId }, subagentProtocol) }
      })
      if (result) return reply.send(success(result))
    }
    } catch (error) {
      // A missing published checkpoint needs explicit recovery, not a generic server failure or a newer snapshot.
      if (error instanceof Error && error.message.startsWith('SUBAGENT_RECOVERY_REQUIRED:'))
        return reply.code(409).send(fail(40901, 'Subagent checkpoint required', { checkpointRequired: true }))
      throw error
    }
  })

  fastify.get<{ Querystring: { sessionId: string } }>('/chat/runs', async (request, reply) => {
    if (!request.query.sessionId) return reply.code(400).send(fail(40001, 'sessionId is required'))
    return reply.send(success({ runs: await rootRunStore.list(getTenantId(request), request.query.sessionId) }))
  })

  // ── 查询会话流状态（刷新/切会话后探测是否有进行中的流）────────────────────
  fastify.get<{ Querystring: { sessionId: string } }>('/chat/status', {
    schema: {
      querystring: {
        type: 'object',
        required: ['sessionId'],
        properties: {
          sessionId: { type: 'string', minLength: 1 },
        },
      },
    },
  }, async (request, reply) => {
    const { sessionId } = request.query
    const streamBus = activeStreams.get(makeAbortKey(getTenantId(request), sessionId))
    const run = (await rootRunStore.latest(getTenantId(request), sessionId)) ?? undefined
    const busRunId = streamBus?.currentRunId
    if (!streamBus || !busRunId || run?.runId !== busRunId) {
      return reply.code(200).send(success({ running: false, finished: Boolean(run), run }))
    }
    const lastEventId = streamBus.lastEventId
    return reply.code(200).send(success({
      running: !streamBus.finished,
      finished: streamBus.finished,
      lastEventId,
      run,
    }))
  })

  // Read-only, identity-bound probe used by a reopened client to continue a
  // durable source-change wait. It returns no sealed action, source hashes or
  // command output; the server re-reads the pending action and performs the
  // same blocker/stability checks as the background continuation.
  fastify.get<{ Querystring: { sessionId: string; runId: string; requestId: string } }>('/chat/source-change-status', {
    schema: {
      querystring: {
        type: 'object', required: ['sessionId', 'runId', 'requestId'],
        properties: {
          sessionId: { type: 'string', minLength: 1 },
          runId: { type: 'string', minLength: 1 },
          requestId: { type: 'string', minLength: 1 },
        },
      },
    },
  }, async (request, reply) => {
    const { sessionId, runId, requestId } = request.query
    const stored = await rootRunStore.get(getTenantId(request), runId)
    const pending = stored?.sessionId === sessionId
      ? stored.pending.find(item => item.requestId === requestId && item.status === 'pending')
      : undefined
    const action = pending?.pendingAction?.type === 'source_change' ? pending.pendingAction as unknown as SourceChangePendingAction : undefined
    if (!stored || stored.sessionId !== sessionId || stored.status !== 'waiting' || !pending || !action || typeof action.root !== 'string' || !action.after || typeof action.after !== 'object') {
      return reply.code(404).send(fail(40400, 'Source-change wait not found'))
    }
    const status = await getSourceChangeWaitStatus({ tenantId: getTenantId(request), root: action.root,
      currentSessionId: stored.sessionId, currentRunId: stored.runId, snapshot: action.after,
      stableWindowMs: action.wait?.stableWindowMs })
    return reply.send(success({ ready: status.ready, reason: status.reason, observedAt: status.observedAt,
      stableSince: status.stableSince, stableWindowMs: status.stableWindowMs,
      blockers: status.blockers.slice(0, 16).map(blocker => ({ kind: blocker.kind, id: blocker.id, sessionId: blocker.sessionId,
        ...(blocker.status ? { status: blocker.status } : {}) })) }))
  })

  // ── 恢复断开的流 ──────────────────────────────────────────────────────────
  fastify.get<{ Querystring: { sessionId: string; lastEventId?: string } }>('/chat/stream', {
    schema: {
      querystring: {
        type: 'object',
        required: ['sessionId'],
        properties: {
          sessionId: { type: 'string', minLength: 1 },
          lastEventId: { type: 'string' },
        },
      },
    },
  }, async (request, reply) => {
    const subagentProtocol = getRequestSubagentProtocol(request)
    const { sessionId, lastEventId } = request.query

    const tenantId = getTenantId(request)
    const subscribe = async () => {
      const bus = activeStreams.get(makeAbortKey(tenantId, sessionId))
      const run = bus?.snapshot().projection.find(payload => payload.run)?.run as RootRun | undefined
      if (!bus || !run || (await rootRunStore.list(tenantId, sessionId)).at(-1)?.runId !== run.runId) return null
      try { return { bus, source: busToIterable(bus, lastEventId) } }
      catch { return null }
    }
    const key = makeAbortKey(tenantId, sessionId)
    const cached = compactionSnapshots.get(key)
    const busRun = activeStreams.get(key)?.snapshot().projection.find(payload => payload.run)?.run as RootRun | undefined
    const subscription = cached?.runId === busRun?.runId && busRun?.compaction?.phase === 'running' && !isSessionHistoryMutating(tenantId, sessionId)
      ? await subscribe() : await withSessionHistoryLock(tenantId, sessionId, subscribe)
    if (!subscription) return reply.code(409).send(fail(40902, 'snapshot_required'))
    const { bus: streamBus, source } = subscription

    if (streamBus.disconnectTimeout) {
      clearTimeout(streamBus.disconnectTimeout)
      streamBus.disconnectTimeout = null
    }

    let aborted = false
    const onClientClose = () => {
      if (aborted || streamBus.finished) return
      aborted = true
      if (streamBus.retainOnDisconnect) return
      streamBus.disconnectTimeout = setTimeout(() => {
        if (streamBus.emitter.listenerCount('data') > 0) return
        try { streamBus.abortController.abort(new Error('Client disconnected timeout')) } catch {}
      }, 15000)
    }
    reply.raw.on('close', onClientClose)
    request.raw.on('aborted', onClientClose)

    try {
      await sseStream(subagentProtocolStream(source, { protocol: subagentProtocol, tenantId, store: snapshotSubagents }), reply)
    } finally {
      reply.raw.off('close', onClientClose)
      request.raw.off('aborted', onClientClose)
    }
  })
}
