/**
 * Durable three-layer verification state per model record:
 * - 'inferred': catalog / rule-based capabilities only
 * - 'connection_verified': read-only connection probe succeeded (no billable generation)
 * - 'live_tested': at least one real generation / completion succeeded
 */
import type { Client } from '@libsql/client'
import { getDb } from '../sqlite/db.js'

export type ModelVerificationLevel = 'inferred' | 'connection_verified' | 'live_tested'

export interface ModelVerificationRecord {
  modelRecordId: string
  tenantId: string
  level: ModelVerificationLevel
  verificationMethod?: string
  updatedAt: number
}

const LEVEL_RANK: Record<ModelVerificationLevel, number> = {
  inferred: 0,
  connection_verified: 1,
  live_tested: 2,
}

const schemas = new WeakMap<Client, Promise<void>>()

async function ready(db: Client): Promise<void> {
  let promise = schemas.get(db)
  if (!promise) {
    promise = db.batch([
      `CREATE TABLE IF NOT EXISTS model_verification_states (
        tenant_id TEXT NOT NULL,
        model_record_id TEXT NOT NULL,
        level TEXT NOT NULL CHECK(level IN ('inferred', 'connection_verified', 'live_tested')),
        verification_method TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, model_record_id)
      )`,
    ], 'write').then(() => {})
    schemas.set(db, promise)
    promise.catch(() => { if (schemas.get(db) === promise) schemas.delete(db) })
  }
  await promise
}

export async function recordModelVerification(
  tenantId: string,
  modelRecordId: string,
  level: ModelVerificationLevel,
  verificationMethod?: string,
  db: Client = getDb(),
): Promise<void> {
  if (!modelRecordId || modelRecordId === 'new') return
  try {
    await ready(db)
    const existing = await db.execute({
      sql: `SELECT level FROM model_verification_states WHERE tenant_id = ? AND model_record_id = ?`,
      args: [tenantId, modelRecordId],
    })
    const currentLevel = existing.rows.length
      ? (String(existing.rows[0]['level']) as ModelVerificationLevel)
      : 'inferred'
    // Never downgrade 'live_tested' back to 'connection_verified' on a read-only re-check
    const nextLevel: ModelVerificationLevel =
      LEVEL_RANK[level] >= LEVEL_RANK[currentLevel] ? level : currentLevel
    await db.execute({
      sql: `INSERT INTO model_verification_states (tenant_id, model_record_id, level, verification_method, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(tenant_id, model_record_id) DO UPDATE SET
              level = excluded.level,
              verification_method = COALESCE(excluded.verification_method, model_verification_states.verification_method),
              updated_at = excluded.updated_at`,
      args: [tenantId, modelRecordId, nextLevel, verificationMethod ?? null, Date.now()],
    })
  } catch {
    // Non-critical telemetry/verification state should never break primary execution
  }
}

export async function resetModelVerification(
  tenantId: string,
  modelRecordId: string,
  db: Client = getDb(),
): Promise<void> {
  if (!modelRecordId) return
  try {
    await ready(db)
    await db.execute({
      sql: `DELETE FROM model_verification_states WHERE tenant_id = ? AND model_record_id = ?`,
      args: [tenantId, modelRecordId],
    })
  } catch {
    // Ignore when DB is unavailable
  }
}

export async function listModelVerifications(
  tenantId: string,
  db: Client = getDb(),
): Promise<Map<string, ModelVerificationRecord>> {
  const map = new Map<string, ModelVerificationRecord>()
  try {
    await ready(db)
    const res = await db.execute({
      sql: `SELECT model_record_id, level, verification_method, updated_at
            FROM model_verification_states WHERE tenant_id = ?`,
      args: [tenantId],
    })
    for (const row of res.rows) {
      const id = String(row['model_record_id'])
      map.set(id, {
        modelRecordId: id,
        tenantId,
        level: String(row['level']) as ModelVerificationLevel,
        ...(row['verification_method'] != null ? { verificationMethod: String(row['verification_method']) } : {}),
        updatedAt: Number(row['updated_at']),
      })
    }
  } catch {
    // Ignore
  }
  return map
}
