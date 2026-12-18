import { createHash } from 'node:crypto'
import type { Transaction } from '@libsql/client'
import type { SubagentRun } from '../subagent/types.js'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const PAGE = 64

// Storage also serves installations that have never opened a governance journal.
// Do not initialize/migrate the journal from inside another writer's transaction.
async function available(tx: Transaction): Promise<boolean> {
  const result = await tx.execute(`SELECT count(*) AS n FROM pragma_table_info('execution_governance')
    WHERE name IN ('identity','tenant_key','session_key','run_key','protected_state','intent','updated_at')`)
  return Number(result.rows[0]?.n) === 7
}

type Owner = { sessionId: string; runId: string }

/** Caller holds the same write transaction as the authoritative deletion/terminal transition. */
async function remove(tx: Transaction, tenant: string, kind: 'root' | 'child', owners: Owner[]) {
  if (!owners.length) return
  const keys = owners.map(({ sessionId, runId }) => [digest(JSON.stringify([tenant, sessionId, kind, runId])), digest(sessionId), digest(runId)])
  // The identity PK bounds lookup work. Require independent ownership fields too:
  // migrated unowned rows, unknown effects and pending mutations never qualify.
  await tx.execute({ sql: `WITH victims(id,session,run) AS (VALUES ${keys.map(() => '(?,?,?)').join(',')})
    DELETE FROM execution_governance WHERE identity IN (SELECT id FROM victims)
      AND tenant_key=? AND protected_state=0 AND intent IS NULL AND updated_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM victims WHERE id=identity AND session=session_key AND run=run_key)`,
    args: [...keys.flat(), digest(tenant)] })
}

/** Process only the deleted set in bounded pages, never scan the global journal or expire by age. */
export async function removeDeletedGovernance(tx: Transaction, tenant: string, target:
  | { kind: 'root'; sessionId: string; turnIds?: string[] }
  | { kind: 'child'; parentSessionId: string }
  | { kind: 'child'; runIds: string[] }) {
  if (!await available(tx)) return
  if ('runIds' in target) {
    for (let i = 0; i < target.runIds.length; i += PAGE) {
      const ids = target.runIds.slice(i, i + PAGE)
      const result = await tx.execute({ sql: `SELECT run_id,child_session_id FROM subagent_runs WHERE tenant_id=?
        AND run_id IN (${ids.map(() => '?').join(',')})`, args: [tenant, ...ids] })
      await remove(tx, tenant, 'child', result.rows.map(row => ({ sessionId: String(row.child_session_id), runId: String(row.run_id) })))
    }
    return
  }
  if (target.kind === 'root' && target.turnIds?.length === 0) return
  let cursor = 0
  for (;;) {
    const result = await tx.execute(target.kind === 'root' ? {
      sql: `SELECT seq AS cursor,session_id,run_id FROM root_runs WHERE tenant_id=? AND session_id=? AND seq>?
        ${target.turnIds ? `AND turn_id IN (${target.turnIds.map(() => '?').join(',')})` : ''} ORDER BY seq LIMIT ?`,
      args: [tenant, target.sessionId, cursor, ...(target.turnIds ?? []), PAGE],
    } : {
      sql: `SELECT rowid AS cursor,child_session_id AS session_id,run_id FROM subagent_runs
        WHERE tenant_id=? AND parent_session_id=? AND rowid>? ORDER BY rowid LIMIT ?`,
      args: [tenant, target.parentSessionId, cursor, PAGE],
    })
    await remove(tx, tenant, target.kind, result.rows.map(row => ({ sessionId: String(row.session_id), runId: String(row.run_id) })))
    if (result.rows.length < PAGE) return
    cursor = Number(result.rows[PAGE - 1].cursor)
  }
}

/** Even success can resume the original delegated input. A follow-up with a new task cannot. */
export async function collectFinishedChildGovernance(tx: Transaction,
  run: Pick<SubagentRun, 'tenantId' | 'childSessionId' | 'runId' | 'status' | 'externalEffectStatus'>) {
  if (!['succeeded', 'failed', 'cancelled'].includes(run.status) || run.externalEffectStatus === 'unknown') return
  if (!await available(tx)) return
  // A missing delegated-input anchor can be restored from the child transcript.
  // Consult the immutable authority, not a display header or a transient missing anchor.
  const { rows } = await tx.execute({ sql: `SELECT json_type(coalesce(r.record,s.snapshot),'$.continuation') AS profile
    FROM subagent_runs s LEFT JOIN subagent_records r ON r.tenant_id=s.tenant_id AND r.run_id=s.run_id
    WHERE s.tenant_id=? AND s.child_session_id=? AND s.run_id=? AND s.status=?
      AND (r.record IS NOT NULL OR json_extract(s.snapshot,'$.schemaVersion')=1)`,
    args: [run.tenantId, run.childSessionId, run.runId, run.status] })
  if (!rows.length || rows[0].profile !== null) return
  await remove(tx, run.tenantId, 'child', [{ sessionId: run.childSessionId, runId: run.runId }])
}
