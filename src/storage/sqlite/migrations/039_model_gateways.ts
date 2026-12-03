import type { Client } from '@libsql/client'

const httpPolicyColumn = 'allow_insecure_http INTEGER CHECK (allow_insecure_http IN (0, 1))'

/** Gateway identities and models are independent from the legacy models unique key. */
export async function up(client: Client): Promise<void> {
  const results = await client.batch([
    { sql: `CREATE TABLE IF NOT EXISTS model_gateways (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'default',
      gateway_key TEXT NOT NULL,
      name TEXT NOT NULL,
      api_format TEXT NOT NULL,
      base_url TEXT NOT NULL,
      ${httpPolicyColumn},
      auth_type TEXT NOT NULL,
      required_headers TEXT NOT NULL DEFAULT '[]',
      revision INTEGER NOT NULL DEFAULT 1,
      credentials TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(tenant_id, gateway_key)
    )` },
    { sql: `CREATE TABLE IF NOT EXISTS model_gateway_models (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'default',
      gateway_id TEXT NOT NULL REFERENCES model_gateways(id),
      model_id TEXT NOT NULL,
      display_name TEXT,
      is_enabled INTEGER NOT NULL DEFAULT 1,
      capabilities TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      deleted_at INTEGER,
      UNIQUE(tenant_id, gateway_id, model_id)
    )` },
    { sql: 'CREATE INDEX IF NOT EXISTS idx_model_gateway_models_tenant ON model_gateway_models(tenant_id, deleted_at)' },
    { sql: 'PRAGMA table_info(model_gateways)' },
  ], 'write')
  if (results.at(-1)?.rows.some(column => column.name === 'allow_insecure_http')) return

  // An older table may already exist on a running desktop. Check again under a write
  // lock in case another connection just upgraded it. Existing policy stays unknown until reimport.
  const tx = await client.transaction('write')
  try {
    const info = await tx.execute('PRAGMA table_info(model_gateways)')
    if (!info.rows.some(column => column.name === 'allow_insecure_http')) await tx.execute(`ALTER TABLE model_gateways ADD COLUMN ${httpPolicyColumn}`)
    await tx.commit()
  } catch (error) {
    await tx.rollback().catch(() => undefined)
    throw error
  } finally { tx.close() }
}
