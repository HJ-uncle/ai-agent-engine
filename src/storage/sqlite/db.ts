import { up as up29 } from './migrations/029_cron_automation.js'
import { up as up30 } from './migrations/030_conversation_projection_receipts.js'
import { up as up31 } from './migrations/031_security_audit_payloads.js'
import { up as up32 } from './migrations/032_add_model_api_format.js'
import { up as up33 } from './migrations/033_account_families.js'
import { up as up34 } from './migrations/034_account_activation.js'
import { up as up35 } from './migrations/035_account_admin_audit.js'
import { up as up36 } from './migrations/036_child_passwords.js'
import { up as up37 } from './migrations/037_add_agent_runtime_fields.js'
import { up as up38 } from './migrations/038_account_default_child_quota.js'
import { up as up43 } from './migrations/043_multimodal_models.js'
import { up as up44 } from './migrations/044_conversation_search_fts.js'
import { up as up46 } from './migrations/046_task_plan_goals.js'
import { up as up47 } from './migrations/047_model_gateway_media_config.js'
import { up as up48 } from './migrations/048_cron_manual_run.js'
import { up as up49 } from './migrations/049_cron_p1_enhancements.js'
import { up as up45 } from './migrations/045_agent_reasoning_effort.js'
import { up as up42 } from './migrations/042_model_image_headers.js'
import { up as up41 } from './migrations/041_image_host_model.js'
import { up as up40 } from './migrations/040_model_kind.js'
import { up as up39 } from './migrations/039_model_gateways.js'
import { up as up28 } from './migrations/028_task_plans.js'
import { up as up27 } from './migrations/027_cron_timeout.js'
import type { Client } from '@libsql/client'
import { repairLegacyCronTimeoutSchema } from './schema-compatibility.js'
import { SqliteCloseLedger, getLocalSqliteEpoch, type SqliteCloseableClient, type SqliteDatabaseCloseReceipt } from './local-process-client.js'
import { openEngineSqliteClient } from './shared-process-host.js'
import path from 'node:path'
import fs from 'node:fs'
import { up, userTableSql } from './migrations/001_initial.js'
import { up as up2 } from './migrations/002_add_message_id.js'
import { up as up3 } from './migrations/003_drop_deleted_at.js'
import { up as up4 } from './migrations/004_add_agents.js'
import { up as up5 } from './migrations/005_add_token_usage.js'
import { ensureTodoSchema, up as up6 } from './migrations/006_add_todos_cron.js'
import { up as up7 } from './migrations/007_add_models_management.js'
import { up as up8 } from './migrations/008_add_agent_allowed_tools.js'
import { up as up9 } from './migrations/009_add_sessions.js'
import { up as up10 } from './migrations/010_add_system_config.js'
import { ensureSecuritySchema, up as up11 } from './migrations/011_add_security_and_perf.js'
import { up as up12 } from './migrations/012_add_message_model_id.js'
import { up as up13 } from './migrations/013_add_user_name.js'
import { up as up14 } from './migrations/014_add_model_capabilities.js'
import { up as up15 } from './migrations/015_add_metadata.js'
import { up as up16 } from './migrations/016_add_tenant_configs.js'
import { up as up17 } from './migrations/017_add_skill_imports.js'
import { up as up18 } from './migrations/018_skill_imports_scope.js'
import { up as up19 } from './migrations/019_subagent_runs.js'
import { up as up20 } from './migrations/020_skill_import_identity.js'

import { up as up21 } from './migrations/021_accounts.js'
import { up as up22 } from './migrations/022_account_external_flows.js'
import { up as up23 } from './migrations/023_account_access_tokens.js'
import { up as up24 } from './migrations/024_account_identity_profiles.js'
import { up as up26 } from './migrations/026_cron_thinking_mode.js'
import { up as up25 } from './migrations/025_conversation_usage_archive.js'

