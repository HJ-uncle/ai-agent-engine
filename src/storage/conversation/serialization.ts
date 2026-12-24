import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'
import type { ConversationHistory } from '../../core/agent-context/types.js'
import { forwardConversationOrigin } from './jsonl-origin.js'

interface HistoryQueue {
  barrier?: Promise<void>
  sessions: Map<string, Promise<void>>
}
const queues = new Map<string, HistoryQueue>()
const held = new AsyncLocalStorage<{ key: string; sessionId?: string; active: boolean }>()
const generations = new Map<string, number>()
const mutations = new Set<string>()
export type CompressionAbortCode = 'HISTORY_COMPRESSION_CONFLICT' | 'HISTORY_COMPRESSION_PREEMPTED'
interface CompressionLease {
  key: string
  settled: Promise<void>
  controller: AbortController
  preemptible: boolean
  committed: boolean
}
const activeCompression = new AsyncLocalStorage<CompressionLease>()
const compressions = new Map<string, Set<CompressionLease>>()
export function isCompressionPreemptedError(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'HISTORY_COMPRESSION_PREEMPTED'
}
const generationKey = (tenantId: string, sessionId: string) => `${path.resolve(process.env.DATA_DIR ?? './data/agent.db')}\0${tenantId}\0${sessionId}`

export function isSessionHistoryMutating(tenantId: string, sessionId: string): boolean {
  return mutations.has(generationKey(tenantId, sessionId))
}

/** Block new runs while child cancellation settles without holding their history lock. */
export async function withSessionHistoryMutation<T>(tenantId: string, sessionId: string, action: () => Promise<T>): Promise<T> {
  const key = generationKey(tenantId, sessionId)
  await withSessionHistoryLock(tenantId, sessionId, async () => {
    if (mutations.has(key)) throw Object.assign(new Error('Session history is being changed; retry after it completes'), { statusCode: 409 })
    mutations.add(key)
    cancelSessionCompressions(key)
  })
  try { return await action() }
  finally { await withSessionHistoryLock(tenantId, sessionId, async () => { mutations.delete(key) }) }
}

export function invalidateSessionHistory(tenantId: string, sessionId: string): void {
  const key = generationKey(tenantId, sessionId)
  generations.set(key, (generations.get(key) ?? 0) + 1)
  cancelSessionCompressions(key)
}

function cancelSessionCompressions(key: string): void {
  for (const lease of compressions.get(key) ?? []) lease.controller.abort(Object.assign(
    new Error('Session history was changed; compression was not committed'), { code: 'HISTORY_COMPRESSION_CONFLICT' }))
}

/** Preempt only uncommitted post-turn maintenance compressions for this session. */
export function preemptSessionPostTurnCompression(tenantId: string, sessionId: string): boolean {
  const key = generationKey(tenantId, sessionId)
  let preempted = false
  for (const lease of compressions.get(key) ?? []) {
    if (!lease.preemptible || lease.committed || lease.controller.signal.aborted) continue
    lease.controller.abort(Object.assign(
      new Error('Post-turn compaction preempted by incoming turn'),
      { code: 'HISTORY_COMPRESSION_PREEMPTED' },
    ))
    preempted = true
  }
  return preempted
}

/** Atomically cross the non-cancellable commit point for the active compression lease. */
export function tryEnterCompressionCommit(ctx: { tenantId: string; sessionId: string; signal?: AbortSignal }): void {
  assertCompressionContext(ctx)
  const key = generationKey(ctx.tenantId, ctx.sessionId)
  const lease = activeCompression.getStore()
  if (lease && lease.key === key) {
    if (lease.controller.signal.aborted) {
      throw lease.controller.signal.reason ?? Object.assign(new Error('Compression cancelled'), { name: 'AbortError' })
    }
    lease.committed = true
  }
}

/** Summary generation never grants a stale or cancelled writer a commit. */
export function assertCompressionContext(ctx: { tenantId: string; sessionId: string; signal?: AbortSignal }): void {
  if (ctx.signal?.aborted) throw ctx.signal.reason ?? Object.assign(new Error('Compression cancelled'), { name: 'AbortError' })
  if (isSessionHistoryMutating(ctx.tenantId, ctx.sessionId))
    throw Object.assign(new Error('Session history is being changed; compression was not committed'), { code: 'HISTORY_COMPRESSION_CONFLICT' })
}

export function isSessionHistoryCompressing(tenantId: string, sessionId: string): boolean {
  return Boolean(compressions.get(generationKey(tenantId, sessionId))?.size)
}

/** A new turn waits only for its own maintenance, never while holding tenant SQL ownership. */
export async function waitForSessionHistoryCompression(tenantId: string, sessionId: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const pending = [...(compressions.get(generationKey(tenantId, sessionId)) ?? [])].map(lease => lease.settled)
  if (!pending.length) return
  await new Promise<void>((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal?.reason ?? new Error('Admission cancelled')) }
    const cleanup = () => signal?.removeEventListener('abort', abort)
    signal?.addEventListener('abort', abort, { once: true })
    void Promise.all(pending).then(() => { cleanup(); resolve() })
    if (signal?.aborted) abort()
  })
}

