import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Client, Transaction } from '@libsql/client'
import type { CreateSubagentRun, SubagentRunHeader } from '../subagent/types.js'
import { pendingInterrupt, subscribeInterrupt } from '../agent-loop/steer-queue.js'
import { ensureCollaborationSchema } from './schema.js'
import { CollaborationError, type CollaborationBinding, type CollaborationPage, type CollaborationParticipant,
  type CollaborationPhase, type CollaborationReceipt, type CollaborationRootScope } from './types.js'
import { notifyInbox, subscribeInbox } from './inbox-signal.js'
import { authenticatedControllerOrigin } from './controller-origin.js'

function rowToReceipt(row: Record<string, unknown>): CollaborationReceipt {
  return {
    messageId: String(row.message_id ?? ''),
    requestKey: String(row.request_key ?? ''),
    senderParticipantId: String(row.sender_participant_id ?? ''),
    recipientParticipantId: String(row.recipient_participant_id ?? ''),
    state: String(row.state ?? 'queued') as CollaborationReceipt['state'],
    payloadHash: String(row.payload_hash ?? ''),
    payloadBytes: Number(row.payload_bytes ?? 0),
    createdAt: Number(row.created_at ?? 0),
  } as unknown as CollaborationReceipt
}

type Query = Pick<Client, 'execute'> | Pick<Transaction, 'execute'>
const writeTails = new WeakMap<Client, Promise<unknown>>()
/** Object key order and omitted undefined fields cannot change retry identity. */
export function admissionFingerprint(input: CreateSubagentRun): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])) : value
  return createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex')
}
const scopeArgs = (scope: CollaborationRootScope) => [scope.tenantId, scope.rootRunId, scope.rootAttemptId]
export const rootInvocationId = (rootRunId: string, rootAttemptId: string): string =>
  'rootinv:' + createHash('sha256').update(JSON.stringify([rootRunId, rootAttemptId])).digest('hex')
const fail = (code: ConstructorParameters<typeof CollaborationError>[0], message: string): never => { throw new CollaborationError(code, message) }
function id(value: string, name: string): string {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value, 'utf8') > 256 || /[\x00-\x1f\x7f]/.test(value)) fail('invalid', `Invalid ${name}`)
  return value
}
function limit(value = 64): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 64) fail('invalid', 'Invalid page size')
  return value
}
interface RootRow { root_session_id: string; turn_id: string; generation: string; phase: CollaborationPhase }
interface Cursor { version: 1; scope: string; revision: number; after: number }

/** SQLite queue/receipts only. No consumer, model execution or automatic recovery is implied. */
export class CollaborationStore {
  constructor(readonly db: Client) {}
  async prepare(): Promise<void> { await ensureCollaborationSchema(this.db) }

  async resolveRootAdmission(tenantId: string, rootRunId: string, rootAttemptId: string): Promise<{ rootSessionId: string; turnId: string }> {
    id(tenantId, 'tenantId'); id(rootRunId, 'rootRunId'); id(rootAttemptId, 'rootAttemptId')
    await this.prepare()
    const result = await this.db.execute({ sql: 'SELECT session_id,turn_id,state FROM root_runs WHERE tenant_id=? AND run_id=?', args: [tenantId, rootRunId] })
    if (!result.rows[0]) fail('forbidden', 'Root producer is not admitted')
    const state = JSON.parse(String(result.rows[0].state)) as { status?: string; attemptId?: string }
    if (state.status !== 'running' || state.attemptId !== rootAttemptId) fail('forbidden', 'Root producer is stale or inactive')
    return { rootSessionId: String(result.rows[0].session_id), turnId: String(result.rows[0].turn_id) }
  }

  private async write<T>(operation: (tx: Transaction) => Promise<T>): Promise<T> {
    await this.prepare()
    const previous = writeTails.get(this.db) ?? Promise.resolve()
    const pending = previous.catch(() => undefined).then(async () => {
      const tx = await this.db.transaction('write')
      let committed = false
      try {
        const result = await operation(tx)
        await tx.commit()
        committed = true
        return result
      } catch (error) {
        // A failed commit can have an unknown outcome. Preserve that error;
        // retry/query the same operation key instead of claiming rollback won.
        if (!committed && !tx.closed) await tx.rollback().catch(() => undefined)
        throw error
      } finally { tx.close() }
    })
    writeTails.set(this.db, pending.catch(() => undefined))
    return pending
  }

