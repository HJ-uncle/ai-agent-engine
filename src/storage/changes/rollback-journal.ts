import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Client } from '@libsql/client'
import { getDb } from '../sqlite/db.js'
import type { RevertBatchResult } from './index.js'
import { acquireResourceLease } from '../../workspace/binding-lease.js'

export interface ConversationRollback {
  state: 'pending' | 'files_reverted' | 'succeeded'
  turnIds: string[]
  roots: Array<{ runId: string; turnId: string; attemptId?: string }>
  changeIds: string[]
  report?: RevertBatchResult
}

const schemas = new WeakMap<Client, Promise<void>>()
interface FileRollbackEntry {
  tenantId: string
  sessionId: string
  messageId: string
  requestKey: string
  record: ConversationRollback
}

interface FileRollbackDocument {
  version: 1
  entries: FileRollbackEntry[]
}

/**
 * The lightweight profile deliberately keeps SQLite in memory. Rollback is a
 * small, exact retry journal rather than user data, so it must not re-create a
 * persistent `agent.db` just to retain an idempotency receipt. Keep the full
 * profile's legacy SQLite adapter for backwards compatibility, and move only
 * the lightweight journal to a small atomic JSON document beside engine state.
 */
function useFileJournal(): boolean {
  return process.env.AETHER_SQLITE_MODE === 'memory'
}

function fileJournalPath(): string {
  const configured = process.env.AETHER_ROLLBACK_JOURNAL_FILE?.trim()
  if (configured) return path.resolve(configured)

  const dataDir = process.env.DATA_DIR?.trim()
  if (dataDir && dataDir !== ':memory:' && !dataDir.startsWith('file::memory:')) {
    return path.join(path.dirname(path.resolve(dataDir)), 'rollback-journal.json')
  }

  const globalDir = process.env.AETHER_GLOBAL_DIR?.trim()
    ? path.resolve(process.env.AETHER_GLOBAL_DIR)
    : path.join(os.homedir(), '.aether')
  return path.join(globalDir, 'state', 'rollback-journal.json')
}

function fileLockPath(): string {
  return `${fileJournalPath()}.lock`
}

function defaultFileDocument(): FileRollbackDocument {
  return { version: 1, entries: [] }
}

function readFileDocument(): FileRollbackDocument {
  const file = fileJournalPath()
  if (!fs.existsSync(file)) return defaultFileDocument()
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`回退请求日志无法解析：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!parsed || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1 ||
    !Array.isArray((parsed as { entries?: unknown }).entries)) {
    throw new Error('回退请求日志格式无效')
  }
  const entries = (parsed as { entries: unknown[] }).entries
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || typeof (entry as any).tenantId !== 'string' ||
      typeof (entry as any).sessionId !== 'string' || typeof (entry as any).messageId !== 'string' ||
      typeof (entry as any).requestKey !== 'string' || !(entry as { record?: unknown }).record || typeof (entry as { record?: unknown }).record !== 'object') {
      throw new Error('回退请求日志包含无效记录')
    }
  }
  return { version: 1, entries: entries as FileRollbackEntry[] }
}

function writeFileDocument(document: FileRollbackDocument): void {
  const file = fileJournalPath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    const descriptor = fs.openSync(temporary, 'wx', 0o600)
    try {
      fs.writeFileSync(descriptor, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
      fs.fsyncSync(descriptor)
    } finally {
      fs.closeSync(descriptor)
    }
    fs.renameSync(temporary, file)
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600)
  } finally {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) } catch { /* best effort cleanup */ }
  }
}

function fileEntryKey(entry: Pick<FileRollbackEntry, 'tenantId' | 'sessionId' | 'requestKey'>): string {
  return `${entry.tenantId}\u0000${entry.sessionId}\u0000${entry.requestKey}`
}

function getFileEntry(tenantId: string, sessionId: string, messageId: string, requestKey: string): ConversationRollback | undefined {
  const entry = readFileDocument().entries.find(candidate =>
    fileEntryKey(candidate) === fileEntryKey({ tenantId, sessionId, requestKey }))
  if (entry && entry.messageId !== messageId) {
    throw Object.assign(new Error('回退请求标识已绑定另一个目标消息'), { statusCode: 409 })
  }
  return entry?.record
}

function saveFileEntry(tenantId: string, sessionId: string, messageId: string, requestKey: string, record: ConversationRollback): void {
  const lease = acquireResourceLease(fileLockPath(), 'rollback journal')
  try {
    const document = readFileDocument()
    const key = fileEntryKey({ tenantId, sessionId, requestKey })
    const existing = document.entries.find(entry => fileEntryKey(entry) === key)
    if (existing && existing.messageId !== messageId) {
      throw Object.assign(new Error('回退请求标识已绑定另一个目标消息'), { statusCode: 409 })
    }
    const next: FileRollbackEntry = { tenantId, sessionId, messageId, requestKey, record }
    const index = existing ? document.entries.indexOf(existing) : -1
    if (index === -1) document.entries.push(next)
    else document.entries[index] = next
    // The journal is bounded retry state, not an unbounded transcript.
    if (document.entries.length > 2048) document.entries.splice(0, document.entries.length - 2048)
    writeFileDocument(document)
  } finally {
    lease.release()
  }
}

/** Exact identities make unknown HTTP outcomes and restart retries safe after
 * the original root/messages are gone. No transcript or file bytes are copied. */
export class RollbackJournal {
  private async ready(): Promise<Client> {
    const db = getDb()
    let ready = schemas.get(db)
    if (!ready) {
      ready = db.execute(`CREATE TABLE IF NOT EXISTS conversation_rollback_requests (
        tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, request_key TEXT NOT NULL, message_id TEXT NOT NULL,
        record TEXT NOT NULL, PRIMARY KEY (tenant_id,session_id,request_key)
      )`).then(() => {})
      schemas.set(db, ready)
      ready.catch(() => { if (schemas.get(db) === ready) schemas.delete(db) })
    }
    await ready
    return db
  }

  async get(tenantId: string, sessionId: string, messageId: string, requestKey: string): Promise<ConversationRollback | undefined> {
    if (useFileJournal()) return getFileEntry(tenantId, sessionId, messageId, requestKey)
    const db = await this.ready()
    const result = await db.execute({ sql: 'SELECT message_id,record FROM conversation_rollback_requests WHERE tenant_id=? AND session_id=? AND request_key=?',
      args: [tenantId, sessionId, requestKey] })
    if (result.rows[0] && result.rows[0].message_id !== messageId)
      throw Object.assign(new Error('回退请求标识已绑定另一个目标消息'), { statusCode: 409 })
    return result.rows[0] ? JSON.parse(String(result.rows[0].record)) as ConversationRollback : undefined
  }

  /** Caller owns the session history mutation lease for every update. */
  async save(tenantId: string, sessionId: string, messageId: string, requestKey: string, record: ConversationRollback): Promise<void> {
    if (useFileJournal()) {
      saveFileEntry(tenantId, sessionId, messageId, requestKey, record)
      return
    }
    const db = await this.ready()
    await db.execute({ sql: `INSERT INTO conversation_rollback_requests(tenant_id,session_id,request_key,message_id,record) VALUES(?,?,?,?,?)
      ON CONFLICT(tenant_id,session_id,request_key) DO UPDATE SET record=excluded.record WHERE message_id=excluded.message_id`,
      args: [tenantId, sessionId, requestKey, messageId, JSON.stringify(record)] })
  }
}
