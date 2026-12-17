export interface SteerAttachment {
  [key: string]: unknown
}

export interface SteerItem {
  clientMessageId: string
  message: string
  attachments?: SteerAttachment[]
  enqueuedAt: number
  senderParticipantId?: string
  recipientParticipantId?: string
  source?: string
}

interface ActiveSteerSession {
  runId: string
  items: SteerItem[]
  seenClientMessageIds: Set<string>
}

export type EnqueueSteerResult =
  | { ok: true; runId: string }
  | { ok: false; reason: 'no_active_run' }
  | { ok: false; reason: 'run_mismatch'; activeRunId: string }

const activeSessions = new Map<string, ActiveSteerSession>()

export function registerSteerSession(sessionId: string, runId: string): void {
  activeSessions.set(sessionId, {
    runId,
    items: [],
    seenClientMessageIds: new Set(),
  })
}

export function unregisterSteerSession(sessionId: string, runId: string): void {
  const existing = activeSessions.get(sessionId)
  if (existing && existing.runId === runId) {
    activeSessions.delete(sessionId)
  }
}

export function enqueueSteer(
  sessionId: string,
  item: SteerItem,
  expectedRunId?: string,
): EnqueueSteerResult {
  const session = activeSessions.get(sessionId)
  if (!session) {
    return { ok: false, reason: 'no_active_run' }
  }
  if (expectedRunId !== undefined && session.runId !== expectedRunId) {
    return { ok: false, reason: 'run_mismatch', activeRunId: session.runId }
  }
  if (!session.seenClientMessageIds.has(item.clientMessageId)) {
    session.seenClientMessageIds.add(item.clientMessageId)
    session.items.push(item)
  }
  return { ok: true, runId: session.runId }
}

export function hasPendingSteer(sessionId: string, runId?: string): boolean {
  const session = activeSessions.get(sessionId)
  if (!session) return false
  if (runId !== undefined && session.runId !== runId) return false
  return session.items.length > 0
}

export function drainPendingSteers(sessionId: string, runId?: string): SteerItem[] {
  const session = activeSessions.get(sessionId)
  if (!session) return []
  if (runId !== undefined && session.runId !== runId) return []
  if (session.items.length === 0) return []
  const drained = session.items
  session.items = []
  return drained
}

export function peekPendingSteers(sessionId: string, runId?: string): SteerItem[] {
  const session = activeSessions.get(sessionId)
  if (!session) return []
  if (runId !== undefined && session.runId !== runId) return []
  return [...session.items]
}
