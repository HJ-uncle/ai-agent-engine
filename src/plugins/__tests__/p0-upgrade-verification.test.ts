import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginService } from '../service.js'
import { pluginRoutes } from '../../api/http/routes/plugins.js'
import { configureRequestAuthentication } from '../../api/http/middleware.js'
import { pluginContributionsSchema } from '../contributions.js'
import { closeAllDevPlugins, invokeDevPlugin, openDevPlugin, setDevPluginPermissionGrants } from '../dev-session.js'
import { preflightTool } from '../../security/tool-policy.js'
import * as sandboxRegistry from '../../core/sandbox/registry.js'
import type { AuthContext } from '../../auth/types.js'
import type { AgentContext, Tool } from '../../core/agent-context/types.js'
import type { CreatePluginInput } from '../types.js'

const parent = path.resolve('.e2e-tmp/plugin-p0-verify')
let root: string
let app: FastifyInstance
let service: PluginService
let address: string
let principal: AuthContext | undefined
const openStreams: IncomingMessage[] = []

function makeUiPlugin(id = 'ui-demo'): CreatePluginInput {
  return {
    manifest: {
      apiVersion: 1,
      id,
      name: 'UI Demo',
      version: '1.0.0',
      description: 'UI and hooks fixture',
      runtime: 'node',
      permissions: { requested: ['events.subscribe', 'settings.read', 'settings.write'] },
      tools: [{ name: 'run', description: 'Run tool', entry: 'main.mjs', inputSchema: { type: 'object', additionalProperties: true } }],
      contributes: {
        pages: [{ id: 'panel', title: 'Panel', kind: 'webview', entry: 'ui/panel.html', tools: ['run'] }],
        commands: [{ id: 'run-cmd', title: 'Run Cmd', tool: 'run' }],
        menus: [{ id: 'bar-btn', title: 'Bar Button', location: 'composer.toolbar', command: 'run-cmd', icon: 'sparkles' }],
        hooks: [{ id: 'on-msg', title: 'On Msg', event: 'message.created', tool: 'run' }],
      },
    },
    files: {
      'main.mjs': 'await $AE.settings.set({ value: { seen: true } }); console.log(JSON.stringify({ result: { ok: true } }))',
      'ui/panel.html': '<!doctype html><html><body><h1>Hello Lazy Doc</h1></body></html>',
    },
  }
}

beforeEach(async () => {
  fs.mkdirSync(parent, { recursive: true })
  root = fs.mkdtempSync(path.join(parent, 'case-'))
  vi.stubEnv('DATA_DIR', path.join(root, 'state', 'agent.db'))
  vi.stubEnv('DEFAULT_SECURITY_MODE', 'standard')
  vi.stubEnv('AUTH_ENABLED', 'false')
  principal = undefined
  service = new PluginService()
  app = Fastify()
  app.addHook('onRequest', async request => {
    if (principal) (request as FastifyRequest & { authContext?: AuthContext }).authContext = principal
  })
  await app.register(pluginRoutes)
  address = await app.listen({ host: '127.0.0.1', port: 0 })
})

afterEach(async () => {
  for (const stream of openStreams.splice(0)) stream.destroy()
  await closeAllDevPlugins()
  await app.close()
  await new Promise(resolve => setTimeout(resolve, 100))
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  configureRequestAuthentication()
  if (path.dirname(root) !== parent || fs.lstatSync(root).isSymbolicLink()) throw new Error('Unsafe fixture cleanup')
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch { /* Windows fs.watch handle release can lag briefly after close(); leave temp under .e2e-tmp */ }
})

