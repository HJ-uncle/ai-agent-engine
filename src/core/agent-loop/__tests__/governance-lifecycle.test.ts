import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { LocalSqliteProcessClient } from '../../../storage/sqlite/local-process-client.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as database from '../../../storage/sqlite/db.js'
import { RootRunStore } from '../../../storage/root-runs/index.js'
import { SubagentStore } from '../../subagent/store.js'
import type { AgentContext } from '../../agent-context/types.js'
import { GovernanceJournal } from '../governance-journal.js'

let dir: string, db: LocalSqliteProcessClient, roots: RootRunStore, children: SubagentStore
const tenantId = '租户', sessionId = '会话'
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const key = (id: string, session = sessionId, tenant = tenantId, child = false) => hash(JSON.stringify([tenant, session, child ? 'child' : 'root', id]))
async function journal(id: string, session = sessionId, tenant = tenantId, child = false) {
  await GovernanceJournal.open({ tenantId: tenant, sessionId: session, ...(child ? { runId: id } : { rootRunId: id }), tools: {} } as AgentContext, 'advisory', false, db)
  return key(id, session, tenant, child)
}
async function keys() { return (await db.execute('SELECT identity FROM execution_governance')).rows.map(r => r.identity).sort() }
async function child(id: string, canResume = false) {
  const { header } = await children.createRunDelta({ tenantId, parentSessionId: sessionId, rootSessionId: sessionId, runId: id,
    parentConversationId: 'turn', parentMessageId: `message-${id}`, parentToolCallId: `tool-${id}`, modelId: 'fixture', task: 'test', description: 'test',
    ...(canResume ? { continuation: { readOnly: true, systemPrompt: '', toolNames: [], workspacePaths: [] } } : {}) })
  return journal(id, header.childSessionId, tenantId, true)
}
beforeEach(async () => {
  const base = path.resolve('.e2e-tmp', 'governance-lifecycle')
  fs.mkdirSync(base, { recursive: true }); dir = fs.mkdtempSync(path.join(base, 'case-'))
  const file = path.join(dir, 'isolated.db')
  vi.stubEnv('DATA_DIR', file); vi.stubEnv('HISTORY_BACKEND', 'jsonl')
  db = new LocalSqliteProcessClient({ url: `file:${file.replaceAll('\\', '/')}` })
  vi.spyOn(database, 'getDb').mockImplementation(() => db)
  roots = new RootRunStore(); await roots.initialize()
  children = new SubagentStore(db); await children.initialize()
})
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  expect((await db.closeWithReceipt()).healthy).toBe(true)
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

describe('governance journal lifecycle', () => {
  it('deletes only exact owned turns, preserving other tenants, sessions and unmigrated rows', async () => {
    const first = await roots.create(tenantId, sessionId, 'fixture', [], {})
    await roots.update(tenantId, first.runId, { status: 'failed' })
    const a = await journal(first.runId), other = await journal(first.runId, sessionId, 'other')
    const elsewhere = await journal(first.runId, 'different')
    const second = await roots.create(tenantId, sessionId, 'fixture', [], {})
    const b = await journal(second.runId)
    await db.execute("INSERT INTO execution_governance(identity,revision,payload,checksum) VALUES ('legacy','v','{}','unknown')")
    await roots.deleteTurns(tenantId, sessionId, [second.turnId])
    expect(await keys()).toEqual([a, other, elsewhere, 'legacy'].sort()); expect(await keys()).not.toContain(b)
    await roots.deleteTurns(tenantId, sessionId)
    expect(await keys()).toEqual([other, elsewhere, 'legacy'].sort())
  })

  it('retains a later protected revision, intent, missing ownership and rows when deletion rolls back', async () => {
    const ids: string[] = []
    for (let i = 0; i < 4; i++) {
      const run = await roots.create(tenantId, sessionId, 'fixture', [], {})
      await roots.update(tenantId, run.runId, { status: 'cancelled' })
      ids.push(await journal(run.runId))
    }
    await db.execute({ sql: "UPDATE execution_governance SET revision='new',protected_state=1 WHERE identity=?", args: [ids[0]] })
    await db.execute({ sql: "UPDATE execution_governance SET intent='pending' WHERE identity=?", args: [ids[1]] })
    await db.execute({ sql: 'UPDATE execution_governance SET session_key=NULL WHERE identity=?', args: [ids[2]] })
    await db.execute("CREATE TRIGGER stop_delete BEFORE DELETE ON root_runs BEGIN SELECT RAISE(ABORT,'rollback'); END")
    await expect(roots.deleteTurns(tenantId, sessionId)).rejects.toThrow('rollback')
    expect(await keys()).toEqual([...ids].sort())
    await db.execute('DROP TRIGGER stop_delete'); await roots.deleteTurns(tenantId, sessionId)
    expect(await keys()).toEqual(ids.slice(0, 3).sort())
  })

  it('collects confirmed non-resumable outcomes but not recoverable, blocked, interrupted or unknown child work', async () => {
    const kept: string[] = []
    for (const status of ['failed', 'cancelled', 'succeeded', 'interrupted', 'blocked'] as const) {
      const id = await child(status)
      await children.appendHeader(tenantId, status, 'finished', { status })
      if (status === 'blocked' || status === 'interrupted') kept.push(id)
      const resume = `resume-${status}`
      kept.push(await child(resume, true))
      await children.appendHeader(tenantId, resume, 'finished', { status })
    }
    kept.push(await child('unknown'))
    await children.appendHeader(tenantId, 'unknown', 'finished', { status: 'cancelled', externalEffectStatus: 'unknown' })
    expect(await keys()).toEqual(kept.sort())
    const selected = await child('selected', true)
    await children.appendHeader(tenantId, 'selected', 'finished', { status: 'failed' })
    await children.deleteRuns(tenantId, ['selected'])
    expect(await keys()).not.toContain(selected); expect(await keys()).toEqual(kept)
    await children.deleteRunsForParent(tenantId, sessionId)
    expect(await keys()).toEqual([])
  })

  it('collects a session across page boundaries and rejects a stale writer after deletion', async () => {
    const ids = Array.from({ length: 65 }, (_, index) => `root-${index}`)
    await db.batch(ids.map(id => ({ sql: 'INSERT INTO root_runs(tenant_id,session_id,run_id,turn_id,state) VALUES(?,?,?,?,?)',
      args: [tenantId, sessionId, id, id, JSON.stringify({ status: 'failed' })] })), 'write')
    for (const id of ids.slice(1)) await journal(id)
    const stale = await GovernanceJournal.open({ tenantId, sessionId, rootRunId: ids[0], tools: {} } as AgentContext, 'advisory', false, db)
    expect(await keys()).toHaveLength(65)
    await roots.deleteTurns(tenantId, sessionId)
    await expect(stale.save()).rejects.toThrow('治理检查点')
    expect(await keys()).toEqual([])
  })

  it('rolls back collection together with an unconfirmed child terminal write', async () => {
    const id = await child('rollback')
    await db.execute("CREATE TRIGGER stop_finish BEFORE INSERT ON subagent_outbox BEGIN SELECT RAISE(ABORT,'rollback'); END")
    await expect(children.appendHeader(tenantId, 'rollback', 'finished', { status: 'succeeded' })).rejects.toThrow('rollback')
    expect(await keys()).toEqual([id])
    expect((await children.getRunHeader(tenantId, 'rollback'))?.status).toBe('queued')
  })
})
