// Real execute_cmd children must retain Windows directory discovery without
// inheriting service secrets or allowing Python Manager to install implicitly.
import fs from 'node:fs'
import path from 'node:path'
import { createClient, type Client } from '@libsql/client'
import { pino } from 'pino'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../core/agent-context/index.js'
import { commandJobs } from '../../../core/command-jobs/index.js'
import * as database from '../../../storage/sqlite/db.js'
import { up } from '../../../storage/sqlite/migrations/011_add_security_and_perf.js'
import { clearSecurityMode, policyEngine, setSecurityMode } from '../../../security/policy-engine.js'
import { auditLogStore } from '../../../security/audit-log.js'
import { cmdTool, commandJobScope } from '../cmd-tool.js'
import { clearCommandEnvironmentCache, createCommandEnvironment } from '../command-environment.js'

const directories = ['LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'WINDIR']
let db: Client
let fixture: string
let ctx: AgentContext
const fixtureRoot = path.resolve('.e2e-tmp/command-receipts/environment')
const logOf = (result: { output: string }): string => JSON.parse(result.output).entries.map((entry: { text: string }) => entry.text).join('')

beforeEach(async () => {
  fs.mkdirSync(fixtureRoot, { recursive: true })
  fixture = fs.mkdtempSync(path.join(fixtureRoot, 'aether-command-env-'))
  db = createClient({ url: 'file::memory:' })
  vi.spyOn(database, 'getDb').mockReturnValue(db)
  vi.spyOn(auditLogStore, 'append').mockResolvedValue(undefined)
  await up(db)
  await policyEngine.resetDefaults()
  ctx = { tenantId: 'command-env', sessionId: path.basename(fixture), rootRunId: 'environment-root', turnId: 'turn',
    currentToolCallId: 'environment-probe', approvedToolCallId: 'environment-probe',
    workspaceDir: fixture, scratchDir: fixture, cwd: fixture, projectRoot: fixture, workspacePaths: [fixture],
    toolProfile: 'code', logger: pino({ level: 'silent' }) } as AgentContext
})

describe('command environment projection', () => {
  it('normalizes Windows allowlisted names without inheriting unrelated values', () => {
    const source = { Path: 'C:\\bin', LocalAppData: 'C:\\user\\local', AppData: 'C:\\user\\roaming',
      SystemRoot: 'C:\\Windows', home: 'original-home', AETHER_PRIVATE: 'private-sentinel',
      Python_Manager_Automatic_Install: 'true' }
    expect(createCommandEnvironment('standard', 'C:\\project', source, 'win32')).toEqual({
      HOME: 'C:\\project', PATH: 'C:\\bin', SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\user\\local',
      APPDATA: 'C:\\user\\roaming', PYTHON_MANAGER_AUTOMATIC_INSTALL: 'false',
    })
    expect(source.Python_Manager_Automatic_Install).toBe('true')
  })

  it('removes case aliases of the installation flag in full access', () => {
    const source = { PYTHON_MANAGER_AUTOMATIC_INSTALL: 'true', python_manager_automatic_install: 'true', HOME: 'original-home' }
    expect(createCommandEnvironment('full-access', 'C:\\project', source, 'win32')).toEqual({
      HOME: 'original-home', PYTHON_MANAGER_AUTOMATIC_INSTALL: 'false',
    })
    expect(Object.keys(source)).toHaveLength(3)
  })

  it('strips internal engine runtime env vars even in full access', () => {
    const source = {
      HOME: 'original-home',
      AETHER_ASSOCIATED_DB: 'C:\\live\\associations.db',
      aether_global_dir: 'C:\\live\\.aether',
      DATA_DIR: 'C:\\live\\agent.db',
      AETHER_DESKTOP_OWNED: '1',
      AETHER_INSTANCE_TOKEN: 'secret-token',
      ENCRYPTION_KEY: 'secret-key',
      USER_CUSTOM_VAR: 'keep-me',
    }
    expect(createCommandEnvironment('full-access', 'C:\\project', source, 'win32')).toEqual({
      HOME: 'original-home',
      USER_CUSTOM_VAR: 'keep-me',
      PYTHON_MANAGER_AUTOMATIC_INSTALL: 'false',
    })
    expect(source.AETHER_ASSOCIATED_DB).toBe('C:\\live\\associations.db')
  })

  it('leaves the non-Windows restricted projection and full-access inheritance unchanged', () => {
    const source = { PATH: '/usr/bin', HOME: '/user', LOCALAPPDATA: 'irrelevant', PRIVATE_VALUE: 'private-sentinel' }
    expect(createCommandEnvironment('standard', '/project', source, 'linux')).toEqual({ HOME: '/project', PATH: '/usr/bin' })
    expect(createCommandEnvironment('full-access', '/project', source, 'linux')).toEqual(source)
  })

  it('keeps explicit Python manager installs under the existing command policy', async () => {
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'full-access')
    const start = vi.spyOn(commandJobs, 'start')
    expect(await cmdTool.preflight!({ command: 'py', args: ['install', '3.13'] }, ctx)).toBeUndefined()
    expect(start).not.toHaveBeenCalled()
  })
})

