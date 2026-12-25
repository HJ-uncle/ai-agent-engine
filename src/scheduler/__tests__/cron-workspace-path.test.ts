import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalSqliteProcessClient } from '../../storage/sqlite/local-process-client.js'
import * as database from '../../storage/sqlite/db.js'
import { CronStore } from '../../storage/cron/index.js'
import { ensureCronRunSchema } from '../../storage/cron/runs.js'
import { configureRequestAuthentication } from '../../api/http/middleware.js'
import { workspaceManager } from '../../workspace/manager.js'
import { CronService } from '../cron-service.js'
import { normalizeCronConfiguration } from '../cron-schedule.js'

let db: LocalSqliteProcessClient
let fixture: string
let projectA: string
let projectB: string
let service: CronService

beforeEach(async () => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-cron-ws-'))
  projectA = path.join(fixture, 'project-a')
  projectB = path.join(fixture, 'project-b')
  fs.mkdirSync(projectA, { recursive: true })
  fs.mkdirSync(projectB, { recursive: true })
  vi.stubEnv('DATA_DIR', path.join(fixture, 'agent.db'))
  vi.stubEnv('AETHER_WORKSPACE_BINDINGS_FILE', path.join(fixture, 'workspace-bindings.json'))
  vi.stubEnv('AETHER_DESKTOP_OWNED', '1')
  vi.stubEnv('AUTH_ENABLED', 'false')
  configureRequestAuthentication()
  db = new LocalSqliteProcessClient({ url: `file:${path.join(fixture, 'agent.db')}` })
  vi.spyOn(database, 'getDb').mockImplementation(() => db)
  await db.execute(`CREATE TABLE cron_jobs(id TEXT PRIMARY KEY,tenant_id TEXT,name TEXT,description TEXT,cron_expr TEXT,message TEXT,session_id TEXT,agent_id TEXT,thinking_mode TEXT,timeout_seconds INTEGER,enabled INTEGER,last_run_at INTEGER,next_run_at INTEGER,created_at INTEGER,updated_at INTEGER,configuration_json TEXT,revision INTEGER,schedule_revision INTEGER)`)
  await db.execute('CREATE TABLE sessions(session_id TEXT,tenant_id TEXT,agent_id TEXT,metadata TEXT,PRIMARY KEY(session_id,tenant_id))')
  await db.execute('CREATE TABLE agents(id TEXT PRIMARY KEY,tenant_id TEXT)')
  await ensureCronRunSchema(db)
  service = new CronService(new CronStore())
})

afterEach(async () => {
  db.close()
  await db.whenClosed()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  configureRequestAuthentication()
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
})

describe('Cron workspacePath direct target & authorization boundary', () => {
  it('accepts direct workspacePath from HTTP/UI and rejects ambiguous workspace fields', async () => {
    const job = await service.create('default', {
      name: 'Direct workspace job',
      message: 'Run project tests',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 30, anchorAt: 60000 },
        target: { kind: 'workspace', workspacePath: projectA },
        notificationPolicy: 'all_runs',
        toolProfile: 'general',
      },
    })
    expect(job.configuration.target).toEqual({ kind: 'workspace', workspacePath: fs.realpathSync(projectA) })

    expect(() => normalizeCronConfiguration({
      version: 2,
      schedule: { kind: 'interval', everyMinutes: 30, anchorAt: 60000 },
      target: { kind: 'workspace', workspacePath: projectA, sourceSessionId: 's1' },
      notificationPolicy: 'all_runs',
      toolProfile: 'general',
    })).toThrow(/either workspacePath or sourceSessionId/)
  })

  it('rejects unauthorized new directory from AI tool, allows already-authorized project directory', async () => {
    // Unauthorized projectB is rejected when source='tool'
    await expect(service.prepareCreate('default', {
      name: 'Tool unauthorized',
      message: 'Inspect',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 15, anchorAt: 60000 },
        target: { kind: 'workspace', workspacePath: projectB },
        notificationPolicy: 'all_runs',
        toolProfile: 'general',
      },
    }, { sessionId: 'sess-1', source: 'tool' })).rejects.toMatchObject({
      statusCode: 403,
      code: 'CRON_WORKSPACE_UNAUTHORIZED',
    })

    // Once user binds projectA in a session, AI tool is allowed to target projectA (and its subdirectory)
    workspaceManager.bind({ tenantId: 'default', sessionId: 'sess-1' }, projectA)
    const subDir = path.join(projectA, 'packages')
    fs.mkdirSync(subDir, { recursive: true })
    const prepared = await service.prepareCreate('default', {
      name: 'Tool authorized',
      message: 'Inspect packages',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 15, anchorAt: 60000 },
        target: { kind: 'workspace', workspacePath: subDir },
        notificationPolicy: 'all_runs',
        toolProfile: 'general',
      },
    }, { sessionId: 'sess-1', source: 'tool' })
    expect(prepared.configuration?.target).toEqual({ kind: 'workspace', workspacePath: fs.realpathSync(subDir) })
  })

  it('rejects missing directory and preserves legacy sourceSessionId compatibility', async () => {
    const missing = path.join(fixture, 'does-not-exist')
    await expect(service.create('default', {
      name: 'Missing dir',
      message: 'Inspect',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 15, anchorAt: 60000 },
        target: { kind: 'workspace', workspacePath: missing },
        notificationPolicy: 'all_runs',
        toolProfile: 'general',
      },
    })).rejects.toMatchObject({ statusCode: 400, code: 'CRON_WORKSPACE_UNAVAILABLE' })

    workspaceManager.bind({ tenantId: 'default', sessionId: 'legacy-source' }, projectA)
    const legacy = await service.create('default', {
      name: 'Legacy source session',
      message: 'Inspect',
      configuration: {
        version: 2,
        schedule: { kind: 'interval', everyMinutes: 15, anchorAt: 60000 },
        target: { kind: 'workspace', sourceSessionId: 'legacy-source' },
        notificationPolicy: 'all_runs',
        toolProfile: 'general',
      },
    })
    expect(legacy.configuration.target).toEqual({ kind: 'workspace', sourceSessionId: 'legacy-source' })
  })
})
