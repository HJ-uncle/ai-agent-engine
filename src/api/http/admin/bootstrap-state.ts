import type { Transaction } from '@libsql/client'

type Sql = Pick<Transaction, 'execute'>
// These are non-secret, monotonic receipts, not credentials. A vacant role is not a fresh install.
export const ownerReceipt = 'bootstrap.owner.v1'
export const tenantReceipt = 'bootstrap.default-tenant.v1'
export const rememberBootstrap = (db: Sql, id: typeof ownerReceipt | typeof tenantReceipt) =>
  db.execute({ sql: 'INSERT OR IGNORE INTO admin_schema(id) VALUES(?)', args: [id] })

export async function installBootstrapReceipts(tx: Transaction): Promise<void> {
  const migration = 'bootstrap.receipts.v1'
  if ((await tx.execute({ sql: 'SELECT 1 FROM admin_schema WHERE id=?', args: [migration] })).rows.length) return
  // Adopt legacy state, including disabled members and issuance followed by deletion. A mere
  // unsuccessful attempt or a login with a temporary desktop grant is not a completed bootstrap.
  await tx.execute({sql: `INSERT OR IGNORE INTO admin_schema(id) SELECT ? WHERE EXISTS (SELECT 1 FROM admin_members)
    OR EXISTS (SELECT 1 FROM admin_audit WHERE outcome='success' AND action IN ('credential.issue','offline.recovery.create','member.create'))`, args:[ownerReceipt]})
  await tx.execute(`CREATE TRIGGER IF NOT EXISTS admin_remember_first_key AFTER INSERT ON admin_credentials
    BEGIN INSERT OR IGNORE INTO admin_schema(id) VALUES('${ownerReceipt}'); END`)
  await tx.execute({ sql: 'INSERT INTO admin_schema(id) VALUES(?)', args: [migration] })
}

export async function bootstrapReceipts(management: Sql): Promise<Set<string>> {
  const rows = (await management.execute({sql:'SELECT id FROM admin_schema WHERE id IN (?,?)', args:[ownerReceipt,tenantReceipt]})).rows
  return new Set(rows.map(row => String(row.id)))
}

/** A lite engine need not have account tables. A failure reading an existing table is NOT absence. */
export async function hasDefaultTenant(primary: Sql): Promise<boolean> {
  if (!(await primary.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'")).rows.length) return false
  return !!(await primary.execute("SELECT 1 FROM users WHERE tenant_id='default'")).rows.length
}