describe('command environment snapshots', () => {
  it('reuses the Windows projection until expiry or manual clearing and returns a fresh copy', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0)
    const source = { Path: 'C:\\bin' }
    const create = () => createCommandEnvironment('standard', 'C:\\project', source, 'win32')
    const first = create()
    first.PATH = 'caller override'
    first.EXTRA = 'caller addition'

    const normalize = vi.spyOn(String.prototype, 'toUpperCase')
    try {
      clock.mockReturnValue(59_999)
      const reused = create()
      const hitCalls = normalize.mock.calls.length

      clock.mockReturnValue(60_000)
      const renewed = create()
      const expiryCalls = normalize.mock.calls.length

      clearCommandEnvironmentCache()
      const cleared = create()
      const clearCalls = normalize.mock.calls.length
      normalize.mockRestore()

      expect(hitCalls).toBe(0)
      expect(expiryCalls).toBeGreaterThan(hitCalls)
      expect(clearCalls).toBeGreaterThan(expiryCalls)
      expect(reused).not.toBe(first)
      expect(reused).toEqual({ HOME: 'C:\\project', PATH: 'C:\\bin', PYTHON_MANAGER_AUTOMATIC_INSTALL: 'false' })
      expect(renewed).toEqual(reused)
      expect(cleared).toEqual(reused)
    } finally {
      normalize.mockRestore()
    }
  })

  it('refreshes changed values and Windows aliases without waiting for the TTL', () => {
    const source: NodeJS.ProcessEnv = { Path: 'C:\\old' }
    const create = () => createCommandEnvironment('safe', 'C:\\project', source, 'win32')
    expect(create().PATH).toBe('C:\\old')
    source.Path = 'C:\\new'
    expect(create().PATH).toBe('C:\\new')
    source.PATH = 'C:\\preferred'
    expect(create().PATH).toBe('C:\\preferred')
    delete source.PATH
    delete source.Path
    expect(create()).not.toHaveProperty('PATH')
  })

  it('keeps sources and options separate and drops deleted full-access values immediately', () => {
    const source: NodeJS.ProcessEnv = { Path: 'C:\\bin', CUSTOM: 'inherited' }
    expect(createCommandEnvironment('standard', '/one', source, 'win32')).toMatchObject({ HOME: '/one', PATH: 'C:\\bin' })
    expect(createCommandEnvironment('standard', '/two', source, 'win32').HOME).toBe('/two')
    expect(createCommandEnvironment('standard', '/one', source, 'linux')).toEqual({ HOME: '/one' })
    expect(createCommandEnvironment('standard', '/one', { Path: 'C:\\other' }, 'win32').PATH).toBe('C:\\other')
    expect(createCommandEnvironment('full-access', '/one', source, 'win32').CUSTOM).toBe('inherited')
    source.CUSTOM = 'updated'
    expect(createCommandEnvironment('full-access', '/one', source, 'win32').CUSTOM).toBe('updated')
    delete source.CUSTOM
    expect(createCommandEnvironment('full-access', '/one', source, 'win32')).not.toHaveProperty('CUSTOM')
    expect(createCommandEnvironment('standard', '/one', source, 'win32')).not.toHaveProperty('CUSTOM')
  })
})

afterEach(async () => {
  clearCommandEnvironmentCache()
  await commandJobs.cancelScope(commandJobScope(ctx), 'test_cleanup')
  clearSecurityMode(ctx.tenantId, ctx.sessionId)
  db.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (path.dirname(fixture) !== fixtureRoot || !path.basename(fixture).startsWith('aether-command-env-')) throw new Error('Unsafe cleanup path')
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
})

