import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

let app: FastifyInstance
let baseUrl: string
let fixture: string
let closeDb: () => Promise<unknown>

const fixtureParent = path.resolve(
  fileURLToPath(new URL('../../.e2e-tmp/agent-engine-sdk/', import.meta.url)),
)
const instanceToken = 'sdk-integration-fixture-token-not-secret'

beforeAll(async () => {
  fs.mkdirSync(fixtureParent, { recursive: true })
  fixture = fs.mkdtempSync(path.join(fixtureParent, 'sdk-live-'))

  for (const [key, value] of Object.entries({
    DATA_DIR: path.join(fixture, 'agent.db'),
    WORKSPACE_ROOT: path.join(fixture, 'workspace'),
    AETHER_GLOBAL_DIR: path.join(fixture, 'global'),
    SKILLS_ROOT: path.join(fixture, 'skills'),
    PROGRAMDATA: path.join(fixture, 'managed'),
    MEMORY_DB_PATH: path.join(fixture, 'memory.db'),
    MCP_CONFIG_PATH: path.join(fixture, 'mcp.json'),
    CODEGRAPH_DATA_DIR: path.join(fixture, 'codegraph'),
    QA_LOG_DIR: path.join(fixture, 'qa'),
    PUBLIC_DIR: path.join(fixture, 'absent-public'),
    LOG_LEVEL: 'silent',
    QA_LOG_ENABLED: 'false',
    OSM_MODE: 'balanced',
    AUTH_ENABLED: 'false',
    AETHER_INSTANCE_TOKEN: instanceToken,
    ENABLE_LONG_TERM_MEMORY: 'false',
    ENCRYPTION_KEY: '2'.repeat(64),
  })) {
    vi.stubEnv(key, value)
  }

  fs.mkdirSync(path.join(fixture, 'workspace'), { recursive: true })
  fs.mkdirSync(path.join(fixture, 'skills'), { recursive: true })

  const { SQLiteTaskQueue } = await import('../storage/task-queue/sqlite-queue.js')
  vi.spyOn(SQLiteTaskQueue.prototype, 'start').mockImplementation(() => {})
  const { cronScheduler } = await import('../scheduler/cron-scheduler.js')
  vi.spyOn(cronScheduler, 'start').mockImplementation(() => {})

  const database = await import('../storage/sqlite/db.js')
  closeDb = database.closeDb
  await database.initDb()

  const { buildServer } = await import('../api/http/server.js')
  app = await buildServer()
  await app.ready()
  baseUrl = await app.listen({ host: '127.0.0.1', port: 0 })
}, 30_000)

afterAll(async () => {
  await app?.close()
  await closeDb?.()
  await (await import('../storage/memory/db.js')).closeMemoryDb()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (fixture && path.dirname(fixture) === fixtureParent) {
    try {
      fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 })
    } catch {
      // Windows SQLite file handles may release asynchronously
    }
  }
})

describe('agent-engine-sdk 0.2.0 live Fastify integration', () => {
  it('enforces instance token, supports sdk.client CRUD (including empty-body DELETE) and thin sdk/client.ts export', async () => {
    const sdkEsmPath = path.resolve(
      fileURLToPath(new URL('../../sdk-package/dist/esm/index.js', import.meta.url)),
    )
    const { AgentEngineSdk, EngineHttpError, EngineApiError } = await import(
      pathToFileURL(sdkEsmPath).href
    )

    // 1. 缺少 instanceToken 时，受保护路由应被真实中间件拒绝
    const unauthSdk = new AgentEngineSdk({
      mode: 'remote',
      remote: { baseUrl },
    })
    await unauthSdk.start()
    await expect(unauthSdk.client.knowledge.bases.list()).rejects.toSatisfy(
      (err: unknown) => err instanceof EngineHttpError || err instanceof EngineApiError,
    )
    await unauthSdk.stop()

    // 2. 携带 instanceToken 时全链路通过（含真实 Fastify v5 无 body DELETE）
    const sdk = new AgentEngineSdk({
      mode: 'remote',
      remote: { baseUrl },
      instanceToken,
    })
    await sdk.start()

    const health = await sdk.healthCheck()
    expect(health.ok).toBe(true)

    const created = await sdk.client.knowledge.bases.create({
      name: 'SDK Smoke KB',
      description: 'created via agent-engine-sdk 0.2.0',
    })
    expect(created.id).toBeTruthy()
    expect(created.name).toBe('SDK Smoke KB')

    const bases = await sdk.client.knowledge.bases.list()
    expect(bases.some((b: { id: string }) => b.id === created.id)).toBe(true)

    const deleted = await sdk.client.knowledge.bases.delete(created.id)
    expect(deleted.deleted).toBe(true)

    const toolkits = await sdk.client.tools.listToolkits()
    expect(Array.isArray(toolkits.toolkits)).toBe(true)

    const meta = await sdk.client.request('GET', '/meta')
    expect(meta).toBeTruthy()

    await sdk.stop()

    // 3. 历史路径 sdk/client.ts 薄转发正常可用（动态导入避免越过主包 rootDir: src）
    const legacyModulePath = '../../sdk/client.js'
    const { AgentClient: LegacyPathAgentClient } = await import(legacyModulePath)
    const legacyClient = new LegacyPathAgentClient({ baseUrl, instanceToken })
    const formats = await legacyClient.knowledge.formats()
    expect(Array.isArray(formats.extensions)).toBe(true)
    expect(formats.extensions.length).toBeGreaterThan(0)
  })
})
