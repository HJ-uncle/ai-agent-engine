import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import Fastify from 'fastify'
import { PluginService } from '../service.js'
import { createPluginManagementTools } from '../management-tools.js'
import { PluginCapabilityBundleCoordinator } from '../capability-bundle.js'
import { pluginWorkerPool } from '../worker-pool.js'
import { runPlugin } from '../runtime.js'
import { getPluginTemplate } from '../templates.js'
import { skillsRegistry } from '../../skills/skills-registry.js'
import { listServers, getServer, setPluginManagedMcpServers } from '../../storage/mcp/mcp-config.js'
import { pluginRoutes } from '../../api/http/routes/plugins.js'
import type { AgentContext } from '../../core/agent-context/types.js'
import type { PluginManifest } from '../types.js'

const fixturesRoot = path.resolve('.e2e-tmp/plugin-p3-verification')

const tsCalcSource = `$AE.defineTools({
  double: ({ n }: { n: number }) => ({ value: n * 2 }),
})\n`

function makeCalcManifest(version = '1.0.0'): PluginManifest {
  return {
    apiVersion: 1,
    id: 'p3-ai-calc',
    name: 'AI 计算器',
    version,
    description: 'AI 对话原子交付测试插件',
    runtime: 'node',
    executionMode: 'persistent',
    tools: [
      {
        name: 'double',
        description: 'Double a number',
        entry: 'main.ts',
        inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false },
      },
    ],
    contributes: {
      pages: [{ id: 'home', title: '计算器', kind: 'native', entry: 'ui/home.json', tools: ['double'] }],
    },
  }
}

