import type { DeferredToolCall, Message } from '../../core/agent-context/types.js'
import { isPayloadTooLargeImageMarker } from '../../core/agent-loop/image-history.js'
import type { RootRun } from '../../storage/root-runs/index.js'
import { publicHistoryMessage } from './history-projection.js'
import { publicPending } from '../../core/stream-pipeline/public-pending.js'

type HistoryMessage = Message & { conversationId?: string }
type RecoverableRun = Omit<RootRun, 'pending' | 'deferredToolCallIds'> & {
  pending: Array<RootRun['pending'][number] & { parkedAttemptId?: string }>
  deferredToolCalls?: DeferredToolCall[]
}

/** Rehydrate the preceding attempts of a retained turn, without replaying execution. */
export function persistedTurnProjection(history: HistoryMessage[], run: RecoverableRun): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = []
  const usage: Record<string, number> = {}
  let modelId = run.actualModelId
  let contextModelId: string | undefined
  let contextUsageEstimated: boolean | undefined
  let contextUsageProvisional: boolean | undefined
  let requestInputTokenEstimate: number | undefined
  let projectedAttempt: string | undefined
  let confirmedContext: { used: number; contextWindow?: number; modelId?: string } | undefined
  const turnRows = history.filter(item => item.conversationId === run.turnId || item.id === run.userMessageId)
  const settledToolIds = new Set(turnRows
    .filter(item => item.role === 'tool' && typeof item.toolCallId === 'string' && item.toolCallId)
    .map(item => item.toolCallId!))
  const waitingAttempts = run.status === 'waiting'
    ? new Set(run.pending.filter(item => item.status === 'pending' && item.parkedAttemptId).map(item => item.parkedAttemptId))
    : new Set<string>()
  const deferred = (run.deferredToolCalls ?? []).filter(item => item.parkedAttemptId && waitingAttempts.has(item.parkedAttemptId))
    .sort((left, right) => left.batchIndex - right.batchIndex)
  const waitingToolIds = new Set<string>()
  if (run.status === 'waiting') {
    for (const item of run.pending) if (item.status === 'pending' && item.toolCallId) waitingToolIds.add(item.toolCallId)
    for (const item of deferred) if (item.toolCall.id) waitingToolIds.add(item.toolCall.id)
  }
  for (const message of turnRows) {
    if (isPayloadTooLargeImageMarker(message)) continue
    if (message.role === 'user') { frames.push({ userMessage: publicHistoryMessage(message) }); continue }
    if (message.role === 'assistant') {
      const attemptId = typeof message.metadata?.attemptId === 'string' ? message.metadata.attemptId
        : run.admissionReceipt?.attemptId ?? run.serverAdmissionReceipt?.attemptId
          ?? run.continuationReceipt?.previousAttemptId ?? run.attemptId
      if (attemptId && attemptId !== projectedAttempt) {
        projectedAttempt = attemptId
        const messageId = typeof message.metadata?.assistantSegmentId === 'string' ? message.metadata.assistantSegmentId
          : attemptId === run.attemptId ? run.assistantMessageId : run.continuationReceipt?.assistantAnchorId ?? message.id
        frames.push({ assistantSegment: { runId: run.runId, turnId: run.turnId, attemptId, messageId,
          createdAt: message.createdAt ?? run.createdAt } })
      }
      if (message.modelId) modelId = message.modelId
      if (message.reasoningContent) frames.push({ thinking: message.reasoningContent })
      if (typeof message.content === 'string' && message.content) frames.push({ content: message.content })
      if (message.toolCall) {
        const planStepId = message.toolCall.planStepId ?? message.metadata?.planStepId
        frames.push({ toolStart: { name: message.toolCall.name, toolName: message.toolCall.name,
          planStepId, toolCallId: message.toolCall.id, args: message.toolCall.args, messageId: message.id,
          rootRunId: run.runId, turnId: run.turnId } })
        if (message.toolCall.id && !settledToolIds.has(message.toolCall.id) && !waitingToolIds.has(message.toolCall.id)) {
          // A persisted tool announcement without a tool result row (e.g. truncated
          // during Engine shutdown) cannot still be running when rehydrating history.
          const status = run.status === 'cancelled' ? 'cancelled' : 'interrupted'
          const error = message.metadata?.interruptedToolArguments !== undefined
            ? 'Tool call arguments interrupted before execution'
            : 'Tool execution interrupted before completion'
          frames.push({ toolResult: { toolCallId: message.toolCall.id, toolName: message.toolCall.name,
            name: message.toolCall.name, args: message.toolCall.args, messageId: message.id, planStepId,
            success: false, status, output: error, error,
            metadata: { status, success: false, notExecuted: true, interrupted: true, syntheticRecovery: true },
            rootRunId: run.runId, turnId: run.turnId } })
        }
      }
      if (message.usage) {
        const input = message.usage.currentPromptTokens ?? message.usage.promptTokens
        if (typeof input === 'number' && Number.isFinite(input) && input >= 0) {
          // Legacy rows only stored promptTokens. It is an invocation increment,
          // so derive the context snapshot before summing billing counters.
          usage.currentPromptTokens = input
          contextModelId = message.modelId
          contextUsageEstimated = typeof message.metadata?.contextUsageEstimated === 'boolean'
            ? message.metadata.contextUsageEstimated : undefined
          contextUsageProvisional = typeof message.metadata?.contextUsageProvisional === 'boolean'
            ? message.metadata.contextUsageProvisional : undefined
          const estimate = message.metadata?.requestInputTokenEstimate
          requestInputTokenEstimate = typeof estimate === 'number' && Number.isFinite(estimate) && estimate >= 0 ? estimate : undefined
          if (contextUsageEstimated === false && contextUsageProvisional !== true) {
            const window = message.usage.contextWindow
            confirmedContext = { used: input,
              ...(typeof window === 'number' && Number.isFinite(window) && window > 0 ? { contextWindow: window } : {}),
              ...(contextModelId ? { modelId: contextModelId } : {}) }
          }
          delete usage.contextWindow
        }
        for (const [key, value] of Object.entries(message.usage)) {
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
          if (key === 'currentPromptTokens') continue
          usage[key] = key === 'contextWindow' ? value : (usage[key] ?? 0) + value
        }
      }
    }
    if (message.role === 'tool' && message.toolCallId) {
      frames.push({ toolResult: { toolCallId: message.toolCallId, name: message.toolName, toolName: message.toolName,
        output: message.content, outputPreview: message.metadata?.outputPreview ?? message.content,
        ...message.metadata, metadata: message.metadata, rootRunId: run.runId, turnId: run.turnId } })
      const recordedChanges = [
        ...(message.metadata?.change ? [message.metadata.change] : []),
        ...(Array.isArray(message.metadata?.changes) ? message.metadata.changes : []),
      ]
      const seenChangeIds = new Set<string>()
      for (const change of recordedChanges) {
        if (!change || typeof change !== 'object') continue
        const changeId = typeof (change as { id?: unknown }).id === 'string' ? (change as { id: string }).id : undefined
        if (changeId && seenChangeIds.has(changeId)) continue
        if (changeId) seenChangeIds.add(changeId)
        frames.push({ fileChange: { ...change, toolCallId: message.toolCallId } })
      }
    }
  }
  for (const item of deferred) frames.push({
    toolStart: { name: item.toolCall.name, toolName: item.toolCall.name, toolCallId: item.toolCall.id,
      planStepId: item.toolCall.planStepId, args: item.toolCall.args, messageId: item.messageId, rootRunId: run.runId, turnId: run.turnId },
  }, { toolResult: { toolCallId: item.toolCall.id, name: item.toolCall.name, toolName: item.toolCall.name,
    planStepId: item.toolCall.planStepId, output: '', status: 'waiting', metadata: { status: 'waiting', deferred: true, waitingReason: 'batch_waiting' },
    rootRunId: run.runId, turnId: run.turnId } })
  if (Object.keys(usage).length || modelId) frames.push({ usage: { ...usage,
    ...(contextUsageEstimated === undefined ? {} : { contextUsageEstimated }),
    ...(contextUsageProvisional === undefined ? {} : { contextUsageProvisional }),
    ...(requestInputTokenEstimate === undefined ? {} : { requestInputTokenEstimate }),
    ...(confirmedContext ? { confirmedContext } : {}),
    ...(modelId ? { modelId } : {}), ...(contextModelId ? { contextModelId } : {}) } })
  const { deferredToolCalls: _privateDeferred, ...publicRun } = run
  frames.push({ run: { ...publicRun, pending: run.pending.map(publicPending),
    ...(run.status === 'waiting' && deferred.length
      ? { deferredToolCallIds: deferred.map(item => item.toolCall.id) }
      : {}) } })
  return frames
}
