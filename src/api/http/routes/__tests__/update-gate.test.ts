import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import { installUpdateGate, trackProducer, updateFrozen } from '../../../../runtime/update-gate.js'

it('gates requests at handler entry and refuses to freeze across existing admissions', async () => {
  const app = Fastify(), parent = Object.assign(new EventEmitter(), { connected: true, send: vi.fn(() => true) })
  const busy = vi.fn(() => false)
  const id = randomUUID(), channel = 'aether:update-gate:1'
  const freeze = () => parent.emit('message', { channel, id, action: 'freeze' })
  installUpdateGate(app, parent, busy)
  let resume!: () => void, entered!: () => void
  const wait = new Promise<void>(resolve => { resume = resolve }), running = new Promise<void>(resolve => { entered = resolve })
  let calls = 0
  app.get('/desktop/update-readiness', async () => 'ok')
  await app.register(async api => {
    api.post('/run', async () => { calls++; return 'accepted' })
    api.post('/slow', async () => { entered(); await wait; return 'done' })
  }, { prefix: '/api/v1' })
  try {
    const request = app.inject({ method: 'POST', url: '/api/v1/slow' }).then(r => r.statusCode)
    await running
    freeze()
    expect(updateFrozen()).toBe(false)
    expect(parent.send).toHaveBeenCalledWith(expect.objectContaining({ accepted: false }), expect.any(Function))
    resume(); expect(await request).toBe(200)
    busy.mockReturnValueOnce(true)
    freeze(); expect(updateFrozen()).toBe(false)
    await trackProducer(async () => { freeze(); expect(updateFrozen()).toBe(false) })
    freeze(); expect(updateFrozen()).toBe(true)
    expect((await app.inject({ method: 'POST', url: '/api/v1/run' })).statusCode).toBe(503)
    expect(calls).toBe(0)
    expect((await app.inject({ url: '/desktop/update-readiness' })).statusCode).toBe(200)
    await expect(trackProducer(async () => 1)).rejects.toThrow(/更新/)
    parent.emit('message', { channel, id: randomUUID(), action: 'release' })
    expect(updateFrozen()).toBe(true)
    parent.emit('message', { channel, id, action: 'release' })
    expect((await app.inject({ method: 'POST', url: '/api/v1/run' })).statusCode).toBe(200)
    expect(calls).toBe(1)
    freeze(); expect(updateFrozen()).toBe(true)
    parent.emit('disconnect'); expect(updateFrozen()).toBe(false)
  } finally { resume(); await app.close() }
})

it('checks the migrated desktop database under the gate and pauses scheduled ticks', async () => {
  const root = resolve('.e2e-tmp/update-gate')
  mkdirSync(root, { recursive: true })
  const fixture = mkdtempSync(join(root, 'gate-'))
  const parent = Object.assign(new EventEmitter(), { connected: true, send: vi.fn(() => true) })
  for (const [key, value] of Object.entries({
    AETHER_SQLITE_SCHEMA: 'coordination-only', AETHER_ASSOCIATED_DB: join(fixture, 'coordination.db'),
    DATA_DIR: join(fixture, 'agent.db'), AETHER_GLOBAL_DIR: join(fixture, 'global'), WORKSPACE_ROOT: fixture,
    SKILLS_ROOT: fixture, PUBLIC_DIR: join(fixture, 'missing'), AETHER_CRON_ENABLED: 'false', QA_LOG_ENABLED: 'false',
    AUTH_ENABLED: 'false', AETHER_INSTANCE_TOKEN: 'fixture', LOG_LEVEL: 'silent', HISTORY_BACKEND: 'jsonl',
    ENCRYPTION_KEY: '1'.repeat(64), ENABLE_LONG_TERM_MEMORY: 'false'
  })) vi.stubEnv(key, value)
  const database = await import('../../../../storage/sqlite/db.js')
  let app: ReturnType<typeof Fastify> | undefined
  try {
    await database.initDb()
    const { buildServer } = await import('../../server.js')
    app = await buildServer({ desktopOwned: true, listenHost: '127.0.0.1' }, parent)
    await app.ready()
    const headers = { 'x-aether-instance-token': 'fixture', 'x-aether-tool-profile': 'general' }
    const message = { channel: 'aether:update-gate:1', id: randomUUID(), action: 'freeze' }
    parent.emit('message', message)
    expect(updateFrozen()).toBe(true)
    const status = await app.inject({ url: '/desktop/update-readiness', headers, remoteAddress: '127.0.0.1' })
    expect(status.statusCode, status.body).toBe(200)
    expect(status.json().data).toMatchObject({ idle: true, engineSchema: 38, engineProfile: 'coordination-only' })
    const { CronScheduler } = await import('../../../../scheduler/cron-scheduler.js')
    const reconcile = vi.fn().mockResolvedValue(undefined)
    const scheduler = new CronScheduler(undefined, { reconcile, store: { listEnabled: async () => [] } })
    await scheduler.checkAndRun(); expect(reconcile).not.toHaveBeenCalled()
    parent.emit('message', { ...message, action: 'release' })
    await scheduler.checkAndRun(); expect(reconcile).toHaveBeenCalledOnce()
  } finally {
    await app?.close(); await database.closeDb(); vi.unstubAllEnvs()
    rmSync(fixture, { recursive: true, force: true, maxRetries: 3 })
  }
}, 30000)
