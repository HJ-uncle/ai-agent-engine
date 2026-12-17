/** Fresh cli-lite association files must not inherit the legacy full schema. */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from './db.js'
import { ensureCollaborationSchema } from '../../core/collaboration/schema.js'
import { ensureUserAdmissionSchema } from '../root-admission/index.js'
import { tenantConfigStore } from './tenant-config.js'
import { policyEngine } from '../../security/policy-engine.js'
import { TodoStore } from '../todo/index.js'
import { SessionStore } from '../session/index.js'
import { SQLiteAgentStore } from '../agent/index.js'

let root: string

beforeEach(async () => {
  await closeDb()
  root = fs.mkdtempSync(path.resolve('.e2e-tmp', 'coordination-schema-'))
  vi.stubEnv('DATA_DIR', path.join(root, 'legacy-agent.db'))
  vi.stubEnv('AETHER_ASSOCIATED_DB', path.join(root, 'associations.db'))
  vi.stubEnv('AETHER_RUNTIME_PROFILE', 'cli-lite')
  vi.stubEnv('AETHER_SQLITE_SCHEMA', 'coordination-only')
})

afterEach(async () => {
  await closeDb()
  vi.unstubAllEnvs()
  const relative = path.relative(path.resolve('.e2e-tmp'), root)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Fixture escaped owned directory')
  fs.rmSync(root, { recursive: true, force: true })
})

describe('coordination-only SQLite schema', () => {
  it('starts without legacy content tables and creates required coordination tables on demand', async () => {
    const db = getDb()
    await initDb()
    const initial = (await db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")).rows.map(row => String(row.name))
    expect(initial).not.toContain('models')
    expect(initial).not.toContain('conversations')
    expect(initial).not.toContain('system_config')
    // 桌面账号模块直接查询内置引擎的账号表；轻量档案缺表会让 /auth/account/* 返回 500。
    for (const table of ['users', 'account_profiles', 'account_sessions', 'account_refresh_tokens',
      'account_identities', 'account_auth_attempts', 'account_access_tokens', 'account_activation_codes',
      'account_children', 'account_child_quotas', 'account_child_sessions', 'account_child_passwords',
      'account_admin_audit_outbox', 'account_external_flows']) expect(initial).toContain(table)
    expect(fs.existsSync(path.join(root, 'legacy-agent.db'))).toBe(false)
    expect(fs.existsSync(path.join(root, 'associations.db'))).toBe(true)

    // The REST Work path queries the initial binding before admitting its first turn.
    const sessions = new SessionStore()
    expect(await sessions.getBinding('fresh-work', 'default')).toBeUndefined()
    await sessions.bindAgent('fresh-work', 'default', null, { source: 'work' })
    expect(await sessions.getBinding('fresh-work', 'default')).toEqual({ agentId: null, metadata: { source: 'work' } })

    expect(await new TodoStore().list('default', 'fresh-work')).toEqual([])
    expect(await tenantConfigStore.get('default', 'default_identity')).toBeNull()
    expect((await policyEngine.listRules()).length).toBeGreaterThan(0)
    await ensureUserAdmissionSchema(db)
    await ensureCollaborationSchema(db)
    const agent = await new SQLiteAgentStore().create('default', {
      name: 'coordination-compatible-agent',
      developerInstructions: 'only for the isolated schema test',
      readOnly: true,
      skills: [], mcpServers: [], knowledgeBases: [], allowedTools: [],
    })
    expect(agent.readOnly).toBe(true)
    expect(agent.developerInstructions).toContain('isolated schema test')
    const after = (await db.execute("SELECT name FROM sqlite_master WHERE type='table'")).rows.map(row => String(row.name))
    expect(after).toContain('user_root_admissions')
    expect(after).toContain('collaboration_roots')
    expect(after).not.toContain('collaboration_messages')
    expect(after).toContain('agents')
    expect(after).not.toContain('models')
    expect(after).not.toContain('conversations')
  })
})
