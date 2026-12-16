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
  vi.stubEnv('DATA_DIR', path.join(fixture, 'data', 'agent.db'))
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
  expect(fs.readFileSync(path.join(manager.getScratchDirectory(identity), '.ae/attachments/hello.txt'), 'utf8')).toBe('hello attachment')
  expect(fs.existsSync(path.join(project, '.ae/attachments/hello.txt'))).toBe(false)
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
  expect(response.json()).toMatchObject({ code: 40902, message: 'WORKSPACE_BINDING_CHANGED' })
  expect(fs.existsSync(path.join(manager.getScratchDirectory(identity), '.ae/attachments/stale.txt'))).toBe(false)
  expect(fs.existsSync(path.join(project, '.ae/attachments/stale.txt'))).toBe(false)
  expect(fs.existsSync(path.join(other, '.ae/attachments/stale.txt'))).toBe(false)
})

it('pre-generates private workspace image thumbnails on upload, refreshes after overwrite, and rejects stale bindings', async () => {
  const { createCanvas } = await import('@napi-rs/canvas')
  const makePng = async (w: number, h: number, color: string): Promise<Buffer> => {
    const c = createCanvas(w, h)
    const g = c.getContext('2d')
    g.fillStyle = color
    g.fillRect(0, 0, w, h)
    const buf = await c.encode('png')
    c.width = c.height = 1
    return buf
  }
  const firstPng = await makePng(800, 400, '#cc3344')
  const snapshot = manager.getBindingSnapshot(identity)
  const req = multipart({
    sessionId: identity.sessionId,
    path: '.ae/attachments/photo.png',
    expectedRoot: snapshot.root,
    bindingEpoch: snapshot.epoch,
  }, { data: firstPng, filename: 'photo.png' })
  const uploadRes = await app.inject({ method: 'POST', url: '/api/v1/workspace/upload', headers: { 'content-type': req.contentType }, payload: req.body })
  expect(uploadRes.json()).toMatchObject({ code: 200, data: { path: '.ae/attachments/photo.png', size: firstPng.length } })

  // Original file bytes preserved; no thumbnail written into user workspace
  const directory = path.join(manager.getScratchDirectory(identity), '.ae/attachments')
  expect(fs.readFileSync(path.join(directory, 'photo.png')).equals(firstPng)).toBe(true)
  expect(fs.readdirSync(directory)).toEqual(['photo.png'])
  expect(fs.existsSync(path.join(project, '.ae/attachments'))).toBe(false)

  const thumbQuery = new URLSearchParams({
    sessionId: identity.sessionId,
    path: '.ae/attachments/photo.png',
    expectedRoot: snapshot.root,
    bindingEpoch: snapshot.epoch,
  })
  const thumb1 = await app.inject({ method: 'GET', url: `/api/v1/workspace/file/thumbnail?${thumbQuery}` })
  expect(thumb1.statusCode).toBe(200)
  expect(thumb1.headers['content-type']).toBe('image/webp')
  expect(thumb1.headers['x-image-width']).toBe('800')
  expect(thumb1.headers['x-image-height']).toBe('400')
  expect(thumb1.headers['x-thumb-width']).toBe('512')
  expect(thumb1.headers['x-thumb-height']).toBe('256')

  // Overwriting the workspace file invalidates cache key and returns updated dimensions
  const secondPng = await makePng(600, 900, '#22aa66')
  const target = path.join(directory, 'photo.png')
  fs.writeFileSync(target, secondPng)
  const later = new Date(Date.now() + 2000)
  fs.utimesSync(target, later, later)
  const thumb2 = await app.inject({ method: 'GET', url: `/api/v1/workspace/file/thumbnail?${thumbQuery}` })
  expect(thumb2.statusCode).toBe(200)
  expect(thumb2.headers['x-image-width']).toBe('600')
  expect(thumb2.headers['x-image-height']).toBe('900')
  expect(thumb2.headers['x-thumb-width']).toBe('341')
  expect(thumb2.headers['x-thumb-height']).toBe('512')

  // Switching workspace binding rejects stale snapshot thumbnail read
  manager.bind(identity, other)
  const staleRes = await app.inject({ method: 'GET', url: `/api/v1/workspace/file/thumbnail?${thumbQuery}` })
  expect(staleRes.statusCode).toBe(409)
})

