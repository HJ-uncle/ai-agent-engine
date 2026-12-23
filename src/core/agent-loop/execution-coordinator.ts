import type { AgentContext, ToolResult } from '../agent-context/index.js'
import { isTaskPlanControl } from '../task-plan/control.js'
import { GovernanceJournal } from './governance-journal.js'
import type { GovernanceMode } from './execution-governor.js'
import { operationIdentity, toolFailureLimit } from './tool-progress.js'
import { executeRegisteredTool, executeToolBatch, type BatchExecution, type BatchPlanState, type RegisteredToolCall, type ToolBatchSettledCallback } from './tool-batch.js'

type Call = RegisteredToolCall['call']
type Dispatch =
  | { kind: 'approved'; item: RegisteredToolCall; resume: NonNullable<AgentContext['resumeToolCall']> }
  | { kind: 'deferred'; items: RegisteredToolCall[]; prior: BatchPlanState }
  | { kind: 'ordinary'; items: RegisteredToolCall[]; offered?: ReadonlySet<string>; revision?: number | null; block: (call: Call) => string | null | undefined }

/** One coordinator per execution attempt. Tool registration and durable history stay with ReAct. */
export class ExecutionCoordinator {
  failureStop?: string

  private constructor(readonly journal: GovernanceJournal) {
    if (journal.tracker.failureBudgetReached()) this.failureStop = 'Tool failure or repetition limit exceeded'
  }

  static async restore(ctx: AgentContext, mode: GovernanceMode, resuming: boolean) {
    return new ExecutionCoordinator(await GovernanceJournal.open(ctx, mode,
      resuming || !!ctx.executionContinuation || !!ctx.resumeDeferredToolCalls?.length))
  }

  async finalize(ctx: AgentContext, succeeded: boolean) {
    if (succeeded && !ctx.parentSessionId) {
      await this.journal.clear().catch(error => ctx.logger.warn({ err: error }, 'Governance checkpoint cleanup failed'))
    }
  }

  private beforeMutation = (calls: Call[]) => this.journal.begin(calls)

  async dispatch(ctx: AgentContext, request: Dispatch,
    interrupt?: Parameters<typeof executeToolBatch>[3],
    onToolSettled?: ToolBatchSettledCallback,
    shouldStop?: () => boolean): Promise<BatchExecution> {
    const admit = (call: Call) => this.failureStop ?? this.journal.governor.admission(
      operationIdentity(call), ctx.tools.executionMode?.(call.name, call.args) !== 'readonly')
    if (request.kind === 'approved') {
      const { item, resume } = request
      if (resume.decision !== 'approved' || resume.toolCall !== item.call) throw new Error('Mismatched approval')
      const refusal = admit(item.call)
      if (!ctx.signal?.aborted && refusal) return { results: [{ success: false, status: 'failed', output: refusal,
        metadata: { governanceBlocked: true, notExecuted: true } }] }
      if (!ctx.signal?.aborted && ctx.tools.executionMode?.(item.call.name, item.call.args) !== 'readonly') {
        await this.beforeMutation([item.call])
      }
      // A claimed approval is single-use. Do not send it through batch preflight a second time.
      const result = await executeRegisteredTool(item, { ...ctx, resumeToolCall: resume, approvedToolCallId: item.call.id })
      return { results: [result.needsConfirmation || result.status === 'waiting'
        ? { ...result, needsConfirmation: false, status: 'failed', success: false, output: '审批后策略仍未允许执行：' + result.output }
        : result] }
    }
    if (request.kind === 'deferred') {
      // Deferred siblings retain plan evidence, never the approved call's permission.
      const context = { ...ctx, resumeToolCall: undefined, resumeToolCalls: undefined,
        resumeDeferredToolCalls: undefined, approvedToolCallId: undefined }
      return executeToolBatch(request.items, context, undefined, interrupt,
        undefined, undefined, admit, request.prior, this.beforeMutation, onToolSettled, shouldStop)
    }
    // Ordinary calls are filtered before plan pinning. Keep original indexes for parking and history.
    const runnable: RegisteredToolCall[] = []
    const indexes: number[] = []
    const results: ToolResult[] = []
    const prior: BatchPlanState = {}
    const preBlockedIndexes: number[] = []
    request.items.forEach((item, index) => {
      const deterministic = request.block(item.call)
      const reason = deterministic || admit(item.call)
      if (!reason) {
        runnable.push(item)
        indexes.push(index)
        return
      }
      if (!isTaskPlanControl(item.call.name)) prior.workFailed = true
      results[index] = { success: false, status: 'failed', output: reason, error: reason, durationMs: 0,
        ...(!deterministic ? { metadata: { governanceBlocked: true } } : {}) }
      preBlockedIndexes.push(index)
    })
    if (!runnable.length) return { results, yieldedForUserInput: false }
    if (onToolSettled && preBlockedIndexes.length > 0) {
      await onToolSettled(preBlockedIndexes.map(index => ({ index, result: results[index] })))
    }
    const batch = await executeToolBatch(runnable, ctx, request.offered, interrupt,
      undefined, request.revision, undefined, prior, this.beforeMutation,
      onToolSettled ? entries => onToolSettled(entries.map(({ index, result }) => ({ index: indexes[index], result }))) : undefined, shouldStop)
    batch.results.forEach((result, i) => { results[indexes[i]] = result })
    return { ...batch, results, deferredToolCalls: batch.deferredToolCalls?.map(item => ({ ...item,
      batchIndex: indexes[item.batchIndex] })) }
  }

