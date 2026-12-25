import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginService } from '../service.js'
import { runPlugin } from '../runtime.js'
import { assertCapability, publishedCapabilityAccess, publishedCapabilityDispatcher } from '../capability-runtime.js'
import { PluginBackgroundScheduler } from '../background-runtime.js'
import { PluginLifecycleRuntime } from '../lifecycle-runtime.js'
import { PluginError, type CreatePluginInput } from '../types.js'
import { fail } from '../../api/http/response.js'

const parent = path.resolve('.e2e-tmp/plugin-wp01-hardening')
let root: string
let service: PluginService
const schedulers: PluginBackgroundScheduler[] = []
const lifecycles: PluginLifecycleRuntime[] = []

function makePlugin(source: string, overrides?: Partial<CreatePluginInput['manifest']>): CreatePluginInput {
  return {
    manifest: {
      apiVersion: 1,
      id: 'hardening-demo',
      name: 'Hardening Demo',
      version: '1.0.0',
      description: 'WP-01 hardening test fixture',
      runtime: 'node',
      tools: [{ name: 'run', description: 'Run tool', inputSchema: { type: 'object', additionalProperties: true }, entry: 'main.mjs' }],
      ...overrides,
    },
    files: { 'main.mjs': source },
  }
}

beforeEach(() => {
  fs.mkdirSync(parent, { recursive: true })
  root = fs.mkdtempSync(path.join(parent, 'case-'))
  vi.stubEnv('DATA_DIR', path.join(root, 'agent.db'))
  vi.stubEnv('DEFAULT_SECURITY_MODE', 'standard')
  vi.stubEnv('AUTH_ENABLED', 'false')
  service = new PluginService(path.join(root, 'plugins'))
})

