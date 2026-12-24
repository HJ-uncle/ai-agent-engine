import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  MeshError,
  type MeshApprovalRequest,
  type MeshDispatchEvent,
  type MeshDispatchKind,
  type MeshDispatchRunRecord,
  type MeshDispatchStatus,
  type MeshWorkspaceSyncMode,
} from './types.js'

export interface RemoteExecutionContext {
  runId: string
  sessionId: string
  prompt: string
  agentRole?: string
  kind: MeshDispatchKind
  signal: AbortSignal
  emitDelta: (text: string) => void
  emitToolStart: (toolName: string, metadata?: Record<string, unknown>) => void
  emitToolEnd: (toolName: string, metadata?: Record<string, unknown>) => void
  requestApproval: (input: {
    toolName: string
    summary: string
    riskLevel?: 'low' | 'medium' | 'high'
    payload?: Record<string, unknown>
    timeoutMs?: number
  }) => Promise<{ approved: boolean; reason?: string; decidedByNodeId?: string }>
}

export type MeshTaskExecutor = (ctx: RemoteExecutionContext) => Promise<string>

interface ActiveRunState {
  record: MeshDispatchRunRecord
  events: MeshDispatchEvent[]
  nextSeq: number
  abortController: AbortController
  pendingApprovalResolvers: Map<string, {
    resolve: (decision: { approved: boolean; reason?: string; decidedByNodeId?: string }) => void
    timer: NodeJS.Timeout
  }>
}

const MAX_RETAINED_RUNS = 100
const MAX_EVENTS_PER_RUN = 500
const DEFAULT_APPROVAL_TIMEOUT_MS = 180_000

/**
 * Manages remote execution runs, live event streaming (for SSE / companion view),
 * and bidirectional cross-device approval passthrough.
 */
export class MeshDispatchManager {
  private readonly runs = new Map<string, ActiveRunState>()
  private readonly emitter = new EventEmitter()
  private executor: MeshTaskExecutor

  constructor(executor?: MeshTaskExecutor) {
    this.emitter.setMaxListeners(100)
    this.executor = executor ?? defaultLightweightExecutor
  }

  setExecutor(executor: MeshTaskExecutor): void {
    this.executor = executor
  }

  getActiveRunCount(): number {
    let count = 0
    for (const state of this.runs.values()) {
      if (state.record.status === 'running' || state.record.status === 'waiting-approval' || state.record.status === 'syncing') {
        count += 1
      }
    }
    return count
  }

  private pruneOldRuns(): void {
    if (this.runs.size <= MAX_RETAINED_RUNS) return
    const finished = Array.from(this.runs.values())
      .filter(s => s.record.finishedAt !== undefined)
      .sort((a, b) => (a.record.finishedAt ?? 0) - (b.record.finishedAt ?? 0))
    while (this.runs.size > MAX_RETAINED_RUNS && finished.length > 0) {
      const victim = finished.shift()!
      this.runs.delete(victim.record.runId)
    }
  }

  private pushEvent(state: ActiveRunState, event: Omit<MeshDispatchEvent, 'seq' | 'timestamp' | 'runId'>): MeshDispatchEvent {
    const full: MeshDispatchEvent = {
      seq: state.nextSeq++,
      timestamp: Date.now(),
      runId: state.record.runId,
      ...event,
    }
    state.events.push(full)
    if (state.events.length > MAX_EVENTS_PER_RUN) {
      state.events.splice(0, state.events.length - MAX_EVENTS_PER_RUN)
    }
    state.record.updatedAt = full.timestamp
    this.emitter.emit(`run:${state.record.runId}`, full)
    this.emitter.emit('any', full)
    return full
  }

