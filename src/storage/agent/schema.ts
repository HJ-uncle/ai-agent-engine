import type { Client } from '@libsql/client'
import { relaxAgentReasoningEffortCheck } from '../sqlite/migrations/045_agent_reasoning_effort.js'

/**
 * Agent CRUD is retained as a compatibility API even when cli-lite starts with
 * a coordination-only database. Create only the agent tables on first use;
 * never pull the legacy conversation/model/settings schema back into that DB.
 */
const initialization = new WeakMap<object, Promise<void>>()

export function ensureAgentSchema(db: Client): Promise<void> {
  const existing = initialization.get(db)
  if (existing) return existing
  const pending = initializeAgentSchema(db).catch(error => {
    if (initialization.get(db) === pending) initialization.delete(db)
    throw error
  })
  initialization.set(db, pending)
  return pending
}

async function initializeAgentSchema(db: Client): Promise<void> {
  await db.execute('PRAGMA foreign_keys = ON')
  await db.execute(`CREATE TABLE IF NOT EXISTS agents (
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
  await db.execute('CREATE INDEX IF NOT EXISTS idx_agents_tenant ON agents(tenant_id)')
  await db.execute(`CREATE TABLE IF NOT EXISTS agent_skills (
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    skill_name TEXT NOT NULL,
    PRIMARY KEY(agent_id, skill_name)
  )`)
  await db.execute(`CREATE TABLE IF NOT EXISTS agent_mcp (
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    mcp_server_name TEXT NOT NULL,
    PRIMARY KEY(agent_id, mcp_server_name)
  )`)
  await db.execute(`CREATE TABLE IF NOT EXISTS agent_knowledge (
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    knowledge_id TEXT NOT NULL,
    PRIMARY KEY(agent_id, knowledge_id)
  )`)
  await db.execute(`CREATE TABLE IF NOT EXISTS agent_allowed_tools (
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    tool_name TEXT NOT NULL,
    PRIMARY KEY(agent_id, tool_name)
  )`)

  const columns = new Set((await db.execute('PRAGMA table_info(agents)')).rows.map(row => String(row.name)))
  if (!columns.has('developer_instructions')) await db.execute('ALTER TABLE agents ADD COLUMN developer_instructions TEXT')
  if (!columns.has('reasoning_effort')) await db.execute("ALTER TABLE agents ADD COLUMN reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR length(trim(reasoning_effort)) BETWEEN 1 AND 64)")
  if (!columns.has('read_only')) await db.execute('ALTER TABLE agents ADD COLUMN read_only INTEGER CHECK (read_only IS NULL OR read_only IN (0, 1))')
  await relaxAgentReasoningEffortCheck(db)
}
