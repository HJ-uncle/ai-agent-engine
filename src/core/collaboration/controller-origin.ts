import { createHash } from 'node:crypto'
import type { Client, Row, Transaction } from '@libsql/client'
import type { BrowserHostAuthority } from '../browser-authority.js'
import { browserAuthorityKey, snapshotBrowserAuthority } from '../browser-authority.js'
import { CollaborationError, type CollaborationBinding, type CollaborationRootScope, type ControllerAttachment } from './types.js'
import { attachmentHistoryMetadata } from '../attachment-input.js'

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/
const MAX_CONTROLLER_ATTACHMENTS = 16
export const MAX_CONTROLLER_ATTACHMENTS_BYTES = 16 * 1024
const ATTACHMENT_KEYS = new Set(['name', 'type', 'attachmentId', 'referenceLabel', 'displayName', 'size', 'sourceImage', 'sourceAttachment'])

function isValidRelativeWorkspacePath(value: string): boolean {
  if (!value || Buffer.byteLength(value, 'utf8') > 4096 || CONTROL_CHARS.test(value)) return false
  if (value.startsWith('/') || value.startsWith('\\') || /^[a-zA-Z]:/.test(value)) return false
  const segments = value.split(/[\\/]/)
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) return false
  return true
}

function assertBoundedString(value: unknown, maxBytes: number, label: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value) || Buffer.byteLength(value, 'utf8') > maxBytes || CONTROL_CHARS.test(value))
    throw new CollaborationError('invalid', `Invalid attachment ${label}`)
  return value
}

export function canonicalizeControllerAttachments(raw: unknown): ControllerAttachment[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) throw new CollaborationError('invalid', 'Attachments must be an array')
  if (raw.length === 0) return undefined
  if (raw.length > MAX_CONTROLLER_ATTACHMENTS)
    throw new CollaborationError('invalid', `At most ${MAX_CONTROLLER_ATTACHMENTS} attachments are allowed`)
  const result: ControllerAttachment[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new CollaborationError('invalid', 'Invalid attachment entry')
    const rec = item as Record<string, unknown>
    for (const key of Object.keys(rec)) {
      if (!ATTACHMENT_KEYS.has(key)) throw new CollaborationError('invalid', `Unknown attachment field: ${key}`)
    }
    if (typeof rec.name !== 'string' || !isValidRelativeWorkspacePath(rec.name))
      throw new CollaborationError('invalid', 'Attachment name must be a valid workspace-relative path')
    const type = assertBoundedString(rec.type, 128, 'type', true)
    const entry: ControllerAttachment = { name: rec.name, type }
    if (rec.attachmentId !== undefined) entry.attachmentId = assertBoundedString(rec.attachmentId, 4096, 'attachmentId')
    if (rec.referenceLabel !== undefined) entry.referenceLabel = assertBoundedString(rec.referenceLabel, 512, 'referenceLabel')
    if (rec.displayName !== undefined) entry.displayName = assertBoundedString(rec.displayName, 512, 'displayName', true)
    if (rec.size !== undefined) {
      if (typeof rec.size !== 'number' || !Number.isSafeInteger(rec.size) || rec.size < 0)
        throw new CollaborationError('invalid', 'Invalid attachment size')
      entry.size = rec.size
    }
    if (rec.sourceImage !== undefined) {
      if (!rec.sourceImage || typeof rec.sourceImage !== 'object' || Array.isArray(rec.sourceImage))
        throw new CollaborationError('invalid', 'Invalid attachment sourceImage')
      const si = rec.sourceImage as Record<string, unknown>
      const keys = Object.keys(si)
      if (keys.length !== 2 || !keys.includes('runId') || !keys.includes('assetId'))
        throw new CollaborationError('invalid', 'Invalid attachment sourceImage fields')
      entry.sourceImage = {
        runId: assertBoundedString(si.runId, 512, 'sourceImage.runId'),
        assetId: assertBoundedString(si.assetId, 512, 'sourceImage.assetId'),
      }
    }
    if (rec.sourceAttachment !== undefined) {
      if (!rec.sourceAttachment || typeof rec.sourceAttachment !== 'object' || Array.isArray(rec.sourceAttachment))
        throw new CollaborationError('invalid', 'Invalid attachment sourceAttachment')
      const sa = rec.sourceAttachment as Record<string, unknown>
      const keys = Object.keys(sa)
      if (keys.length !== 2 || !keys.includes('messageId') || !keys.includes('attachmentId'))
        throw new CollaborationError('invalid', 'Invalid attachment sourceAttachment fields')
      entry.sourceAttachment = {
        messageId: assertBoundedString(sa.messageId, 512, 'sourceAttachment.messageId'),
        attachmentId: assertBoundedString(sa.attachmentId, 4096, 'sourceAttachment.attachmentId'),
      }
    }
    result.push(entry)
  }
  return result
}

