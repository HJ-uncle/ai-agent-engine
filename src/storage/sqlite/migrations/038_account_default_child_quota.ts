import type { Client } from '@libsql/client'

/** Keep the account-family trigger in existing databases aligned with the service default. */
export async function up(db: Client): Promise<void> {
  await db.batch([
    'DROP TRIGGER IF EXISTS guard_account_child_capacity',
    `CREATE TRIGGER IF NOT EXISTS guard_account_child_capacity BEFORE INSERT ON account_children
      WHEN (SELECT count(*) FROM account_children WHERE parent_id=NEW.parent_id) >=
        COALESCE((SELECT child_limit FROM account_child_quotas WHERE parent_id=NEW.parent_id),5)
      BEGIN SELECT RAISE(ABORT,'account child limit reached'); END`,
  ], 'write')
}
