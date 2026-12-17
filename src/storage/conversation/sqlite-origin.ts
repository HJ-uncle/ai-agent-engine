import type { Client, Row, Transaction } from '@libsql/client'
import type { ConversationHistory, Message } from '../../core/agent-context/types.js'
import { CollaborationError } from '../../core/collaboration/types.js'
import { getDb, getDbEpoch } from '../sqlite/db.js'

type Scope = { tenantId: string; sessionId: string }
interface Identity { db: Client; epoch: number | undefined; decode(row: Row): Message }
const identities = new WeakMap<ConversationHistory, Identity>()
const conflict = (message: string): never => { throw new CollaborationError('conflict', message) }

/** Backend identity follows only server-created history wrappers, never copied shapes. */
export function registerSQLiteHistory(history: ConversationHistory, db: Client, decode: Identity['decode']): void {
  identities.set(history, { db, epoch: getDbEpoch(db), decode })
}
export function forwardSQLiteHistory(source: ConversationHistory, wrapper: ConversationHistory): ConversationHistory {
  const identity = identities.get(source)
  if (identity) identities.set(wrapper, identity)
  return wrapper
}
export function sqliteHistoryIdentity(history: ConversationHistory): Identity | undefined {
  const identity = identities.get(history)
  if (identity && (identity.db.closed || identity.epoch === undefined || getDb() !== identity.db
    || getDbEpoch(identity.db) !== identity.epoch)) conflict('SQLite history datasource changed')
  return identity
}

/** Readable metadata and peer-prefixed IDs cannot authenticate a message's origin. */
export async function authenticatedSQLiteRows(query: Pick<Transaction, 'execute'>, scope: Scope,
  inheritContext = true, requiredAnchorId?: string): Promise<Row[]> {
  const selected = (await query.execute({
    sql: 'SELECT c.* FROM conversations c WHERE c.tenant_id=? AND c.session_id=? ORDER BY c.created_at ASC,c.id ASC',
    args: [scope.tenantId, scope.sessionId],
  })).rows
  if (inheritContext) return selected
  const human = selected.filter(row => row.role === 'user').at(-1)
  const anchorId = requiredAnchorId ?? human?.message_id
  if (anchorId === undefined) return selected
  const index = selected.findIndex(row => row.message_id === anchorId)
  if (index < 0) conflict('The current input anchor is absent')
  return selected.slice(index)
}

/** Legacy SQLite delivery ledger removed; callers fall back to standard history reads. */
export async function readAuthenticatedSQLiteHistory(_history: ConversationHistory,
  _scope: Scope & { inheritContext?: boolean }): Promise<Message[] | undefined> {
  return undefined
}
