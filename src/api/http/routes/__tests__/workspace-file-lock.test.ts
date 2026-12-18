import Fastify, { type FastifyInstance } from 'fastify'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { withFileLocks } from '../../../../shared/file-version.js'
import { workspaceRoutes } from '../workspace.js'

const { resolveSafePath, resolveSafePathForSnapshot, bindingReadGuard, getBoundDirectory, getBindingSnapshot, bindSnapshotAsync, withBindingLease } = vi.hoisted(() => ({
  resolveSafePath: vi.fn(),
  resolveSafePathForSnapshot: vi.fn(),
  bindingReadGuard: vi.fn(),
  getBoundDirectory: vi.fn(),
  getBindingSnapshot: vi.fn(),
  bindSnapshotAsync: vi.fn(),
  withBindingLease: vi.fn()
}))
vi.mock('../../../../workspace/index.js', () => ({ workspaceManager: { resolveSafePath, resolveSafePathForSnapshot, bindingReadGuard, getBoundDirectory, getBindingSnapshot, bindSnapshotAsync, withBindingLease, withBindingCommit: withBindingLease } }))
let app: FastifyInstance
let fixture: string
beforeEach(async () => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-d2-workspace-lock-'))
  resolveSafePath.mockReset().mockImplementation((_context, name: string) => path.join(fixture, name))
  getBoundDirectory.mockReset()
  getBindingSnapshot.mockReset()
  bindSnapshotAsync.mockReset()
  withBindingLease.mockReset().mockImplementation(async (_context: unknown, expected: { root: string; epoch: string } | undefined, action: (lease: unknown) => Promise<unknown>) => {
    const snapshot = expected ?? { root: fixture, epoch: 'test-epoch' }
    return action({
      snapshot,
      assertCurrent: vi.fn(),
      resource: { file: path.join(fixture, 'binding.lock'), generation: 'test-generation', pid: process.pid }
    })
  })
  bindingReadGuard.mockReset().mockImplementation(() => ({ snapshot: { root: fixture, epoch: 'test-epoch' }, assertCurrent: vi.fn() }))
  resolveSafePathForSnapshot.mockReset().mockImplementation((_context, _snapshot, name: string) => path.join(fixture, name))
  app = Fastify()
  await app.register(workspaceRoutes)
  await app.ready()
})
afterEach(async () => {
  await app.close()
  if (path.dirname(fixture) !== os.tmpdir() || !path.basename(fixture).startsWith('aether-d2-workspace-lock-')) throw new Error('Unsafe test cleanup')
  fs.rmSync(fixture, { recursive: true, force: true })
})

it('manual REST writes wait for the same file lock as tools and rollback', async () => {
  const target = path.join(fixture, 'file.txt')
  fs.writeFileSync(target, 'initial')
  let release!: () => void
  let entered!: () => void
  const started = new Promise<void>(done => { entered = done })
  const blocked = new Promise<void>(done => { release = done })
  const holder = withFileLocks([target], async () => {
    entered()
    await blocked
    fs.writeFileSync(target, 'tool operation completed')
  })
  await started
  const pending = app.inject({ method: 'POST', url: '/workspace/file', payload: {
    sessionId: 'test', path: 'file.txt', content: 'manual edit',
  } }).then(response => response)
  try {
    await vi.waitFor(() => expect(resolveSafePathForSnapshot).toHaveBeenCalled())
    expect(fs.readFileSync(target, 'utf8')).toBe('initial')
  } finally { release(); await holder }
  expect((await pending).json().code).toBe(200)
  expect(fs.readFileSync(target, 'utf8')).toBe('manual edit')
})

it('reuses an existing binding while Git holds the session lease', async () => {
  const project = path.join(fixture, 'project')
  fs.mkdirSync(project)
  const canonical = fs.realpathSync(project)
  getBoundDirectory.mockReturnValue(canonical)
  getBindingSnapshot.mockReturnValue({ root: canonical, epoch: 'existing-epoch' })
  bindSnapshotAsync.mockRejectedValue(new Error('must not wait behind Git'))

  const response = await app.inject({ method: 'POST', url: '/workspace/bind', payload: {
    sessionId: 'test', workspaceRoot: project,
  } })

  expect(response.json()).toMatchObject({ code: 200, data: {
    workspaceRoot: canonical, bindingEpoch: 'existing-epoch', contractVersion: 2,
  } })
  expect(bindSnapshotAsync).not.toHaveBeenCalled()
})

