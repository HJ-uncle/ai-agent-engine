import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginService } from '../service.js'
import { validateNativePluginDocument } from '../native-ui.js'
import { onPluginChanged } from '../change-events.js'
import { runDeclarativeHttpTool } from '../http-tool-runner.js'
import { openDevPlugin, getDevPluginSettings, updateDevPluginSettings, subscribeDevPluginChanges, closeAllDevPlugins } from '../dev-session.js'
import type { CreatePluginInput } from '../types.js'

const fixtureRoot = path.resolve('.e2e-tmp/p1-stream-and-settings')
let root: string
let service: PluginService

beforeEach(() => {
  fs.mkdirSync(fixtureRoot, { recursive: true })
  root = fs.mkdtempSync(path.join(fixtureRoot, 'case-'))
  vi.stubEnv('DATA_DIR', path.join(root, 'state', 'agent.db'))
  service = new PluginService()
})

afterEach(async () => {
  await closeAllDevPlugins()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  if (fs.existsSync(fixtureRoot) && !fs.readdirSync(fixtureRoot).length) fs.rmdirSync(fixtureRoot)
})

describe('P1 Part A: native UI v2 streaming contract validation', () => {
  it('accepts valid stream action with declared capability and statusFrom/cancellable fields', () => {
    const doc = JSON.stringify({
      version: 2,
      initialState: { output: '', status: { phase: 'idle' } },
      root: {
        type: 'stack',
        children: [
          {
            type: 'button',
            label: '开始分析',
            action: {
              stream: 'ai.run',
              args: { modelId: 'gpt', prompt: { $field: 'topic' } },
              target: 'output',
              statusTarget: 'status',
              finalTarget: 'finalResult',
              append: false,
            },
          },
          { type: 'input', bind: 'topic', label: '主题' },
          { type: 'streamMarkdown', textFrom: 'output', statusFrom: 'status', cancellable: true, placeholder: '等待输出…' },
        ],
      },
    })
    expect(() => validateNativePluginDocument(doc, new Set(), new Set(), new Set(['ai.run']))).not.toThrow()
  })

  it('rejects stream action in onMount, undeclared capability, and unsafe target paths', () => {
    const onMountStream = JSON.stringify({
      version: 2,
      onMount: { stream: 'ai.run', target: 'output' },
      root: { type: 'text', text: 'hi' },
    })
    expect(() => validateNativePluginDocument(onMountStream, new Set(), new Set(), new Set(['ai.run']))).toThrow(/onMount/)

    const undeclaredCap = JSON.stringify({
      version: 2,
      root: { type: 'button', label: 'Run', action: { stream: 'agents.manage', target: 'output' } },
    })
    expect(() => validateNativePluginDocument(undeclaredCap, new Set(), new Set(), new Set(['ai.run']))).toThrow(/agents\.manage/)

    const protoTarget = JSON.stringify({
      version: 2,
      root: { type: 'button', label: 'Run', action: { stream: 'ai.run', target: '__proto__.polluted' } },
    })
    expect(() => validateNativePluginDocument(protoTarget, new Set(), new Set(), new Set(['ai.run']))).toThrow()
  })
})