afterEach(async () => {
  await Promise.all(schedulers.splice(0).map(s => s.stop()))
  await Promise.all(lifecycles.splice(0).map(l => l.stop()))
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (path.dirname(root) !== parent || fs.lstatSync(root).isSymbolicLink()) throw new Error('Unsafe fixture cleanup')
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('WP-01 snapshot verification cache & capability access', () => {
  it('caches verified published snapshots to skip repeated node_modules scans and detects entry tampering', async () => {
    const prepared = path.join(root, 'prepared')
    fs.mkdirSync(path.join(prepared, 'node_modules', 'dep-a'), { recursive: true })
    fs.writeFileSync(path.join(prepared, 'node_modules', 'dep-a', 'index.js'), 'module.exports = 1')
    fs.writeFileSync(path.join(prepared, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }))

    const input = makePlugin('console.log(JSON.stringify({ result: 1 }))')
    input.files['package.json'] = '{"dependencies":{"dep-a":"1.0.0"}}'
    await service.create('tenant', input, { directory: prepared })
    await service.publish('tenant', 'hardening-demo', 1)

    // First snapshot populates verified cache
    const first = await service.snapshot('tenant', 'hardening-demo', 1)
    const readdirSpy = vi.spyOn(fs, 'readdirSync')

    // Second snapshot should hit cache with zero directory tree walks
    const second = await service.snapshot('tenant', 'hardening-demo', 1)
    expect(second.hash).toBe(first.hash)
    expect(readdirSpy).not.toHaveBeenCalled()

    // Explicit env switch bypasses cache and performs full tree scan
    vi.stubEnv('AETHER_PLUGIN_VERIFY_ALWAYS', '1')
    await service.snapshot('tenant', 'hardening-demo', 1)
    expect(readdirSpy).toHaveBeenCalled()
    vi.unstubAllEnvs()

    // Tampering with an entry file invalidates stat check and raises PLUGIN_TAMPERED
    fs.writeFileSync(path.join(first.directory, 'main.mjs'), 'console.log(JSON.stringify({ result: 999999 }))')
    await expect(service.snapshot('tenant', 'hardening-demo', 1)).rejects.toMatchObject({ code: 'PLUGIN_TAMPERED' })
  })

  it('resolves publishedCapabilityAccess without calling service.snapshot and attaches structured error details', async () => {
    await service.create('tenant', makePlugin('console.log(JSON.stringify({ result: 1 }))', {
      permissions: { requested: ['settings.read'] },
    }))
    await service.publish('tenant', 'hardening-demo', 1)

    const snapshotSpy = vi.spyOn(service, 'snapshot')
    const access = await publishedCapabilityAccess(service, 'tenant', 'hardening-demo', 1)
    expect(snapshotSpy).not.toHaveBeenCalled()

    // Declared but ungranted capability includes declared: true
    try {
      assertCapability(access, 'settings.read', 1)
      expect.fail('expected PLUGIN_PERMISSION')
    } catch (error) {
      expect(error).toBeInstanceOf(PluginError)
      expect(error).toMatchObject({
        code: 'PLUGIN_PERMISSION',
        statusCode: 403,
        details: { pluginId: 'hardening-demo', revision: 1, capability: 'settings.read', declared: true },
      })
    }

    // Undeclared capability returns PLUGIN_CAPABILITY_UNDECLARED with declared: false (never JIT-promptable)
    try {
      assertCapability(access, 'workspace.write', 1)
      expect.fail('expected PLUGIN_CAPABILITY_UNDECLARED')
    } catch (error) {
      expect(error).toMatchObject({
        code: 'PLUGIN_CAPABILITY_UNDECLARED',
        statusCode: 403,
        details: { pluginId: 'hardening-demo', revision: 1, capability: 'workspace.write', declared: false },
      })
    }

    // Stale revision includes expectedRevision & latestRevision
    await expect(publishedCapabilityAccess(service, 'tenant', 'hardening-demo', 99)).rejects.toMatchObject({
      code: 'PLUGIN_STALE',
      statusCode: 409,
      details: { pluginId: 'hardening-demo', expectedRevision: 99, latestRevision: 1, enabled: true },
    })
  })
})

describe('WP-01 default timeout guard & active capability keepalive', () => {
  it('enforces default idle timeout on stalled plugins while renewing timeout during active $AE calls', async () => {
    vi.stubEnv('AETHER_PLUGIN_TIMEOUT_MS', '350')
    vi.stubEnv('AETHER_PLUGIN_MAX_WALL_MS', '5000')

    // 1. Stalled plugin with no $AE activity times out under default ceiling
    await service.create('tenant', makePlugin('setInterval(() => {}, 1000)'))
    const stalled = await service.snapshot('tenant', 'hardening-demo', 1, { allowDraft: true })
    await expect(runPlugin(stalled, 'run', {})).rejects.toMatchObject({
      code: 'PLUGIN_TIMEOUT',
      statusCode: 408,
      details: { timeoutMs: 350 },
    })

    // 2. Active plugin periodically calling $AE.settings.get() exceeds 350ms idle budget without being killed
    const activeSource = `
      for (let i = 0; i < 4; i++) {
        await $AE.settings.get();
        await new Promise(r => setTimeout(r, 150));
      }
      console.log(JSON.stringify({ result: { ok: true } }));
    `
    await service.update('tenant', 'hardening-demo', {
      ...makePlugin(activeSource, { permissions: { requested: ['settings.read'] } }),
      expectedRevision: 1,
    })
    await service.publish('tenant', 'hardening-demo', 2)
    await service.setPermissionGrants('tenant', 'hardening-demo', ['settings.read'], 2)
    const activeSnap = await service.snapshot('tenant', 'hardening-demo', 2)
    const res = await runPlugin(activeSnap, 'run', {}, {
      capability: publishedCapabilityDispatcher(service, 'tenant', 'hardening-demo', 2),
    })
    expect(res.result).toEqual({ ok: true })
    expect(res.durationMs).toBeGreaterThanOrEqual(450)
  }, 20_000)
})

describe('WP-01 background scheduler backoff/breaker & hook circuit breaker', () => {
  it('preserves sanitized error, applies exponential backoff, and pauses after 5 consecutive failures', async () => {
    const failing = makePlugin('console.error("boom at C:\\\\Users\\\\secret\\\\file.mjs"); process.exitCode = 1', {
      permissions: { requested: ['background.run'] },
      contributes: { background: [{ id: 'fail-job', title: 'Fail Job', tool: 'run', intervalMs: 1000, runOnStartup: true }] },
    })
    await service.create('tenant', failing)
    await service.publish('tenant', 'hardening-demo', 1)
    await service.setPermissionGrants('tenant', 'hardening-demo', ['background.run'], 1)

    let now = 100_000
    const scheduler = new PluginBackgroundScheduler(service, { now: () => now, pollMs: 60_000 })
    schedulers.push(scheduler)
    await scheduler.start()

    for (let attempt = 1; attempt <= 5; attempt++) {
      await vi.waitFor(async () => {
        const task = (await scheduler.status('tenant')).tasks[0]
        expect(task.consecutiveFailures).toBe(attempt)
      }, { timeout: 5000, interval: 30 })

      const task = (await scheduler.status('tenant')).tasks[0]
      expect(task.lastError).toContain('boom at <path>')
      expect(task.lastError).not.toContain('C:\\Users\\secret')
      if (attempt < 5) {
        expect(task.status).toBe('error')
        expect(task.nextRunAt).toBe(now + 1000 * (2 ** attempt))
        now = task.nextRunAt
        await scheduler.checkAndRun()
      } else {
        expect(task.status).toBe('paused')
      }
    }

    // Even advancing clock far ahead must not fire a paused task
    now += 60 * 60_000
    await scheduler.checkAndRun()
    expect((await scheduler.status('tenant')).tasks[0]).toMatchObject({ status: 'paused', consecutiveFailures: 5 })
  }, 30_000)

  it('opens hook circuit breaker after 5 consecutive failures and resets after plugin update', async () => {
    const failing = makePlugin('process.exitCode = 1', {
      permissions: { requested: ['events.subscribe', 'settings.write'] },
      contributes: { hooks: [{ id: 'on-msg', title: 'On Msg', tool: 'run', event: 'message.created' }] },
    })
    await service.create('tenant', failing)
    await service.publish('tenant', 'hardening-demo', 1)
    await service.setPermissionGrants('tenant', 'hardening-demo', ['events.subscribe', 'settings.write'], 1)

    const runtime = new PluginLifecycleRuntime(service)
    lifecycles.push(runtime)
    await runtime.start()

    for (let i = 0; i < 5; i++) {
      const result = await runtime.dispatch('tenant', {
        event: 'message.created',
        eventId: randomUUID(),
        sessionId: `sess-${i}`,
        payload: {},
      })
      expect(result.accepted).toBe(1)
      await runtime.drain()
    }

    // 6th call should be skipped by open circuit breaker
    const blocked = await runtime.dispatch('tenant', {
      event: 'message.created',
      eventId: randomUUID(),
      sessionId: 'sess-blocked',
      payload: {},
    })
    expect(blocked).toMatchObject({ accepted: 0, skipped: 1 })

    // Updating & republishing the plugin clears the circuit breaker
    const fixed = makePlugin('await $AE.settings.set({ value: { ok: true } }); console.log(JSON.stringify({ result: { ok: true } }))', {
      permissions: { requested: ['events.subscribe', 'settings.write'] },
      contributes: { hooks: [{ id: 'on-msg', title: 'On Msg', tool: 'run', event: 'message.created' }] },
    })
    await service.update('tenant', 'hardening-demo', { ...fixed, expectedRevision: 1 })
    await service.publish('tenant', 'hardening-demo', 2)
    await service.setPermissionGrants('tenant', 'hardening-demo', ['events.subscribe', 'settings.write'], 2)

    const recovered = await runtime.dispatch('tenant', {
      event: 'message.created',
      eventId: randomUUID(),
      sessionId: 'sess-recovered',
      payload: {},
    })
    expect(recovered.accepted).toBe(1)
    await runtime.drain()
    expect(await service.getSettings('tenant', 'hardening-demo')).toEqual({ ok: true })
  }, 30_000)
})

describe('WP-01 HTTP error handler contract for PluginError', () => {
  it('serializes PluginError code and details in fail().data without breaking status code contract', async () => {
    const app = Fastify()
    app.setErrorHandler(async (error, _request, reply) => {
      const err = error as Error & { statusCode?: number; code?: unknown; details?: Record<string, unknown> }
      const errorCode = typeof err.code === 'string' && err.code.startsWith('PLUGIN_') ? err.code : undefined
      const errorData = errorCode ? { errorCode, ...(err.details ? { details: err.details } : {}) } : null
      return reply.code(200).send(fail(err.statusCode ?? 50000, err.message || 'Unknown error', errorData))
    })
    app.get('/perm', async () => {
      throw new PluginError('PLUGIN_PERMISSION', '缺少权限', 403, { pluginId: 'demo', capability: 'workspace.read', declared: true })
    })
    const res = await app.inject({ method: 'GET', url: '/perm' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({
      code: 403,
      message: '缺少权限',
      data: {
        errorCode: 'PLUGIN_PERMISSION',
        details: { pluginId: 'demo', capability: 'workspace.read', declared: true },
      },
    })
    await app.close()
  })
})
