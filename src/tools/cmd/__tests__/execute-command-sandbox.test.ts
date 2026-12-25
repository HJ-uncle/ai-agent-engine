import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClient, type Client } from '@libsql/client'
import { pino } from 'pino'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../core/agent-context/index.js'
import { commandJobs } from '../../../core/command-jobs/index.js'
import { PACKAGED_SANDBOX_RUNNER_SHA256 } from '../../../core/command-jobs/windows-sandbox-runner.js'
import { applyCommandSandboxEnv, collectToolchainRoDirs, isForbiddenSandboxEnvKey } from '../../../core/sandbox/extension-policy.js'
import { buildSandboxProxyEnv } from '../../../core/sandbox/policy-proxy.js'
import { computeWindowsAppContainerProfileName } from '../../../core/sandbox/windows-adapter.js'
import * as database from '../../../storage/sqlite/db.js'
import { up } from '../../../storage/sqlite/migrations/011_add_security_and_perf.js'
import {
  approveCommand,
  clearSecurityMode,
  isCommandApproved,
  policyEngine,
  setSecurityMode,
} from '../../../security/policy-engine.js'
import { auditLogStore } from '../../../security/audit-log.js'
import { cmdTool, commandJobScope } from '../execute-command.js'

let db: Client
let fixture: string
let ctx: AgentContext
const fixtureRoot = path.resolve('.e2e-tmp/command-receipts/sandbox-wiring')

beforeEach(async () => {
  fs.mkdirSync(fixtureRoot, { recursive: true })
  fixture = fs.mkdtempSync(path.join(fixtureRoot, 'aether-cmd-sandbox-'))
  db = createClient({ url: 'file::memory:' })
  vi.spyOn(database, 'getDb').mockReturnValue(db)
  vi.spyOn(auditLogStore, 'append').mockResolvedValue(undefined)
  await up(db)
  await policyEngine.resetDefaults()
  ctx = {
    tenantId: 'sandbox-wiring',
    sessionId: path.basename(fixture),
    rootRunId: 'root-run',
    turnId: 'turn',
    currentToolCallId: 'tool-call-1',
    workspaceDir: fixture,
    scratchDir: fixture,
    cwd: fixture,
    projectRoot: fixture,
    workspacePaths: [fixture],
    toolProfile: 'code',
    logger: pino({ level: 'silent' }),
  } as AgentContext
})

afterEach(async () => {
  await commandJobs.cancelScope(commandJobScope(ctx), 'test_cleanup')
  clearSecurityMode(ctx.tenantId, ctx.sessionId)
  db.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (path.dirname(fixture) !== fixtureRoot || !path.basename(fixture).startsWith('aether-cmd-sandbox-')) {
    throw new Error('Unsafe cleanup path')
  }
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
})

