import type { Client } from '@libsql/client'

export async function up(client: Client): Promise<void> {
  const tx = await client.transaction('write')
  try {
    const { rows } = await tx.execute('PRAGMA table_info(models)')
    if (rows.length && !rows.some(row => row.name === 'image_headers')) {
      await tx.execute('ALTER TABLE models ADD COLUMN image_headers TEXT')
    }
    await tx.commit()
  } catch (error) {
    await tx.rollback().catch(() => undefined)
    throw error
  } finally {
    tx.close()
  }
}