/** Keep same-session admission ordered while summary generation releases the tenant lock. */
export async function withSessionHistoryCompression<T>(
  ctx: { tenantId: string; sessionId: string; signal?: AbortSignal },
  action: (signal: AbortSignal) => Promise<T>,
  options?: { preemptible?: boolean },
): Promise<T> {
  const key = generationKey(ctx.tenantId, ctx.sessionId)
  const existing = activeCompression.getStore()
  // Reuse the outer lease on nested entry (e.g. autoCompactSession -> history.compress)
  // so preempting or crossing the commit point applies atomically to a single owner.
  if (existing && existing.key === key) {
    const forward = ctx.signal && ctx.signal !== existing.controller.signal ? ctx.signal : undefined
    const abort = () => existing.controller.abort(forward?.reason ?? new Error('Compression cancelled'))
    forward?.addEventListener('abort', abort, { once: true })
    if (forward?.aborted) abort()
    try {
      assertCompressionContext({ ...ctx, signal: existing.controller.signal })
      return await action(existing.controller.signal)
    } finally {
      forward?.removeEventListener('abort', abort)
    }
  }
  const controller = new AbortController()
  let release!: () => void
  const settled = new Promise<void>(resolve => { release = resolve })
  const lease: CompressionLease = { key, settled, controller, preemptible: Boolean(options?.preemptible), committed: false }
  await withSessionHistoryLock(ctx.tenantId, ctx.sessionId, async () => {
    assertCompressionContext(ctx)
    const pending = compressions.get(key) ?? new Set<CompressionLease>()
    pending.add(lease); compressions.set(key, pending)
  })
  const abort = () => controller.abort(ctx.signal?.reason ?? new Error('Compression cancelled'))
  ctx.signal?.addEventListener('abort', abort, { once: true })
  if (ctx.signal?.aborted) abort()
  try {
    controller.signal.throwIfAborted()
    return await activeCompression.run(lease, () => action(controller.signal))
  }
  finally {
    ctx.signal?.removeEventListener('abort', abort)
    await withSessionHistoryLock(ctx.tenantId, ctx.sessionId, async () => {
      const pending = compressions.get(key)
      pending?.delete(lease)
      if (!pending?.size) compressions.delete(key)
      release()
    })
  }
}

/** Only model waiting can be abandoned; dispatched storage commits must settle truthfully. */
export async function awaitCompressionSummary<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted()
  const operation = action()
  if (!signal) return operation
  return new Promise<T>((resolve, reject) => {
    const cancelled = () => { cleanup(); reject(signal.reason) }
    const cleanup = () => signal.removeEventListener('abort', cancelled)
    signal.addEventListener('abort', cancelled, { once: true })
    void operation.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
    if (signal.aborted) cancelled()
  })
}

/** Cancellation still persists tool outcomes. Destructive edits invalidate old writers. */
export function bindHistoryGeneration(history: ConversationHistory, tenantId: string, sessionId: string): ConversationHistory {
  const key = generationKey(tenantId, sessionId)
  const generation = generations.get(key) ?? 0
  return forwardConversationOrigin(history, new Proxy(history, { get(target, property) {
    const method = Reflect.get(target, property)
    if (property === 'append') return (...args: Parameters<ConversationHistory['append']>) => withSessionHistoryLock(tenantId, sessionId, () => {
      if ((generations.get(key) ?? 0) !== generation) throw new Error('History was changed; this run may no longer append')
      return target.append(...args)
    })
    if (property === 'appendIfActiveToolCallAnchor' && typeof method === 'function')
      return (...args: Parameters<NonNullable<ConversationHistory['appendIfActiveToolCallAnchor']>>) => withSessionHistoryLock(tenantId, sessionId, () => {
        if ((generations.get(key) ?? 0) !== generation) throw new Error('History was changed; this run may no longer append')
        return target.appendIfActiveToolCallAnchor!(...args)
      })
    if (property === 'appendAdmissionUser' && typeof method === 'function')
      return (...args: Parameters<NonNullable<ConversationHistory['appendAdmissionUser']>>) => withSessionHistoryLock(tenantId, sessionId, () => {
        if ((generations.get(key) ?? 0) !== generation) throw new Error('History was changed; this run may no longer append')
        return target.appendAdmissionUser!(...args)
      })
    if (property === 'installPrefixCompaction' && typeof method === 'function')
      return (...args: Parameters<NonNullable<ConversationHistory['installPrefixCompaction']>>) => {
        if ((generations.get(key) ?? 0) !== generation) return Promise.resolve({ installed: false as const, reason: 'prefix_mutated' as const })
        return target.installPrefixCompaction!(...args)
      }
    return typeof method === 'function' ? method.bind(target) : method
  } }))
}