  private async read<T>(operation: (tx: Transaction) => Promise<T>): Promise<T> {
    await this.prepare()
    const tx = await this.db.transaction('read')
    try { return await operation(tx) } finally { if (!tx.closed) await tx.rollback(); tx.close() }
  }

  private async root(q: Query, scope: CollaborationRootScope): Promise<RootRow> {
    for (const [name, value] of Object.entries(scope)) id(value, name)
    const result = await q.execute({ sql: `SELECT root_session_id,turn_id,generation,phase FROM collaboration_roots
      WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=? AND root_session_id=?`, args: [...scopeArgs(scope), scope.rootSessionId] })
    if (!result.rows[0]) fail('not_found', 'Collaboration root not found')
    return result.rows[0] as unknown as RootRow
  }

  private async assertRootExecution(q: Query, binding: Pick<CollaborationBinding, 'tenantId' | 'rootRunId' | 'rootAttemptId' | 'rootSessionId' | 'turnId'>): Promise<void> {
    const result = await q.execute({ sql: 'SELECT session_id,turn_id,state FROM root_runs WHERE tenant_id=? AND run_id=?', args: [binding.tenantId, binding.rootRunId] })
    const row = result.rows[0]
    if (!row) fail('forbidden', 'Root producer is not admitted')
    const state = JSON.parse(String(row.state)) as { status?: string; attemptId?: string; sessionId?: string; turnId?: string }
    if (row.session_id !== binding.rootSessionId || row.turn_id !== binding.turnId || state.sessionId !== binding.rootSessionId
      || state.turnId !== binding.turnId || state.attemptId !== binding.rootAttemptId || state.status !== 'running') fail('forbidden', 'Root producer is stale or inactive')
  }

  async openRoot(binding: CollaborationBinding): Promise<void> {
    if (binding.kind !== 'root' || binding.sessionId !== binding.rootSessionId || binding.invocationRunId !== rootInvocationId(binding.rootRunId, binding.rootAttemptId)) fail('invalid', 'Invalid root binding')
    for (const [name, value] of Object.entries(binding)) id(value, name)
    await this.write(async tx => {
      await this.assertRootExecution(tx, binding)
      const existing = await tx.execute({ sql: 'SELECT generation,phase,root_session_id,turn_id FROM collaboration_roots WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=?', args: scopeArgs(binding) })
      if (existing.rows[0]) {
        const row = existing.rows[0]
        if (row.generation !== binding.generation || row.phase !== 'open' || row.root_session_id !== binding.rootSessionId || row.turn_id !== binding.turnId) fail('conflict', 'Collaboration producer already belongs to another generation')
        return
      }
      const now = Date.now()
      // A tool-response resume changes the private attempt while retaining
      // rootRun/turn identity. Its old attempt must not masquerade as active.
      await tx.execute({ sql: "UPDATE collaboration_roots SET phase='interrupted',updated_at=? WHERE tenant_id=? AND root_run_id=? AND root_attempt_id<>? AND phase IN ('open','draining')", args: [now, binding.tenantId, binding.rootRunId, binding.rootAttemptId] })
      await tx.execute({ sql: 'INSERT INTO collaboration_roots VALUES (?,?,?,?,?,?,?,?,?)', args: [...scopeArgs(binding), binding.rootSessionId, binding.turnId, binding.generation, 'open', now, now] })
      await tx.execute({ sql: `INSERT INTO collaboration_invocations(tenant_id,root_run_id,root_attempt_id,participant_id,invocation_run_id,admitted_at)
        VALUES (?,?,?,?,?,?)`, args: [...scopeArgs(binding), binding.participantId, binding.invocationRunId, now] })
    })
  }
  async lookupRootAdmissionReceipt(binding: CollaborationBinding): Promise<boolean> {
    return this.read(async tx => {
      const result = await tx.execute({ sql: 'SELECT root_session_id,turn_id,generation,phase FROM collaboration_roots WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=?', args: scopeArgs(binding) })
      if (!result.rows[0]) return false
      const row = result.rows[0]
      if (row.generation !== binding.generation || row.root_session_id !== binding.rootSessionId || row.turn_id !== binding.turnId || row.phase !== 'open') fail('conflict', 'Root admission receipt changed authority')
      await this.assertRootExecution(tx, binding)
      return true
    })
  }

