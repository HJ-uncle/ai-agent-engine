import type { Client } from '@libsql/client'

/** Older image connections used the dedicated Images endpoint. Only a configured host opts in to Responses. */
export async function up(client: Client): Promise<void> {
  const tx = await client.transaction('write')
  try {
    for (const table of ['models', 'model_gateway_models']) {
      const info = await tx.execute(`PRAGMA table_info(${table})`)
      if (info.rows.length && !info.rows.some(row => row.name === 'image_host_model')) {
        await tx.execute(`ALTER TABLE ${table} ADD COLUMN image_host_model TEXT CHECK (image_host_model IS NULL OR (length(image_host_model) BETWEEN 1 AND 256 AND image_host_model <> model_id AND (model_kind IS NULL OR model_kind = 'image')))`)
      }
    }
    await tx.commit()
  } catch (error) { await tx.rollback().catch(() => undefined); throw error }
  finally { tx.close() }
}
