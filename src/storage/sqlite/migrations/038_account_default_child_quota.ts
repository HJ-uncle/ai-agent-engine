import type { Client } from '@libsql/client'
import { accountCapacityTrigger } from './033_account_families.js'

/** Upgrade older limits; do not rebuild a current trigger when setup or startup is repeated. */
export async function up(db: Pick<Client, 'execute' | 'batch'>): Promise<void> {
  const expected = `CREATE TRIGGER ${accountCapacityTrigger}`
  const stored = await db.execute("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='guard_account_child_capacity'")
  if (stored.rows[0]?.sql === expected) return
  await db.batch(['DROP TRIGGER IF EXISTS guard_account_child_capacity', expected], 'write')
}