describe.skipIf(process.platform !== 'win32')('Windows command child environment', () => {
  it.each(['safe', 'standard'] as const)('isolates user profile/cache directories inside OS sandbox and disables implicit installation in %s', async mode => {
    setSecurityMode(ctx.tenantId, ctx.sessionId, mode)
    vi.stubEnv('AETHER_COMMAND_PRIVATE_FIXTURE', 'private-sentinel')
    vi.stubEnv('PYTHON_MANAGER_AUTOMATIC_INSTALL', 'true')
    const source = `const names=${JSON.stringify(directories)};process.stdout.write(JSON.stringify({directories:Object.fromEntries(names.filter(n=>process.env[n]!==undefined).map(n=>[n,process.env[n]])),home:process.env.HOME,automaticInstall:process.env.PYTHON_MANAGER_AUTOMATIC_INSTALL,privatePresent:'AETHER_COMMAND_PRIVATE_FIXTURE' in process.env}));`
    const result = await cmdTool.execute({ command: process.execPath, args: ['-e', source], timeoutMs: 10_000 }, ctx)
    expect(result.success).toBe(true)
    const parsed = JSON.parse(logOf(result))
    const cachePrefix = path.join(fs.realpathSync(fixture), '.ae', 'sandbox-cache', 'command')
    expect(parsed.automaticInstall).toBe('false')
    expect(parsed.privatePresent).toBe(false)
    expect(parsed.directories.WINDIR).toBe(process.env.WINDIR)
    expect(parsed.home.toLowerCase()).toContain(cachePrefix.toLowerCase())
    expect(parsed.directories.USERPROFILE.toLowerCase()).toContain(cachePrefix.toLowerCase())
    expect(parsed.directories.APPDATA.toLowerCase()).toContain(cachePrefix.toLowerCase())
    expect(parsed.directories.LOCALAPPDATA.toLowerCase()).toContain(cachePrefix.toLowerCase())
    expect(process.env.PYTHON_MANAGER_AUTOMATIC_INSTALL).toBe('true')
  })

  it('retains installed-runtime directories when AETHER_COMMAND_SANDBOX_DEFAULT=legacy', async () => {
    vi.stubEnv('AETHER_COMMAND_SANDBOX_DEFAULT', 'legacy')
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')
    vi.stubEnv('AETHER_COMMAND_PRIVATE_FIXTURE', 'private-sentinel')
    vi.stubEnv('PYTHON_MANAGER_AUTOMATIC_INSTALL', 'true')
    const expected = Object.fromEntries(directories.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]]))
    expect(expected).toHaveProperty('LOCALAPPDATA')
    const source = `const names=${JSON.stringify(directories)};process.stdout.write(JSON.stringify({directories:Object.fromEntries(names.filter(n=>process.env[n]!==undefined).map(n=>[n,process.env[n]])),home:process.env.HOME,automaticInstall:process.env.PYTHON_MANAGER_AUTOMATIC_INSTALL,privatePresent:'AETHER_COMMAND_PRIVATE_FIXTURE' in process.env}));`
    const result = await cmdTool.execute({ command: process.execPath, args: ['-e', source], timeoutMs: 10_000 }, ctx)
    expect(result.success).toBe(true)
    expect(JSON.parse(logOf(result))).toEqual({ directories: expected, home: fs.realpathSync(fixture), automaticInstall: 'false', privatePresent: false })
    expect(process.env.PYTHON_MANAGER_AUTOMATIC_INSTALL).toBe('true')
  })

  it('also disables implicit installation in full access without changing its inheritance contract', async () => {
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'full-access')
    vi.stubEnv('AETHER_COMMAND_PRIVATE_FIXTURE', 'private-sentinel')
    vi.stubEnv('PYTHON_MANAGER_AUTOMATIC_INSTALL', 'true')
    const result = await cmdTool.execute({ command: process.execPath, args: ['-e', "process.stdout.write(JSON.stringify({automaticInstall:process.env.PYTHON_MANAGER_AUTOMATIC_INSTALL,privatePresent:'AETHER_COMMAND_PRIVATE_FIXTURE' in process.env}));"], timeoutMs: 10_000 }, ctx)
    expect(result.success).toBe(true)
    expect(JSON.parse(logOf(result))).toEqual({ automaticInstall: 'false', privatePresent: true })
    expect(process.env.PYTHON_MANAGER_AUTOMATIC_INSTALL).toBe('true')
  })
})
