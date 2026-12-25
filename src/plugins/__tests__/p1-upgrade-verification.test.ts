import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { PluginService, diffPluginPermissions } from '../service.js'
import { PluginImporter } from '../importer.js'
import { assertCapability, publishedCapabilityAccess } from '../capability-runtime.js'
import {
  clearAllPluginSessionPermissions,
  getPluginSessionPermissions,
  grantPluginSessionPermission,
  revokePluginSessionPermissions,
} from '../session-grants.js'
import {
  createAutoDiscoverablePluginTools,
  createSelectedPluginTools,
  pluginToolkitId,
} from '../catalogue.js'
import { PluginLifecycleRuntime } from '../lifecycle-runtime.js'
import { ToolRegistry } from '../../core/tool-registry/registry.js'
import { loadModelTools, loadToolsTool, selectRequestTools } from '../../tools/model-tool-loading.js'
import { isCodeProfileTool } from '../../tools/tool-profile.js'
import { normalizeToolkits, parsePluginToolkit } from '../../tools/toolkits.js'
import type { PluginManifest } from '../types.js'

const fixturesRoot = path.resolve('.e2e-tmp/plugin-p1-verification')

const archive = (files: Record<string, string>): string =>
  Buffer.from(
    zipSync(Object.fromEntries(Object.entries(files).map(([name, content]) => [name, strToU8(content)]))),
  ).toString('base64')

function makeManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    apiVersion: 1,
    id: 'p1-demo',
    name: 'P1 Demo Plugin',
    version: '1.0.0',
    description: 'P1 verification fixture',
    runtime: 'node',
    tools: [
      {
        name: 'echo',
        description: 'Echo a string',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false },
        entry: 'main.mjs',
      },
    ],
    permissions: {
      requested: ['workspace.read', 'ui.notifications', 'workspace.write'],
    },
    ...overrides,
  }
}

const mainSource = `
let raw = ''
for await (const chunk of process.stdin) raw += chunk
const { args } = JSON.parse(raw)
process.stdout.write(JSON.stringify({ result: { echoed: args?.text ?? 'ok' } }) + '\\n')
`

