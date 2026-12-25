import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import fsSync from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { PluginService } from '../service.js'
import { PluginImporter } from '../importer.js'
import { runPlugin } from '../runtime.js'
import { pluginWorkerPool } from '../worker-pool.js'
import { assertSafePluginHttpUrl } from '../http-tool-runner.js'
import { validateNativePluginDocument } from '../native-ui.js'
import { checkEngineCompatibility, isNewerVersion } from '../semver.js'
import { exportPluginArchive } from '../project.js'
import { getPluginTemplate } from '../templates.js'
import { PluginMarketService } from '../market.js'
import type { PluginManifest } from '../types.js'

const fixturesRoot = path.resolve('.e2e-tmp/plugin-p2-verification')

const tsMultiToolSource = `
interface CalcArgs {
  a: number
  b: number
}

$AE.defineTools({
  add: ({ a, b }: CalcArgs) => ({ sum: a + b, pid: process.pid }),
  mul: ({ a, b }: CalcArgs) => ({ product: a * b, pid: process.pid }),
  crash_once: () => {
    process.exit(2)
  },
})
`

function makeTsManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    apiVersion: 1,
    id: 'p2-ts-calc',
    name: 'P2 TS Calc',
    version: '1.0.0',
    description: 'TypeScript single-file multi-tool plugin',
    runtime: 'node',
    executionMode: 'persistent',
    engines: { aether: '>=1.2.0' },
    tools: [
      {
        name: 'add',
        description: 'Add two numbers',
        entry: 'main.ts',
        inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false },
      },
      {
        name: 'mul',
        description: 'Multiply two numbers',
        entry: 'main.ts',
        inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false },
      },
      {
        name: 'crash_once',
        description: 'Exit abruptly to test warm worker recovery',
        entry: 'main.ts',
        inputSchema: { type: 'object', additionalProperties: false },
      },
    ],
    ...overrides,
  }
}