  async assertProducer(q: Query, binding: CollaborationBinding, admit = false): Promise<RootRow> {
    const root = await this.root(q, binding)
    if (root.generation !== binding.generation) fail('forbidden', 'Producer generation does not own this root')
    if (root.phase !== 'open' && !(root.phase === 'draining' && !admit)) fail('closed', 'Collaboration root is not accepting this operation')
    await this.assertRootExecution(q, binding)
    const found = await q.execute({ sql: `SELECT 1 FROM collaboration_invocations
      WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=? AND participant_id=? AND invocation_run_id=?`,
      args: [...scopeArgs(binding), binding.participantId, binding.invocationRunId] })
    if (!found.rows[0]) fail('forbidden', 'Producer membership does not match')
    if (binding.kind === 'child') {
      const active = await q.execute({ sql: 'SELECT status,child_session_id FROM subagent_runs WHERE tenant_id=? AND run_id=?', args: [binding.tenantId, binding.invocationRunId] })
      if (!active.rows[0] || active.rows[0].child_session_id !== binding.sessionId || !['queued', 'running'].includes(String(active.rows[0].status))) fail('closed', 'Child invocation is not active')
    }
    return root
  }

  /** Called inside the exact SubagentStore child-admission transaction. */
  async admitChild(tx: Transaction, parent: CollaborationBinding, header: SubagentRunHeader, admission: Readonly<{ created: boolean }>, fingerprint?: string): Promise<CollaborationBinding> {
    await this.assertProducer(tx, parent, true)
    if (header.tenantId !== parent.tenantId || header.rootSessionId !== parent.rootSessionId || header.parentSessionId !== parent.sessionId
      || header.parentConversationId !== parent.turnId) fail('forbidden', 'Child admission does not belong to this producer')
    id(header.runId, 'runId'); id(header.childSessionId, 'childSessionId')
    const child: CollaborationBinding = { ...parent, kind: 'child', participantId: `child:${header.childSessionId}`, sessionId: header.childSessionId, invocationRunId: header.runId }
    id(child.participantId, 'participantId')
    const existing = await tx.execute({ sql: 'SELECT root_run_id,root_attempt_id,participant_id,admission_fingerprint FROM collaboration_invocations WHERE tenant_id=? AND invocation_run_id=?', args: [child.tenantId, child.invocationRunId] })
    if (existing.rows[0]) {
      const row = existing.rows[0]
      if (row.root_run_id !== child.rootRunId || row.root_attempt_id !== child.rootAttemptId || row.participant_id !== child.participantId) fail('conflict', 'Child invocation already belongs to another root')
      if (!fingerprint || row.admission_fingerprint !== fingerprint) fail('conflict', 'Child dispatch payload changed or has no trusted admission fingerprint')
      return child
    }
    if (!admission.created) fail('forbidden', 'A legacy invocation without durable membership cannot be annexed')
    if (!['queued', 'running'].includes(header.status)) fail('forbidden', 'A legacy terminal child cannot become a new active producer')
    const now = Date.now()
    await tx.execute({ sql: `INSERT INTO collaboration_invocations(tenant_id,root_run_id,root_attempt_id,participant_id,invocation_run_id,admitted_at,admission_fingerprint)
      VALUES (?,?,?,?,?,?,?)`, args: [...scopeArgs(child), child.participantId, child.invocationRunId, now, fingerprint ?? null] })
    return child
  }

  /** Lost admission ACK reconciliation is read-only, including after drain. */
  async lookupChildAdmissionReceipt(parent: CollaborationBinding, input: CreateSubagentRun): Promise<CollaborationBinding | null> {
    return this.read(async tx => {
      const root = await this.root(tx, parent)
      if (root.generation !== parent.generation) fail('forbidden', 'Producer generation changed')
      const found = await tx.execute({ sql: `SELECT i.*,r.child_session_id FROM collaboration_invocations i JOIN subagent_runs r
        ON r.tenant_id=i.tenant_id AND r.run_id=i.invocation_run_id
        WHERE i.tenant_id=? AND i.root_run_id=? AND i.root_attempt_id=? AND r.parent_session_id=? AND r.parent_tool_call_id=?`,
        args: [...scopeArgs(parent), input.parentSessionId, input.parentToolCallId] })
      const row = found.rows[0]
      if (!row) return null
      if (!row.admission_fingerprint || row.admission_fingerprint !== admissionFingerprint(input)) fail('conflict', 'Admission receipt payload differs')
      return { ...parent, kind: 'child', participantId: String(row.participant_id), sessionId: String(row.child_session_id), invocationRunId: String(row.invocation_run_id) }
    })
  }

