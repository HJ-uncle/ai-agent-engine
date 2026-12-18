import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import multipart from '@fastify/multipart'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WorkspaceManager, workspaceManager } from '../../../../workspace/index.js'
import { MAX_ATTACHMENT_BYTES } from '../../../../workspace/attachment-store.js'
import { withFileLocks } from '../../../../shared/file-version.js'
import { workspaceRoutes } from '../workspace.js'

vi.mock('../../../../storage/sqlite/db.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../../storage/sqlite/db.js')>(),
  getDb: () => ({ execute: async () => ({ rows: [] }) }),
}))
const id = { tenantId: 'tenant-a', sessionId: 'session-a' }
const relative = `.ae/attachments/说明.新版-${randomUUID()}.txt`
let app: FastifyInstance, fixture: string, project: string, target: string, manager: WorkspaceManager
beforeEach(async () => {
  fs.mkdirSync('.e2e-tmp', { recursive: true })
  fixture = fs.mkdtempSync(path.resolve('.e2e-tmp/attachments-'))
  project = path.join(fixture, 'project')
  fs.mkdirSync(project)
  vi.stubEnv('AUTH_ENABLED', 'false')
  vi.stubEnv('DATA_DIR', path.join(fixture, 'data', 'agent.db'))
  vi.stubEnv('AETHER_ALLOWED_WORKSPACE_ROOTS', fixture)
  vi.stubEnv('AETHER_WORKSPACE_BINDINGS_FILE', path.join(fixture, 'state', 'bindings.json'))
  manager = new WorkspaceManager(path.join(fixture, 'scratch'))
  manager.bind(id, project)
  target = path.join(manager.getScratchDirectory(id), relative)
  for (const method of ['getScratchDirectory', 'getBoundDirectory', 'clearBinding', 'renameBoundDirectory'] as const) {
    vi.spyOn(workspaceManager, method).mockImplementation((...args: any[]) => (manager[method] as any)(...args))
  }
  app = Fastify()
  app.addHook('onRequest', async req => { Object.assign(req, { authContext: { tenantId: id.tenantId } }) })
  await app.register(multipart)
  await app.register(workspaceRoutes)
  await app.ready()
})
afterEach(async () => {
  await app.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (path.dirname(fixture) !== path.resolve('.e2e-tmp') || !path.basename(fixture).startsWith('attachments-')) throw new Error('Unsafe fixture')
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3 })
})
async function upload(name = relative, bytes = 'abc', extra?: (form: FormData) => void, session = id.sessionId, length?: number) {
  const form = new FormData()
  form.append('sessionId', session)
  form.append('path', name)
  form.append('file', new Blob([bytes]), 'ignored.txt')
  extra?.(form)
  const req = new Response(form)
  return (await app.inject({ method: 'POST', url: '/attachments', payload: Buffer.from(await req.arrayBuffer()),
    headers: { 'content-type': req.headers.get('content-type')!, 'x-tenant-id': 'other', ...(length && { 'content-length': String(length) }) } })).json()
}
const rename = async () => (await app.inject({ method: 'POST', url: '/workspace/rename', payload: { oldName: id.sessionId, newName: 'new' } })).json()
const remove = async (sessionId = id.sessionId) => (await app.inject({ method: 'DELETE', url: `/workspace/recent/${sessionId}` })).json()

it('publishes under the authenticated scratch during a Git lease, never over legacy project files', async () => {
  expect((await app.inject('/attachments/capabilities')).json()).toMatchObject({ code: 200, data: { independent: true } })
  const legacy = path.join(project, relative)
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(legacy, 'legacy')
  await manager.withBindingLease(id, manager.getBindingSnapshot(id), async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => upload()))
    for (const result of results) expect(result).toMatchObject({ code: 200, data: { path: relative, size: 3 } })
    expect(await upload(relative, 'def')).toMatchObject({ code: 40904 })
  })
  expect(fs.readFileSync(legacy, 'utf8')).toBe('legacy')
  expect(fs.readFileSync(target, 'utf8')).toBe('abc')
  expect(fs.readdirSync(path.dirname(target))).toEqual([path.basename(target)])
  expect(fs.existsSync(path.join(fixture, 'scratch/other'))).toBe(false)
  fs.renameSync(project, project + '-missing')
  expect(await upload(`.ae/attachments/empty-${randomUUID()}`, '')).toMatchObject({ code: 200, data: { size: 0 } })
})

it('rejects malformed input, extra fields/files and redirected directories without publication', async () => {
  for (const bad of ['plain.txt', relative + '/nested', relative.replace('说明', '..'), '.ae/attachments/plain.txt', relative.replace('说明', '%2f'), relative.replace('说明', 'CON')]) {
    expect((await upload(bad)).code, bad).toBe(40001)
  }
  expect((await upload(relative, 'a', undefined, '../escape')).code).toBe(40001)
  expect((await upload(relative, 'a', undefined, 'valid', MAX_ATTACHMENT_BYTES + 20000)).code).toBe(41300)
  expect((await upload(relative, 'a', form => form.append('tenantId', 'other'))).code).toBe(40001)
  expect((await upload(relative, 'a', form => form.append('file', new Blob(['x'])))).code).toBe(40001)
  expect(fs.existsSync(target)).toBe(false)
  const other = { ...id, sessionId: 'redirected' }
  fs.symlinkSync(project, manager.getScratchDirectory(other), 'junction')
  expect((await upload(relative, 'a', undefined, other.sessionId)).code).toBe(40300)
  expect((await remove(other.sessionId)).code).toBe(40300)
  expect(fs.readdirSync(project)).toEqual([])
})

it('coordinates active uploads with removal and rename, including selected sessions', async () => {
  let pending!: Promise<any>
  await withFileLocks([target], async () => {
    pending = upload()
    await vi.waitFor(() => expect(fs.readdirSync(path.dirname(target))).toHaveLength(1))
    expect(fs.existsSync(target)).toBe(false)
    expect((await remove()).code).toBe(40905)
    expect((await rename()).code).toBe(40905)
    expect((await upload(`.ae/attachments/independent-${randomUUID()}`)).code).toBe(200)
  })
  expect((await pending).code).toBe(200)
  expect((await rename()).code).toBe(200)
  const moved = { ...id, sessionId: 'new' }
  expect(manager.getBoundDirectory(moved)).toBe(fs.realpathSync(project))
  expect(fs.existsSync(target)).toBe(false)
  expect(fs.readFileSync(path.join(manager.getScratchDirectory(moved), relative), 'utf8')).toBe('abc')
  expect((await remove('new')).code).toBe(200)
  expect(fs.existsSync(manager.getScratchDirectory(moved))).toBe(false)
  expect(fs.existsSync(project)).toBe(true)
})