it('racing manual creates cannot truncate an existing file', async () => {
  const target = path.join(fixture, 'file.txt')
  let release!: () => void
  let entered!: () => void
  const started = new Promise<void>(done => { entered = done })
  const blocked = new Promise<void>(done => { release = done })
  const holder = withFileLocks([target], async () => {
    entered(); await blocked; fs.writeFileSync(target, 'created by another operation')
  })
  await started
  const pending = app.inject({ method: 'POST', url: '/workspace/file/create', payload: {
    sessionId: 'test', path: 'file.txt',
  } }).then(response => response)
  try { await vi.waitFor(() => expect(resolveSafePathForSnapshot).toHaveBeenCalled()) }
  finally { release(); await holder }
  expect((await pending).json().code).toBe(40000)
  expect(fs.readFileSync(target, 'utf8')).toBe('created by another operation')
})

it('remote content classifies media extensions and NUL samples as binary', async () => {
  const media = path.join(fixture, 'clip.mp4')
  const opaque = path.join(fixture, 'payload.bin')
  fs.writeFileSync(media, Buffer.from('media fixture without a NUL byte'))
  fs.writeFileSync(opaque, Buffer.from([0, 1, 2, 3, 4]))

  const mediaResponse = await app.inject({ method: 'GET', url: '/workspace/file/content?sessionId=test&path=clip.mp4' })
  expect(mediaResponse.json().data).toMatchObject({ isBinary: true, tooLarge: false })
  expect(mediaResponse.json().data.content).toBe(Buffer.from('media fixture without a NUL byte').toString('base64'))

  const opaqueResponse = await app.inject({ method: 'GET', url: '/workspace/file/content?sessionId=test&path=payload.bin' })
  expect(opaqueResponse.json().data).toMatchObject({ isBinary: true })
})

it('remote content reads leave the event loop responsive', async () => {
  const small = path.join(fixture, 'responsive-small.txt')
  const large = path.join(fixture, 'responsive-large.txt')
  fs.writeFileSync(small, 'small file')
  fs.writeFileSync(large, 'a'.repeat(16 * 1024 * 1024))
  const samples: { kind: string; ms: number }[] = []
  for (const [kind, target] of [['small', small], ['large', large]] as const) {
    for (let index = 0; index < 4; index++) {
      const start = performance.now()
      const response = app.inject({ method: 'GET', url: `/workspace/file/content?sessionId=test&path=${path.basename(target)}` })
      await new Promise<void>(resolve => setImmediate(resolve))
      samples.push({ kind, ms: performance.now() - start })
      expect((await response).json().code).toBe(200)
    }
  }
  console.info('workspace-read-probe', JSON.stringify(samples))
})

it('remote content preserves small text and bounds large text reads', async () => {
  fs.writeFileSync(path.join(fixture, 'small.txt'), '完整的小文件\n第二行')
  fs.writeFileSync(path.join(fixture, 'large.txt'), 'a'.repeat(700 * 1024))
  const small = await app.inject({ method: 'GET', url: '/workspace/file/content?sessionId=test&path=small.txt' })
  expect(small.json().data).toMatchObject({ content: '完整的小文件\n第二行', isBinary: false, truncated: false })
  const large = await app.inject({ method: 'GET', url: '/workspace/file/content?sessionId=test&path=large.txt' })
  expect(large.json().data).toMatchObject({ isBinary: false, truncated: true, originalLength: 700 * 1024 })
  expect(large.json().data.content).toHaveLength(500 * 1024 + '\n\n... (截断，完整大小: 716800 字节)'.length)
})

it('remote content refuses to base64-expand oversized binaries', async () => {
  const target = path.join(fixture, 'large.zip')
  fs.writeFileSync(target, Buffer.alloc(1))
  fs.truncateSync(target, 33 * 1024 * 1024)
  const response = await app.inject({ method: 'GET', url: '/workspace/file/content?sessionId=test&path=large.zip' })
  expect(response.json().data).toMatchObject({ content: '', isBinary: true, tooLarge: true, totalSize: 33 * 1024 * 1024 })
})
