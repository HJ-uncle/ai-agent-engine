import type { Client } from '@libsql/client'
import { ensureCronRunSchema } from '../../cron/runs.js'
import { ensureCronJobP1Schema } from '../../cron/index.js'

// P1 schema additions: nominal run cursor for jitter-free scheduling, plus worktree & archive columns on cron_runs.
export async function up(db: Client): Promise<void> {
  await ensureCronJobP1Schema(db)
  await ensureCronRunSchema(db)
}
