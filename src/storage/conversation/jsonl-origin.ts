import type { Client } from '@libsql/client'
import type { ConversationHistory, Message } from '../../core/agent-context/types.js'
import { CollaborationError } from '../../core/collaboration/types.js'
import { getDb, getDbEpoch } from '../sqlite/db.js'
import { forwardSQLiteHistory } from './sqlite-origin.js'

export type JSONLScope = { tenantId: string; sessionId: string }
export interface JSONLPhysicalRow {
  id: string
  offset: number
  bytes: number
  hash: string
  sequence: number
  message: Message
}
export interface JSONLPhysicalSnapshot {
  fileIdentity: string
  revision: string
  size: number
  contentHash: string
  nextSequence: number
  lastId: string | null
  rows: JSONLPhysicalRow[]
  active: Message[]
}
export interface JSONLAppendPlan {
  fileIdentity: string
  offset: number
  bytes: number
  hash: string
  encoded: string
  prefixHash?: string
}
export interface JSONLHistoryOrigin {
  db(): Client
  withLease<T>(scope: JSONLScope, action: () => Promise<T>): Promise<T>
  inspect(scope: JSONLScope): Promise<JSONLPhysicalSnapshot>
  assertRevision(scope: JSONLScope, snapshot: JSONLPhysicalSnapshot): Promise<void>
  plan(scope: JSONLScope, snapshot: JSONLPhysicalSnapshot, message: Message): JSONLAppendPlan
  persist(scope: JSONLScope, plan: JSONLAppendPlan): Promise<void>
}
interface Identity { origin: JSONLHistoryOrigin; db?: Client; epoch?: number }
const identities = new WeakMap<ConversationHistory, Identity>()
const conflict = (message: string): never => { throw new CollaborationError('conflict', message) }
export function registerJSONLHistory(history: ConversationHistory, origin: JSONLHistoryOrigin): void { identities.set(history, { origin }) }
export function forwardJSONLHistory(source: ConversationHistory, wrapper: ConversationHistory): ConversationHistory {
  const found = identities.get(source)
  if (found) identities.set(wrapper, found)
  return wrapper
}
export function forwardConversationOrigin(source: ConversationHistory, wrapper: ConversationHistory): ConversationHistory {
  return forwardJSONLHistory(source, forwardSQLiteHistory(source, wrapper))
}
export function jsonlHistoryIdentity(history: ConversationHistory): JSONLHistoryOrigin | undefined {
  const found = identities.get(history)
  if (!found) return undefined
  const db = found.origin.db(), epoch = getDbEpoch(db)
  if (found.db && (found.db !== db || found.epoch !== epoch) || db.closed || getDb() !== db || epoch === undefined)
    conflict('JSONL receipt datasource changed')
  found.db ??= db; found.epoch ??= epoch
  return found.origin
}
export async function jsonlHistoryEpoch(db: Pick<Client, 'execute'>, scope: JSONLScope, required = false): Promise<number> {
  const result = (await db.execute({ sql: `SELECT epoch,typeof(epoch) AS epoch_type FROM collaboration_jsonl_epochs
    WHERE tenant_id=? AND session_id=?`, args: [scope.tenantId, scope.sessionId] })).rows
  if (!result.length) { if (required) conflict('JSONL durable history epoch is absent'); return 0 }
  const value = Number(result[0].epoch)
  if (result.length !== 1 || result[0].epoch_type !== 'integer' || !Number.isSafeInteger(value) || value < 0)
    conflict('JSONL durable history epoch is invalid')
  return value
}

/** Legacy JSONL delivery ledger removed. */
export async function authenticatedJSONLHistory(_origin: JSONLHistoryOrigin, _scope: JSONLScope,
  snapshot: JSONLPhysicalSnapshot, _inheritContext = true, _requiredAnchorId?: string): Promise<Message[]> {
  return snapshot.active
}
export function canonicalJSONLMessage(message: Message): string {
  const ordered = (value: unknown): unknown => Array.isArray(value) ? value.map(ordered)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, ordered(item)])) : value
  return JSON.stringify(ordered(message))
}
export async function readAuthenticatedJSONLHistory(_history: ConversationHistory, _scope: JSONLScope & { inheritContext?: boolean }): Promise<Message[] | undefined> {
  return undefined
}