  /** Start a locally-hosted execution run requested by a remote peer (or self). */
  startLocalExecution(input: {
    runId?: string
    kind: MeshDispatchKind
    sessionId: string
    targetSessionId?: string
    sourceNodeId: string
    targetNodeId: string
    targetDisplayName: string
    leaseEpoch: number
    prompt: string
    agentRole?: string
    workspaceMode: MeshWorkspaceSyncMode
    onFinished?: (record: MeshDispatchRunRecord) => void
  }): MeshDispatchRunRecord {
    const runId = input.runId ?? `mrun_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const now = Date.now()
    const record: MeshDispatchRunRecord = {
      runId,
      kind: input.kind,
      sessionId: input.sessionId,
      targetSessionId: input.targetSessionId ?? input.sessionId,
      sourceNodeId: input.sourceNodeId,
      targetNodeId: input.targetNodeId,
      targetDisplayName: input.targetDisplayName,
      leaseEpoch: input.leaseEpoch,
      prompt: input.prompt,
      agentRole: input.agentRole,
      workspaceMode: input.workspaceMode,
      status: 'running',
      outputText: '',
      pendingApprovals: [],
      startedAt: now,
      updatedAt: now,
    }
    const state: ActiveRunState = {
      record,
      events: [],
      nextSeq: 1,
      abortController: new AbortController(),
      pendingApprovalResolvers: new Map(),
    }
    this.runs.set(runId, state)
    this.pruneOldRuns()
    this.pushEvent(state, { type: 'status', status: 'running' })

    const ctx: RemoteExecutionContext = {
      runId,
      sessionId: record.targetSessionId,
      prompt: input.prompt,
      agentRole: input.agentRole,
      kind: input.kind,
      signal: state.abortController.signal,
      emitDelta: (text: string) => {
        if (!text) return
        record.outputText += text
        this.pushEvent(state, { type: 'delta', text })
      },
      emitToolStart: (toolName, metadata) => {
        this.pushEvent(state, { type: 'tool_start', toolName, metadata })
      },
      emitToolEnd: (toolName, metadata) => {
        this.pushEvent(state, { type: 'tool_end', toolName, metadata })
      },
      requestApproval: async (req) => {
        const approvalId = `appr_${randomUUID().replace(/-/g, '').slice(0, 14)}`
        const approval: MeshApprovalRequest = {
          approvalId,
          runId,
          sessionId: record.targetSessionId,
          toolName: req.toolName,
          summary: req.summary,
          riskLevel: req.riskLevel ?? 'medium',
          payload: req.payload,
          createdAt: Date.now(),
          status: 'pending',
        }
        record.pendingApprovals.push(approval)
        record.status = 'waiting-approval'
        this.pushEvent(state, { type: 'approval_required', status: 'waiting-approval', approval: { ...approval } })

        return new Promise((resolve) => {
          const timeoutMs = req.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
          const timer = setTimeout(() => {
            state.pendingApprovalResolvers.delete(approvalId)
            approval.status = 'expired'
            approval.decidedAt = Date.now()
            approval.reason = '审批超时自动拒绝'
            record.pendingApprovals = record.pendingApprovals.filter(a => a.approvalId !== approvalId)
            if (record.status === 'waiting-approval' && record.pendingApprovals.length === 0) {
              record.status = 'running'
            }
            this.pushEvent(state, { type: 'approval_resolved', approval: { ...approval }, status: record.status })
            resolve({ approved: false, reason: '审批超时自动拒绝' })
          }, timeoutMs)

          const onAbort = () => {
            clearTimeout(timer)
            state.pendingApprovalResolvers.delete(approvalId)
            approval.status = 'denied'
            approval.decidedAt = Date.now()
            approval.reason = '任务已取消'
            record.pendingApprovals = record.pendingApprovals.filter(a => a.approvalId !== approvalId)
            resolve({ approved: false, reason: '任务已取消' })
          }
          state.abortController.signal.addEventListener('abort', onAbort, { once: true })

          state.pendingApprovalResolvers.set(approvalId, {
            timer,
            resolve: (decision) => {
              state.abortController.signal.removeEventListener('abort', onAbort)
              clearTimeout(timer)
              resolve(decision)
            },
          })
        })
      },
    }

    void Promise.resolve()
      .then(() => this.executor(ctx))
      .then((finalText) => {
        if (state.abortController.signal.aborted) {
          record.status = 'cancelled'
          record.finishedAt = Date.now()
          record.durationMs = record.finishedAt - record.startedAt
          this.pushEvent(state, { type: 'cancelled', status: 'cancelled' })
          return
        }
        if (finalText && !record.outputText) {
          record.outputText = finalText
          this.pushEvent(state, { type: 'delta', text: finalText })
        }
        record.status = 'completed'
        record.finishedAt = Date.now()
        record.durationMs = record.finishedAt - record.startedAt
        this.pushEvent(state, { type: 'completed', status: 'completed', text: record.outputText })
      })
      .catch((error) => {
        if (state.abortController.signal.aborted) {
          record.status = 'cancelled'
          record.finishedAt = Date.now()
          record.durationMs = record.finishedAt - record.startedAt
          this.pushEvent(state, { type: 'cancelled', status: 'cancelled' })
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        record.status = 'failed'
        record.error = message
        record.finishedAt = Date.now()
        record.durationMs = record.finishedAt - record.startedAt
        this.pushEvent(state, { type: 'failed', status: 'failed', error: message })
      })
      .finally(() => {
        input.onFinished?.(this.snapshotRecord(record))
      })

    return this.snapshotRecord(record)
  }

  /** Track a mirrored remote run initiated from this node so local UI can observe & approve seamlessly. */
  registerRemoteMirror(record: MeshDispatchRunRecord): MeshDispatchRunRecord {
    const existing = this.runs.get(record.runId)
    if (existing) {
      existing.record = { ...record, pendingApprovals: [...record.pendingApprovals] }
      return this.snapshotRecord(existing.record)
    }
    const state: ActiveRunState = {
      record: { ...record, pendingApprovals: [...record.pendingApprovals] },
      events: [],
      nextSeq: 1,
      abortController: new AbortController(),
      pendingApprovalResolvers: new Map(),
    }
    this.runs.set(record.runId, state)
    this.pruneOldRuns()
    return this.snapshotRecord(state.record)
  }

  /** Apply an event streamed from the remote peer into the local mirror state. */
  ingestRemoteEvent(runId: string, event: MeshDispatchEvent): void {
    const state = this.runs.get(runId)
    if (!state) return
    if (event.type === 'delta' && event.text) {
      state.record.outputText += event.text
    }
    if (event.status) {
      state.record.status = event.status
    }
    if (event.type === 'approval_required' && event.approval) {
      const exists = state.record.pendingApprovals.some(a => a.approvalId === event.approval!.approvalId)
      if (!exists) state.record.pendingApprovals.push(event.approval)
      state.record.status = 'waiting-approval'
    }
    if (event.type === 'approval_resolved' && event.approval) {
      state.record.pendingApprovals = state.record.pendingApprovals.filter(
        a => a.approvalId !== event.approval!.approvalId,
      )
      if (state.record.pendingApprovals.length === 0 && state.record.status === 'waiting-approval') {
        state.record.status = 'running'
      }
    }
    if (event.type === 'completed' || event.type === 'failed' || event.type === 'cancelled') {
      state.record.status = event.type
      if (event.error) state.record.error = event.error
      if (event.text && !state.record.outputText) state.record.outputText = event.text
      state.record.finishedAt = event.timestamp
      state.record.durationMs = state.record.finishedAt - state.record.startedAt
    }
    state.record.updatedAt = event.timestamp
    state.events.push(event)
    if (state.events.length > MAX_EVENTS_PER_RUN) {
      state.events.splice(0, state.events.length - MAX_EVENTS_PER_RUN)
    }
    this.emitter.emit(`run:${runId}`, event)
    this.emitter.emit('any', event)
  }

  resolveApproval(input: {
    runId: string
    approvalId: string
    approved: boolean
    reason?: string
    decidedByNodeId: string
  }): MeshApprovalRequest {
    const state = this.runs.get(input.runId)
    if (!state) {
      throw new MeshError('DISPATCH_NOT_FOUND', `未找到远程执行任务 ${input.runId}。`, 404)
    }
    const idx = state.record.pendingApprovals.findIndex(a => a.approvalId === input.approvalId)
    if (idx < 0) {
      throw new MeshError('APPROVAL_NOT_FOUND', `未找到待审批项 ${input.approvalId}（可能已处理或过期）。`, 404)
    }
    const approval = state.record.pendingApprovals[idx]
    approval.status = input.approved ? 'approved' : 'denied'
    approval.decidedByNodeId = input.decidedByNodeId
    approval.decidedAt = Date.now()
    approval.reason = input.reason
    state.record.pendingApprovals.splice(idx, 1)
    if (state.record.pendingApprovals.length === 0 && state.record.status === 'waiting-approval') {
      state.record.status = 'running'
    }
    const resolver = state.pendingApprovalResolvers.get(input.approvalId)
    if (resolver) {
      state.pendingApprovalResolvers.delete(input.approvalId)
      resolver.resolve({
        approved: input.approved,
        reason: input.reason,
        decidedByNodeId: input.decidedByNodeId,
      })
    }
    this.pushEvent(state, {
      type: 'approval_resolved',
      status: state.record.status,
      approval: { ...approval },
    })
    return { ...approval }
  }

  cancel(runId: string): MeshDispatchRunRecord {
    const state = this.runs.get(runId)
    if (!state) {
      throw new MeshError('DISPATCH_NOT_FOUND', `未找到执行任务 ${runId}。`, 404)
    }
    if (!state.record.finishedAt) {
      state.abortController.abort()
      state.record.status = 'cancelled'
      state.record.finishedAt = Date.now()
      state.record.durationMs = state.record.finishedAt - state.record.startedAt
      this.pushEvent(state, { type: 'cancelled', status: 'cancelled' })
    }
    return this.snapshotRecord(state.record)
  }

  getRun(runId: string): MeshDispatchRunRecord | null {
    const state = this.runs.get(runId)
    return state ? this.snapshotRecord(state.record) : null
  }

  getEvents(runId: string, afterSeq = 0): MeshDispatchEvent[] {
    const state = this.runs.get(runId)
    if (!state) return []
    return state.events.filter(e => e.seq > afterSeq)
  }

  listRuns(): MeshDispatchRunRecord[] {
    return Array.from(this.runs.values())
      .map(s => this.snapshotRecord(s.record))
      .sort((a, b) => b.startedAt - a.startedAt)
  }

  subscribe(runId: string, listener: (event: MeshDispatchEvent) => void): () => void {
    const key = `run:${runId}`
    this.emitter.on(key, listener)
    return () => {
      this.emitter.off(key, listener)
    }
  }

  private snapshotRecord(r: MeshDispatchRunRecord): MeshDispatchRunRecord {
    return {
      ...r,
      pendingApprovals: r.pendingApprovals.map(a => ({ ...a })),
    }
  }
}

/**
 * Default lightweight local executor for remote dispatched turns when no custom runner is attached.
 * Executes safely without blocking on external model credentials, while honoring cancellation and
 * emitting structured progress events.
 */
async function defaultLightweightExecutor(ctx: RemoteExecutionContext): Promise<string> {
  ctx.emitToolStart('mesh.context_ready', { sessionId: ctx.sessionId, kind: ctx.kind, agentRole: ctx.agentRole })
  if (ctx.signal.aborted) return ''
  const roleTag = ctx.agentRole ? `[${ctx.agentRole}] ` : ''
  const header = `${roleTag}已在远端节点接管会话 ${ctx.sessionId} 并完成任务受理：\n`
  ctx.emitDelta(header)
  ctx.emitDelta(ctx.prompt.trim())
  ctx.emitToolEnd('mesh.context_ready', { ok: true })
  return `${header}${ctx.prompt.trim()}`
}