describe('P3 Plugin Upgrade Verification (WP-31 ~ WP-34)', () => {
  let tempDir: string
  let service: PluginService
  let bundles: PluginCapabilityBundleCoordinator
  let ctx: AgentContext

  beforeEach(async () => {
    await pluginWorkerPool.stopAll()
    pluginWorkerPool.resetStats()
    skillsRegistry.setPluginSkillsLayer([])
    setPluginManagedMcpServers([])
    await fs.mkdir(fixturesRoot, { recursive: true })
    tempDir = await fs.mkdtemp(path.join(fixturesRoot, 'case-'))
    vi.stubEnv('DATA_DIR', path.join(tempDir, 'agent.db'))
    vi.stubEnv('DEFAULT_SECURITY_MODE', 'standard')
    vi.stubEnv('AUTH_ENABLED', 'false')
    service = new PluginService(path.join(tempDir, 'plugins'))
    bundles = new PluginCapabilityBundleCoordinator(service)
    ctx = {
      tenantId: 'default',
      sessionId: 'p3-session',
      projectRoot: tempDir,
      toolProfile: 'work',
    } as unknown as AgentContext
  })

  afterEach(async () => {
    bundles.close()
    skillsRegistry.setPluginSkillsLayer([])
    setPluginManagedMcpServers([])
    await pluginWorkerPool.stopAll()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    if (path.dirname(tempDir) !== fixturesRoot || (await fs.lstat(tempDir)).isSymbolicLink()) {
      throw new Error('Unsafe P3 fixture cleanup')
    }
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  describe('WP-31: plugin_deliver atomic 1-approval flow, failure zero-dirty-state, and rollbackToRevision', () => {
    it('delivers plugin in one approval with pluginDeliveryCard, rejects failing tests without leaving drafts, and rolls back upgrades cleanly', async () => {
      const deliver = createPluginManagementTools(service).find(t => t.name === 'plugin_deliver')!
      expect(deliver).toBeTruthy()

      // 1. Failing test case must not persist any draft
      const badArgs = {
        manifest: makeCalcManifest('1.0.0'),
        files: {
          'main.ts': tsCalcSource,
          'ui/home.json': JSON.stringify({ version: 2, root: { type: 'text', text: 'v1' } }),
        },
        cases: [{ name: 'wrong expectation', tool: 'double', args: { n: 3 }, expected: { value: 999 } }],
      }
      ctx.currentToolCallId = 'deliver-fail'
      const pendingFail = await deliver.preflight!(badArgs, ctx)
      expect(pendingFail?.needsConfirmation).toBe(true)
      ctx.approvedToolCallId = 'deliver-fail'
      ctx.resumeToolCall = { toolCall: { id: 'deliver-fail', name: deliver.name, args: badArgs }, decision: 'approved', pendingAction: pendingFail!.pendingAction }
      const failedRes = await deliver.execute(badArgs, ctx)
      expect(failedRes.success).toBe(false)
      expect(await service.list('default')).toHaveLength(0)

      // 2. Passing test case atomically creates, publishes, enables and returns pluginDeliveryCard
      const v1Args = {
        manifest: makeCalcManifest('1.0.0'),
        files: {
          'main.ts': tsCalcSource,
          'ui/home.json': JSON.stringify({ version: 2, root: { type: 'text', text: 'v1' } }),
        },
        cases: [{ name: 'double 4', tool: 'double', args: { n: 4 }, expected: { value: 8 } }],
        mode: 'enable',
        allowAiAutoInvoke: true,
      }
      ctx.currentToolCallId = 'deliver-v1'
      const pendingV1 = await deliver.preflight!(v1Args, ctx)
      ctx.approvedToolCallId = 'deliver-v1'
      ctx.resumeToolCall = { toolCall: { id: 'deliver-v1', name: deliver.name, args: v1Args }, decision: 'approved', pendingAction: pendingV1!.pendingAction }
      const resV1 = await deliver.execute(v1Args, ctx)
      expect(resV1.success, resV1.output).toBe(true)
      const cardV1 = resV1.metadata?.pluginDeliveryCard as Record<string, unknown>
      expect(cardV1).toMatchObject({
        pluginId: 'p3-ai-calc',
        version: '1.0.0',
        revision: 1,
        publishedRevision: 1,
        enabled: true,
        primaryPageId: 'home',
        testSummary: { total: 1, passed: 1, failed: 0 },
        rollback: { createdNew: true, previousRevision: null, previousPublishedRevision: null },
      })

      // 3. Upgrade to v2.0.0 via plugin_deliver, then roll back to r1
      const v2Args = {
        manifest: makeCalcManifest('2.0.0'),
        files: {
          'main.ts': `$AE.defineTools({ double: ({ n }: { n: number }) => ({ value: n * 3 }) })\n`,
          'ui/home.json': JSON.stringify({ version: 2, root: { type: 'text', text: 'v2' } }),
        },
        cases: [{ name: 'v2 triple', tool: 'double', args: { n: 4 }, expected: { value: 12 } }],
      }
      ctx.currentToolCallId = 'deliver-v2'
      const pendingV2 = await deliver.preflight!(v2Args, ctx)
      ctx.approvedToolCallId = 'deliver-v2'
      ctx.resumeToolCall = { toolCall: { id: 'deliver-v2', name: deliver.name, args: v2Args }, decision: 'approved', pendingAction: pendingV2!.pendingAction }
      const resV2 = await deliver.execute(v2Args, ctx)
      expect(resV2.success, resV2.output).toBe(true)
      const cardV2 = resV2.metadata?.pluginDeliveryCard as Record<string, unknown>
      expect(cardV2.rollback).toEqual({ createdNew: false, previousRevision: 1, previousPublishedRevision: 1 })

      const rolledBack = await service.rollbackToRevision('default', 'p3-ai-calc', 1, 2)
      expect(rolledBack.publishedRevision).toBe(1)
      expect(rolledBack.manifest.version).toBe('1.0.0')
    })
  })

  describe('WP-33: contributes.skills & contributes.connectors projection, encrypted secret management, and zero-residue teardown', () => {
    it('projects skills & remote connectors on enable, encrypts secrets without plaintext exposure, rejects SSRF/non-allowlisted URLs, and cleans up on disable', async () => {
      // Official template service-connector must be valid
      const tpl = getPluginTemplate('service-connector')
      expect(tpl.manifest.contributes?.skills?.length).toBe(1)
      expect(tpl.manifest.contributes?.connectors?.length).toBe(1)

      // Reject connector whose host is not in network.allowHosts
      await expect(service.create('default', {
        manifest: {
          ...tpl.manifest,
          id: 'bad-conn',
          network: { allowHosts: ['other.example.com'] },
        },
        files: tpl.files,
      })).rejects.toMatchObject({ code: 'PLUGIN_MANIFEST' })

      // Allow local HTTP for deterministic unit test without external DNS
      vi.stubEnv('AETHER_PLUGIN_HTTP_ALLOW_LOCAL', '1')
      const manifest: PluginManifest = {
        ...tpl.manifest,
        id: 'linear-bundle',
        network: { allowHosts: ['127.0.0.1'] },
        contributes: {
          ...tpl.manifest.contributes,
          connectors: [{
            id: 'linear-mcp',
            title: 'Linear MCP',
            description: 'Linear issue tracker MCP',
            transportType: 'streamableHttp',
            url: 'http://127.0.0.1:43210/mcp',
            headers: { Authorization: 'Bearer ${secret:api_token}' },
            toolLoading: 'on-demand',
            auth: { kind: 'bearer', secretKey: 'api_token', headerName: 'Authorization' },
          }],
        },
      }
      await service.installOrUpgradeAndPublish('default', { manifest, files: tpl.files }, { mode: 'enable' })

      // Sync -> skill projected, connector starts in needs_auth (enabled=false), no plaintext secret anywhere
      await bundles.syncTenant('default')
      expect(skillsRegistry.getSkills().some(s => s.id === 'plugin:linear-bundle:playbook' && s.managedByPluginId === 'linear-bundle')).toBe(true)
      const beforeSecret = getServer('plugin-linear-bundle-linear-mcp')
      expect(beforeSecret?.managedByPluginId).toBe('linear-bundle')
      expect(beforeSecret?.authStatus).toBe('needs_auth')
      expect(beforeSecret?.enabled).toBe(false)
      expect(beforeSecret?.headers?.Authorization).toBe('Bearer ${secret:api_token}')

      // Configure encrypted secret -> authStatus flips to ready, headers stay placeholder in metadata, host resolves plaintext only internally
      bundles.setConnectorSecret('default', 'linear-bundle', 'linear-mcp', 'api_token', 'lin_secret_xyz')
      await bundles.syncTenant('default')
      const afterSecret = getServer('plugin-linear-bundle-linear-mcp')
      expect(afterSecret?.authStatus).toBe('ready')
      expect(afterSecret?.enabled).toBe(true)
      expect(afterSecret?.headers?.Authorization).toBe('Bearer ${secret:api_token}')
      const resolved = bundles.resolveConnectorHeaders('default', 'linear-bundle', 'linear-mcp', afterSecret?.headers)
      expect(resolved.missingKeys).toEqual([])
      expect(resolved.headers.Authorization).toBe('Bearer lin_secret_xyz')

      // Disabling plugin automatically removes both projected skill and managed connector
      await service.setEnabled('default', 'linear-bundle', false)
      await bundles.syncTenant('default')
      expect(skillsRegistry.getSkills().some(s => s.managedByPluginId === 'linear-bundle')).toBe(false)
      expect(listServers().some(s => s.managedByPluginId === 'linear-bundle')).toBe(false)
    })
  })

  describe('WP-34: Worker pool runtime diagnostics & reset endpoint', () => {
    it('tracks warm worker hits/cold starts via stats() and resets workers over HTTP diagnostics API', async () => {
      await service.create('default', {
        manifest: makeCalcManifest('1.0.0'),
        files: {
          'main.ts': tsCalcSource,
          'ui/home.json': JSON.stringify({ version: 2, root: { type: 'text', text: 'diag' } }),
        },
      })
      await service.publish('default', 'p3-ai-calc', 1)
      const snap = await service.snapshot('default', 'p3-ai-calc', 1)
      await runPlugin(snap, 'double', { n: 2 }, { tenantId: 'default' })
      await runPlugin(snap, 'double', { n: 3 }, { tenantId: 'default' })

      const stats = pluginWorkerPool.stats()
      expect(stats.activeWorkers).toBeGreaterThanOrEqual(1)
      expect(stats.coldStartCount).toBeGreaterThanOrEqual(1)
      expect(stats.hitCount).toBeGreaterThanOrEqual(1)

      const app = Fastify()
      await app.register(pluginRoutes)
      try {
        const diagRes = (await app.inject({ method: 'GET', url: '/plugins/runtime/diagnostics' })).json()
        expect(diagRes.data.workerPool.activeWorkers).toBeGreaterThanOrEqual(1)
        const resetRes = (await app.inject({ method: 'POST', url: '/plugins/p3-ai-calc/diagnostics/reset' })).json()
        expect(resetRes.data.reset).toBe(true)
        expect(pluginWorkerPool.stats().workers.some(w => w.pluginId === 'p3-ai-calc')).toBe(false)
      } finally {
        await app.close()
      }
    })
  })
})
