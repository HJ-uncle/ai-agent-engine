/** Explicit invalid-root recovery, binding authorization, and non-terminal run conflicts. */
import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { workspaceRoutes } from '../workspace.js'
import { WorkspaceManager, workspaceManager } from '../../../../workspace/index.js'
import { closeDb, getDb, initDb } from '../../../../storage/sqlite/db.js'
import type { LocalSqliteProcessClient } from '../../../../storage/sqlite/local-process-client.js'
import { rootRunStore } from '../../../../storage/root-runs/index.js'
import { withWorkspaceRebindGate, registerWorkspaceRebindChatState } from '../workspace-rebind-coordinator.js'

const tenantId = 'rebind-tenant', sessionId = 'rebind-session'
let fixture: string, first: string, second: string, manager: WorkspaceManager, app: FastifyInstance, db: LocalSqliteProcessClient

beforeEach(async () => {
  await closeDb()
  fs.mkdirSync('.e2e-tmp', { recursive: true })
  fixture = fs.mkdtempSync(path.resolve('.e2e-tmp/workspace-rebind-'))
  first = path.join(fixture, 'first'); second = path.join(fixture, 'second')
  fs.mkdirSync(first); fs.mkdirSync(second)
  for (const [key, value] of Object.entries({
    AUTH_ENABLED: 'true', DATA_DIR: path.join(fixture, 'agent.db'), HISTORY_BACKEND: 'jsonl',
    AETHER_ALLOWED_WORKSPACE_ROOTS: fixture, AETHER_WORKSPACE_BINDINGS_FILE: path.join(fixture, 'state', 'bindings.json'),
  })) vi.stubEnv(key, value)
  db = getDb() as LocalSqliteProcessClient
  await initDb()
  manager = new WorkspaceManager(path.join(fixture, 'private'))
  for (const method of ['bindingReadGuard', 'resolveSafePathForSnapshot', 'resolveSafePath', 'getScratchDirectory', 'getBoundDirectory', 'getBindingSnapshot', 'getStoredBindingSnapshot', 'bindSnapshotAsync'] as const) {
    vi.spyOn(workspaceManager, method).mockImplementation((...args: any[]) => (manager[method] as any)(...args))
  }
  app = Fastify()
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async request => { Object.assign(request, { authContext: { tenantId } }) })
  await app.register(workspaceRoutes, { prefix: '/api/v1' })
  await app.ready()
})

afterEach(async () => {
  await app.close()
  await closeDb()
  expect((await db.closeWithReceipt()).healthy).toBe(true)
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  if (path.dirname(fixture) !== path.resolve('.e2e-tmp') || !path.basename(fixture).startsWith('workspace-rebind-')) throw new Error('Unsafe fixture cleanup')
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

const post = (route: 'bind' | 'rebind', workspaceRoot: string) => app.inject({ method: 'POST', url: `/api/v1/workspace/${route}`, payload: { sessionId, workspaceRoot } })
const current = () => app.inject({ method: 'GET', url: `/api/v1/workspace/current?sessionId=${sessionId}` })

it('rebinds after the old root disappears and serves the next read from the new root', async () => {
  const original = await post('bind', first)
  expect(original.json()).toMatchObject({ code: 200, data: { workspaceRoot: fs.realpathSync(first), contractVersion: 2 } })
  fs.renameSync(first, path.join(fixture, 'removed-location'))
  fs.writeFileSync(path.join(second, 'next.txt'), 'new root')
  expect((await post('bind', second)).json()).toMatchObject({ code: 40300 })
  expect((await current()).json()).toMatchObject({ code: 40400 })

  const rebound = await post('rebind', second)
  expect(rebound.json().message).toBe('操作成功')
  expect(rebound.json()).toMatchObject({ code: 200, data: { workspaceRoot: fs.realpathSync(second), contractVersion: 2 } })
  expect(rebound.json().data.bindingEpoch).not.toBe(original.json().data.bindingEpoch)
  expect((await current()).json()).toMatchObject({ code: 200, data: { workspaceRoot: fs.realpathSync(second), bound: true } })
  const listing = await app.inject({ method: 'GET', url: `/api/v1/workspace/directory?sessionId=${sessionId}&path=.` })
  expect(listing.json()).toMatchObject({ code: 200, data: { root: fs.realpathSync(second), entries: [{ name: 'next.txt', path: 'next.txt', isDirectory: false }] } })
})

it('keeps normal bind strict and preserves the selected root on an invalid rebind', async () => {
  await post('bind', first)
  const initial = (await current()).json().data
  const ordinary = await post('bind', second)
  expect(ordinary.json()).toMatchObject({ code: 200, data: { workspaceRoot: fs.realpathSync(second) } })
  expect(ordinary.json().data.bindingEpoch).not.toBe(initial.bindingEpoch)
  const outside = path.join(path.dirname(fixture), 'not-authorized')
  const rejected = await post('rebind', outside)
  expect(rejected.json()).toMatchObject({ code: 40300 })
  expect((await current()).json()).toMatchObject({ code: 200, data: { workspaceRoot: fs.realpathSync(second) } })
  expect(fs.existsSync(path.join(first, 'next.txt'))).toBe(false)
})

describe.each(['running', 'waiting'] as const)('%s root run', status => {
  it('rejects rebind without changing the binding', async () => {
    await post('bind', first)
    const run = await rootRunStore.create(tenantId, sessionId, 'fixture', [first], { message: 'fixture', memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [] })
    if (status === 'waiting') await rootRunStore.update(tenantId, run.runId, { status: 'waiting' }, run.attemptId)
    expect((await rootRunStore.latest(tenantId, sessionId))?.status).toBe(status)
    expect((await post('rebind', second)).json()).toMatchObject({ code: 40900 })
    expect((await current()).json()).toMatchObject({ code: 200, data: { workspaceRoot: fs.realpathSync(first) } })
  })
})

it('rejects while a chat admission is pending', async () => {
  await post('bind', first)
  const admissions = new Map<string, Set<Promise<void>>>()
  const pending = new Promise<void>(() => {})
  admissions.set(`${tenantId}:${sessionId}`, new Set([pending]))
  registerWorkspaceRebindChatState(admissions, new Map())
  expect((await post('rebind', second)).json()).toMatchObject({ code: 40900 })
  expect((await current()).json()).toMatchObject({ code: 200, data: { workspaceRoot: fs.realpathSync(first) } })
  registerWorkspaceRebindChatState(new Map(), new Map())
})

it('waits for chat preparation to release the shared gate before changing the binding', async () => {
  await post('bind', first)
  let release!: () => void
  const held = withWorkspaceRebindGate(tenantId, sessionId, () => new Promise<void>(resolve => { release = resolve }))
  let completed = false
  const pending = post('rebind', second).then(result => { completed = true; return result })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(completed).toBe(false)
  expect((await current()).json()).toMatchObject({ code: 200, data: { workspaceRoot: fs.realpathSync(first) } })
  release(); await held
  expect((await pending).json()).toMatchObject({ code: 200, data: { workspaceRoot: fs.realpathSync(second) } })
})
