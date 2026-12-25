import { commandJobs as defaultCommandJobs, type CommandJobManager } from '../../core/command-jobs/index.js'
import type { CommandJobScope, CommandOutputDeltaEvent } from '../../core/command-jobs/types.js'
import { onAgentLifecycleEvent, type AgentLifecycleEvent } from '../../core/runtime-events.js'
import { onCronNotificationCreated, onCronRunUpdated } from '../../scheduler/cron-events.js'
import {
  mcpElicitationBroker as defaultElicitationBroker,
  type McpElicitationBroker,
  type McpGlobalElicitationRequestEvent,
} from '../../tools/mcp/elicitation-broker.js'
import {
  mcpSessionPool as defaultSessionPool,
  type McpGlobalServerEvent,
  type McpSessionPool,
} from '../../tools/mcp/session-pool.js'
import {
  RPC_ERROR_CODES,
  RpcError,
  type CommandOutputDeltaNotification,
  type McpElicitationRequestNotification,
  type McpServerEventNotification,
  type RpcNotificationMethod,
  type SubagentLifecycleNotification,
} from './protocol.js'

export const DEFAULT_COMMAND_OUTPUT_BATCH_MS = 16

export interface RpcNotificationTarget {
  readonly id: string
  readonly authenticated: boolean
  isWritable(): boolean
  acceptsNotification(method: RpcNotificationMethod): boolean
  sendNotification<TParams>(method: RpcNotificationMethod, params: TParams): void
}

interface PendingDeltaBatchEntry {
  stream: 'stdout' | 'stderr' | 'pty'
  chunk: string
  offset: number
  eof?: boolean
  exitCode?: number | null
}

interface CommandJobClientSubscription {
  jobId: string
  sessionId?: string
  unsubscribe: () => void
  pending: PendingDeltaBatchEntry[]
  timer: ReturnType<typeof setTimeout> | null
  lastStream: 'stdout' | 'stderr' | 'pty'
  lastOffset: number
  closed: boolean
}

export interface RpcNotificationHubOptions {
  getClients: () => Iterable<RpcNotificationTarget>
  elicitationBroker?: McpElicitationBroker
  sessionPool?: McpSessionPool
  commandJobs?: CommandJobManager
  batchIntervalMs?: number
}

function mapAgentLifecycleToSubagentNotification(
  event: AgentLifecycleEvent,
): SubagentLifecycleNotification | null {
  const payload = (event.payload ?? {}) as Record<string, unknown>
  // Ignore main root-agent events; only forward subagent (or untyped test) lifecycle events.
  if (payload.kind === 'main') return null

  const runId =
    typeof payload.runId === 'string' && payload.runId.length > 0
      ? payload.runId
      : event.sessionId
  const parentSessionId =
    typeof payload.parentSessionId === 'string' && payload.parentSessionId.length > 0
      ? payload.parentSessionId
      : event.sessionId
  const childSessionId =
    typeof payload.childSessionId === 'string' && payload.childSessionId.length > 0
      ? payload.childSessionId
      : undefined
  const status =
    typeof payload.status === 'string' && payload.status.length > 0
      ? payload.status
      : event.type === 'agent.started'
        ? 'running'
        : event.type === 'agent.completed'
          ? 'succeeded'
          : event.type === 'agent.cancelled'
            ? 'cancelled'
            : 'failed'
  const phase = typeof payload.phase === 'string' && payload.phase.length > 0 ? payload.phase : event.type
  let error: string | undefined
  if (typeof payload.error === 'string' && payload.error.length > 0) {
    error = payload.error
  } else if (
    payload.error &&
    typeof payload.error === 'object' &&
    'message' in payload.error &&
    typeof (payload.error as { message?: unknown }).message === 'string'
  ) {
    error = (payload.error as { message: string }).message
  }
  const timestamp = typeof payload.timestamp === 'number' ? payload.timestamp : Date.now()

  return {
    runId,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(childSessionId ? { childSessionId } : {}),
    status,
    phase,
    ...(error ? { error } : {}),
    timestamp,
  }
}

export class RpcNotificationHub {
  private readonly getClients: () => Iterable<RpcNotificationTarget>
  private readonly elicitationBroker: McpElicitationBroker
  private readonly sessionPool: McpSessionPool
  private readonly commandJobs: CommandJobManager
  private readonly batchIntervalMs: number
  private readonly globalUnsubscribers: Array<() => void> = []
  private readonly clientCommandSubs = new Map<string, Map<string, CommandJobClientSubscription>>()
  private disposed = false