describe('Phase 1A/1B execute_cmd OS sandbox wiring & escalation', () => {
  it('validates unsandboxed requires non-empty escalationReason <= 240 chars', async () => {
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')

    const missing = await cmdTool.execute({ command: 'echo', args: ['hi'], unsandboxed: true }, ctx)
    expect(missing).toMatchObject({ success: false, error: 'COMMAND_INVALID_ARGUMENTS' })

    const blank = await cmdTool.execute({ command: 'echo', args: ['hi'], unsandboxed: true, escalationReason: '   ' }, ctx)
    expect(blank).toMatchObject({ success: false, error: 'COMMAND_INVALID_ARGUMENTS' })

    const tooLong = await cmdTool.execute(
      { command: 'echo', args: ['hi'], unsandboxed: true, escalationReason: 'a'.repeat(241) },
      ctx,
    )
    expect(tooLong).toMatchObject({ success: false, error: 'COMMAND_INVALID_ARGUMENTS' })
  })

  it('requires explicit user confirmation (guardianEligible=false, policyCategory=sandbox_escalation) for unsandboxed and skips session approvedCommands', async () => {
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')
    approveCommand(ctx.tenantId, ctx.sessionId, process.execPath, ['-v'])
    expect(isCommandApproved(ctx.tenantId, ctx.sessionId, process.execPath, ['-v'])).toBe(true)

    const justification = '需要访问外部 HTTPS 注册表拉取依赖'
    const ask = await cmdTool.execute(
      { command: process.execPath, args: ['-v'], unsandboxed: true, escalationReason: justification },
      ctx,
    )
    expect(ask).toMatchObject({
      success: false,
      needsConfirmation: true,
      pendingAction: {
        type: 'confirm_command',
        policyCategory: 'sandbox_escalation',
        guardianEligible: false,
        sandboxEscalation: { justification },
      },
    })
    expect(ask.output).toContain('[脱离 OS 沙箱在宿主执行]')

    // One-shot approval runs directly on host (sandbox mode='none', enforced=false)
    const approvedCtx = { ...ctx, approvedToolCallId: ctx.currentToolCallId }
    const ran = await cmdTool.execute(
      { command: process.execPath, args: ['-v'], unsandboxed: true, escalationReason: justification },
      approvedCtx,
    )
    expect(ran.success).toBe(true)
    const receipt = JSON.parse(ran.output)
    expect(receipt.version).toBe(1)
    expect(receipt.sandbox?.enforced).toBe(false)
    expect(receipt.sandbox?.mechanism).toBe('none')
  })

  it.skipIf(process.platform !== 'win32')(
    'hard-blocks SANDBOX_INTEGRITY_MISMATCH in both safe and standard modes without falling back to confirmation',
    async () => {
      const tamperedPath = path.join(fixture, 'tampered-runner.exe')
      fs.writeFileSync(tamperedPath, 'not-a-valid-sandbox-runner', 'utf8')
      fs.writeFileSync(
        path.join(fixture, 'tampered-runner.sha256'),
        `${PACKAGED_SANDBOX_RUNNER_SHA256}  tampered-runner.exe\n`,
        'utf8',
      )
      vi.stubEnv('AETHER_SANDBOX_RUNNER_PATH', tamperedPath)

      for (const mode of ['safe', 'standard'] as const) {
        setSecurityMode(ctx.tenantId, ctx.sessionId, mode)
        const approvedCtx = { ...ctx, approvedToolCallId: ctx.currentToolCallId }
        const res = await cmdTool.execute({ command: 'echo', args: ['hello'] }, approvedCtx)
        expect(res.success).toBe(false)
        expect(res.error).toBe('SANDBOX_INTEGRITY_MISMATCH')
        expect(res.needsConfirmation).toBeUndefined()
        expect(res.metadata).toMatchObject({
          blocked: true,
          sandboxErrorCode: 'SANDBOX_INTEGRITY_MISMATCH',
        })
      }
    },
  )

  it.skipIf(process.platform !== 'win32')(
    'attaches lightweight sandbox metadata and [sandbox:blocked category=network] notice on sandboxed kernel denial',
    async () => {
      setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')
      const approvedCtx = { ...ctx, approvedToolCallId: ctx.currentToolCallId }
      const script = [
        `const net = require('node:net');`,
        `const s = net.connect({ host: '223.5.5.5', port: 53 });`,
        `s.on('error', e => { console.error('connect ' + e.code + ' 223.5.5.5:53'); process.exit(42); });`,
        `s.on('connect', () => { s.destroy(); process.exit(0); });`,
      ].join(' ')

      const res = await cmdTool.execute({ command: process.execPath, args: ['-e', script] }, approvedCtx)
      expect(res.success).toBe(false)
      const receipt = JSON.parse(res.output)
      expect(receipt.version).toBe(1)
      expect(receipt.sandbox).toMatchObject({
        enforced: true,
        fsMode: 'workspace-write',
        networkMode: 'none',
        mechanism: 'windows-appcontainer',
        blockedCategory: 'network',
      })
      expect(receipt.notice).toContain('[sandbox:blocked category=network')
      expect(receipt.notice).toContain('unsandboxed=true')
    },
    20_000,
  )
})

