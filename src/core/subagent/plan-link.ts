import type { Client, Transaction } from '@libsql/client'

/** A parent plan includes legacy session todos even without a task_plan_items row. */
export async function resolvePlanStep(db: Client | Transaction, tenantId: string, sessionId: string,
  requested: unknown, inherited?: string): Promise<string | undefined> {
  const id = requested === undefined ? inherited : requested
  if (id === undefined) return undefined
  if (typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 128) {
    throw new Error('planStepId 必须是父会话计划项的完整 ID。')
  }
  const match = await db.execute({ sql: 'SELECT 1 FROM todos WHERE tenant_id=? AND session_id=? AND id=?', args: [tenantId, sessionId, id] })
  if (match.rows.length) return id
  // Deleted items stay on historical runs only. Never infer a replacement by title or position.
  if (requested === undefined) return undefined
  throw new Error('planStepId 不属于当前父会话计划，请核对真实 ID。')
}