describe('WP-02 safe-mode OS sandbox preflight & remote runtime events', () => {
  it('checks OS sandbox capability for plugin tools in safe mode instead of unconditionally blocking', async () => {
    vi.stubEnv('DEFAULT_SECURITY_MODE', 'safe')
    const pluginTool = {
      name: 'plugin_demo_run',
      description: 'demo',
      source: 'plugin',
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: 'ok' }),
    } as unknown as Tool
    const ctx = { tenantId: 'default', sessionId: 'sess-safe' } as AgentContext

    // When OS sandbox adapter is present and enforces process/UI/FS/network isolation, preflight allows execution
    vi.spyOn(sandboxRegistry, 'getCachedDetectedOsSandboxCapabilities').mockReturnValue({
      platform: process.platform,
      mechanism: 'windows-appcontainer',
      readOnlyFsEnforced: true,
      processAndUiIsolated: true,
      workspaceWriteFsEnforced: true,
      networkIsolated: true,
    })
    vi.spyOn(sandboxRegistry, 'resolveActiveSandboxAdapter').mockResolvedValue({
      adapter: {} as never,
      capabilities: {
        platform: process.platform,
        mechanism: 'windows-appcontainer',
        readOnlyFsEnforced: true,
        processAndUiIsolated: true,
        workspaceWriteFsEnforced: true,
        networkIsolated: true,
      },
    } as never)
    expect(await preflightTool(pluginTool, {}, ctx)).toBeUndefined()

    // When no OS sandbox adapter is available, safe mode still fails closed
    vi.spyOn(sandboxRegistry, 'resolveActiveSandboxAdapter').mockResolvedValue({
      adapter: null,
      capabilities: {
        platform: process.platform,
        mechanism: 'none',
        readOnlyFsEnforced: false,
        processAndUiIsolated: false,
        workspaceWriteFsEnforced: false,
        networkIsolated: false,
      },
    } as never)
    const denied = await preflightTool(pluginTool, {}, ctx)
    expect(denied).toMatchObject({ success: false, metadata: { blocked: true, policy: 'uncontained_extension' } })
  })

  it('allows authenticated remote tenant requests to dispatch /plugins/runtime/events without 403', async () => {
    await service.create('remote-tenant', makeUiPlugin('remote-hook'))
    await service.publish('remote-tenant', 'remote-hook', 1)
    await service.setPermissionGrants('remote-tenant', 'remote-hook', ['events.subscribe', 'settings.write'], 1)

    vi.stubEnv('AUTH_ENABLED', 'true')
    principal = { tenantId: 'remote-tenant', method: 'jwt', roles: ['plugin-manager'] }
    const res = await app.inject({
      method: 'POST',
      url: '/plugins/runtime/events',
      remoteAddress: '10.20.30.40',
      payload: { event: 'message.created', eventId: randomUUID(), sessionId: 'sess-remote', payload: {} },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().data).toMatchObject({ accepted: 1, skipped: 0 })
  })
})

describe('WP-03 lazy UI documents & initial=0 catalogue stream', () => {
  it('omits uiDocuments when includeDocuments=0 and serves single-page documents on demand', async () => {
    await service.create('default', makeUiPlugin('lazy-demo'))
    await service.publish('default', 'lazy-demo', 1)

    const light = await app.inject({ method: 'GET', url: '/plugins/runtime/apps/lazy-demo?revision=1&includeDocuments=0' })
    expect(light.statusCode).toBe(200)
    expect(light.json().data.application.uiDocuments).toBeUndefined()
    expect(light.json().data.application.manifest.contributes.pages).toHaveLength(1)

    const doc = await app.inject({ method: 'GET', url: '/plugins/runtime/apps/lazy-demo/documents/panel?revision=1' })
    expect(doc.statusCode).toBe(200)
    expect(doc.json().data).toMatchObject({
      pluginId: 'lazy-demo',
      revision: 1,
      pageId: 'panel',
      kind: 'webview',
      document: '<!doctype html><html><body><h1>Hello Lazy Doc</h1></body></html>',
    })

    const missing = await app.inject({ method: 'GET', url: '/plugins/runtime/apps/lazy-demo/documents/missing?revision=1' })
    expect(missing.statusCode).toBe(404)
  })

  it('skips initial refresh:* frame on /plugins/runtime/changes?initial=0 while still delivering real updates', async () => {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpRequest(address + '/plugins/runtime/changes?initial=0', resolve)
      req.once('error', reject)
      req.end()
    })
    openStreams.push(response)
    expect(response.statusCode).toBe(200)

    let raw = ''
    const frames: Array<{ kind: string; action: string; id: string }> = []
    response.setEncoding('utf8')
    response.on('data', chunk => {
      raw += chunk
      for (const line of chunk.split('\n')) {
        if (line.startsWith('data: ')) frames.push(JSON.parse(line.slice(6)).pluginCatalogueChange)
      }
    })

    await vi.waitFor(() => expect(raw).toContain(': connected'), { timeout: 2000 })
    expect(frames).toHaveLength(0)

    await service.create('default', makeUiPlugin('stream-lazy'))
    await vi.waitFor(() => expect(frames).toEqual([{ kind: 'plugin', action: 'update', id: 'stream-lazy' }]), { timeout: 2000 })
  })
})