  // Run-local and independent of projected/compacted history. Reading another
  // page, running a command or rewriting the plan is not a new milestone.
  reported = false
  private lastBlocker?: string

  report() {
    this.reported = true
  }

  get reportHint() {
    if (!this.reported || this.journal.warnings().length) return undefined
    return '当前阶段已汇报。继续工具操作时不要重复说明；最终回答仍须完整。'
  }

  private observe(calls: Call[], results: ToolResult[]) {
    const { tracker, governor, logicalId } = this.journal
    const id = String(++this.journal.round)
    const result = tracker.observeBatch({ calls, results, phase: 'settled', revision: 0,
      runId: logicalId, decisionRoundId: id, batchId: id, persistence: 'confirmed' })
    if (result.kind === 'duplicate') return 0
    const evidence = result.observation.evidence
    const blocker = evidence.find(e => e.errorFingerprint)?.errorFingerprint
    if (evidence.some(e => !e.blocked && !e.unknownEffect && (e.kind === 'progress' || (e.kind === 'evidence' && e.afterVersion)))) {
      this.reported = false
      this.lastBlocker = undefined
    }
    if (blocker && blocker !== this.lastBlocker) {
      this.lastBlocker = blocker
      this.reported = false
    }
    const decision = governor.observe(result.observation)
    if (decision.notice) {
      const kind = governor.unknownCount ? 'verify' : decision.action === 'continue' ? 'reconciled' : decision.action
      this.journal.queue(kind, decision.notice)
    }
    return result.globalConsecutiveFailures
  }

  /** Only confirmed receipts advance the checkpoint. Governance refusals are not tool failures. */
  settle = async (registered: RegisteredToolCall[], batch: BatchExecution) => {
    const completed = registered.flatMap((item, index) => {
      const result = batch.results[index]
      return result.status === 'waiting' || result.needsConfirmation || (result.metadata?.notExecuted && !result.metadata.governanceBlocked)
        ? [] : [{ call: item.call, result }]
    })
    const count = completed.length ? this.observe(completed.map(x => x.call), completed.map(x => x.result)) : 0
    if (count >= toolFailureLimit()) this.failureStop = 'Tool failure or repetition limit exceeded'
    await this.journal.save()
  }
}
