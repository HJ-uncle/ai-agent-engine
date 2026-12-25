import type { Client } from '@libsql/client'
import { ensureCronRunSchema } from '../../cron/runs.js'

// Add trigger_kind to cron_runs and scope the scheduled uniqueness index so manual runs can coexist with scheduled runs.
export async function up(db: Client): Promise<void> {
  await ensureCronRunSchema(db)
}
