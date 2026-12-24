import type { Client, InValue } from '@libsql/client'
import { ensureTodoSchema } from '../storage/sqlite/migrations/006_add_todos_cron.js'
import { up as ensureSubagentRunsSchema } from '../storage/sqlite/migrations/019_subagent_runs.js'
import { up as ensureTaskPlansSchema } from '../storage/sqlite/migrations/028_task_plans.js'
import { up as ensureTaskPlanGoalsSchema } from '../storage/sqlite/migrations/046_task_plan_goals.js'
import { ensureSubagentDeltaSchema } from '../core/subagent/durable-schema.js'
import { ensureSessionToolkitsSchema } from '../storage/session/toolkits.js'

export async function tableExists(db: Client, name: string): Promise<boolean> {
  const res = await db.execute({
    sql: "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1",
    args: [name],
  })
  return res.rows.length > 0
}

export async function getTableColumns(db: Client, name: string): Promise<Set<string>> {
  if (!(await tableExists(db, name))) return new Set()
  const res = await db.execute(`PRAGMA table_info(${name})`)
  return new Set(res.rows.map(row => String(row.name)))
}

export async function safeQueryRows(
  db: Client,
  table: string,
  sql: string,
  args: InValue[],
): Promise<Array<Record<string, unknown>>> {
  if (!(await tableExists(db, table))) return []
  const res = await db.execute({ sql, args })
  return res.rows.map(row => ({ ...(row as Record<string, unknown>) }))
}

/**
 * Ensure every coordination table potentially populated during session import
 * exists in a fresh or `coordination-only` SQLite database.
 */
export async function ensurePortabilityTargetSchemas(db: Client): Promise<void> {
  await db.execute(`CREATE TABLE IF NOT EXISTS sessions (
    session_id  TEXT NOT NULL,
    tenant_id   TEXT NOT NULL DEFAULT 'default',
    agent_id    TEXT,
    metadata    TEXT,
    created_at  INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (session_id, tenant_id)
  )`)
  await ensureSessionToolkitsSchema(db)

  await db.execute(`CREATE TABLE IF NOT EXISTS conversation_forks (
    tenant_id                   TEXT NOT NULL DEFAULT 'default',
    session_id                  TEXT NOT NULL,
    source_session_id           TEXT NOT NULL,
    source_title                TEXT,
    source_turn_id              TEXT,
    source_run_id               TEXT,
    source_assistant_message_id TEXT,
    mapped_turn_id              TEXT,
    mapped_run_id               TEXT,
    mapped_assistant_message_id TEXT,
    inherited_seq_watermark     INTEGER,
    inherited_turn_count        INTEGER,
    forked_at                   INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, session_id)
  )`)

  await db.execute(`CREATE TABLE IF NOT EXISTS root_runs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    run_id TEXT NOT NULL UNIQUE,
    turn_id TEXT NOT NULL,
    state TEXT NOT NULL
  )`)
  await db.execute('CREATE INDEX IF NOT EXISTS root_runs_session ON root_runs(tenant_id, session_id, seq)')

  await ensureTodoSchema(db)
  await ensureTaskPlansSchema(db)
  await ensureTaskPlanGoalsSchema(db)

  await db.execute(`CREATE TABLE IF NOT EXISTS task_plan_wake_conditions (
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    todo_id TEXT NOT NULL,
    hook_id TEXT NOT NULL,
    spec TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, session_id, todo_id)
  )`)

  await ensureSubagentRunsSchema(db)
  await ensureSubagentDeltaSchema(db)

  await db.execute(`CREATE TABLE IF NOT EXISTS final_result_manifests (
    tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL, turn_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL, items TEXT NOT NULL, final_result TEXT,
    PRIMARY KEY (tenant_id, session_id, run_id)
  )`)
  await db.execute(`CREATE TABLE IF NOT EXISTS child_artifact_manifests (
    tenant_id TEXT NOT NULL, parent_session_id TEXT NOT NULL, child_session_id TEXT NOT NULL,
    run_id TEXT NOT NULL, root_run_id TEXT NOT NULL, root_attempt_id TEXT NOT NULL,
    report_key TEXT NOT NULL, input_hash TEXT NOT NULL, items TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (tenant_id, child_session_id, run_id, report_key)
  )`)
  await db.execute(`CREATE TABLE IF NOT EXISTS generated_image_batches (
    tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL, turn_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    user_message_id TEXT NOT NULL, assistant_message_id TEXT NOT NULL, final_result TEXT NOT NULL,
    PRIMARY KEY (tenant_id, session_id, run_id)
  )`)
  await db.execute(`CREATE TABLE IF NOT EXISTS generated_media_items (
    tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL, turn_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    items TEXT NOT NULL, PRIMARY KEY (tenant_id, session_id, run_id)
  )`)
  await db.execute(`CREATE TABLE IF NOT EXISTS result_asset_sources (
    tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, asset_id TEXT NOT NULL, source_change_id TEXT,
    PRIMARY KEY (tenant_id, session_id, asset_id)
  )`)

  await db.execute(`CREATE TABLE IF NOT EXISTS session_media_assets (
    asset_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('image', 'video', 'audio')),
    role TEXT NOT NULL CHECK(role IN ('generated', 'uploaded', 'export', 'imported')),
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    duration_ms INTEGER,
    width INTEGER,
    height INTEGER,
    fps REAL,
    has_audio INTEGER,
    source_job_id TEXT,
    source_node_id TEXT,
    source_result_run_id TEXT,
    source_result_asset_id TEXT,
    metadata TEXT,
    created_at INTEGER NOT NULL
  )`)

  await db.execute(`CREATE TABLE IF NOT EXISTS file_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE, tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT, run_id TEXT,
    path TEXT NOT NULL, kind TEXT NOT NULL, old_content TEXT, new_content TEXT,
    old_hash TEXT, new_hash TEXT, old_snapshot_ref TEXT, new_snapshot_ref TEXT,
    truncated INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL,
    source TEXT, command_job_id TEXT, requires_explicit_revert INTEGER NOT NULL DEFAULT 0,
    producer_child_session_id TEXT, producer_run_id TEXT, created_directories TEXT, tool_call_id TEXT
  )`)
  const fcCols = await getTableColumns(db, 'file_changes')
  for (const [col, def] of [
    ['tool_call_id', 'TEXT'],
    ['producer_child_session_id', 'TEXT'],
    ['producer_run_id', 'TEXT'],
    ['old_snapshot_ref', 'TEXT'],
    ['new_snapshot_ref', 'TEXT'],
    ['source', 'TEXT'],
    ['command_job_id', 'TEXT'],
    ['requires_explicit_revert', 'INTEGER NOT NULL DEFAULT 0'],
    ['created_directories', 'TEXT'],
  ] as const) {
    if (!fcCols.has(col)) {
      try { await db.execute(`ALTER TABLE file_changes ADD COLUMN ${col} ${def}`) } catch { /* ignore */ }
    }
  }

  await db.execute(`CREATE TABLE IF NOT EXISTS created_directory_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT, run_id TEXT,
    path TEXT NOT NULL, identity_json TEXT NOT NULL, source TEXT, command_job_id TEXT,
    requires_explicit_revert INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL
  )`)
}
