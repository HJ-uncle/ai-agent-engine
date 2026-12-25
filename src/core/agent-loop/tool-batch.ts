import { operationIdentity } from './tool-progress.js'
import { isDeepStrictEqual } from 'node:util'
import type { AgentContext, Pending, ToolCall, ToolNotExecutedReason, ToolOutcomeStatus, ToolResult } from '../agent-context/index.js'
import { isAbortError } from '../utils/abort.js'
import { isTaskPlanControl } from '../task-plan/control.js'
import { loadGuardianConfig, type GuardianDecisionMeta } from '../../security/guardian-config.js'
import { reviewWithGuardian, type GuardianReviewRequest } from '../../security/guardian-reviewer.js'
import { getSecurityMode } from '../../security/policy-engine.js'
import { APPROVE_NPM_BUILD, offersNpmBuildApproval } from '../../runtime/npm-build-approval.js'

export interface ParsedToolCall extends ToolCall {
  _parseError?: string
  _rawArgs?: string
  _providerId?: string
  /** Engine-only provenance, preserved on parked calls, never sent in tool args. */
  _implicitPlanRevision?: boolean
  _messageId?: string
}

export interface PreLaunchedToolCall {
  rawArgs: string
  messageId: string
  preflight: Promise<ToolResult | undefined>
  execute: Promise<ToolResult | undefined>
}

export interface RegisteredToolCall {
  call: ParsedToolCall
  messageId: string
}

export type DeferredRegisteredToolCall = RegisteredToolCall & { batchIndex: number }

export interface BatchExecution {
  results: ToolResult[]
  pending?: Pending
  pendingList?: Pending[]
  deferredToolCalls?: DeferredRegisteredToolCall[]
  yieldedForUserInput?: boolean
  /** Propagate after all announced calls have durable terminal receipts. */
  inputCheckError?: unknown
}

function statusResult(status: ToolOutcomeStatus, output: string, error?: string): ToolResult {
  return { success: status === 'succeeded', status, output, error, durationMs: 0 }
}

/** These calls never started; preserve a terminal receipt without claiming an in-flight interruption. */
export function notExecutedResult(output: string, reason: ToolNotExecutedReason, error?: string): ToolResult {
  return { ...statusResult('cancelled', output, error), metadata: { notExecuted: true, notExecutedReason: reason } }
}

export function normalizeToolResult(result: ToolResult, durationMs = result.durationMs ?? 0): ToolResult {
  const metadataStatus = result.metadata?.status ?? result.metadata?.diagnosticStatus
  const status = result.status ?? (result.needsConfirmation ? 'waiting'
    : metadataStatus === 'cancelled' ? 'cancelled'
    : metadataStatus === 'interrupted' ? 'interrupted'
    : result.success ? 'succeeded' : 'failed')
  return { ...result, success: status === 'succeeded', status, durationMs: result.durationMs ?? durationMs }
}

function invocationContext(ctx: AgentContext, item: RegisteredToolCall): AgentContext {
  return { ...ctx, currentToolCallId: item.call.id, currentMessageId: item.messageId }
}

function askQuestionSummary(args: Record<string, unknown>): string {
  if (typeof args.question === 'string' && args.question.trim()) return args.question
  if (Array.isArray(args.questions)) {
    const prompts = args.questions
      .map(entry => (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as Record<string, unknown>).question === 'string')
        ? String((entry as Record<string, unknown>).question).trim()
        : '')
      .filter(Boolean)
    if (prompts.length === 1) return prompts[0]
    if (prompts.length > 1) return `${prompts[0]}（共 ${prompts.length} 个问题）`
  }
  return ''
}

