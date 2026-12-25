import { randomUUID } from 'node:crypto'
import type { SteerJournal } from './steer-journal.js'

export interface SteerAttachment {
  [key: string]: unknown
}

export interface SteerItem {
  deliveryId?: string
  clientMessageId: string
  message: string
  attachments?: SteerAttachment[]
  enqueuedAt: number
  planStepId?: string
  senderParticipantId?: string
  recipientParticipantId?: string
  source?: string
  collaborationKind?: 'progress' | 'final' | 'question' | 'directive'
}

interface ActiveSteerSession {
  runId: string
  journal?: SteerJournal
  writing?: Promise<void>
  items: SteerItem[]
  inbox: SteerItem[]
  blocked: boolean
  waiters: Set<() => void>
  seenClientMessageIds: Set<string>
}

export type EnqueueSteerResult =
  | { ok: true; runId: string }
  | { ok: false; reason: 'no_active_run' }
  | { ok: false; reason: 'run_mismatch'; activeRunId: string }

const activeSessions = new Map<string, ActiveSteerSession>()

export function registerSteerSession(sessionId: string, runId: string, journal?: SteerJournal, recovered: SteerItem[] = []): void {
  activeSessions.set(sessionId, {
    runId, journal,
    items: [], inbox: [], blocked: false, waiters: new Set(),
    seenClientMessageIds: new Set(),
  })
  for (const item of recovered) enqueueSteer(sessionId, item, runId)
}

// Reserve the receiver synchronously, but acknowledge only after the write commits.
export async function admitInput(sessionId: string, item: SteerItem, expectedRunId?: string): Promise<EnqueueSteerResult> {
  const session = activeSessions.get(sessionId)
  const journal = session?.journal
  if (!session || !journal || (expectedRunId !== undefined && session.runId !== expectedRunId)) return enqueueSteer(sessionId, item, expectedRunId)
  const delivery = { ...item, deliveryId: randomUUID() }
  const write = (session.writing ?? Promise.resolve()).then(async (): Promise<EnqueueSteerResult> => {
    if (activeSessions.get(sessionId) !== session) return { ok: false, reason: 'no_active_run' }
    const fresh = await journal.put(delivery)
    if (activeSessions.get(sessionId) !== session) return { ok: false, reason: 'no_active_run' }
    return fresh ? enqueueSteer(sessionId, delivery, session.runId) : { ok: true, runId: session.runId }
  })
  const settled = write.then(() => {}, () => {})
  session.writing = settled
  try { return await write } finally { if (session.writing === settled) session.writing = undefined }
}

export async function finishInput(sessionId: string, runId?: string, force = false): Promise<SteerItem[] | undefined> {
  const session = activeSessions.get(sessionId)
  if (!session || session.runId !== runId) return []
  while (session.writing) await session.writing
  if (activeSessions.get(sessionId) !== session) return []
  // Only progress can be recorded without another provider request.
  if (!force && (session.items.length || session.inbox.some(item => item.collaborationKind !== 'progress'))) return undefined
  const remaining = drainPendingSteers(sessionId, runId)
  activeSessions.delete(sessionId)
  return remaining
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
  // Only trusted producers set routing fields; never infer urgency from message text.
  const peer = item.source === 'subagent_send' || item.source === 'subagent_followup'
  const key = JSON.stringify([item.source ?? 'user', item.senderParticipantId, item.clientMessageId])
  if (!session.seenClientMessageIds.has(key)) {
    session.seenClientMessageIds.add(key)
    if (peer) {
      const collaborationKind = item.collaborationKind ?? (item.source === 'subagent_followup' ? 'directive' : 'progress')
      session.inbox.push({ ...item, collaborationKind })
      session.blocked ||= collaborationKind === 'question' || collaborationKind === 'directive'
    } else session.items.push(item)
    if (!peer || session.blocked) for (const wake of session.waiters) wake()
  }
  return { ok: true, runId: session.runId }
}

export function hasPendingSteer(sessionId: string, runId?: string): boolean {
  const session = activeSessions.get(sessionId)
  if (!session) return false
  if (runId !== undefined && session.runId !== runId) return false
  return session.items.length > 0
}

export function pendingCollaborationInterrupt(sessionId: string, runId?: string): 'collaboration_pending' | false {
  const session = activeSessions.get(sessionId)
  return session?.blocked && (runId === undefined || session.runId === runId) ? 'collaboration_pending' : false
}

export function pendingInterrupt(sessionId: string, runId?: string): boolean | 'collaboration_pending' {
  if (hasPendingSteer(sessionId, runId)) return true
  return pendingCollaborationInterrupt(sessionId, runId)
}

export function subscribeInterrupt(sessionId: string, runId: string, wake: () => void): () => void {
  const session = activeSessions.get(sessionId)
  if (!session || session.runId !== runId) return () => {}
  session.waiters.add(wake)
  if (pendingInterrupt(sessionId, runId)) wake()
  return () => { session.waiters.delete(wake) }
}

// Atomically stop admission once both channels are empty. A late sender must not get a false ACK.
export function sealSteerSession(sessionId: string, runId?: string): boolean {
  const session = activeSessions.get(sessionId)
  if (!session || runId !== session.runId) return true
  if (session.items.length || session.inbox.length) return false
  activeSessions.delete(sessionId)
  return true
}

export function drainPendingSteers(sessionId: string, runId?: string): SteerItem[] {
  const session = activeSessions.get(sessionId)
  if (!session) return []
  if (runId !== undefined && session.runId !== runId) return []
  if (!session.items.length && !session.inbox.length) return []
  // Stable FIFO within each class; wall clocks may tie or move backwards.
  const drained = session.items
  for (const kind of ['directive', 'question', 'final', 'progress'] as const) {
    for (const item of session.inbox) if (item.collaborationKind === kind) drained.push(item)
  }
  session.items = []
  session.inbox = []
  session.blocked = false
  return drained
}

export function peekPendingSteers(sessionId: string, runId?: string): SteerItem[] {
  const session = activeSessions.get(sessionId)
  if (!session) return []
  if (runId !== undefined && session.runId !== runId) return []
  return [...session.inbox]
}
