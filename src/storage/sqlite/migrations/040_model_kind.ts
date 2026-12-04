import type { Client } from '@libsql/client'

/** NULL keeps legacy entries inferable, including image slugs already imported under a chat gateway. */
export async function up(client: Client): Promise<void> {
  const tx = await client.transaction('write')
  try {
    for (const table of ['models', 'model_gateway_models']) {
      const info = await tx.execute(`PRAGMA table_info(${table})`)
      if (info.rows.length && !info.rows.some(row => row.name === 'model_kind')) {
        await tx.execute(`ALTER TABLE ${table} ADD COLUMN model_kind TEXT CHECK (model_kind IS NULL OR model_kind IN ('chat', 'image'))`)
      }
    }
    await tx.commit()
  } catch (error) { await tx.rollback().catch(() => undefined); throw error }
  finally { tx.close() }
}