export function controllerPayload(message: string, attachments?: ControllerAttachment[]): {
  hash: string
  bytes: number
  attachmentsJson: string | null
} {
  if (!attachments || attachments.length === 0) {
    return { hash: controllerDigest(message), bytes: Buffer.byteLength(message, 'utf8'), attachmentsJson: null }
  }
  const attachmentsJson = JSON.stringify(attachments)
  const canonical = JSON.stringify({ message, attachments })
  return { hash: controllerDigest(canonical), bytes: Buffer.byteLength(canonical, 'utf8'), attachmentsJson }
}

export function parseControllerAttachments(raw: unknown): ControllerAttachment[] | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined
  if (typeof raw !== 'string') throw new CollaborationError('conflict', 'Invalid persisted controller attachments')
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { throw new CollaborationError('conflict', 'Malformed persisted controller attachments') }
  const canonical = canonicalizeControllerAttachments(parsed)
  if (!canonical || canonical.length === 0 || JSON.stringify(canonical) !== raw)
    throw new CollaborationError('conflict', 'Persisted controller attachments are not canonical')
  return canonical
}

export function controllerPayloadMatches(body: string, attachmentsJson: unknown, payloadHash: unknown, payloadBytes: unknown): boolean {
  if (attachmentsJson === null || attachmentsJson === undefined) {
    return controllerDigest(body) === payloadHash && Buffer.byteLength(body, 'utf8') === Number(payloadBytes)
  }
  try {
    const attachments = parseControllerAttachments(attachmentsJson)
    if (!attachments || attachments.length === 0) return false
    const expected = controllerPayload(body, attachments)
    return expected.attachmentsJson === attachmentsJson && expected.hash === payloadHash && expected.bytes === Number(payloadBytes)
  } catch {
    return false
  }
}

export function controllerAttachmentMetadata(attachments: ControllerAttachment[]) {
  return attachments.map(file => attachmentHistoryMetadata(file))
}

export function controllerAttachmentPrompt(attachments: ControllerAttachment[]): string {
  const lines = attachments.map(file => {
    const isImage = file.type.startsWith('image/')
    const label = file.referenceLabel ? `[${file.referenceLabel}] ` : ''
    const display = file.displayName && file.displayName !== file.name ? ` (${file.displayName})` : ''
    return isImage
      ? `- ${label}图片 ${file.name}${display}：需要查看图像内容时请调用 read_file(path=${JSON.stringify(file.name)}, mode="vision")`
      : `- ${label}文件 ${file.name}${display}：需要查看文件内容时请调用 read_file(path=${JSON.stringify(file.name)})`
  })
  return '[附件已就绪，按需使用 read_file 读取]\n' + lines.join('\n')
}

type Query = Pick<Client, 'execute'> | Pick<Transaction, 'execute'>
export type ControllerAuthMethod = 'api-key' | 'jwt' | 'session' | 'local-instance'
export interface ControllerSubject { tenantId: string; key: string; kind: 'account' | 'instance'; method: ControllerAuthMethod }
export const controllerDigest = (value: string): string => createHash('sha256').update(value).digest('hex')
const scope = (b: CollaborationRootScope) => [b.tenantId, b.rootRunId, b.rootAttemptId]
const conflict = (message: string): never => { throw new CollaborationError('conflict', message) }
const prepared = new WeakMap<Client, Promise<void>>()

