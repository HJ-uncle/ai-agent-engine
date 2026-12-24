import type { Client } from '@libsql/client'
import { SqliteCloseLedger, type SqliteCloseableClient, type SqliteDatabaseCloseReceipt } from '../sqlite/local-process-client.js'
import { openEngineSqliteClient } from '../sqlite/shared-process-host.js'
import path from 'node:path'
import fs from 'node:fs'
import { getDb } from '../sqlite/db.js'

let client: SqliteCloseableClient | null = null
let closingReceipt: Promise<SqliteDatabaseCloseReceipt | null> | null = null
const closeLedger = new SqliteCloseLedger()

/**
 * Knowledge data has its own SQLite file in normal engine runs.  Keeping the
 * store separate prevents large FTS writes from blocking conversation history
 * and makes backup/migration of a tenant's documents independent.  Unit tests
 * deliberately opt into the mocked core DB so existing isolation fixtures stay
 * fast and deterministic.
 */
const DEFAULT_AUX_SQLITE_IDLE_MS = 5 * 60 * 1000
function resolveAuxIdleTimeoutMs(): number {
  const raw = process.env.AETHER_SQLITE_AUX_IDLE_MS
  if (raw === undefined || raw.trim() === '') return DEFAULT_AUX_SQLITE_IDLE_MS
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_AUX_SQLITE_IDLE_MS
}

export function getKnowledgeDb(): Client {
  if (process.env.VITEST === 'true' || process.env.KNOWLEDGE_DB_USE_SHARED === 'true') return getDb()
  if (client && !client.closed) return client
  if (client?.closed) { closingReceipt = closeLedger.retire(client); client = null }
  const configured = process.env.KNOWLEDGE_DATA_DIR
  const mainPath = process.env.DATA_DIR
  const dbPath = configured || (mainPath ? path.join(path.dirname(path.resolve(mainPath)), 'knowledge.db') : path.resolve('./data/knowledge.db'))
  const memory = process.env.AETHER_SQLITE_MODE === 'memory'
  if (!memory) fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
  // The separate knowledge writer must supply its own exit/ACK evidence;
  // the main database's receipt cannot prove this native connection closed.
  client = openEngineSqliteClient({ url: memory ? 'file::memory:' : `file:${path.resolve(dbPath)}` }, {
    priority: 'aux',
    idleTimeoutMs: resolveAuxIdleTimeoutMs(),
    readyAfter: closingReceipt?.then(() => {}),
  })
  return client
}

export function closeKnowledgeDb(): Promise<SqliteDatabaseCloseReceipt | null> {
  if (client) {
    const previous = client
    client = null
    closingReceipt = closeLedger.retire(previous)
  }
  // Shared test mode owns no knowledge handle and must never close the main DB.
  return closingReceipt ?? Promise.resolve(null)
}

export function knowledgeDbPath(): string {
  if (process.env.AETHER_SQLITE_MODE === 'memory') return ':memory:'
  const configured = process.env.KNOWLEDGE_DATA_DIR
  const mainPath = process.env.DATA_DIR
  return path.resolve(configured || (mainPath ? path.join(path.dirname(path.resolve(mainPath)), 'knowledge.db') : './data/knowledge.db'))
}