describe('P2 Plugin Upgrade Verification (WP-21 ~ WP-24)', () => {
  let tempDir: string
  let service: PluginService
  let importer: PluginImporter
  let market: PluginMarketService

  beforeEach(async () => {
    await pluginWorkerPool.stopAll()
    await fs.mkdir(fixturesRoot, { recursive: true })
    tempDir = await fs.mkdtemp(path.join(fixturesRoot, 'case-'))
    vi.stubEnv('DATA_DIR', path.join(tempDir, 'agent.db'))
    vi.stubEnv('DEFAULT_SECURITY_MODE', 'standard')
    vi.stubEnv('AUTH_ENABLED', 'false')
    service = new PluginService(path.join(tempDir, 'plugins'))
    importer = new PluginImporter(service)
    market = new PluginMarketService(service, importer)
  })

  afterEach(async () => {
    await pluginWorkerPool.stopAll()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    if (path.dirname(tempDir) !== fixturesRoot || (await fs.lstat(tempDir)).isSymbolicLink()) {
      throw new Error('Unsafe P2 fixture cleanup')
    }
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  describe('WP-23 & WP-21: Node 24 .ts execution, $AE.defineTools, warm worker pool, tools:[], and ZIP export', () => {
    it('executes .ts single-file multi-tool plugin in persistent worker pool (reusing PID), recovers after crash, and supports ephemeral fallback', async () => {
      await service.create('tenant', {
        manifest: makeTsManifest(),
        files: { 'main.ts': tsMultiToolSource },
      })
      await service.publish('tenant', 'p2-ts-calc', 1)
      const snapshot = await service.snapshot('tenant', 'p2-ts-calc', 1)

      const first = await runPlugin(snapshot, 'add', { a: 2, b: 3 }, { tenantId: 'tenant' })
      const second = await runPlugin(snapshot, 'mul', { a: 4, b: 5 }, { tenantId: 'tenant' })
      const third = await runPlugin(snapshot, 'add', { a: 10, b: 15 }, { tenantId: 'tenant' })

      expect((first.result as { sum: number }).sum).toBe(5)
      expect((second.result as { product: number }).product).toBe(20)
      expect((third.result as { sum: number }).sum).toBe(25)
      // Persistent worker pool must reuse the exact same Node worker PID across consecutive calls
      const pid1 = (first.result as { pid: number }).pid
      const pid2 = (second.result as { pid: number }).pid
      const pid3 = (third.result as { pid: number }).pid
      expect(pid1).toBe(pid2)
      expect(pid2).toBe(pid3)
      expect(pluginWorkerPool.size()).toBeGreaterThanOrEqual(1)

      // Crash worker and ensure next call transparently recovers on a fresh PID
      await expect(runPlugin(snapshot, 'crash_once', {}, { tenantId: 'tenant' })).rejects.toThrow()
      const afterCrash = await runPlugin(snapshot, 'add', { a: 7, b: 8 }, { tenantId: 'tenant' })
      expect((afterCrash.result as { sum: number }).sum).toBe(15)
      expect((afterCrash.result as { pid: number }).pid).not.toBe(pid1)

      // Disable worker pool via env kill-switch -> ephemeral mode spawns fresh PID each call
      vi.stubEnv('AETHER_PLUGIN_WORKER_POOL', '0')
      const eph1 = await runPlugin(snapshot, 'add', { a: 1, b: 1 }, { tenantId: 'tenant' })
      const eph2 = await runPlugin(snapshot, 'add', { a: 1, b: 2 }, { tenantId: 'tenant' })
      expect((eph1.result as { sum: number }).sum).toBe(2)
      expect((eph2.result as { sum: number }).sum).toBe(3)
      expect((eph1.result as { pid: number }).pid).not.toBe((eph2.result as { pid: number }).pid)
    })

    it('allows pure UI plugins with tools: [] and round-trips exportPluginArchive through PluginImporter', async () => {
      const uiOnlyManifest: PluginManifest = {
        apiVersion: 1,
        id: 'pure-ui-panel',
        name: 'Pure UI Panel',
        version: '1.0.0',
        description: 'Pure UI panel with zero backend tools',
        runtime: 'node',
        tools: [],
        contributes: {
          pages: [{ id: 'home', title: 'Home', kind: 'native', entry: 'ui/home.json', tools: [] }],
        },
      }
      const created = await service.create('tenant', {
        manifest: uiOnlyManifest,
        files: {
          'ui/home.json': JSON.stringify({ version: 1, root: { type: 'text', text: 'Hello Pure UI' } }),
        },
      })
      expect(created.manifest.tools).toEqual([])
      await service.publish('tenant', 'pure-ui-panel', 1)

      // Empty tools + zero pages must still be rejected
      await expect(service.create('tenant', {
        manifest: { ...uiOnlyManifest, id: 'empty-shell', contributes: undefined },
        files: { 'README.md': 'empty' },
      })).rejects.toMatchObject({ code: 'PLUGIN_MANIFEST' })

      // Export ZIP and re-import cleanly into another tenant
      const snapshot = await service.snapshot('tenant', 'pure-ui-panel', 1)
      const exported = exportPluginArchive(snapshot)
      expect(exported.fileName).toBe('pure-ui-panel-r1.zip')
      const preview = await importer.previewImport('tenant-b', { type: 'zip', base64: exported.base64 })
      expect(preview.manifest?.id).toBe('pure-ui-panel')
      const imported = await importer.installImport('tenant-b', preview.jobId, undefined, { mode: 'enable' })
      expect(imported.enabled).toBe(true)
      expect(imported.manifest.tools).toEqual([])
    })
  })

  describe('WP-21: Declarative HTTP tool (SSRF protection) and revision GC', () => {
    it('executes declarative HTTP tool against allowlisted host and blocks SSRF private/loopback targets', async () => {
      // Strict SSRF check blocks private IPs & localhost when local override is off
      await expect(assertSafePluginHttpUrl('https://169.254.169.254/latest/meta-data', ['169.254.169.254'])).rejects.toMatchObject({ code: 'PLUGIN_HTTP_SSRF' })
      await expect(assertSafePluginHttpUrl('https://127.0.0.1/admin', ['127.0.0.1'])).rejects.toMatchObject({ code: 'PLUGIN_HTTP_SSRF' })
      await expect(assertSafePluginHttpUrl('https://evil.example/data', ['api.example.com'])).rejects.toMatchObject({ code: 'PLUGIN_HTTP_HOST_DENIED' })

      // Start loopback HTTP test server to verify live declarative HTTP tool execution
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ url: req.url, method: req.method, ok: true }))
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address() as { port: number }
      try {
        vi.stubEnv('AETHER_PLUGIN_HTTP_ALLOW_LOCAL', '1')
        const httpManifest: PluginManifest = {
          apiVersion: 1,
          id: 'http-echo',
          name: 'HTTP Echo',
          version: '1.0.0',
          description: 'Declarative HTTP tool',
          runtime: 'node',
          network: { allowHosts: ['127.0.0.1'] },
          tools: [
            {
              name: 'fetch_item',
              description: 'Fetch item via HTTP without spawning node',
              kind: 'http',
              inputSchema: { type: 'object', properties: { itemId: { type: 'string' } }, required: ['itemId'], additionalProperties: false },
              http: {
                method: 'GET',
                urlTemplate: `http://127.0.0.1:${address.port}/items/{{itemId}}`,
              },
            },
          ],
        }
        await service.create('tenant', { manifest: httpManifest, files: { 'README.md': '# HTTP' } })
        await service.publish('tenant', 'http-echo', 1)
        const snap = await service.snapshot('tenant', 'http-echo', 1)
        const res = await runPlugin(snap, 'fetch_item', { itemId: 'abc/123' }, { tenantId: 'tenant' })
        expect(res.result).toMatchObject({
          status: 200,
          ok: true,
          data: { url: '/items/abc%2F123', method: 'GET', ok: true },
        })
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
    })

    it('prunes superseded old revision directories while preserving latest draft and publishedRevision', async () => {
      await service.create('tenant', { manifest: makeTsManifest({ id: 'gc-demo', version: '1.0.0' }), files: { 'main.ts': tsMultiToolSource } })
      await service.publish('tenant', 'gc-demo', 1) // publishedRevision = 1
      for (let rev = 2; rev <= 6; rev++) {
        await service.update('tenant', 'gc-demo', {
          manifest: makeTsManifest({ id: 'gc-demo', version: `1.0.${rev}` }),
          files: { 'main.ts': tsMultiToolSource + `\n// rev ${rev}\n` },
          expectedRevision: rev - 1,
        })
      }
      const removed = await service.prunePluginRevisions('tenant', 'gc-demo', 2, 0)
      expect(removed).toContain(2)
      expect(removed).toContain(3)
      expect(removed).toContain(4)
      expect(removed).not.toContain(1) // publishedRevision preserved
      expect(removed).not.toContain(6) // latest revision preserved
      expect(removed).not.toContain(5) // within keepCount=2
    })
  })

  describe('WP-22: Native 2.0 validator & native-dashboard template', () => {
    it('validates Native v2 documents with new components/onMount/resultTarget and rejects prototype pollution paths', () => {
      const tpl = getPluginTemplate('native-dashboard')
      expect(tpl.manifest.executionMode).toBe('persistent')
      expect(tpl.files['ui/board.json']).toBeTruthy()
      expect(() => validateNativePluginDocument(tpl.files['ui/board.json'], new Set(['list_items', 'inspect_item']), new Set())).not.toThrow()

      // Prototype pollution in textFrom or resultTarget must fail
      const badDoc = JSON.stringify({
        version: 2,
        root: { type: 'text', textFrom: '__proto__.polluted' },
      })
      expect(() => validateNativePluginDocument(badDoc, new Set(), new Set())).toThrow()
    })
  })

  describe('WP-24: Static index.json multi-source market, engines.aether compatibility, and SHA-256 verification', () => {
    it('checks semver compatibility, aggregates static index.json sources, detects updates, and verifies package SHA-256', async () => {
      expect(checkEngineCompatibility('>=1.2.0', '1.2.5').compatible).toBe(true)
      expect(checkEngineCompatibility('>=2.0.0', '1.2.5').compatible).toBe(false)
      expect(isNewerVersion('1.3.0', '1.2.5')).toBe(true)
      expect(isNewerVersion('1.2.0', '1.2.5')).toBe(false)

      // Prepare a real exportable ZIP package v1.0.0 and v1.1.0 on local static index
      await service.create('builder', { manifest: makeTsManifest({ id: 'market-tool', version: '1.0.0' }), files: { 'main.ts': tsMultiToolSource } })
      const v1Zip = Buffer.from(exportPluginArchive(await service.snapshot('builder', 'market-tool', 1, { allowDraft: true })).base64, 'base64')
      const v1Sha = createHash('sha256').update(v1Zip).digest('hex')

      const marketDir = path.join(tempDir, 'static-market')
      await fs.mkdir(marketDir, { recursive: true })
      await fs.writeFile(path.join(marketDir, 'market-tool-1.0.0.zip'), v1Zip)
      const indexFile = path.join(marketDir, 'index.json')
      await fs.writeFile(indexFile, JSON.stringify({
        schemaVersion: 1,
        name: 'Team Internal Market',
        plugins: [
          {
            id: 'market-tool',
            name: 'Market Tool',
            version: '1.0.0',
            description: 'Team helper plugin',
            engines: { aether: '>=1.2.0' },
            download: { type: 'zip', url: './market-tool-1.0.0.zip', sha256: v1Sha },
          },
          {
            id: 'future-tool',
            name: 'Future Only',
            version: '2.0.0',
            description: 'Requires newer Aether',
            engines: { aether: '>=9.0.0' },
            download: { type: 'zip', url: './market-tool-1.0.0.zip', sha256: v1Sha },
          },
        ],
      }))

      market.saveSources('tenant', [{ id: 'team', name: 'Team Internal Market', url: indexFile, enabled: true }])
      const cat1 = await market.fetchCatalogue('tenant', { hostVersion: '1.2.5' })
      expect(cat1.items.find(i => i.id === 'market-tool')?.status).toBe('not_installed')
      expect(cat1.items.find(i => i.id === 'future-tool')?.status).toBe('incompatible')

      // Incompatible plugin must be blocked from preview
      await expect(market.previewFromMarket('tenant', { sourceId: 'team', pluginId: 'future-tool', hostVersion: '1.2.5' }))
        .rejects.toMatchObject({ code: 'PLUGIN_ENGINE_INCOMPATIBLE', statusCode: 409 })

      // Preview & install v1.0.0 from market
      const job1 = await market.previewFromMarket('tenant', { sourceId: 'team', pluginId: 'market-tool', hostVersion: '1.2.5' })
      const installed = await importer.installImport('tenant', job1.jobId, undefined, { mode: 'enable' })
      expect(installed.enabled).toBe(true)
      expect(installed.originFingerprint).toBe('market:team:market-tool')

      // Bump version in index.json to 1.1.0 -> catalogue reports update_available
      await service.update('builder', 'market-tool', {
        manifest: makeTsManifest({ id: 'market-tool', version: '1.1.0' }),
        files: { 'main.ts': tsMultiToolSource + '\n// v1.1.0\n' },
        expectedRevision: 1,
      })
      const v2Zip = Buffer.from(exportPluginArchive(await service.snapshot('builder', 'market-tool', 2, { allowDraft: true })).base64, 'base64')
      const v2Sha = createHash('sha256').update(v2Zip).digest('hex')
      await fs.writeFile(path.join(marketDir, 'market-tool-1.1.0.zip'), v2Zip)
      fsSync.writeFileSync(indexFile, JSON.stringify({
        schemaVersion: 1,
        name: 'Team Internal Market',
        plugins: [
          {
            id: 'market-tool',
            name: 'Market Tool',
            version: '1.1.0',
            description: 'Team helper plugin updated',
            engines: { aether: '>=1.2.0' },
            download: { type: 'zip', url: './market-tool-1.1.0.zip', sha256: v2Sha },
          },
        ],
      }))

      const cat2 = await market.fetchCatalogue('tenant', { hostVersion: '1.2.5', forceRefresh: true })
      expect(cat2.items[0].status).toBe('update_available')
      expect(cat2.items[0].installedVersion).toBe('1.0.0')

      // Preview v1.1.0 -> sameOrigin upgrade detected automatically
      const job2 = await market.previewFromMarket('tenant', { sourceId: 'team', pluginId: 'market-tool', hostVersion: '1.2.5' })
      expect(job2.upgradeInfo?.sameOrigin).toBe(true)

      // Tampering ZIP content must fail SHA-256 checksum verification
      await fs.writeFile(path.join(marketDir, 'market-tool-1.1.0.zip'), Buffer.from('corrupted'))
      await expect(market.previewFromMarket('tenant', { sourceId: 'team', pluginId: 'market-tool', hostVersion: '1.2.5' }))
        .rejects.toMatchObject({ code: 'PLUGIN_MARKET_CHECKSUM', statusCode: 409 })
    })
  })
})
