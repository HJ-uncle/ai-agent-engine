import type { Client } from '@libsql/client'

// Allow gateway-imported image/video/audio models to persist default mediaConfig parameters.
export async function up(db: Client): Promise<void> {
  const info = await db.execute('PRAGMA table_info(model_gateway_models)')
  if (!info.rows.length || info.rows.some(row => row.name === 'media_config')) return
  try {
    await db.execute('ALTER TABLE model_gateway_models ADD COLUMN media_config TEXT')
  } catch (error) {
    // Another engine may have installed the same column after our read.
    if (!/duplicate column name/i.test(String(error))) throw error
  }
}