describe('WP-04 menu icon contribution schema', () => {
  it('accepts valid menu icon names and rejects invalid icon strings', () => {
    const valid = pluginContributionsSchema.safeParse({
      commands: [{ id: 'cmd', title: 'Cmd', tool: 'run' }],
      menus: [{ id: 'btn', title: 'Btn', location: 'composer.toolbar', command: 'cmd', icon: 'sparkles' }],
    })
    expect(valid.success).toBe(true)

    const invalid = pluginContributionsSchema.safeParse({
      commands: [{ id: 'cmd', title: 'Cmd', tool: 'run' }],
      menus: [{ id: 'btn', title: 'Btn', location: 'composer.toolbar', command: 'cmd', icon: 'INVALID ICON!' }],
    })
    expect(invalid.success).toBe(false)
  })
})

describe('WP-05 dev-session SSE live reload & capabilityTrace', () => {
  it('streams reloaded events over /plugins/dev/:id/events on file save and records capabilityTrace on invoke', async () => {
    const devDir = path.join(root, 'dev-plugin')
    fs.mkdirSync(devDir, { recursive: true })
    const manifest = {
      apiVersion: 1,
      id: 'dev-hot',
      name: 'Dev Hot',
      version: '1.0.0',
      description: 'Hot reload test',
      runtime: 'node',
      permissions: { requested: ['settings.read', 'settings.write'] },
      tools: [{ name: 'run', description: 'Run', entry: 'main.mjs', inputSchema: { type: 'object', additionalProperties: true } }],
    }
    fs.writeFileSync(path.join(devDir, 'aether-plugin.json'), JSON.stringify(manifest))
    fs.writeFileSync(path.join(devDir, 'main.mjs'), 'await $AE.settings.set({ value: { v: 1 } }); const cur = await $AE.settings.get(); console.log(JSON.stringify({ result: cur }))')

    const opened = openDevPlugin('default', devDir, true)
    setDevPluginPermissionGrants('default', opened.session.devSessionId, ['settings.read', 'settings.write'], {
      revision: opened.session.revision,
      hash: opened.session.hash,
    })

    // 1. Verify capabilityTrace on dev invoke
    const invoked = await invokeDevPlugin('default', opened.session.devSessionId, 'run', {}, {
      revision: opened.session.revision,
      hash: opened.session.hash,
    })
    expect(invoked.result).toEqual({ v: 1 })
    expect(invoked.capabilityTrace).toEqual([
      expect.objectContaining({ capability: 'settings.write', method: 'set', ok: true }),
      expect.objectContaining({ capability: 'settings.read', method: 'get', ok: true }),
    ])

    // 2. Subscribe to SSE /plugins/dev/:id/events as an owned local desktop admin and verify live reload push on file save
    vi.stubEnv('AUTH_ENABLED', 'false')
    vi.stubEnv('AETHER_INSTANCE_TOKEN', 'test-local-token')
    configureRequestAuthentication({ desktopOwned: true, listenHost: '127.0.0.1' })
    principal = { tenantId: 'default', method: 'jwt', roles: ['tenant-admin'] }
    const sse = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpRequest(`${address}/plugins/dev/${opened.session.devSessionId}/events`, {
        headers: { 'x-aether-instance-token': 'test-local-token' },
      }, resolve)
      req.once('error', reject)
      req.end()
    })
    openStreams.push(sse)
    expect(sse.statusCode).toBe(200)

    let raw = ''
    const events: Array<{ type: string; session?: { revision: number; hash: string } }> = []
    sse.setEncoding('utf8')
    sse.on('data', chunk => {
      raw += chunk
      for (const line of chunk.split('\n')) {
        if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)).devPluginEvent)
      }
    })
    await vi.waitFor(() => expect(raw).toContain(': connected'), { timeout: 2000 })

    // Mutate plugin source on disk -> watcher should debounce and broadcast reloaded event
    fs.writeFileSync(path.join(devDir, 'main.mjs'), 'console.log(JSON.stringify({ result: { v: 2 } }))')
    await vi.waitFor(() => {
      expect(events.some(item => item.type === 'reloaded' && item.session?.revision === 2 && item.session.hash !== opened.session.hash)).toBe(true)
    }, { timeout: 5000 })
  }, 20_000)
})