describe('Phase 1A/1B sandbox policy helpers', () => {
  it('buildSandboxProxyEnv includes NODE_USE_ENV_PROXY=1 and NO_PROXY', () => {
    const env = buildSandboxProxyEnv(18888, 'tok-abc')
    expect(env.NODE_USE_ENV_PROXY).toBe('1')
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1')
    expect(env.no_proxy).toBe('localhost,127.0.0.1,::1')
    expect(env.HTTP_PROXY).toContain('127.0.0.1:18888')
    expect(env.HTTPS_PROXY).toContain('127.0.0.1:18888')
  })

  it('applyCommandSandboxEnv injects workspace caches, GIT_OPTIONAL_LOCKS=0 for read-only, and filters forbidden env keys', () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      SAFE_USER_VAR: 'keep-me',
      NODE_OPTIONS: '--require=/evil.js',
      LD_PRELOAD: '/evil.so',
      DYLD_LIBRARY_PATH: '/evil',
      CUSTOM_API_KEY: 'sk-secret',
      AETHER_INTERNAL_FLAG: '1',
    }
    expect(isForbiddenSandboxEnvKey('NODE_OPTIONS')).toBe(true)
    expect(isForbiddenSandboxEnvKey('LD_PRELOAD')).toBe(true)
    expect(isForbiddenSandboxEnvKey('DYLD_LIBRARY_PATH')).toBe(true)
    expect(isForbiddenSandboxEnvKey('CUSTOM_API_KEY')).toBe(true)
    expect(isForbiddenSandboxEnvKey('AETHER_INTERNAL_FLAG')).toBe(true)

    const roEnv = applyCommandSandboxEnv(baseEnv, { workspaceRoot: fixture, readOnly: true })
    expect(roEnv.SAFE_USER_VAR).toBe('keep-me')
    expect(roEnv.NODE_OPTIONS).toBeUndefined()
    expect(roEnv.LD_PRELOAD).toBeUndefined()
    expect(roEnv.DYLD_LIBRARY_PATH).toBeUndefined()
    expect(roEnv.CUSTOM_API_KEY).toBeUndefined()
    expect(roEnv.AETHER_INTERNAL_FLAG).toBeUndefined()
    expect(roEnv.GIT_OPTIONAL_LOCKS).toBe('0')
    expect(roEnv.NPM_CONFIG_CACHE).toContain('.ae')
    expect(roEnv.PIP_CACHE_DIR).toContain('.ae')
    expect(roEnv.XDG_CACHE_HOME).toContain('.ae')
    expect(roEnv.COREPACK_HOME).toContain('.ae')
    expect(roEnv.UV_CACHE_DIR).toContain('.ae')
    expect(roEnv.TS_NODE_CACHE_DIRECTORY).toContain('.ae')

    const rwEnv = applyCommandSandboxEnv(baseEnv, { workspaceRoot: fixture, readOnly: false })
    expect(rwEnv.GIT_OPTIONAL_LOCKS).toBeUndefined()
    if (process.platform === 'win32') {
      expect(rwEnv.HOME).toContain('.ae')
      expect(rwEnv.USERPROFILE).toContain('.ae')
      expect(rwEnv.APPDATA).toContain('.ae')
      expect(rwEnv.LOCALAPPDATA).toContain('.ae')
    }
  })

  it('collectToolchainRoDirs excludes home, drive/filesystem roots, and sensitive directories', () => {
    const home = os.homedir()
    const sshDir = path.join(home, '.ssh')
    const sep = process.platform === 'win32' ? ';' : ':'
    const broadEntry = process.platform === 'win32' ? 'C:\\Windows\\System32' : '/'
    const dirs = collectToolchainRoDirs(
      { PATH: [home, sshDir, broadEntry, path.dirname(process.execPath)].join(sep) },
      process.execPath,
    )
    const lowerSet = new Set(dirs.map(d => (process.platform === 'win32' ? d.toLowerCase() : d)))
    expect(lowerSet.has(process.platform === 'win32' ? home.toLowerCase() : home)).toBe(false)
    expect(lowerSet.has(process.platform === 'win32' ? sshDir.toLowerCase() : sshDir)).toBe(false)
    expect(lowerSet.has(process.platform === 'win32' ? 'c:\\windows\\system32' : '/')).toBe(false)
  })

  it('computeWindowsAppContainerProfileName derives stable distinct ro/ws names and returns undefined when absent', () => {
    expect(computeWindowsAppContainerProfileName('read-only', undefined)).toBeUndefined()
    expect(computeWindowsAppContainerProfileName('workspace-write', 'C:\\')).toBeUndefined()
    const ro1 = computeWindowsAppContainerProfileName('read-only', 'D:\\Dev\\MyRepo\\')
    const ro2 = computeWindowsAppContainerProfileName('read-only', 'd:\\dev\\myrepo')
    const ws = computeWindowsAppContainerProfileName('workspace-write', 'D:\\Dev\\MyRepo')
    expect(ro1).toMatch(/^aether\.ro\.[a-f0-9]{16}$/)
    expect(ro1).toBe(ro2)
    expect(ws).toMatch(/^aether\.ws\.[a-f0-9]{16}$/)
    expect(ws).not.toBe(ro1)
  })
})