  async executionInvocations(binding: CollaborationBinding): Promise<Array<{ runId: string; seq: number; terminal: boolean }>> {
    const result = await this.db.execute({ sql: `SELECT i.invocation_run_id,r.seq,r.status FROM collaboration_invocations i
      JOIN subagent_runs r ON r.tenant_id=i.tenant_id AND r.run_id=i.invocation_run_id
      WHERE i.tenant_id=? AND i.root_run_id=? AND i.root_attempt_id=?`, args: scopeArgs(binding) })
    return result.rows.map(row => ({ runId: String(row.invocation_run_id), seq: Number(row.seq), terminal: ['succeeded','failed','cancelled','blocked','interrupted'].includes(String(row.status)) }))
  }

  /** RootRunStore calls this in its exact root/Cron terminal transaction. */
  async closeSettledRoot(tx: Transaction, binding: CollaborationBinding): Promise<void> {
    const root = await this.root(tx, binding)
    if (binding.kind !== 'root' || root.generation !== binding.generation || root.phase !== 'draining') fail('forbidden', 'Settlement must own the draining attempt')
    await this.assertRootExecution(tx, binding)
    const active = await tx.execute({ sql: `SELECT 1 FROM collaboration_invocations i JOIN subagent_runs r ON r.tenant_id=i.tenant_id AND r.run_id=i.invocation_run_id
      WHERE i.tenant_id=? AND i.root_run_id=? AND i.root_attempt_id=? AND r.status IN ('queued','running','cancelling') LIMIT 1`, args: scopeArgs(binding) })
    if (active.rows.length) fail('conflict', 'Children are not terminal')
    await tx.execute({ sql: "UPDATE collaboration_roots SET phase='closed',updated_at=? WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=?", args: [Date.now(), ...scopeArgs(binding)] })
  }

  async send(_binding: CollaborationBinding, _target: string, _body: string, _requestKey: string): Promise<CollaborationReceipt> {
    throw new CollaborationError('closed', 'Legacy collaboration mailbox has been removed; use steer-queue')
  }

  /** Notify only after a successful commit; consumers still verify its durable receipt. */
  notifyInput(scope: CollaborationRootScope, participantId: string): void { notifyInbox(this.db, scope, participantId) }

  private async hasPendingInput(_q: Query, binding: CollaborationBinding): Promise<boolean> {
    return this.hasPendingControllerInput(binding)
  }

  async hasPendingControllerInput(binding: CollaborationBinding): Promise<boolean> {
    return Boolean(pendingInterrupt(binding.sessionId, binding.kind === 'root' ? binding.rootRunId : binding.invocationRunId))
  }

  async waitForInput(binding: CollaborationBinding, signal: AbortSignal): Promise<void> {
    await this.prepare()
    signal.throwIfAborted()
    return new Promise<void>((resolve, reject) => {
      let done = false, checking = false, dirty = false
      const finish = (error?: unknown) => {
        if (done) return
        done = true; unsubscribe(); signal.removeEventListener('abort', abort)
        if (error !== undefined) reject(error); else resolve()
      }
      const abort = () => finish(signal.reason ?? new Error('Inbox observation aborted'))
      const check = async () => {
        dirty = true
        if (checking || done) return
        checking = true
        try {
          while (dirty && !done) {
            dirty = false
            const pending = await this.read(async tx => {
              await this.assertProducer(tx, binding)
              return this.hasPendingInput(tx, binding)
            })
            if (pending) finish()
          }
        } catch (error) { finish(error) }
        finally { checking = false }
      }
      // Subscribe before the first durable read: a commit cannot fall into the
      // gap between checking an empty inbox and installing its notification.
      const offMailbox = subscribeInbox(this.db, binding, binding.participantId, () => { void check() })
      const offInterrupt = subscribeInterrupt(binding.sessionId, binding.kind === 'root' ? binding.rootRunId : binding.invocationRunId, () => { void check() })
      const unsubscribe = () => { offMailbox(); offInterrupt() }
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort(); else void check()
    })
  }

  /** Called in the sender's write transaction, so acceptance cannot race final sealing. */
  async assertRecipientInputOpen(q: Query, scope: CollaborationRootScope, participantId: string, invocationRunId?: string): Promise<void> {
    const row = (await q.execute({ sql: `SELECT invocation_run_id,input_closed_at FROM collaboration_invocations
      WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=? AND participant_id=?
      ORDER BY seq DESC LIMIT 1`, args: [...scopeArgs(scope), participantId] })).rows[0]
    if (!row) fail('not_found', 'Recipient invocation is missing')
    if (invocationRunId !== undefined && row.invocation_run_id !== invocationRunId) fail('conflict', 'Recipient invocation changed')
    if (row.input_closed_at !== null) fail('closed', 'Recipient is finishing; continue the same child after its current invocation settles')
  }