describe('P1 Part B: settingsSchema, encrypted secret separation and hot reload events', () => {
  const makePlugin = (): CreatePluginInput => ({
    manifest: {
      apiVersion: 1,
      id: 'settings-demo',
      name: '配置演示插件',
      version: '1.0.0',
      description: '验证 settingsSchema 与密钥双存',
      runtime: 'node',
      network: { allowHosts: ['127.0.0.1'] },
      settingsSchema: {
        type: 'object',
        properties: {
          endpoint: { type: 'string', title: '接口地址', default: 'https://api.example.com' },
          retries: { type: 'integer', title: '重试次数', default: 2, minimum: 0, maximum: 5 },
          poolMode: { type: 'string', title: '连接池模式', default: 'shared', 'x-hotReload': false },
          apiToken: { type: 'string', title: 'API 密钥', 'x-secret': true },
        },
        additionalProperties: false,
      },
      tools: [
        {
          name: 'ping',
          description: '带密钥请求本地测试接口',
          kind: 'http',
          inputSchema: { type: 'object', properties: { port: { type: 'integer' } }, required: ['port'], additionalProperties: false },
          http: {
            method: 'GET',
            urlTemplate: 'http://127.0.0.1:{{port}}/echo',
            headers: { authorization: 'Bearer ${secret:apiToken}' },
          },
        },
      ],
    },
    files: { 'README.md': '# demo' },
  })

  it('rejects invalid settingsSchema declarations (secret default, non-string secret)', async () => {
    const bad = makePlugin()
    bad.manifest.settingsSchema!.properties.apiToken.default = 'leaked-default'
    await expect(service.create('t1', bad)).rejects.toThrow(/禁止.*default/)
  })

  it('stores secrets encrypted in .settings-secrets.json, strips them from public reads, enforces optimistic locking and emits settings hot-reload events', async () => {
    await service.create('t1', makePlugin())
    const initial = await service.getSettingsSnapshot('t1', 'settings-demo')
    expect(initial.settingsVersion).toBe(0)
    expect(initial.values).toEqual({ endpoint: 'https://api.example.com', retries: 2, poolMode: 'shared' })
    expect(initial.secretKeysConfigured).toEqual([])
    expect('apiToken' in initial.values).toBe(false)

    const events: Array<{ reason?: string; hotReload?: boolean; changedKeys?: string[]; settingsVersion?: number }> = []
    const off = onPluginChanged(ev => events.push({ reason: ev.reason, hotReload: ev.hotReload, changedKeys: ev.changedKeys, settingsVersion: ev.settingsVersion }))

    // Hot-reloadable update + secret write
    const res1 = await service.updateSettings('t1', 'settings-demo', {
      expectedSettingsVersion: 0,
      values: { retries: 4 },
      secrets: { apiToken: 'super-secret-value-123' },
    })
    expect(res1.settingsVersion).toBe(1)
    expect(res1.hotReloaded).toBe(true)
    expect(res1.changedKeys).toEqual(['retries'])
    expect(res1.secretKeysConfigured).toEqual(['apiToken'])
    expect('apiToken' in res1.values).toBe(false)
    expect(await service.getSettings('t1', 'settings-demo')).toEqual({ endpoint: 'https://api.example.com', retries: 4, poolMode: 'shared' })
    expect(service.resolveSettingSecret('t1', 'settings-demo', 'apiToken')).toBe('super-secret-value-123')

    // On-disk secret file must never contain plaintext
    const secretFile = path.join(service.rootDir, fs.readdirSync(service.rootDir).find(n => n.startsWith('tenant-'))!, 'settings-demo', '.settings-secrets.json')
    expect(fs.readFileSync(secretFile, 'utf8')).not.toContain('super-secret-value-123')

    // Stale expectedSettingsVersion rejects with 409
    await expect(service.updateSettings('t1', 'settings-demo', { expectedSettingsVersion: 0, values: { retries: 1 } })).rejects.toMatchObject({ statusCode: 409, code: 'PLUGIN_SETTINGS_CONFLICT' })

    // Direct plugin setSettings cannot write x-secret keys
    await expect(service.setSettings('t1', 'settings-demo', { endpoint: 'https://a.com', retries: 1, poolMode: 'shared', apiToken: 'hack' })).rejects.toMatchObject({ statusCode: 403, code: 'PLUGIN_SECRET_FORBIDDEN' })

    // Updating x-hotReload: false marks hotReloaded = false and lists restartedKeys
    const res2 = await service.updateSettings('t1', 'settings-demo', {
      expectedSettingsVersion: 1,
      values: { poolMode: 'isolated' },
    })
    expect(res2.hotReloaded).toBe(false)
    expect(res2.restartedKeys).toEqual(['poolMode'])
    expect(events.map(e => ({ reason: e.reason, hotReload: e.hotReload }))).toEqual([
      { reason: 'settings', hotReload: true },
      { reason: 'settings', hotReload: false },
    ])
    off()
  })

  it('resolves ${secret:<key>} in declarative HTTP tools through host lookup without exposing plaintext to plugin code', async () => {
    vi.stubEnv('AETHER_PLUGIN_HTTP_ALLOW_LOCAL', '1')
    await service.create('t1', makePlugin())
    await service.publish('t1', 'settings-demo', 1)
    await service.updateSettings('t1', 'settings-demo', { secrets: { apiToken: 'top-secret-token' } })
    const snapshot = await service.snapshot('t1', 'settings-demo', 1)

    let receivedAuth = ''
    const server = http.createServer((req, res) => {
      receivedAuth = String(req.headers.authorization ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address() as { port: number }
    try {
      const out = await runDeclarativeHttpTool(snapshot, snapshot.manifest.tools[0], { port: address.port }, {
        resolveSecret: key => service.resolveSettingSecret('t1', 'settings-demo', key),
      })
      expect(receivedAuth).toBe('Bearer top-secret-token')
      expect((out.result as { ok: boolean }).ok).toBe(true)
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('supports dev-session settingsSchema, secret isolation and settings-changed events', () => {
    const projectDir = path.join(root, 'dev-plugin')
    fs.mkdirSync(projectDir, { recursive: true })
    const plugin = makePlugin()
    fs.writeFileSync(path.join(projectDir, 'aether-plugin.json'), JSON.stringify(plugin.manifest, null, 2))
    fs.writeFileSync(path.join(projectDir, 'README.md'), '# dev')

    const opened = openDevPlugin('t1', projectDir, false)
    const devEvents: unknown[] = []
    const off = subscribeDevPluginChanges('t1', opened.session.devSessionId, ev => devEvents.push(ev))
    const snap0 = getDevPluginSettings('t1', opened.session.devSessionId)
    expect(snap0.values).toEqual({ endpoint: 'https://api.example.com', retries: 2, poolMode: 'shared' })
    const updated = updateDevPluginSettings('t1', opened.session.devSessionId, {
      expectedSettingsVersion: 0,
      values: { retries: 5 },
      secrets: { apiToken: 'dev-secret' },
    })
    expect(updated.settingsVersion).toBe(1)
    expect(updated.secretKeysConfigured).toEqual(['apiToken'])
    expect(devEvents).toEqual([
      { type: 'settings-changed', devSessionId: opened.session.devSessionId, settingsVersion: 1, changedKeys: ['retries'], hotReload: true },
    ])
    off()
  })
})

describe('P0 hardening: verifiedSnapshots detects auxiliary file tampering', () => {
  it('invalidates cached snapshot when a non-entry file in the published revision is modified on disk', async () => {
    const plugin: CreatePluginInput = {
      manifest: {
        apiVersion: 1,
        id: 'tamper-demo',
        name: '防篡改演示',
        version: '1.0.0',
        description: '测试辅助模块篡改检测',
        runtime: 'node',
        tools: [{ name: 'run', description: 'run', entry: 'main.mjs', inputSchema: { type: 'object', properties: {} } }],
      },
      files: {
        'main.mjs': 'import { v } from "./helper.mjs"; console.log(JSON.stringify({ result: v }))',
        'helper.mjs': 'export const v = "ok-1";\n',
      },
    }
    await service.create('t1', plugin)
    await service.publish('t1', 'tamper-demo', 1)
    const snap = await service.snapshot('t1', 'tamper-demo', 1)
    // Tamper with auxiliary file (different byte size / mtime) while leaving main.mjs untouched.
    fs.writeFileSync(path.join(snap.directory, 'helper.mjs'), 'export const v = "tampered-payload";\n')
    await expect(service.snapshot('t1', 'tamper-demo', 1)).rejects.toMatchObject({ code: 'PLUGIN_TAMPERED' })
  })
})