/** This ledger is separate from participants: a human controller is never a model producer. */
export function ensureControllerSchema(db: Client): Promise<void> {
  let pending = prepared.get(db)
  if (!pending) {
    pending = (async () => {
      await db.execute(`CREATE TABLE IF NOT EXISTS collaboration_controller_roots (
        tenant_id TEXT NOT NULL, root_run_id TEXT NOT NULL, root_attempt_id TEXT NOT NULL,
        root_session_id TEXT NOT NULL, generation TEXT NOT NULL, subject_key TEXT NOT NULL,
        subject_kind TEXT NOT NULL CHECK(subject_kind IN ('account','instance')), auth_method TEXT NOT NULL,
        PRIMARY KEY(tenant_id,root_run_id,root_attempt_id))`)
    })().catch(error => { prepared.delete(db); throw error })
    prepared.set(db, pending)
  }
  return pending
}

/** Inputs are frozen authenticated request state, never body or message metadata. */
export function controllerSubject(authority: BrowserHostAuthority, method: ControllerAuthMethod): ControllerSubject {
  const value = snapshotBrowserAuthority(authority)
  if (!value || value.kind === 'instance' && method !== 'local-instance'
    || value.kind === 'account' && !['api-key','jwt','session'].includes(method))
    throw new CollaborationError('forbidden', 'A trusted user controller identity is required')
  return Object.freeze({ tenantId: value.tenantId, key: controllerDigest(browserAuthorityKey(value)), kind: value.kind, method })
}
export const controllerSender = (subject: ControllerSubject): string => 'controller:' + subject.key
export const controllerInvocation = (b: CollaborationRootScope, subject: ControllerSubject): string =>
  'controllerinv:' + controllerDigest(JSON.stringify([...scope(b), subject.key]))

export async function assertControllerRoot(q: Query, b: CollaborationRootScope, subject: ControllerSubject): Promise<Row> {
  if (b.tenantId !== subject.tenantId) throw new CollaborationError('forbidden', 'Controller tenant does not own this scope')
  const row = (await q.execute({ sql: `SELECT * FROM collaboration_controller_roots
    WHERE tenant_id=? AND root_run_id=? AND root_attempt_id=? AND root_session_id=?`, args: [...scope(b), b.rootSessionId] })).rows[0]
  if (!row || row.subject_key !== subject.key || row.subject_kind !== subject.kind)
    throw new CollaborationError('forbidden', 'This user does not own the controller scope')
  return row
}

/** Only actual root admission calls this; inspection and sends never create authority. */
export async function registerControllerRoot(db: Client, b: CollaborationBinding, subject: ControllerSubject): Promise<void> {
  if (b.tenantId !== subject.tenantId || b.kind !== 'root') throw new CollaborationError('forbidden', 'Invalid controller root admission')
  await ensureControllerSchema(db)
  const tx = await db.transaction('write')
  try {
    const admitted = (await tx.execute({ sql: `SELECT c.generation,c.phase,r.session_id,r.turn_id,r.state
      FROM collaboration_roots c JOIN root_runs r ON r.tenant_id=c.tenant_id AND r.run_id=c.root_run_id
      WHERE c.tenant_id=? AND c.root_run_id=? AND c.root_attempt_id=? AND c.root_session_id=?`, args: [...scope(b), b.rootSessionId] })).rows[0]
    let current: {status?: string; attemptId?: string; sessionId?: string; turnId?: string} = {}
    try { current = JSON.parse(String(admitted?.state)) } catch { /* rejected by the exact admission checks below */ }
    if (!admitted || admitted.generation !== b.generation || admitted.phase !== 'open' || admitted.session_id !== b.rootSessionId
      || admitted.turn_id !== b.turnId || current.status !== 'running' || current.attemptId !== b.rootAttemptId
      || current.sessionId !== b.rootSessionId || current.turnId !== b.turnId)
      throw new CollaborationError('forbidden', 'Controller authority requires the actual current root admission')
    const previous = (await tx.execute({ sql: `SELECT subject_key,subject_kind,root_session_id FROM collaboration_controller_roots
      WHERE tenant_id=? AND root_run_id=? LIMIT 1`, args: [b.tenantId, b.rootRunId] })).rows[0]
    // A new verified local process may admit a fresh attempt. It cannot change
    // the old attempt's identity or use that identity to reconcile unknown mail.
    const freshLocal = previous?.subject_kind === 'instance' && subject.kind === 'instance'
    if (previous && ((!freshLocal && previous.subject_key !== subject.key) || previous.subject_kind !== subject.kind || previous.root_session_id !== b.rootSessionId))
      throw new CollaborationError('forbidden', 'A resumed root cannot change its user controller')
    await tx.execute({ sql: `INSERT OR IGNORE INTO collaboration_controller_roots VALUES(?,?,?,?,?,?,?,?)`,
      args: [...scope(b), b.rootSessionId, b.generation, subject.key, subject.kind, subject.method] })
    const existing = await assertControllerRoot(tx, b, subject)
    if (existing.generation !== b.generation) throw new CollaborationError('forbidden', 'Controller root generation changed')
    await tx.commit()
  } catch (error) { if (!tx.closed) await tx.rollback().catch(() => undefined); throw error }
  finally { tx.close() }
}