function pendingFor(item: RegisteredToolCall, result: ToolResult): Pending {
  const { call, messageId } = item
  const ask = call.name === 'ask_user'
  const question = ask ? askQuestionSummary(call.args)
    : result.pendingAction?.type === 'source_change'
      ? String(result.pendingAction.reason ?? result.output)
      : `安全策略拦截了此操作，是否允许执行？\n原因：${result.pendingAction?.reason ?? result.output}`
  const sourceChoices = result.pendingAction?.type === 'source_change' && Array.isArray(result.pendingAction.choices)
    ? result.pendingAction.choices.filter(choice => typeof choice === 'string') : undefined
  return {
    ...(call.planStepId ? { planStepId: call.planStepId } : {}),
    requestId: call.id, toolCallId: call.id, toolName: call.name, args: call.args,
    messageId, kind: ask ? 'ask' : 'permission', status: 'pending', question,
    options: ask ? (Array.isArray(call.args.options) ? call.args.options : undefined) : sourceChoices ??
      (offersNpmBuildApproval(call.name, result.pendingAction) ? ['approved', 'rejected', APPROVE_NPM_BUILD] : ['approved', 'rejected']),
    pendingAction: result.pendingAction,
  }
}

export async function executeRegisteredTool(item: RegisteredToolCall, ctx: AgentContext): Promise<ToolResult> {
  if (ctx.signal?.aborted) return statusResult('cancelled', 'Tool execution cancelled before start', 'Cancelled')
  const started = Date.now()
  try {
    await ctx.runObserver?.onToolStart?.({ toolCallId: item.call.id, name: item.call.name, args: item.call.args })
    if (ctx.signal?.aborted) return statusResult('cancelled', 'Tool execution cancelled before start', 'Cancelled')
    const result = await ctx.tools.execute(item.call.name, item.call.args, invocationContext(ctx, item))
    return normalizeToolResult(result, Date.now() - started)
  } catch (error) {
    const cancelled = isAbortError(error, ctx.signal)
    return {
      ...statusResult(cancelled ? 'cancelled' : 'failed', cancelled ? 'Tool execution cancelled' : `Tool error: ${error instanceof Error ? error.message : String(error)}`,
        cancelled ? 'Cancelled' : error instanceof Error ? error.message : String(error)),
      durationMs: Date.now() - started,
    }
  }
}

/** Only independent progress can move before work. Keep dependency, closeout,
 * completion and legacy controls at their original serial boundaries. */
function independentPlanIndex(items: RegisteredToolCall[]): number {
  const index = items.findIndex(item => isTaskPlanControl(item.call.name))
  if (index < 0) return -1
  const { name, args } = items[index].call
  if (name !== 'plan_update' || !args || args.awaitDependencies || !Array.isArray(args.plan) || !args.plan.length
    || args.plan.some(step => !step || step.wakeWhen !== undefined || !['pending', 'in_progress'].includes(step.status))) return -1
  if (items.slice(0, index).some(item => ['subagent_start', 'deliver_files'].includes(item.call.name))) return -1
  return index
}

export interface BatchPlanState {
  revision?: number
  conflict?: boolean
  workFailed?: boolean
}

/** Carry evidence, not an approval decision or a later read of shared state. */
export function observeBatchResult(state: BatchPlanState, call: ToolCall, result: ToolResult): void {
  if (!isTaskPlanControl(call.name)) {
    if (!result.success || result.metadata?.unknownEffect === true || result.metadata?.notExecuted === true) state.workFailed = true
    return
  }
  if (result.metadata?.code === 'PLAN_REVISION_CONFLICT') state.conflict = true
  if (call.name !== 'plan_update' || !result.success) return
  let revision = result.metadata?.planRevision
  if (revision === undefined) {
    // Older registries can return the saved plan without metadata.
    try { revision = JSON.parse(result.output)?.revision } catch { return }
  }
  if (typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0) state.revision = revision
}

function completesWork({ name, args }: ToolCall): boolean {
  if (name === 'plan_update') return Array.isArray(args?.plan) && args.plan.some(step => step?.status === 'completed')
  return name === 'todo_update' && args?.status === 'done'
}

function blockedPlan(state: BatchPlanState, call: ToolCall): ToolResult | undefined {
  if (!isTaskPlanControl(call.name) || call.name === 'todo_list') return
  if (state.conflict) return { ...statusResult('failed', '同批计划版本已冲突，此更新未执行；请核对最新完整计划及已有操作回执。'),
    metadata: { internalControl: 'plan', code: 'PLAN_RECONCILIATION_REQUIRED', notExecuted: true } }
  if (state.workFailed && completesWork(call)) return { ...statusResult('failed', '同批操作未成功，未保存完成状态；请核对已有回执，不要重放已执行操作。'),
    metadata: { internalControl: 'plan', code: 'PLAN_COMPLETION_UNVERIFIED', notExecuted: true } }
}

