import { activeStreams } from '../../../core/stream-pipeline/stream-bus.js'
import { rootRunStore, type RootRun } from '../../../storage/root-runs/index.js'

const keyFor = (tenantId: string, sessionId: string) => JSON.stringify([tenantId, sessionId])
const tails = new Map<string, Promise<void>>()
let pendingAdmissions: Map<string, Set<Promise<void>>> | undefined
let preparingChats: Map<string, Set<AbortController>> | undefined

/** Chat owns these registries; sharing their identities avoids a second, stale admission ledger. */
export function registerWorkspaceRebindChatState(
  admissions: Map<string, Set<Promise<void>>>,
  preparing: Map<string, Set<AbortController>>,
): void {
  pendingAdmissions = admissions
  preparingChats = preparing
}

/** Process-local admission/rebind gate. It deliberately ends before model execution. */
export async function withWorkspaceRebindGate<T>(tenantId: string, sessionId: string, action: () => Promise<T>): Promise<T> {
  const key = keyFor(tenantId, sessionId)
  const previous = tails.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  const tail = previous.then(() => current)
  tails.set(key, tail)
  await previous
  try {
    return await action()
  } finally {
    release()
    if (tails.get(key) === tail) tails.delete(key)
  }
}

export async function assertWorkspaceRebindAllowed(tenantId: string, sessionId: string): Promise<void> {
  const key = `${tenantId}:${sessionId}`
  if ((pendingAdmissions?.get(key)?.size ?? 0) > 0 || (preparingChats?.get(key)?.size ?? 0) > 0) {
    throw Object.assign(new Error('Cannot rebind while a chat admission is pending'), { statusCode: 409 })
  }
  const live = activeStreams.get(key)?.snapshot().projection.find(frame => frame.run)?.run as RootRun | undefined
  if (live && ['running', 'waiting'].includes(live.status)) {
    throw Object.assign(new Error('Cannot rebind while a root run is active'), { statusCode: 409 })
  }
  const latest = await rootRunStore.latest(tenantId, sessionId)
  if (latest && ['running', 'waiting'].includes(latest.status)) {
    throw Object.assign(new Error('Cannot rebind while a root run is active or waiting'), { statusCode: 409 })
  }
}
