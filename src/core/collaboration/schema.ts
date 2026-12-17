import type { Client } from '@libsql/client'
import { randomBytes } from 'node:crypto'
import { ensureControllerSchema } from './controller-origin.js'

const prepared = new WeakMap<Client, Promise<void>>()
/** Preparation has no recovery side effects. Only the explicit startup owner recovers. */
export function ensureCollaborationSchema(db: Client): Promise<void> {
  let pending = prepared.get(db)
  if (!pending) {
    pending = (async () => {
      await ensureControllerSchema(db)
      await db.execute(`CREATE TABLE IF NOT EXISTS collaboration_roots (
        tenant_id TEXT NOT NULL, root_run_id TEXT NOT NULL, root_attempt_id TEXT NOT NULL,
        root_session_id TEXT NOT NULL, turn_id TEXT NOT NULL, generation TEXT NOT NULL,
        phase TEXT NOT NULL CHECK(phase IN ('open','draining','closed','interrupted')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(tenant_id,root_run_id,root_attempt_id))`)
      await db.execute(`CREATE TABLE IF NOT EXISTS collaboration_invocations (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL,
        root_run_id TEXT NOT NULL, root_attempt_id TEXT NOT NULL,
        participant_id TEXT NOT NULL, invocation_run_id TEXT NOT NULL, admitted_at INTEGER NOT NULL,
        UNIQUE(tenant_id,invocation_run_id))`)
      const columns = await db.execute('PRAGMA table_info(collaboration_invocations)')
      if (!columns.rows.some(row => row.name === 'admission_fingerprint'))
        await db.execute('ALTER TABLE collaboration_invocations ADD COLUMN admission_fingerprint TEXT')
      if (!columns.rows.some(row => row.name === 'input_closed_at'))
        await db.execute('ALTER TABLE collaboration_invocations ADD COLUMN input_closed_at INTEGER')
      await db.execute(`CREATE INDEX IF NOT EXISTS collaboration_invocations_participant
        ON collaboration_invocations(tenant_id,root_run_id,root_attempt_id,participant_id,seq)`)
      await db.execute(`CREATE TABLE IF NOT EXISTS collaboration_metadata (
        key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
      await db.execute({ sql: "INSERT OR IGNORE INTO collaboration_metadata(key,value) VALUES ('cursor-signing-key',?)", args: [randomBytes(32).toString('hex')] })
    })().catch(error => { prepared.delete(db); throw error })
    prepared.set(db, pending)
  }
  return pending
}