// Index + 1 is the numbered migration ID. Use the actual execution order, not
// SQLite's DDL counter or an assumed version from the current environment.
const migrations = [
  up, up2, up3, up4, up5, up6, up7, up8, up9, up10,
  up11, up12, up13, up14, up15, up16, up17, up18, up19, up20,
  up21, up22, up23, up24, up25, up26, up27, up28, up29, up30,
  up31, up32, up33, up34, up35, up36, up37, up38, up39, up40,
  up41, up42, up43, up44, up45, up46, up47, up48, up49,
] as const
type AppliedSchema = Readonly<{ engineSchema: number; engineProfile: 'full' | 'coordination-only' }>
let applied: { epoch: number; schema: AppliedSchema } | undefined

/** A receipt is valid only for the exact open SQLite process that completed initDb. */
export function peekAppliedSchema(db: Client): AppliedSchema | null {
  return applied && db === peekOpenDb() && getDbEpoch(db) === applied.epoch ? applied.schema : null
}

let client: SqliteCloseableClient | null = null
let initialization: Promise<void> | null = null
let closingReceipt: Promise<SqliteDatabaseCloseReceipt | null> | null = null
const closeLedger = new SqliteCloseLedger()

/** Unknown adapters do not acquire execution authority by claiming a source epoch. */
export function getDbEpoch(db: Client): number | undefined {
  return getLocalSqliteEpoch(db)
}

/** Observe an already-open main database without creating a file or starting a child process. */
export function peekOpenDb(): Client | null {
  return client && !client.closed ? client : null
}

/** Resolve the physical coordination ledger without opening it; null denotes an in-memory ledger. */
export function mainDatabaseFile(): string | null {
  const legacyDataPath = process.env.DATA_DIR ?? './data/agent.db'
  const associatedPath = process.env.AETHER_ASSOCIATED_DB?.trim()
  // cli-lite keeps model/config/history bodies in files, while this small
  // compatibility store remains durable for root/admission/subagent and
  // other cross-process coordination facts. It deliberately never reuses the
  // legacy agent.db path when an associated store is configured.
  const dbPath = associatedPath || legacyDataPath
  const memory = !associatedPath && (process.env.AETHER_SQLITE_MODE === 'memory' || dbPath === ':memory:' || dbPath.startsWith('file::memory:'))
  return memory ? null : path.resolve(dbPath)
}

export function getDb(): Client {
  if (client && !client.closed) return client
  if (client?.closed) {
    closingReceipt = closeLedger.retire(client)
    client = null; initialization = null
  }

  const dbFile = mainDatabaseFile()
  if (dbFile) fs.mkdirSync(path.dirname(dbFile), { recursive: true })
  const url = dbFile ? `file:${dbFile}` : 'file::memory:'
  client = openEngineSqliteClient({ url }, {
    priority: 'primary',
    cacheKb: Number(process.env.SQLITE_CACHE_KB ?? 20000),
    mmapBytes: Number(process.env.SQLITE_MMAP_BYTES ?? 268435456),
    busyTimeoutMs: Number(process.env.SQLITE_BUSY_TIMEOUT_MS ?? 5000),
    inspectOnly: process.env.AETHER_SQLITE_INSPECT_ONLY === '1',
    readyAfter: closingReceipt?.then(() => {}),
  })

  return client
}

/**
 * 收集 SQLite 运行时状态（供 /api/v1/performance/stats 展示）。
 */
export async function getDbStats(): Promise<Record<string, string | number>> {
  const db = getDb()
  const keys = ['journal_mode', 'synchronous', 'cache_size', 'temp_store', 'mmap_size', 'busy_timeout', 'foreign_keys']
  const out: Record<string, string | number> = {}
  for (const k of keys) {
    try {
      const r = await db.execute(`PRAGMA ${k}`)
      if (r.rows.length > 0) {
        const row = r.rows[0]
        out[k] = (row[k] ?? Object.values(row)[0]) as string | number
      }
    } catch { /* ignore */ }
  }
  return out
}

/**
 * 在应用启动时调用一次，确保所有表和列都存在。
 * 使用 CREATE TABLE IF NOT EXISTS，完全幂等，安全重复执行。
 */
export function initDb(): Promise<void> {
  const db = getDb()
  if (initialization) return initialization
  const epoch = getDbEpoch(db)
  const pending = initializeSchema(db).then(schema => {
    if (epoch !== undefined && peekOpenDb() === db && getDbEpoch(db) === epoch && schema.engineSchema > 0) {
      applied = { epoch, schema: Object.freeze(schema) }
    }
  }).catch(error => {
    if (initialization === pending) initialization = null
    throw error
  })
  initialization = pending
  return pending
}