/** ID-only history mutations require tenant scope; all backends share this lock. */
export async function withHistoryLock<T>(tenantId: string, action: () => Promise<T>): Promise<T> {
  return enqueueHistory(tenantId, undefined, action)
}

export function withSessionHistoryLock<T>(tenantId: string, sessionId: string, action: () => Promise<T>): Promise<T> {
  return enqueueHistory(tenantId, sessionId, action)
}

async function enqueueHistory<T>(tenantId: string, sessionId: string | undefined, action: () => Promise<T>): Promise<T> {
  const key = `${path.resolve(process.env.DATA_DIR ?? './data/agent.db')}\0${tenantId}`
  const current = held.getStore()
  if (current?.active) {
    if (current.key === key && (current.sessionId === undefined || current.sessionId === sessionId)) return action()
    throw new Error('Cannot upgrade or switch history locks; acquire tenant scope first for cross-session operations')
  }
  const queue: HistoryQueue = queues.get(key) ?? { sessions: new Map() }
  queues.set(key, queue)
  let release!: () => void
  const next = new Promise<void>(resolve => { release = resolve })
  // Install each tail before yielding. A barrier joins all prior tails, then
  // becomes the predecessor of even previously unseen sessions.
  if (sessionId === undefined) {
    const prior = [queue.barrier, ...queue.sessions.values()]
    queue.barrier = next
    queue.sessions.clear()
    await Promise.all(prior)
  } else {
    const prior = queue.sessions.get(sessionId) ?? queue.barrier
    queue.sessions.set(sessionId, next)
    await prior
  }
  const lease = { key, sessionId, active: true }
  try { return await held.run(lease, action) }
  finally {
    lease.active = false
    release()
    if (sessionId === undefined) {
      if (queue.barrier === next) delete queue.barrier
    } else if (queue.sessions.get(sessionId) === next) queue.sessions.delete(sessionId)
    if (!queue.barrier && !queue.sessions.size) queues.delete(key)
  }
}

// Adjacent receipt calls can enter the backend together under a single session
// lease. Any intervening operation replaces the tail and therefore ends this group.
// Do not release the outer lease on the first rejection: sibling writes still own it.
export function serializeConversationHistory(history: ConversationHistory, groupVisual = false): ConversationHistory {
  const pending = new WeakMap<Promise<void>, { method: PropertyKey; calls: (() => Promise<unknown>)[]; done: Promise<PromiseSettledResult<unknown>[]> }>()
  async function group(tenantId: string, sessionId: string, method: PropertyKey, invoke: () => Promise<unknown>) {
    const key = `${path.resolve(process.env.DATA_DIR ?? './data/agent.db')}\0${tenantId}`
    const tail = queues.get(key)?.sessions.get(sessionId)
    let batch = tail && pending.get(tail)
    if (!batch || batch.method !== method || batch.calls.length >= 32) {
      const calls: (() => Promise<unknown>)[] = []
      const done = withSessionHistoryLock(tenantId, sessionId, async () => {
        pending.delete(token)
        return Promise.allSettled(calls.map(async call => call()))
      })
      const token = queues.get(key)!.sessions.get(sessionId)!
      batch = { method, calls, done }
      pending.set(token, batch)
    }
    const index = batch.calls.push(invoke) - 1
    const result = (await batch.done)[index]
    if (result.status === 'rejected') throw result.reason
    return result.value
  }
  return forwardConversationOrigin(history, new Proxy(history, {
    get(target, property) {
      const value = Reflect.get(target, property)
      if (typeof value !== 'function') return value
      // Both production backends split compress into prepare/commit critical
      // sections. Keeping this outer lock would still serialize other sessions
      // behind the network call between them.
      if (property === 'compress' || property === 'previewCompression' || property === 'installPrefixCompaction') return (...args: unknown[]) => value.apply(target, args)
      return (...args: unknown[]) => {
        const candidate = property === 'append' || property === 'appendIfActiveToolCallAnchor' || property === 'appendAdmissionUser' ? args[1] : args[0]
        const ctx = candidate && typeof candidate === 'object' && 'tenantId' in candidate ? candidate as { tenantId: string; sessionId?: string } : undefined
        const tenantId = ctx?.tenantId ?? (property === 'listSessions' ? args[0] :
          property === 'deleteMessagesAfterId' ? args[2] : args[1])
        if (typeof tenantId !== 'string') throw new Error(`Missing history tenant for ${String(property)}`)
        const sessionId = ctx?.sessionId ?? (property === 'deleteMessagesAfterId' ? args[1] :
          property === 'getMessageById' || property === 'deleteByConversationId' ? args[2] : undefined)
        const invoke = () => value.apply(target, args)
        if (groupVisual && (property === 'appendVisual' || property === 'visualEpoch') && typeof sessionId === 'string' && sessionId && !held.getStore()?.active)
          return group(tenantId, sessionId, property, invoke)
        return typeof sessionId === 'string' && sessionId.length
          ? withSessionHistoryLock(tenantId, sessionId, invoke)
          : withHistoryLock(tenantId, invoke)
      }
    },
  }))
}
