import type { Client } from '@libsql/client'

/**
 * Relax agents.reasoning_effort CHECK constraint from the legacy 3-value list
 * ('low', 'medium', 'high') to any non-empty trimmed effort string (1–64 chars).
 * Foreign keys must be temporarily disabled outside the transaction so dropping
 * the old agents table does not trigger ON DELETE CASCADE on child relation tables.
 */
export async function relaxAgentReasoningEffortCheck(client: Client): Promise<void> {
  const meta = await client.execute("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'agents'")
  const tableSql = String(meta.rows[0]?.sql ?? '')
  if (!tableSql || !tableSql.includes("IN ('low', 'medium', 'high')")) return

  const info = await client.execute('PRAGMA table_info(agents)')
  const cols = new Set(info.rows.map(row => String(row.name)))

  await client.execute('PRAGMA foreign_keys = OFF')
  try {
    const tx = await client.transaction('write')
    try {
      await tx.execute(`CREATE TABLE agents_045_next (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL DEFAULT 'default',
        name TEXT NOT NULL,
        description TEXT,
        system_prompt TEXT,
        developer_instructions TEXT,
        model TEXT,
        reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR length(trim(reasoning_effort)) BETWEEN 1 AND 64),
        temperature REAL,
        read_only INTEGER CHECK (read_only IS NULL OR read_only IN (0, 1)),
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`)
      const selectCols = [
        'id',
        'tenant_id',
        'name',
        cols.has('description') ? 'description' : 'NULL',
        cols.has('system_prompt') ? 'system_prompt' : 'NULL',
        cols.has('developer_instructions') ? 'developer_instructions' : 'NULL',
        cols.has('model') ? 'model' : 'NULL',
        cols.has('reasoning_effort') ? 'reasoning_effort' : 'NULL',
        cols.has('temperature') ? 'temperature' : 'NULL',
        cols.has('read_only') ? 'read_only' : 'NULL',
        cols.has('created_at') ? 'created_at' : '(unixepoch())',
        cols.has('updated_at') ? 'updated_at' : '(unixepoch())',
      ]
      await tx.execute(
        `INSERT INTO agents_045_next (id, tenant_id, name, description, system_prompt, developer_instructions, model, reasoning_effort, temperature, read_only, created_at, updated_at)
         SELECT ${selectCols.join(', ')} FROM agents`,
      )
      await tx.execute('DROP TABLE agents')
      await tx.execute('ALTER TABLE agents_045_next RENAME TO agents')
      await tx.execute('CREATE INDEX IF NOT EXISTS idx_agents_tenant ON agents(tenant_id)')
      await tx.commit()
    } catch (err) {
      await tx.rollback().catch(() => {})
      throw err
    }
  } finally {
    await client.execute('PRAGMA foreign_keys = ON').catch(() => {})
  }
}

export async function up(client: Client): Promise<void> {
  await relaxAgentReasoningEffortCheck(client)
}
