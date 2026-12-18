import type { Client } from '@libsql/client'

// Keep hierarchy on the ordered plan, not on unrelated personal todos.
export async function up(db: Client): Promise<void> {
  const columns = ['plan_kind', 'parent_id', 'progress_text', 'result_text']
  const info = await db.execute('PRAGMA table_info(task_plan_items)')
  for (const name of columns) {
    if (info.rows.some(row => row.name === name)) continue
    try {
      await db.execute(`ALTER TABLE task_plan_items ADD COLUMN ${name} TEXT`)
    } catch (error) {
      // Another engine may have installed the same column after our read.
      if (!/duplicate column name/i.test(String(error))) throw error
    }
  }
}