/** Legacy controller_origins table removed. */
export async function authenticatedControllerOrigin(_q: Query, _b: CollaborationRootScope, _row: Row,
  _recipientInvocationId?: string): Promise<Row | undefined> {
  return undefined
}

/** Legacy controller_origins table removed. */
export async function interruptControllerInvocation(_q: Query, _child: { tenantId: string; runId: string; childSessionId: string }): Promise<void> {}

export function collaborationEnvelope(b: CollaborationBinding, row: Row, origin?: Row): {
  historyMessageId: string; content: string; modelInputContent?: string; metadata: { rootRunId: string; turnId: string;
    attachments?: ReturnType<typeof controllerAttachmentMetadata>; collaborationDelivery: {
    version: number; messageId: string; rootRunId: string; recipientInvocationRunId: string; source?: 'user-controller' | 'peer-agent'
    senderParticipantId?: string; senderInvocationRunId?: string; recipientParticipantId?: string; kind?: 'peer_message' } }
} {
  const historyMessageId = (origin ? 'controller:' : 'peer:') + controllerDigest(JSON.stringify([...scope(b), row.message_id]))
  const attachments = origin && row.attachments_json != null ? parseControllerAttachments(row.attachments_json) : undefined
  const attachmentSuffix = attachments?.length ? '\n\n' + controllerAttachmentPrompt(attachments) : ''
  const envelope = origin ? '[用户追加指令]\n' + JSON.stringify({ source: 'authenticated-user-controller', messageId: String(row.message_id) }) + '\n\n' + String(row.body) + attachmentSuffix
    : '[对等 Agent 消息]\n' + JSON.stringify({ sender: String(row.sender_participant_id), invocation: String(row.sender_invocation_run_id), messageId: String(row.message_id) }) + '\n\n' + String(row.body)
  // Public replay shows the user's exact words; only the provider receives the
  // authenticated source envelope. Both remain covered by physical receipts.
  return { historyMessageId, content: origin ? String(row.body) : envelope, ...(origin ? { modelInputContent: envelope } : {}), metadata: { rootRunId: b.rootRunId, turnId: b.turnId,
    ...(attachments?.length ? { attachments: controllerAttachmentMetadata(attachments) } : {}),
    collaborationDelivery: { version: 1, messageId: String(row.message_id),
    rootRunId: b.rootRunId, recipientInvocationRunId: b.invocationRunId, ...(origin ? { source: 'user-controller' as const } : {
      source: 'peer-agent' as const, senderParticipantId: String(row.sender_participant_id),
      senderInvocationRunId: String(row.sender_invocation_run_id), recipientParticipantId: String(row.recipient_participant_id),
      kind: 'peer_message' as const,
    }) } } }
}

/** Legacy delivery origin verification removed. */
export async function assertControllerDeliveryOrigins(_q: Query, _history: { tenantId: string; sessionId: string }, _backend: 'sqlite' | 'jsonl'): Promise<void> {}