  constructor(options: RpcNotificationHubOptions) {
    this.getClients = options.getClients
    this.elicitationBroker = options.elicitationBroker ?? defaultElicitationBroker
    this.sessionPool = options.sessionPool ?? defaultSessionPool
    this.commandJobs = options.commandJobs ?? defaultCommandJobs
    this.batchIntervalMs = Math.max(1, options.batchIntervalMs ?? DEFAULT_COMMAND_OUTPUT_BATCH_MS)
  }

  start(): void {
    if (this.globalUnsubscribers.length > 0 || this.disposed) return

    this.globalUnsubscribers.push(
      onAgentLifecycleEvent(event => {
        if (this.disposed) return
        const mapped = mapAgentLifecycleToSubagentNotification(event)
        if (!mapped) return
        this.broadcast('subagent.lifecycle', mapped)
      }),
    )

    this.globalUnsubscribers.push(
      this.elicitationBroker.onGlobalRequest((event: McpGlobalElicitationRequestEvent) => {
        if (this.disposed) return
        const payload: McpElicitationRequestNotification = {
          requestId: event.requestId,
          serverId: event.serverId,
          serverName: event.serverName,
          sessionId: event.sessionId,
          ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
          message: event.message,
          ...(event.requestedSchema ? { requestedSchema: event.requestedSchema } : {}),
          expiresAt: event.expiresAt,
        }
        this.broadcast('mcp.elicitation.request', payload)
      }),
    )

    this.globalUnsubscribers.push(
      this.sessionPool.onGlobalServerEvent((event: McpGlobalServerEvent) => {
        if (this.disposed) return
        const payload: McpServerEventNotification = {
          serverId: event.serverId,
          ...(event.serverName ? { serverName: event.serverName } : {}),
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
          event: event.event,
          timestamp: event.timestamp,
        }
        this.broadcast('mcp.server.event', payload)
      }),
    )

    this.globalUnsubscribers.push(
      onCronRunUpdated(event => {
        if (this.disposed || event.tenantId !== 'default') return
        this.broadcast('cron.run.updated', {
          runId: event.runId,
          jobId: event.jobId,
          jobName: event.jobName,
          status: event.status,
          triggerKind: event.triggerKind,
          sessionId: event.sessionId,
          ...(event.rootRunId ? { rootRunId: event.rootRunId } : {}),
          ...(event.archivedAt !== undefined ? { archivedAt: event.archivedAt } : {}),
          updatedAt: event.updatedAt,
        })
      }),
    )

    this.globalUnsubscribers.push(
      onCronNotificationCreated(event => {
        if (this.disposed || event.tenantId !== 'default') return
        this.broadcast('cron.notification.created', {
          notification: event.notification,
          unreadCount: event.unreadCount,
        })
      }),
    )
  }

  broadcast<TParams>(method: RpcNotificationMethod, params: TParams): void {
    if (this.disposed) return
    for (const client of this.getClients()) {
      if (!client.authenticated || !client.isWritable()) continue
      if (!client.acceptsNotification(method)) continue
      try {
        client.sendNotification(method, params)
      } catch {
        // Ignore broken pipes; socket close handler will clean up the client.
      }
    }
  }