export type ToolBatchSettledEntry = { index: number; result: ToolResult }
export type ToolBatchSettledCallback = (entries: ToolBatchSettledEntry[]) => void | Promise<void>

/** All decisions precede side effects; only explicitly classified groups overlap. */
export async function executeToolBatch(items: RegisteredToolCall[], ctx: AgentContext, offeredTools?: ReadonlySet<string>,
  hasPendingUserInput?: () => Promise<boolean | 'collaboration_pending'>, preLaunched?: ReadonlyMap<string, PreLaunchedToolCall>,
  requestPlanRevision?: number | null, admission?: (call: RegisteredToolCall['call']) => string | undefined,
  prior: BatchPlanState = {}, beforeMutation?: (calls: RegisteredToolCall['call'][]) => Promise<void>,
  onToolSettled?: ToolBatchSettledCallback,
  shouldStop?: () => boolean): Promise<BatchExecution> {
  const state = { ...prior }
  // Pin the model's snapshot before preflight so approval/resume cannot silently
  // retarget an old replacement. Keep original provider arguments for history.
  if (typeof requestPlanRevision === 'number') items = items.map(item => {
    const { call } = item
    if (call.name !== 'plan_update' || call._parseError || !call.args || call.args.expectedRevision !== undefined) return item
    return { ...item, call: { ...call, _implicitPlanRevision: true, args: { ...call.args, expectedRevision: requestPlanRevision } } }
  })
  const results: Array<ToolResult | undefined> = new Array(items.length)
  const started = new Set<number>()
  const deferUnstarted = async (): Promise<BatchExecution | undefined> => {
    if (!hasPendingUserInput || ctx.signal?.aborted) return undefined
    let pending: boolean | 'collaboration_pending'
    try { pending = await hasPendingUserInput() }
    catch (error) {
      for (let index = 0; index < items.length; index++) if (!started.has(index)) {
        results[index] = notExecutedResult('用户补充检查失败，此工具未执行。', 'run_ended', 'USER_INPUT_CHECK_FAILED')
      }
      return { results: results as ToolResult[], inputCheckError: error }
    }
    if (!pending) return undefined
    for (let index = 0; index < items.length; index++) if (!started.has(index)) {
      results[index] = pending === 'collaboration_pending'
        ? notExecutedResult('收到需优先处理的协作消息，此工具尚未执行；先核对最新协作状态。', 'collaboration_pending', 'COLLABORATION_PENDING')
        : notExecutedResult('收到用户补充，此工具尚未执行；先处理最新要求，再重新规划。', 'user_input_pending', 'USER_INPUT_PENDING')
    }
    return { results: results as ToolResult[], yieldedForUserInput: true }
  }
  const beforePreflight = await deferUnstarted()
  if (beforePreflight) return beforePreflight
  const guardianApprovals = new Map<string, GuardianDecisionMeta>()
  const guardianReviewedIds = new Set<string>()
  const maybeReviewWithGuardian = async (
    item: RegisteredToolCall,
    result: ToolResult,
  ): Promise<{ approved: boolean; review?: GuardianDecisionMeta; result: ToolResult }> => {
    if (!result.needsConfirmation || result.pendingAction?.guardianEligible !== true) {
      return { approved: false, result }
    }
    if (result.pendingAction.guardianReview || guardianReviewedIds.has(item.call.id)) {
      return { approved: false, result }
    }
    const config = await loadGuardianConfig()
    if (!config.enabled) return { approved: false, result }

    guardianReviewedIds.add(item.call.id)
    const rootSessionId = ctx.rootSessionId ?? ctx.sessionId
    const reviewReq: GuardianReviewRequest = {
      toolName: item.call.name,
      toolCallId: item.call.id,
      args: item.call.args,
      description: typeof result.output === 'string' ? result.output : undefined,
      reason: typeof result.pendingAction.reason === 'string' ? result.pendingAction.reason : undefined,
      securityMode: getSecurityMode(ctx.tenantId, rootSessionId),
      workspaceRoot: ctx.workspaceDir,
      sessionId: rootSessionId,
      tenantId: ctx.tenantId,
      sessionModelKey: ctx.modelName,
      resolvedModel: ctx.resolvedModel,
      signal: ctx.signal,
    }
    const startedAt = Date.now()
    try {
      ctx.emitGuardianReview?.({
        phase: 'started',
        toolCallId: item.call.id,
        toolName: item.call.name,
        startedAt,
      })
    } catch {
      // Best-effort live review indicator must never fail or bypass Guardian review.
    }
    let review: GuardianDecisionMeta | undefined
    try {
      review = ctx.guardianReviewer
        ? await ctx.guardianReviewer(reviewReq)
        : await reviewWithGuardian(reviewReq, { config })
    } catch (error) {
      review = {
        decision: 'escalate',
        riskLevel: 'unknown',
        reason: error instanceof Error ? error.message : String(error),
        modelKey: config.modelKey || ctx.modelName || '',
        durationMs: Math.max(0, Date.now() - startedAt),
        fallback: true,
        fallbackCode: ctx.signal?.aborted ? 'timeout' : 'provider_error',
        reviewedAt: Date.now(),
      }
    } finally {
      const completedReview: GuardianDecisionMeta = review ?? {
        decision: 'escalate',
        riskLevel: 'unknown',
        reason: 'Guardian review did not return a decision',
        modelKey: config.modelKey || ctx.modelName || '',
        durationMs: Math.max(0, Date.now() - startedAt),
        fallback: true,
        fallbackCode: 'provider_error',
        reviewedAt: Date.now(),
      }
      review = completedReview
      try {
        ctx.emitGuardianReview?.({
          phase: 'completed',
          toolCallId: item.call.id,
          toolName: item.call.name,
          startedAt,
          decision: completedReview.decision,
          riskLevel: completedReview.riskLevel,
          reason: completedReview.reason,
          modelKey: completedReview.modelKey,
          durationMs: completedReview.durationMs,
          ...(completedReview.fallback !== undefined ? { fallback: completedReview.fallback } : {}),
          ...(completedReview.fallbackCode !== undefined ? { fallbackCode: completedReview.fallbackCode } : {}),
          reviewedAt: completedReview.reviewedAt,
        })
      } catch {
        // Best-effort live review indicator must never interrupt Fail-Closed escalation.
      }
    }

    if (review.decision === 'approve' && review.riskLevel === 'low' && !review.fallback) {
      return { approved: true, review, result }
    }
    return {
      approved: false,
      review,
      result: {
        ...result,
        pendingAction: {
          ...result.pendingAction,
          guardianReview: review,
        },
      },
    }
  }

  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (ctx.signal?.aborted) {
      results[index] = statusResult('cancelled', 'Tool execution cancelled before start', 'Cancelled')
      continue
    }
    const refusal = admission?.(item.call)
    if (refusal) {
      results[index] = { ...statusResult('failed', refusal), metadata: { governanceBlocked: true, notExecuted: true } }
      continue
    }
    if (offeredTools && !offeredTools.has(item.call.name)) {
      const recoverable = ctx.tools.has(item.call.name) && offeredTools.has('load_tools')
      results[index] = statusResult('failed', JSON.stringify({
        code: 'TOOL_NOT_LOADED', toolName: item.call.name, retryable: recoverable,
        message: recoverable
          ? 'Tool not executed: its definition was not offered in this request. Call load_tools with this exact name, then use the complete schema in the next request.'
          : 'Tool not executed: this tool was not offered in the current request. Use the available definitions.',
      }))
      continue
    }
    if (item.call._parseError) {
      // Keep malformed provider output actionable without replaying the full
      // argument blob into the next model request. Large embedded workbooks,
      // shell snippets and escaped JSON can turn this receipt into a second
      // token sink, while the model only needs to know which call to regenerate.
      const output = JSON.stringify({
        code: 'TOOL_ARGUMENTS_INVALID',
        message: '工具参数不是有效 JSON，工具未执行。请重新生成一条完整的工具调用，不要追加到上一条参数片段；大型内容请先写入文件，再传路径或引用。',
        toolName: item.call.name,
        retryable: true,
        parseError: item.call._parseError,
        rawArgsCharacters: item.call._rawArgs?.length ?? 0,
      })
      results[index] = statusResult('failed', output, item.call._parseError)
      continue
    }
    try {
      const pre = preLaunched?.get(item.call.id)
      const decision = pre && pre.rawArgs === item.call._rawArgs
        ? await pre.preflight
        : await ctx.tools.preflight?.(item.call.name, item.call.args, invocationContext(ctx, item))
      if (decision) {
        const normalized = normalizeToolResult(decision)
        const reviewed = await maybeReviewWithGuardian(item, normalized)
        if (reviewed.approved && reviewed.review) {
          guardianApprovals.set(item.call.id, reviewed.review)
          ctx.guardianApprovedCallIds ??= new Set<string>()
          ctx.guardianApprovedCallIds.add(item.call.id)
        } else {
          results[index] = reviewed.result
        }
      }
      else if (item.call.name === 'plan_update' && requestPlanRevision === null && item.call.args?.expectedRevision === undefined) {
        results[index] = { ...statusResult('failed', '未能读取原计划版本，此更新未执行。请先核对完整会话计划。'),
          metadata: { internalControl: 'plan', code: 'PLAN_SNAPSHOT_UNAVAILABLE', notExecuted: true } }
      } else if (item.call.name === 'ask_user') results[index] = { ...statusResult('waiting', '等待用户回答'), needsConfirmation: true }
    } catch (error) {
      results[index] = statusResult(isAbortError(error, ctx.signal) ? 'cancelled' : 'failed', `Tool preflight failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const collectWaitingIndexes = (): number[] => {
    const indexes: number[] = []
    for (let index = 0; index < items.length; index++) {
      if (results[index]?.status === 'waiting') indexes.push(index)
    }
    return indexes
  }

  // Preflight awaits may admit steering while preparing an old approval. No
  // operation has run yet, so defer that approval with the unstarted batch.
  const afterPreflight = await deferUnstarted()
  if (afterPreflight) return afterPreflight
  let waitingIndexes = collectWaitingIndexes()
  for (const [index, result] of results.entries()) {
    if (result && result.status !== 'waiting') observeBatchResult(state, items[index].call, result)
  }
  const pinned = (item: RegisteredToolCall) => {
    const { call } = item
    if (call.name !== 'plan_update' || !call._implicitPlanRevision || state.revision === undefined) return item
    return { ...item, call: { ...call, args: { ...call.args, expectedRevision: state.revision } } }
  }
  if (waitingIndexes.length === 0) {
    const notified = new Set<number>()
    const notifySettledStage = async (stageIndexes: number[]) => {
      if (!onToolSettled || stageIndexes.length === 0) return
      const entries: ToolBatchSettledEntry[] = []
      for (const index of stageIndexes) {
        const result = results[index]
        if (!result || result.status === 'waiting' || notified.has(index)) continue
        notified.add(index)
        entries.push({ index, result })
      }
      if (entries.length > 0) await onToolSettled(entries)
    }
    const preSettledIndexes: number[] = []
    for (let index = 0; index < results.length; index++) {
      if (results[index] && results[index]!.status !== 'waiting') preSettledIndexes.push(index)
    }
    await notifySettledStage(preSettledIndexes)
    const runControl = async (index: number) => {
      const item = pinned(items[index])
      const blocked = blockedPlan(state, item.call)
      if (blocked) { results[index] = blocked; await notifySettledStage([index]); return }
      await beforeMutation?.([item.call])
      started.add(index)
      const result = await executeRegisteredTool(item, ctx)
      results[index] = result
      observeBatchResult(state, item.call, result)
      if (result.status !== 'waiting') await notifySettledStage([index])
    }
    const earlyPlan = independentPlanIndex(items)
    if (earlyPlan >= 0 && !results[earlyPlan] && !shouldStop?.()) {
      await runControl(earlyPlan)
      waitingIndexes = collectWaitingIndexes()
    }
    // Later serial groups run before the governor sees this batch's settled receipts.
    const uncertainOperations = new Set<string>()
    const uncertainScopes = new Set<string>()
    let deliveryStaged = false
    // Keep the control sequence ordered once a completion depends on work still
    // to come. A parked approval must retain that suffix, not mark it complete.
    const completionTail: number[] = []
    for (let index = 0; index < items.length && !waitingIndexes.length && !shouldStop?.();) {
      if (results[index]) { index++; continue }
      if (isTaskPlanControl(items[index].call.name) && (completionTail.length || completesWork(items[index].call))) {
        completionTail.push(index++)
        continue
      }
      if (started.size) {
        const beforeNextGroup = await deferUnstarted()
        if (beforeNextGroup) return beforeNextGroup
      }
      if (deliveryStaged && !['plan_update', 'deliver_files'].includes(items[index].call.name)) {
        if (!isTaskPlanControl(items[index].call.name)) state.workFailed = true
        const failedIndex = index++
        results[failedIndex] = statusResult('failed', JSON.stringify({ code: 'FINAL_DELIVERY_CLOSEOUT',
          message: 'Tool not executed: the complete final file list was already registered in this batch. Reconcile the plan and answer. For a concrete repair, first clear deliver_files with items:[], then repair, validate and register again.' }))
        await notifySettledStage([failedIndex])
        continue
      }
      if (isTaskPlanControl(items[index].call.name)) {
        await runControl(index++)
        waitingIndexes = collectWaitingIndexes()
        continue
      }
      const mode = items[index].call.name === 'deliver_files' ? 'serial'
        : ctx.tools.executionMode?.(items[index].call.name, items[index].call.args) ?? 'serial'
      const indexes = [index++]
      if (mode !== 'serial' && !deliveryStaged) {
        while (index < items.length && (!results[index] || index === earlyPlan)) {
          if (index === earlyPlan) { index++; continue }
          const { name, args } = items[index].call
          if (isTaskPlanControl(name) || name === 'deliver_files' || ctx.tools.executionMode?.(name, args) !== mode) break
          indexes.push(index++)
        }
      }
      const blockedByUncertainty: number[] = []
      const admitted = indexes.filter(i => {
        const item = items[i]
        if (uncertainOperations.size) {
          const key = operationIdentity(item.call)
          if (uncertainOperations.has(key.operationKey) || key.mutationScopes?.some(s => uncertainScopes.has(s))) {
            results[i] = { ...statusResult('failed', '同批前序操作效果未确认，此操作未执行，请先读取核实。'),
              metadata: { governanceBlocked: true, notExecuted: true } }
            blockedByUncertainty.push(i)
            return false
          }
        }
        return true
      })
      if (blockedByUncertainty.length > 0 && admitted.length === 0) {
        await notifySettledStage(blockedByUncertainty)
      }
      if (mode !== 'readonly' && admitted.length) await beforeMutation?.(admitted.map(i => items[i].call))
      // Each wrapper captures execution errors; every launched sibling finishes.
      await Promise.all(admitted.map(async i => {
        const item = items[i]
        started.add(i)
        const pre = preLaunched?.get(item.call.id)
        const preApprovedMeta = guardianApprovals.get(item.call.id)
        if (preApprovedMeta) {
          try {
            results[i] = await executeRegisteredTool(item, ctx)
          } finally {
            ctx.guardianApprovedCallIds?.delete(item.call.id)
          }
          if (results[i]) {
            results[i] = {
              ...results[i]!,
              metadata: {
                ...(results[i]!.metadata ?? {}),
                guardianApproval: preApprovedMeta,
              },
            }
          }
        } else {
          if (pre && pre.rawArgs === item.call._rawArgs) {
            await ctx.runObserver?.onToolStart?.({ toolCallId: item.call.id, name: item.call.name, args: item.call.args })
            results[i] = (await pre.execute) ?? statusResult('cancelled', 'Tool execution cancelled before start', 'Cancelled')
          } else {
            results[i] = await executeRegisteredTool(item, ctx)
          }
          const initialResult = results[i]
          if (initialResult?.needsConfirmation && initialResult.pendingAction?.guardianEligible === true) {
            const reviewed = await maybeReviewWithGuardian(item, initialResult)
            if (reviewed.approved && reviewed.review) {
              ctx.guardianApprovedCallIds ??= new Set<string>()
              ctx.guardianApprovedCallIds.add(item.call.id)
              try {
                results[i] = await executeRegisteredTool(item, ctx)
              } finally {
                ctx.guardianApprovedCallIds.delete(item.call.id)
              }
              if (results[i]) {
                results[i] = {
                  ...results[i]!,
                  metadata: {
                    ...(results[i]!.metadata ?? {}),
                    guardianApproval: reviewed.review,
                  },
                }
              }
            } else {
              results[i] = reviewed.result
            }
          }
        }
        const result = results[i]!
        if (result.metadata?.unknownEffect === true || (!result.success && (result.change || result.changes?.length || result.metadata?.fileMutationApplied === true))) {
          const key = operationIdentity(item.call)
          uncertainOperations.add(key.operationKey)
          for (const scope of key.mutationScopes ?? []) uncertainScopes.add(scope)
        }
      }))
      for (const i of indexes) if (results[i]?.status !== 'waiting') observeBatchResult(state, items[i].call, results[i]!)
      for (const i of indexes) if (!ctx.parentSessionId && ctx.rootRunId && ctx.turnId && items[i].call.name === 'deliver_files'
        && results[i]?.success && Array.isArray(items[i].call.args.items)) {
        deliveryStaged = (items[i].call.args.items as unknown[]).length > 0
      }
      waitingIndexes = collectWaitingIndexes()
      if (waitingIndexes.length > 0) break
      // Stream settled results for this completed stage once no sibling in the stage parked for approval.
      await notifySettledStage(indexes)
    }
    for (const index of completionTail) {
      if (waitingIndexes.length || ctx.signal?.aborted || shouldStop?.()) break
      if (started.size) {
        const deferred = await deferUnstarted()
        if (deferred) return deferred
      }
      if (deliveryStaged && items[index].call.name !== 'plan_update') {
        results[index] = statusResult('failed', JSON.stringify({ code: 'FINAL_DELIVERY_CLOSEOUT' }))
        await notifySettledStage([index])
        continue
      }
      await runControl(index)
      waitingIndexes = collectWaitingIndexes()
    }
  }

  if (waitingIndexes.length > 0 && !ctx.signal?.aborted) {
    const waitingSet = new Set(waitingIndexes)
    const pendingList: Pending[] = []
    for (const index of waitingIndexes) {
      const pending = pendingFor(items[index], results[index]!)
      // Coalesce only identical pre-execution command prompts in this batch.
      // Never grant the duplicate an approval or enqueue it for later execution.
      if (pending.toolName === 'execute_cmd' && pending.pendingAction?.type === 'confirm_command'
        && pendingList.some(first => first.toolName === pending.toolName && isDeepStrictEqual(first.args, pending.args)
          && isDeepStrictEqual(first.pendingAction, pending.pendingAction))) {
        results[index] = { ...statusResult('interrupted', '同批相同命令已请求确认，此重复调用未执行'), metadata: { notExecuted: true } }
      } else pendingList.push(pending)
    }
    const deferredToolCalls: DeferredRegisteredToolCall[] = []
    for (let index = 0; index < items.length; index++) {
      if (!waitingSet.has(index) && !results[index]) {
        const blocked = blockedPlan(state, items[index].call)
        if (blocked) { results[index] = blocked; continue }
        results[index] = {
          ...statusResult('waiting', '等待同批提问或确认完成后继续执行'),
          metadata: { deferred: true, waitingReason: 'batch_waiting' },
        }
        deferredToolCalls.push({ ...pinned(items[index]), batchIndex: index })
      }
    }
    return { results: results as ToolResult[], pending: pendingList[0], pendingList, deferredToolCalls }
  }
  return {
    results: items.map((_item, index) => results[index]?.status === 'waiting'
      ? statusResult('cancelled', '等待请求已取消', 'Cancelled')
      : results[index] ?? statusResult('cancelled', 'Tool execution cancelled before start', 'Cancelled')),
  }
}
