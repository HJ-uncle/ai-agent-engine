import type { Client } from '@libsql/client'
import { getDb } from '../sqlite/db.js'

export interface SessionForkOrigin {
  sourceSessionId: string
  sourceTitle?: string
  sourceTurnId?: string
  sourceRunId?: string
  sourceAssistantMessageId?: string
  mappedTurnId?: string
  mappedRunId?: string
  mappedAssistantMessageId?: string
  inheritedSeqWatermark?: number
  inheritedTurnCount?: number
  forkedAt: number
}

export interface SessionForkChild {
  sessionId: string
  sourceTurnId?: string
  sourceRunId?: string
  sourceAssistantMessageId?: string
  mappedTurnId?: string
  mappedRunId?: string
  mappedAssistantMessageId?: string
  forkedAt: number
}

export interface SessionForkRecord extends SessionForkOrigin {
  sessionId: string
}

const schemas = new WeakMap<Client, Promise<void>>()

function ensureForkLineageSchema(db: Client): Promise<void> {
  let pending = schemas.get(db)
  if (!pending) {
    pending = (async () => {
      await db.execute(`CREATE TABLE IF NOT EXISTS conversation_forks (
        tenant_id                   TEXT NOT NULL DEFAULT 'default',
        session_id                  TEXT NOT NULL,
        source_session_id           TEXT NOT NULL,
        source_title                TEXT,
        source_turn_id              TEXT,
        source_run_id               TEXT,
        source_assistant_message_id TEXT,
        mapped_turn_id              TEXT,
        mapped_run_id               TEXT,
        mapped_assistant_message_id TEXT,
        inherited_seq_watermark     INTEGER,
        inherited_turn_count        INTEGER,
        forked_at                   INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, session_id)
      )`)
      for (const col of [
        'ALTER TABLE conversation_forks ADD COLUMN inherited_seq_watermark INTEGER',
        'ALTER TABLE conversation_forks ADD COLUMN inherited_turn_count INTEGER',
      ]) {
        try { await db.execute(col) } catch { /* column already exists */ }
      }
      await db.execute(`CREATE INDEX IF NOT EXISTS idx_conversation_forks_source
        ON conversation_forks (tenant_id, source_session_id, forked_at DESC)`)
    })().catch(error => {
      schemas.delete(db)
      throw error
    })
    schemas.set(db, pending)
  }
  return pending
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function optionalNonNegativeInt(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined
  const num = Number(value)
  return Number.isInteger(num) && num >= 0 ? num : undefined
}

function rowToOrigin(row: Record<string, unknown>): SessionForkOrigin {
  const sourceTitle = optionalString(row['source_title'])
  const sourceTurnId = optionalString(row['source_turn_id'])
  const sourceRunId = optionalString(row['source_run_id'])
  const sourceAssistantMessageId = optionalString(row['source_assistant_message_id'])
  const mappedTurnId = optionalString(row['mapped_turn_id'])
  const mappedRunId = optionalString(row['mapped_run_id'])
  const mappedAssistantMessageId = optionalString(row['mapped_assistant_message_id'])
  const inheritedSeqWatermark = optionalNonNegativeInt(row['inherited_seq_watermark'])
  const inheritedTurnCount = optionalNonNegativeInt(row['inherited_turn_count'])
  return {
    sourceSessionId: String(row['source_session_id']),
    ...(sourceTitle ? { sourceTitle } : {}),
    ...(sourceTurnId ? { sourceTurnId } : {}),
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(sourceAssistantMessageId ? { sourceAssistantMessageId } : {}),
    ...(mappedTurnId ? { mappedTurnId } : {}),
    ...(mappedRunId ? { mappedRunId } : {}),
    ...(mappedAssistantMessageId ? { mappedAssistantMessageId } : {}),
    ...(inheritedSeqWatermark !== undefined ? { inheritedSeqWatermark } : {}),
    ...(inheritedTurnCount !== undefined ? { inheritedTurnCount } : {}),
    forkedAt: Number(row['forked_at']) || 0,
  }
}

function rowToChild(row: Record<string, unknown>): SessionForkChild {
  const sourceTurnId = optionalString(row['source_turn_id'])
  const sourceRunId = optionalString(row['source_run_id'])
  const sourceAssistantMessageId = optionalString(row['source_assistant_message_id'])
  const mappedTurnId = optionalString(row['mapped_turn_id'])
  const mappedRunId = optionalString(row['mapped_run_id'])
  const mappedAssistantMessageId = optionalString(row['mapped_assistant_message_id'])
  return {
    sessionId: String(row['session_id']),
    ...(sourceTurnId ? { sourceTurnId } : {}),
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(sourceAssistantMessageId ? { sourceAssistantMessageId } : {}),
    ...(mappedTurnId ? { mappedTurnId } : {}),
    ...(mappedRunId ? { mappedRunId } : {}),
    ...(mappedAssistantMessageId ? { mappedAssistantMessageId } : {}),
    forkedAt: Number(row['forked_at']) || 0,
  }
}

export class ForkLineageStore {
  private get db(): Client {
    return getDb()
  }

  async record(tenantId: string, entry: SessionForkRecord): Promise<void> {
    const db = this.db
    await ensureForkLineageSchema(db)
    await db.execute({
      sql: `INSERT OR REPLACE INTO conversation_forks (
        tenant_id, session_id, source_session_id, source_title,
        source_turn_id, source_run_id, source_assistant_message_id,
        mapped_turn_id, mapped_run_id, mapped_assistant_message_id,
        inherited_seq_watermark, inherited_turn_count,
        forked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        tenantId,
        entry.sessionId,
        entry.sourceSessionId,
        entry.sourceTitle ?? null,
        entry.sourceTurnId ?? null,
        entry.sourceRunId ?? null,
        entry.sourceAssistantMessageId ?? null,
        entry.mappedTurnId ?? null,
        entry.mappedRunId ?? null,
        entry.mappedAssistantMessageId ?? null,
        entry.inheritedSeqWatermark ?? null,
        entry.inheritedTurnCount ?? null,
        entry.forkedAt,
      ],
    })
  }

  async getOrigin(tenantId: string, sessionId: string): Promise<SessionForkOrigin | null> {
    const db = this.db
    await ensureForkLineageSchema(db)
    const result = await db.execute({
      sql: `SELECT source_session_id, source_title, source_turn_id, source_run_id,
                   source_assistant_message_id, mapped_turn_id, mapped_run_id,
                   mapped_assistant_message_id, inherited_seq_watermark, inherited_turn_count, forked_at
            FROM conversation_forks
            WHERE tenant_id = ? AND session_id = ?
            LIMIT 1`,
      args: [tenantId, sessionId],
    })
    if (result.rows.length === 0) return null
    return rowToOrigin(result.rows[0] as unknown as Record<string, unknown>)
  }

  async listChildren(tenantId: string, sourceSessionId: string): Promise<SessionForkChild[]> {
    const db = this.db
    await ensureForkLineageSchema(db)
    const result = await db.execute({
      sql: `SELECT session_id, source_turn_id, source_run_id, source_assistant_message_id,
                   mapped_turn_id, mapped_run_id, mapped_assistant_message_id, forked_at
            FROM conversation_forks
            WHERE tenant_id = ? AND source_session_id = ?
            ORDER BY forked_at DESC, session_id ASC`,
      args: [tenantId, sourceSessionId],
    })
    return result.rows.map(row => rowToChild(row as unknown as Record<string, unknown>))
  }

  async listForTenant(tenantId: string): Promise<{
    origins: Map<string, SessionForkOrigin>
    childrenBySource: Map<string, SessionForkChild[]>
  }> {
    const db = this.db
    await ensureForkLineageSchema(db)
    const result = await db.execute({
      sql: `SELECT session_id, source_session_id, source_title, source_turn_id, source_run_id,
                   source_assistant_message_id, mapped_turn_id, mapped_run_id,
                   mapped_assistant_message_id, inherited_seq_watermark, inherited_turn_count, forked_at
            FROM conversation_forks
            WHERE tenant_id = ?
            ORDER BY forked_at DESC, session_id ASC`,
      args: [tenantId],
    })
    const origins = new Map<string, SessionForkOrigin>()
    const childrenBySource = new Map<string, SessionForkChild[]>()
    for (const raw of result.rows) {
      const row = raw as unknown as Record<string, unknown>
      const sessionId = String(row['session_id'])
      const sourceSessionId = String(row['source_session_id'])
      origins.set(sessionId, rowToOrigin(row))
      const bucket = childrenBySource.get(sourceSessionId)
      const child = rowToChild(row)
      if (bucket) bucket.push(child)
      else childrenBySource.set(sourceSessionId, [child])
    }
    return { origins, childrenBySource }
  }

  /**
   * Remove only the inbound edge for a deleted session; outbound edges from this
   * session to its descendants are intentionally retained so grandchild branches
   * keep their historical origin record.
   */
  async deleteForSession(tenantId: string, sessionId: string): Promise<void> {
    const db = this.db
    await ensureForkLineageSchema(db)
    await db.execute({
      sql: `DELETE FROM conversation_forks WHERE tenant_id = ? AND session_id = ?`,
      args: [tenantId, sessionId],
    })
  }
}

export const forkLineageStore = new ForkLineageStore()