describe('P1 Plugin Upgrade Verification (WP-11 ~ WP-15)', () => {
  let tempDir: string
  let service: PluginService
  let importer: PluginImporter

  beforeEach(async () => {
    clearAllPluginSessionPermissions()
    await fs.mkdir(fixturesRoot, { recursive: true })
    tempDir = await fs.mkdtemp(path.join(fixturesRoot, 'case-'))
    vi.stubEnv('DATA_DIR', path.join(tempDir, 'agent.db'))
    vi.stubEnv('DEFAULT_SECURITY_MODE', 'standard')
    vi.stubEnv('AUTH_ENABLED', 'false')
    service = new PluginService(path.join(tempDir, 'plugins'))
    importer = new PluginImporter(service)
  })

  afterEach(async () => {
    clearAllPluginSessionPermissions()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    if (path.dirname(tempDir) !== fixturesRoot || (await fs.lstat(tempDir)).isSymbolicLink()) {
      throw new Error('Unsafe fixture cleanup')
    }
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  describe('WP-11: 1-step install & enable, same-origin upgrade diff, and foreign-origin protection', () => {
    it('installs, grants selected permissions, and publishes in one step when mode=enable, while keeping default mode=draft', async () => {
      const m1 = makeManifest({ id: 'draft-default' })
      const draftJob = await importer.previewImport('tenant', {
        type: 'zip',
        base64: archive({ 'aether-plugin.json': JSON.stringify(m1), 'main.mjs': mainSource }),
      })
      const draftRecord = await importer.installImport('tenant', draftJob.jobId)
      expect(draftRecord.enabled).toBe(false)
      expect(draftRecord.publishedRevision).toBeUndefined()

      const m2 = makeManifest({ id: 'one-step-enable' })
      const enableJob = await importer.previewImport('tenant', {
        type: 'zip',
        base64: archive({ 'aether-plugin.json': JSON.stringify(m2), 'main.mjs': mainSource }),
      })
      const enabledRecord = await importer.installImport('tenant', enableJob.jobId, undefined, {
        mode: 'enable',
        grantedPermissions: ['workspace.read', 'ui.notifications'],
        allowAiAutoInvoke: true,
      })
      expect(enabledRecord.enabled).toBe(true)
      expect(enabledRecord.publishedRevision).toBe(1)
      expect(enabledRecord.permissionGrants).toEqual(['workspace.read', 'ui.notifications'])
      expect(enabledRecord.allowAiAutoInvoke).toBe(true)
    })

    it('computes permission diff and allows same-origin upgrade while blocking unconfirmed foreign-origin replacement', async () => {
      expect(
        diffPluginPermissions(
          {
            revision: 1,
            publishedRevision: 1,
            permissionRevision: 1,
            permissionGrants: ['workspace.read', 'ui.notifications'],
            reviewedRequestedPermissions: ['workspace.read', 'ui.notifications'],
          },
          ['workspace.read', 'ai.run'],
        ),
      ).toEqual({
        retained: ['workspace.read'],
        added: ['ai.run'],
        removed: ['ui.notifications'],
      })

      const localDir = path.join(tempDir, 'origin-a')
      await fs.mkdir(localDir, { recursive: true })
      await fs.writeFile(path.join(localDir, 'aether-plugin.json'), JSON.stringify(makeManifest({ id: 'upgrade-me', version: '1.0.0' })))
      await fs.writeFile(path.join(localDir, 'main.mjs'), mainSource)

      const job1 = await importer.previewImport('tenant', { type: 'local', path: localDir })
      const v1 = await importer.installImport('tenant', job1.jobId, undefined, {
        mode: 'enable',
        grantedPermissions: ['workspace.read', 'ui.notifications'],
      })
      expect(v1.publishedRevision).toBe(1)
      expect(v1.originFingerprint).toBeTruthy()

      // Same-origin upgrade adds ai.run and removes previously granted ui.notifications
      await fs.writeFile(
        path.join(localDir, 'aether-plugin.json'),
        JSON.stringify(
          makeManifest({
            id: 'upgrade-me',
            version: '1.1.0',
            permissions: { requested: ['workspace.read', 'ai.run'] },
          }),
        ),
      )
      const job2 = await importer.previewImport('tenant', { type: 'local', path: localDir })
      expect(job2.upgradeInfo).toMatchObject({
        existingVersion: '1.0.0',
        existingRevision: 1,
        sameOrigin: true,
        diff: {
          retained: ['workspace.read'],
          added: ['ai.run'],
          removed: ['ui.notifications'],
        },
      })
      const v2 = await importer.installImport('tenant', job2.jobId, undefined, {
        mode: 'enable',
        allowUpgrade: true,
        grantedPermissions: ['workspace.read'],
      })
      expect(v2.revision).toBe(2)
      expect(v2.publishedRevision).toBe(2)
      expect(v2.enabled).toBe(true)
      expect(v2.permissionGrants).toEqual(['workspace.read'])

      // Foreign-origin replacement must fail unless confirmOriginChange: true, and resets old grants when confirmed
      const foreignDir = path.join(tempDir, 'origin-b')
      await fs.mkdir(foreignDir, { recursive: true })
      await fs.writeFile(path.join(foreignDir, 'aether-plugin.json'), JSON.stringify(makeManifest({ id: 'upgrade-me', version: '2.0.0' })))
      await fs.writeFile(path.join(foreignDir, 'main.mjs'), mainSource)

      const job3 = await importer.previewImport('tenant', { type: 'local', path: foreignDir })
      expect(job3.upgradeInfo?.sameOrigin).toBe(false)
      await expect(
        importer.installImport('tenant', job3.jobId, undefined, { mode: 'enable', allowUpgrade: true }),
      ).rejects.toMatchObject({ code: 'import-origin-mismatch', statusCode: 409 })

      const v3 = await importer.installImport('tenant', job3.jobId, undefined, {
        mode: 'enable',
        allowUpgrade: true,
        confirmOriginChange: true,
      })
      expect(v3.revision).toBe(3)
      expect(v3.permissionGrants).toEqual([])
    })
  })

  describe('WP-12: Runtime JIT Consent & in-memory session grants', () => {
    it('separates PLUGIN_CAPABILITY_UNDECLARED from PLUGIN_PERMISSION and scopes temporary session grants strictly in memory', async () => {
      await service.create('tenant', {
        manifest: makeManifest({ id: 'jit-demo', permissions: { requested: ['workspace.read'] } }),
        files: { 'main.mjs': mainSource },
      })
      await service.publish('tenant', 'jit-demo', 1)

      const accessNoSession = await publishedCapabilityAccess(service, 'tenant', 'jit-demo', 1)
      expect(() => assertCapability(accessNoSession, 'workspace.write', 1)).toThrowError(
        expect.objectContaining({
          code: 'PLUGIN_CAPABILITY_UNDECLARED',
          details: expect.objectContaining({ declared: false, capability: 'workspace.write' }),
        }),
      )
      expect(() => assertCapability(accessNoSession, 'workspace.read', 1)).toThrowError(
        expect.objectContaining({
          code: 'PLUGIN_PERMISSION',
          details: expect.objectContaining({ declared: true, capability: 'workspace.read' }),
        }),
      )

      // Grant session-only permission for sess-a
      grantPluginSessionPermission('tenant', 'sess-a', 'jit-demo', 1, 'workspace.read')
      expect(getPluginSessionPermissions('tenant', 'sess-a', 'jit-demo', 1)).toEqual(['workspace.read'])
      expect(getPluginSessionPermissions('tenant', 'sess-b', 'jit-demo', 1)).toEqual([])

      const accessA = await publishedCapabilityAccess(service, 'tenant', 'jit-demo', 1, 'sess-a')
      expect(() => assertCapability(accessA, 'workspace.read', 1)).not.toThrow()

      const accessB = await publishedCapabilityAccess(service, 'tenant', 'jit-demo', 1, 'sess-b')
      expect(() => assertCapability(accessB, 'workspace.read', 1)).toThrowError(
        expect.objectContaining({ code: 'PLUGIN_PERMISSION' }),
      )

      // Disabling plugin clears in-memory session grants immediately
      await service.setEnabled('tenant', 'jit-demo', false)
      expect(getPluginSessionPermissions('tenant', 'sess-a', 'jit-demo', 1)).toEqual([])
      revokePluginSessionPermissions('tenant', 'jit-demo')
    })
  })

  describe('WP-13: load_tools("plugin:<id>"), code profile access, and session followLatest', () => {
    it('supports load_tools("plugin:<id>") with source="plugin", caps at 12 tools, allows code profile business plugins, and follows latest revision', async () => {
      // Code profile allows business plugins & plugin:<id>, but blocks management toolkits
      expect(normalizeToolkits([pluginToolkitId('demo', 1)], 'code')).toEqual([pluginToolkitId('demo', 1)])
      expect(normalizeToolkits(['plugin:demo'], 'code')).toEqual(['plugin:demo'])
      expect(() => normalizeToolkits(['plugin-management'], 'code')).toThrow(/管理工具包/)
      expect(isCodeProfileTool({ name: 'plugin_demo_echo', source: 'plugin' })).toBe(true)
      expect(isCodeProfileTool({ name: 'plugin_create', source: 'system' })).toBe(false)

      // Stable and pinned plugin toolkit parsing
      expect(parsePluginToolkit('plugin:demo')).toEqual({ id: 'demo' })
      expect(parsePluginToolkit('plugin-demo--r2')).toEqual({ id: 'demo', revision: 2 })

      // Create plugin with 14 tools to verify MAX_PLUGIN_CATALOGUE_TOOLS_PER_PLUGIN = 12 cap
      const manyTools = Array.from({ length: 14 }, (_, idx) => ({
        name: `op_${idx + 1}`,
        description: `Operation ${idx + 1}`,
        inputSchema: { type: 'object', additionalProperties: false },
        entry: 'main.mjs',
      }))
      await service.installOrUpgradeAndPublish(
        'tenant',
        {
          manifest: makeManifest({ id: 'big-plugin', version: '1.0.0', tools: manyTools }),
          files: { 'main.mjs': mainSource },
        },
        { mode: 'enable', allowAiAutoInvoke: true },
      )

      const autoTools = await createAutoDiscoverablePluginTools('tenant', new Set(), [], service)
      expect(autoTools).toHaveLength(14)
      expect(autoTools.every(tool => tool.source === 'plugin' && tool.pluginId === 'big-plugin')).toBe(true)

      const registry = new ToolRegistry()
      registry.register(loadToolsTool)
      for (const tool of autoTools) registry.register(tool)

      const loadedSet = new Set<string>()
      const candidates = new Set(autoTools.map(tool => tool.name))
      const selection = selectRequestTools(registry.list(), candidates, loadedSet, [], true)
      const loaderDef = selection.find(tool => tool.name === 'load_tools')
      expect(loaderDef?.description).toContain('Plugin [big-plugin] (load all: "plugin:big-plugin")')
      expect(loaderDef?.description).toContain('... (+2 more)')

      const loadedNames = loadModelTools(registry.list(), loadedSet, ['plugin:big-plugin'])
      expect(loadedNames).toHaveLength(14)
      expect(loadedSet.size).toBe(14)

      // Verify followLatest upgrades pinned selection to latest published revision on new turns
      await service.installOrUpgradeAndPublish(
        'tenant',
        {
          manifest: makeManifest({ id: 'big-plugin', version: '1.1.0', tools: [manyTools[0]] }),
          files: { 'main.mjs': mainSource },
        },
        { mode: 'enable', allowUpgrade: true },
      )
      const latestTools = await createSelectedPluginTools(
        'tenant',
        [pluginToolkitId('big-plugin', 1)],
        [],
        service,
        { followLatest: true },
      )
      expect(latestTools).toHaveLength(1)
      expect(latestTools[0].description).toContain('v1.1.0, revision 2')

      const stableTools = await createSelectedPluginTools('tenant', ['plugin:big-plugin'], [], service)
      expect(stableTools).toHaveLength(1)
      expect(stableTools[0].description).toContain('v1.1.0, revision 2')
    })
  })

  describe('WP-15: Real-time host events SSE fan-out', () => {
    it('delivers dispatched host events in real time to subscribers', async () => {
      const lifecycle = new PluginLifecycleRuntime(service)
      const received: Array<{ type: string; sequence: number; sessionId: string | null }> = []
      const unsub = lifecycle.subscribe('default', event => {
        received.push({ type: event.type, sequence: event.sequence, sessionId: event.sessionId })
      })

      try {
        await lifecycle.dispatch('default', {
          event: 'file.changed',
          eventId: randomUUID(),
          sessionId: 'sess-sse',
          payload: { path: 'a.ts' },
        })
        await lifecycle.dispatch('default', {
          event: 'composer.changed',
          eventId: randomUUID(),
          sessionId: 'sess-other',
          payload: { length: 12 },
        })

        expect(received).toHaveLength(2)
        expect(received[0]).toMatchObject({ type: 'file.changed', sessionId: 'sess-sse' })
        expect(received[1]).toMatchObject({ type: 'composer.changed', sessionId: 'sess-other' })
        expect(received[1].sequence).toBeGreaterThan(received[0].sequence)
      } finally {
        unsub()
        await lifecycle.stop()
      }
    })
  })
})