  /** A no-mail observation and the final input fence share the queue's SQLite writer lock. */
  async sealInputIfEmpty(binding: CollaborationBinding): Promise<boolean> {
    return this.write(async tx => {
      await this.assertProducer(tx, binding)
      const invocation = (await tx.execute({ sql: `SELECT input_closed_at FROM collaboration_invocations
        WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=? AND participant_id=? AND invocation_run_id=?`,
        args: [...scopeArgs(binding), binding.participantId, binding.invocationRunId] })).rows[0]
      if (!invocation) fail('forbidden', 'Final input fence has no admitted invocation')
      if (invocation.input_closed_at !== null) return true
      if (await this.hasPendingInput(tx, binding)) return false
      await tx.execute({ sql: `UPDATE collaboration_invocations SET input_closed_at=?
        WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=? AND participant_id=? AND invocation_run_id=?`,
        args: [Date.now(), ...scopeArgs(binding), binding.participantId, binding.invocationRunId] })
      return true
    })
  }

  async findReceipt(_scope: CollaborationRootScope, _messageId: string): Promise<CollaborationReceipt | null> {
    return null
  }

  async findReceiptByKey(_binding: CollaborationBinding, _requestKey: string): Promise<CollaborationReceipt | null> {
    return null
  }

  private sign(key: Buffer, body: string): Buffer { return createHmac('sha256', key).update(body).digest() }
  private cursor(key: Buffer, value: Cursor): string {
    const encoded = Buffer.from(JSON.stringify(value)).toString('base64url')
    return `${encoded}.${this.sign(key, encoded).toString('base64url')}`
  }
  private decode(key: Buffer, raw: string | undefined, scope: string): Cursor | undefined {
    if (raw === undefined) return undefined
    if (typeof raw !== 'string' || raw.length > 4096 || !/^[\w-]+\.[\w-]+$/.test(raw)) fail('invalid', 'Invalid collaboration cursor: omit cursor for the first page ({}), otherwise use nextCursor unchanged.')
    const [encoded, signature] = raw.split('.')
    const expected = this.sign(key, encoded), actual = Buffer.from(signature, 'base64url')
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) fail('invalid', 'Cursor signature does not match')
    let value: Cursor
    try { value = JSON.parse(Buffer.from(encoded, 'base64url').toString()) as Cursor } catch { return fail('invalid', 'Invalid collaboration cursor') }
    if (value.version !== 1 || value.scope !== scope || !Number.isSafeInteger(value.revision) || value.revision < 0
      || !Number.isSafeInteger(value.after) || value.after < 0 || value.after > value.revision) fail('invalid', 'Cursor scope or revision does not match')
    return value
  }

  async participants(_scope: CollaborationRootScope, _options: { cursor?: string; limit?: number } = {}): Promise<CollaborationPage<CollaborationParticipant>> {
    return { entries: [], revision: 0, hasMore: false }
  }

  async receipts(_scope: CollaborationRootScope, _participantId: string, _options: { cursor?: string; limit?: number } = {}): Promise<CollaborationPage<CollaborationReceipt>> {
    return { entries: [], revision: 0, hasMore: false }
  }

  async phase(binding: CollaborationBinding, phase: 'draining' | 'closed'): Promise<void> {
    await this.write(async tx => {
      const root = await this.root(tx, binding)
      if (binding.kind !== 'root' || root.generation !== binding.generation) fail('forbidden', 'Only the root producer may close admission')
      if (root.phase === phase) return
      if (root.phase !== 'open' && !(root.phase === 'draining' && phase === 'closed')) fail('closed', 'Root phase cannot be reopened')
      await this.assertProducer(tx, binding)
      await tx.execute({ sql: 'UPDATE collaboration_roots SET phase=?,updated_at=? WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=?', args: [phase, Date.now(), ...scopeArgs(binding)] })
    })
  }

  /** Startup owner calls this once before producers are admitted; GET never calls it. */
  async recoverInterruptedAtStartup(): Promise<number> {
    return this.write(async tx => {
      const result = await tx.execute({ sql: "UPDATE collaboration_roots SET phase='interrupted',updated_at=? WHERE phase IN ('open','draining') RETURNING tenant_id,root_run_id,root_attempt_id", args: [Date.now()] })
      return result.rows.length
    })
  }
}
