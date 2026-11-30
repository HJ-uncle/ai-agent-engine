import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyMultipart from '@fastify/multipart'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearSecurityMode, setSecurityMode } from '../../../../security/policy-engine.js'
import { WorkspaceManager, workspaceManager } from '../../../../workspace/index.js'
import { workspaceRoutes } from '../workspace.js'

const identity = { tenantId: 'upload-tenant', sessionId: 'upload-session' }
let fixture: string, project: string, other: string, manager: WorkspaceManager, app: FastifyInstance

function multipart(fields: Record<string, string>, file: { data: Buffer; filename: string }): { body: Buffer; contentType: string } {
  const boundary = '----aether-workspace-upload-test'
  const chunks: Buffer[] = []
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + value + '\r\n', 'utf8'))
  }
  chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="' + file.filename + '"\r\nContent-Type: application/octet-stream\r\n\r\n', 'utf8'))
  chunks.push(file.data, Buffer.from('\r\n--' + boundary + '--\r\n', 'utf8'))
  return { body: Buffer.concat(chunks), contentType: 'multipart/form-data; boundary=' + boundary }
}

beforeEach(async () => {
  fs.mkdirSync('.e2e-tmp', { recursive: true })
  fixture = fs.mkdtempSync(path.resolve('.e2e-tmp/workspace-upload-'))
  project = path.join(fixture, 'project')
  other = path.join(fixture, 'other')
  fs.mkdirSync(project)
  fs.mkdirSync(other)
  vi.stubEnv('AUTH_ENABLED', 'false')
  vi.stubEnv('AETHER_ALLOWED_WORKSPACE_ROOTS', fixture)
  vi.stubEnv('AETHER_WORKSPACE_BINDINGS_FILE', path.join(fixture, 'state', 'bindings.json'))
  manager = new WorkspaceManager(path.join(fixture, 'private'))
  manager.bind(identity, project)
  setSecurityMode(identity.tenantId, identity.sessionId, 'safe')
  vi.spyOn(workspaceManager, 'bindingReadGuard').mockImplementation((context, expected) => manager.bindingReadGuard(context, expected))
  vi.spyOn(workspaceManager, 'resolveSafePathForSnapshot').mockImplementation((context, snapshot, name) => manager.resolveSafePathForSnapshot(context, snapshot, name))
  vi.spyOn(workspaceManager, 'withBindingLease').mockImplementation((context, expected, action) => manager.withBindingLease(context, expected, action))
  app = Fastify()
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async request => { Object.assign(request, { authContext: { tenantId: identity.tenantId } }) })
  await app.register(fastifyMultipart)
  await app.register(workspaceRoutes, { prefix: '/api/v1' })
  await app.ready()
})

afterEach(async () => {
  await app.close()
  clearSecurityMode(identity.tenantId, identity.sessionId)
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (path.dirname(fixture) !== path.resolve('.e2e-tmp') || !path.basename(fixture).startsWith('workspace-upload-')) throw new Error('Unsafe directory fixture cleanup')
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
})

it('writes a multipart attachment only inside the captured workspace snapshot', async () => {
  const snapshot = manager.getBindingSnapshot(identity)
  const request = multipart({
    sessionId: identity.sessionId,
    path: '.ae/attachments/hello.txt',
    expectedRoot: snapshot.root,
    bindingEpoch: snapshot.epoch,
  }, { data: Buffer.from('hello attachment'), filename: 'hello.txt' })
  const response = await app.inject({ method: 'POST', url: '/api/v1/workspace/upload', headers: { 'content-type': request.contentType }, payload: request.body })
  expect(response.json()).toMatchObject({ code: 200, data: { path: '.ae/attachments/hello.txt', size: 16 } })
  expect(fs.readFileSync(path.join(project, '.ae/attachments/hello.txt'), 'utf8')).toBe('hello attachment')
  expect(fs.existsSync(path.join(other, '.ae/attachments/hello.txt'))).toBe(false)
})

it('rejects a stale multipart attachment before it can write the newly selected workspace', async () => {
  const snapshot = manager.getBindingSnapshot(identity)
  manager.bind(identity, other)
  const request = multipart({
    sessionId: identity.sessionId,
    path: '.ae/attachments/stale.txt',
    expectedRoot: snapshot.root,
    bindingEpoch: snapshot.epoch,
  }, { data: Buffer.from('must not cross'), filename: 'stale.txt' })
  const response = await app.inject({ method: 'POST', url: '/api/v1/workspace/upload', headers: { 'content-type': request.contentType }, payload: request.body })
  expect(response.json()).toMatchObject({ code: 50000 })
  expect(fs.existsSync(path.join(project, '.ae/attachments/stale.txt'))).toBe(false)
  expect(fs.existsSync(path.join(other, '.ae/attachments/stale.txt'))).toBe(false)
})