async function initializeSchema(db: Client): Promise<AppliedSchema> {
  // cli-lite starts with an empty coordination database. Conversation/model/
  // settings bodies live in file backends, while root admission, collaboration,
  // command jobs and subagent stores create only their own transactional tables
  // when a request actually enables that capability. Existing databases are
  // never destructively pruned; AETHER_SQLITE_SCHEMA=full remains the explicit
  // compatibility escape hatch for legacy deployments.
  if ((process.env.AETHER_SQLITE_SCHEMA ?? '').trim().toLowerCase() === 'coordination-only') {
    await db.execute('PRAGMA foreign_keys = ON')
    // All Work entry points (including a bare first chat) need the stable
    // session-to-agent association before root admission; no history body is stored here.
    await up9(db)
    const sessionColumns = (await db.execute('PRAGMA table_info(sessions)')).rows
    if (!sessionColumns.some(column => column.name === 'metadata')) await db.execute('ALTER TABLE sessions ADD COLUMN metadata TEXT')
    // Keep tenant identity scoping and command/network policy + audit intact in lite Work.
    await up16(db)
    await ensureSecuritySchema(db)
    await up31(db)
    // Reconnection reads session-scoped tasks even if no plan tool was used.
    await ensureTodoSchema(db)
    await up28(db)
    // 账号身份同样属于跨请求协调事实：桌面客户端会用内置引擎的 /auth/account
    // 路由登录与续期，因此轻量档案也必须创建账号表，否则账号请求会因缺表直接 500。
    // users 是这些迁移唯一引用的旧表，up13 补齐 name/external_id 列。
    await db.execute(userTableSql)
    await up13(db)
    await up21(db)
    await up22(db)
    await up23(db)
    await up24(db)
    await up33(db)
    await up34(db)
    await up35(db)
    await up36(db)
    await up38(db)
    const last = up46
    await last(db)
    return { engineProfile: 'coordination-only', engineSchema: migrations.indexOf(last) + 1 }
  }
  // 运行完整迁移（所有 CREATE TABLE IF NOT EXISTS，幂等）
  await repairLegacyCronTimeoutSchema(db)
  for (const migrate of migrations) await migrate(db)
  // 兼容旧数据库：补充新列
  // 必须串行执行并单独捕获异常。SQLite 不支持 ALTER TABLE ADD COLUMN IF NOT EXISTS，
  // 若使用 batch 批量执行，当遇到已存在的列时会抛出异常，导致事务回滚并中断后续的列补充，引发严重的数据不一致隐患。
  await db.execute('ALTER TABLE conversations ADD COLUMN tool_call_name TEXT').catch(() => {})
  await db.execute('ALTER TABLE conversations ADD COLUMN conversation_id TEXT').catch(() => {})
  await db.execute('ALTER TABLE conversations ADD COLUMN token_usage TEXT').catch(() => {})
  await db.execute('ALTER TABLE conversations ADD COLUMN reasoning_content TEXT').catch(() => {})
  await db.execute('ALTER TABLE conversations ADD COLUMN model_id TEXT').catch(() => {})
  await db.execute('ALTER TABLE conversations ADD COLUMN metadata TEXT').catch(() => {})
  await db.execute('ALTER TABLE sessions ADD COLUMN metadata TEXT').catch(() => {})

  // 在列补充完成后再建索引（避免旧库 CREATE TABLE IF NOT EXISTS 跳过时列还不存在）
  await db.execute(
    'CREATE INDEX IF NOT EXISTS idx_conversations_conv_id ON conversations(conversation_id)',
  ).catch(() => {})
  return { engineProfile: 'full', engineSchema: migrations.length }
}

export function closeDb(): Promise<SqliteDatabaseCloseReceipt | null> {
  initialization = null
  if (client) {
    const previous = client
    client = null
    closingReceipt = closeLedger.retire(previous)
  }
  return closingReceipt ?? Promise.resolve(null)
}
