import type { Client } from '@libsql/client'

/** Persist the file-agent fields for database-backed custom agents as well. */
export async function up(client: Client): Promise<void> {
  const addColumn = async (sql: string) => {
    try {
      await client.execute(sql)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!/duplicate column name|already exists/i.test(message)) throw error
    }
  }
  await addColumn('ALTER TABLE agents ADD COLUMN developer_instructions TEXT')
  await addColumn("ALTER TABLE agents ADD COLUMN reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR reasoning_effort IN ('low', 'medium', 'high'))")
  await addColumn('ALTER TABLE agents ADD COLUMN read_only INTEGER CHECK (read_only IS NULL OR read_only IN (0, 1))')
}

export async function down(client: Client): Promise<void> {
  // SQLite/libSQL deployments may not support DROP COLUMN on older versions.
  // The fields are additive and intentionally left in place for compatibility.
  void client
}
