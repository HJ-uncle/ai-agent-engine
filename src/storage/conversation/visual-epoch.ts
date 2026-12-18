import { createHash } from 'node:crypto'
import type { Client, Row, Transaction } from '@libsql/client'

type Scope = { tenantId: string; sessionId: string }
export type VisualGuard = { epoch: number; assertCurrent: () => void; rootRunId: string; attemptId?: string }
const schema = `CREATE TABLE IF NOT EXISTS conversation_visual_epochs (
  scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL CHECK(epoch>0))`

// Put these first in the authoritative SQLite delete batch. Return the retired address
// from that same write, never guess which generation to clean after a concurrent clear.
export function advanceVisualStatements(scope: string) {
  return [schema, { sql: `INSERT INTO conversation_visual_epochs(scope,epoch) VALUES(?,1)
    ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1 RETURNING epoch-1 AS retired`, args: [scope] }]
}

export function visualStale(): never {
  throw Object.assign(new Error('Visual history is no longer current'), { code: 'VISUAL_STALE' })
}

// Only schema readiness is reusable. Epoch and ownership always come from a live snapshot.
const ready = new WeakSet<Client>()
const epochQuery = (scope: string) => ({ sql: 'SELECT epoch FROM conversation_visual_epochs WHERE scope=?', args: [scope] })

// Share only concurrent preflight reads, never a resolved generation. Writes still
// recheck the epoch inside their transaction. A microtask seals the read cohort.
const opening = new WeakMap<Client, Map<string, Promise<number>>>()
export function visualEpoch(db: Client, scope: string): Promise<number> {
  let group = opening.get(db)
  if (!group) {
    group = new Map()
    opening.set(db, group)
    queueMicrotask(() => opening.delete(db))
  }
  const pending = group.get(scope)
  if (pending) return pending
  const query = readEpoch(db, scope)
  group.set(scope, query)
  return query
}

async function readEpoch(db: Client, scope: string): Promise<number> {
  if (!ready.has(db)) {
    await db.execute(schema)
    ready.add(db)
  }
  return checkedEpoch((await db.execute(epochQuery(scope))).rows[0])
}

function checkedEpoch(row?: Row) {
  if (!row) return 0
  const value = Number(row.epoch)
  if (!Number.isSafeInteger(value) || value < 1) visualStale()
  return value
}

export function assertLive(guard?: VisualGuard) {
  if (!guard) return
  try { guard.assertCurrent() } catch { visualStale() }
}

// Epoch zero keeps the legacy address. Retired addresses never alias fresh receipts,
// even if deleting a sidecar fails or an old file is restored from a backup.
export function visualGeneration(scope: string, epoch: number) {
  return epoch === 0 ? scope : createHash('sha256').update(`${scope}:${epoch}`).digest('hex')
}

// Take the cross-process file lease before entering this transaction, not vice versa.
// The transaction excludes both persisted attempt replacement and epoch advances.
export async function withVisualGuard<T>(db: Client, ctx: Scope, scope: string, guard: VisualGuard | undefined,
  action: (tx: Transaction, address: string) => Promise<T>): Promise<T> {
  return withVisualSnapshot(db, ctx, scope, [guard], (tx, address, check) => {
    check(guard)
    return action(tx, address)
  })
}

export async function withVisualSnapshot<T>(db: Client, ctx: Scope, scope: string, guards: (VisualGuard | undefined)[] | (() => (VisualGuard | undefined)[]),
  action: (tx: Transaction, address: string, check: (guard?: VisualGuard) => void) => Promise<T>): Promise<T> {
  const tx = await db.transaction('write')
  try {
    const attempts = new Map<string, number>()
    const queries = [epochQuery(scope)]
    for (const guard of typeof guards === 'function' ? guards() : guards) {
      if (!guard?.attemptId || !guard.rootRunId) continue
      const identity = JSON.stringify([guard.rootRunId, guard.attemptId])
      if (attempts.has(identity)) continue
      attempts.set(identity, queries.length)
      queries.push({ sql: `SELECT 1 FROM root_runs WHERE tenant_id=? AND session_id=? AND run_id=?
        AND CASE WHEN json_valid(state) THEN json_extract(state,'$.attemptId')=?
        AND json_extract(state,'$.status')='running' ELSE 0 END`,
        args: [ctx.tenantId, ctx.sessionId, guard.rootRunId, guard.attemptId] })
    }
    const results = !ready.has(db) ? (await tx.batch([schema, ...queries])).slice(1)
      : queries.length === 1 ? [await tx.execute(queries[0])] : await tx.batch(queries)
    const epoch = checkedEpoch(results[0].rows[0])
    const result = await action(tx, visualGeneration(scope, epoch), guard => {
      if (!guard) return
      if (guard.epoch !== epoch || !guard.rootRunId) visualStale()
      if (guard.attemptId !== undefined) {
        const index = attempts.get(JSON.stringify([guard.rootRunId, guard.attemptId]))
        if (index === undefined || !results[index].rows.length) visualStale()
      }
      assertLive(guard)
    })
    await tx.commit()
    ready.add(db)
    return result
  } catch (error) {
    if (!tx.closed) await tx.rollback()
    throw error
  } finally { tx.close() }
}