  async subscribeCommandJob(
    client: RpcNotificationTarget,
    jobId: string,
    options?: { sessionId?: string; tenantId?: string },
  ): Promise<{ ok: true; jobId: string; subscribed: true }> {
    if (this.disposed) {
      throw new RpcError(RPC_ERROR_CODES.INTERNAL_ERROR, 'RPC server is shutting down')
    }

    let clientSubs = this.clientCommandSubs.get(client.id)
    if (!clientSubs) {
      clientSubs = new Map()
      this.clientCommandSubs.set(client.id, clientSubs)
    }

    const existing = clientSubs.get(jobId)
    if (existing && !existing.closed) {
      return { ok: true, jobId, subscribed: true }
    }

    const tenantId = options?.tenantId?.trim() || 'default'
    let resolvedSessionId = options?.sessionId?.trim() || undefined
    let scope: CommandJobScope | undefined = resolvedSessionId
      ? { tenantId, sessionId: resolvedSessionId }
      : undefined

    if (!resolvedSessionId) {
      try {
        const active = await this.commandJobs.listActiveForTenant(tenantId)
        const found = active.find(job => job.jobId === jobId)
        if (found) {
          resolvedSessionId = found.sessionId
          scope = {
            tenantId,
            sessionId: found.sessionId,
            ...(found.workspaceRoot ? { workspaceRoot: found.workspaceRoot } : {}),
          }
        }
      } catch {
        // Fall back to direct subscribeOutput lookup.
      }
    }

    const sub: CommandJobClientSubscription = {
      jobId,
      sessionId: resolvedSessionId,
      unsubscribe: () => {},
      pending: [],
      timer: null,
      lastStream: 'stdout',
      lastOffset: 0,
      closed: false,
    }

    const flush = (): void => {
      if (sub.timer) {
        clearTimeout(sub.timer)
        sub.timer = null
      }
      if (sub.pending.length === 0) return
      const entries = sub.pending.splice(0, sub.pending.length)
      if (!client.isWritable() || this.disposed) {
        this.unsubscribeCommandJob(client.id, jobId)
        return
      }
      for (const entry of entries) {
        const notification: CommandOutputDeltaNotification = {
          jobId: sub.jobId,
          ...(sub.sessionId ? { sessionId: sub.sessionId } : {}),
          stream: entry.stream,
          chunk: entry.chunk,
          offset: entry.offset,
          ...(entry.eof !== undefined ? { eof: entry.eof } : {}),
          ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
        }
        try {
          client.sendNotification('command.output.delta', notification)
        } catch {
          this.unsubscribeCommandJob(client.id, jobId)
          return
        }
      }
    }

    const scheduleFlush = (): void => {
      if (sub.timer || sub.closed) return
      sub.timer = setTimeout(() => {
        sub.timer = null
        flush()
      }, this.batchIntervalMs)
      sub.timer.unref?.()
    }

    const onDelta = (event: CommandOutputDeltaEvent): void => {
      if (sub.closed || this.disposed) return
      sub.lastStream = event.stream
      sub.lastOffset = event.offset
      const last = sub.pending[sub.pending.length - 1]
      if (last && last.stream === event.stream && last.eof !== true) {
        last.chunk += event.delta
        last.offset = event.offset
      } else {
        sub.pending.push({
          stream: event.stream,
          chunk: event.delta,
          offset: event.offset,
        })
      }
      scheduleFlush()
    }

    try {
      sub.unsubscribe = this.commandJobs.subscribeOutput(jobId, onDelta, scope, {
        flushIntervalMs: this.batchIntervalMs,
        onComplete: finalJob => {
          if (sub.closed || this.disposed) return
          const last = sub.pending[sub.pending.length - 1]
          if (last && last.eof !== true) {
            last.eof = true
            last.exitCode = finalJob.exitCode
          } else {
            sub.pending.push({
              stream: sub.lastStream,
              chunk: '',
              offset: sub.lastOffset,
              eof: true,
              exitCode: finalJob.exitCode,
            })
          }
          flush()
        },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new RpcError(RPC_ERROR_CODES.NOT_FOUND, message)
    }

    clientSubs.set(jobId, sub)
    return { ok: true, jobId, subscribed: true }
  }

  unsubscribeCommandJob(
    clientId: string,
    jobId: string,
  ): { ok: true; jobId: string; subscribed: false } {
    const clientSubs = this.clientCommandSubs.get(clientId)
    const sub = clientSubs?.get(jobId)
    if (sub) {
      sub.closed = true
      if (sub.timer) {
        clearTimeout(sub.timer)
        sub.timer = null
      }
      sub.pending.length = 0
      try {
        sub.unsubscribe()
      } catch {
        // Ignore unsubscribe failures during teardown.
      }
      clientSubs!.delete(jobId)
      if (clientSubs!.size === 0) {
        this.clientCommandSubs.delete(clientId)
      }
    }
    return { ok: true, jobId, subscribed: false }
  }

  cleanupClient(clientId: string): void {
    const clientSubs = this.clientCommandSubs.get(clientId)
    if (!clientSubs) return
    for (const jobId of [...clientSubs.keys()]) {
      this.unsubscribeCommandJob(clientId, jobId)
    }
    this.clientCommandSubs.delete(clientId)
  }

  get activeCommandSubscriptionCount(): number {
    let total = 0
    for (const subs of this.clientCommandSubs.values()) {
      total += subs.size
    }
    return total
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true

    for (const clientId of [...this.clientCommandSubs.keys()]) {
      this.cleanupClient(clientId)
    }
    this.clientCommandSubs.clear()

    while (this.globalUnsubscribers.length > 0) {
      const unsub = this.globalUnsubscribers.pop()
      try {
        unsub?.()
      } catch {
        // Ignore listener cleanup failures during shutdown.
      }
    }
  }
}
