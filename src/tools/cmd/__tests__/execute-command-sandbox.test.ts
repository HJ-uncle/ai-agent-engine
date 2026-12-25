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
import { executeToolBatch } from '../../../core/agent-loop/tool-batch.js'
import { saveNetworkPolicy, DEFAULT_NETWORK_POLICY } from '../../../security/network-policy.js'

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
  it.skipIf(process.platform !== 'win32' || !fs.existsSync(path.join(path.dirname(process.execPath), 'npm.cmd')))(
    'runs nested local npm scripts once in standard AppContainer without prompting or escaping on failure',
    async () => {
      const systemRoot = process.env.SystemRoot!
      vi.stubEnv('PATH', [path.dirname(process.execPath), path.join(systemRoot, 'System32'), systemRoot].join(';'))
      vi.stubEnv('AETHER_COMMAND_SANDBOX_DEFAULT', undefined)
      setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')
      const docs = path.join(fixture, 'local docs')
      fs.mkdirSync(docs)
      for (const dir of [fixture, docs]) {
        fs.writeFileSync(path.join(dir, '.npmrc'), 'offline=true\nupdate-notifier=false\naudit=false\nfund=false\n')
      }
      fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ scripts: {
        build: 'npm run check', check: 'node record.cjs build',
        'docs:review': 'npm --prefix "local docs" run review', test: 'node record.cjs fail',
      } }))
      fs.writeFileSync(path.join(docs, 'package.json'), JSON.stringify({ scripts: { review: 'node ../record.cjs review' } }))
      fs.writeFileSync(path.join(fixture, 'record.cjs'), [
        `const temp = require('node:path').join(require('node:os').tmpdir(), 'build.tmp')`,
        `require('node:fs').writeFileSync(temp, 'temporary build output')`,
        `require('node:fs').appendFileSync(__dirname + '/executions', process.argv[2] + '\\n')`,
        `if (process.argv[2] === 'fail') process.exitCode = 7`,
      ].join('\n'))

      for (const [index, script] of ['build', 'docs:review', 'test', 'build'].entries()) {
        const result = await cmdTool.execute({ command: 'npm', args: ['run', script] }, {
          ...ctx, currentToolCallId: `npm-${index}`,
        })
        expect(result.needsConfirmation).toBeFalsy()
        expect(result.metadata?.sandbox).toMatchObject({
          enforced: true, mechanism: 'windows-appcontainer', fsMode: 'workspace-write', networkMode: 'none',
        })
        expect(result.success, result.output).toBe(script !== 'test')
        if (script === 'test') expect(result.error).toBe('COMMAND_EXIT_FAILED')
      }
      expect(fs.readFileSync(path.join(fixture, 'executions'), 'utf8')).toBe('build\nreview\nfail\nbuild\n')
    },
    30_000,
  )

  it.skipIf(process.platform !== 'win32' || !fs.existsSync(path.join(path.dirname(process.execPath), 'npm.cmd')))(
    'only reuses an explicit desktop build grant in the same root turn for unchanged foreground scripts',
    async () => {
      const system = process.env.SystemRoot!
      vi.stubEnv('PATH', [path.dirname(process.execPath), path.join(system, 'System32'), system].join(';'))
      vi.stubEnv('AETHER_DESKTOP_OWNED', '1')
      vi.stubEnv('AUTH_ENABLED', 'false')
      vi.stubEnv('AETHER_SANDBOX_STRICT', undefined)
      vi.stubEnv('AETHER_COMMAND_SANDBOX_DEFAULT', undefined)
      vi.stubEnv('AETHER_WORKSPACE_RUNTIME', 'host')
      setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')
      ctx.rootSessionId = ctx.sessionId
      ctx.managementPrincipal = { tenantId: ctx.tenantId, method: 'none' }
      fs.writeFileSync(path.join(fixture, '.npmrc'), 'offline=true\nupdate-notifier=false\n')
      const manifest = path.join(fixture, 'package.json')
      fs.writeFileSync(manifest, JSON.stringify({ scripts: { 'docs:review': 'node build.cjs review', build: 'node build.cjs build', test: 'node build.cjs test' } }))
      fs.writeFileSync(path.join(fixture, 'build.cjs'), `require('fs').appendFileSync('invocations', process.argv[2] + '\\n')`)
      const request = { command: 'npm', args: ['run', 'docs:review'], unsandboxed: true, escalationReason: '需要读取配套仓库' }
      const call = { name: 'execute_cmd', id: ctx.currentToolCallId!, args: request }
      const tools = { preflight: () => cmdTool.preflight!(request, ctx) } as unknown as AgentContext['tools']
      const { pending } = await executeToolBatch([{ call, messageId: 'm' }], { ...ctx, tools })
      expect(pending?.options).toEqual(['approved', 'rejected', 'approved_npm_build'])
      const resume = { toolCall: call, decision: 'approved' as const, output: 'approved_npm_build', pendingAction: pending!.pendingAction }
      const resumed = { ...ctx, resumeToolCalls: [resume], resumeToolCall: resume, currentToolCallId: 'next' }
      const accepted = { ...resumed, currentToolCallId: call.id, approvedToolCallId: call.id }
      const build = { command: 'npm', args: ['run', 'build'] }
      const first = await cmdTool.execute(request, accepted)
      expect(first.success, first.output).toBe(true)
      const second = await cmdTool.execute(build, resumed)
      expect(second.success, second.output).toBe(true)
      expect(second.metadata?.sandbox).toMatchObject({ mechanism: 'none', enforced: false })
      expect(JSON.parse(second.output).notice).toContain('本轮')
      expect(fs.readFileSync(path.join(fixture, 'invocations'), 'utf8')).toBe('review\nbuild\n')
      expect(isCommandApproved(ctx.tenantId, ctx.sessionId, 'npm', build.args)).toBe(false)
      expect((await cmdTool.preflight!(request, resumed))?.needsConfirmation).toBe(true)
      for (const override of [{ command: 'npm.cmd', args: ['run', 'test'] }, { args: ['run', 'build', '--', 'extra'] },
        { background: true }, { interactive: true }, { command: path.join(fixture, 'npm.cmd') }]) {
        const ask = await cmdTool.preflight!({ ...request, ...override }, resumed)
        expect(ask?.pendingAction?.npmBuildScope).toBeUndefined()
      }
      const isolated = async (context: AgentContext, input = build) => {
        const result = await cmdTool.execute(input, context)
        expect(result.metadata?.sandbox, result.output).toMatchObject({ mechanism: 'windows-appcontainer', enforced: true })
      }
      await isolated({ ...resumed, resumeToolCalls: [{ ...resume, output: 'approved' }] })
      await isolated({ ...resumed, turnId: 'other' })
      await isolated(resumed, { ...build, args: ['run', 'test'] })
      vi.stubEnv('AETHER_SANDBOX_STRICT', '1')
      await isolated(resumed)
      vi.stubEnv('AETHER_SANDBOX_STRICT', undefined)
      await saveNetworkPolicy({ ...DEFAULT_NETWORK_POLICY, sandboxProxyEnabled: true })
      expect((await cmdTool.preflight!(request, ctx))?.pendingAction?.npmBuildScope).toBeUndefined()
      await saveNetworkPolicy(DEFAULT_NETWORK_POLICY)
      setSecurityMode(ctx.tenantId, ctx.sessionId, 'safe')
      expect((await cmdTool.preflight!(build, resumed))?.needsConfirmation).toBe(true)
      expect((await cmdTool.preflight!(request, ctx))?.pendingAction?.npmBuildScope).toBeUndefined()
      setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')
      fs.appendFileSync(manifest, '\n')
      expect((await cmdTool.execute(request, accepted)).error).toBe('COMMAND_BUILD_APPROVAL_STALE')
      await isolated(resumed)
    }, 45_000,
  )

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

  it.skipIf(process.platform !== 'win32')(
    'blocks high-confidence AppContainer named-pipe hang commands in preflight and guides to unsandboxed=true',
    async () => {
      for (const mode of ['standard', 'safe'] as const) {
        setSecurityMode(ctx.tenantId, ctx.sessionId, mode)
        for (const [command, args, expectedMatch] of [
          [process.execPath, ['--test', 'missing.test.mjs'], 'node --test'],
          ['npx', ['playwright', 'test'], 'npx playwright'],
          ['electron', ['.'], 'electron'],
          ['cmd.exe', ['/d', '/s', '/c', 'npx playwright test e2e/notes-ui.spec.ts'], 'cmd /c playwright'],
        ] as const) {
          const res = await cmdTool.execute({ command, args }, { ...ctx, currentToolCallId: `pipe-${mode}-${expectedMatch}` })
          expect(res.success, `${mode} ${expectedMatch}`).toBe(false)
          expect(res.error).toBe('COMMAND_SANDBOX_PIPE_UNSUPPORTED')
          expect(res.output).toContain('unsandboxed=true')
          expect(res.output).toContain('escalationReason')
          expect(res.metadata).toMatchObject({
            blocked: true,
            sandboxErrorCode: 'COMMAND_SANDBOX_PIPE_UNSUPPORTED',
            blockedCategory: 'ipc_pipe',
            matchedCommand: expectedMatch,
          })
        }
      }

      // Inline script mentioning `--test` must NOT be falsely blocked.
      setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')
      const benign = await cmdTool.execute(
        { command: process.execPath, args: ['-e', 'console.log("--test ok")'] },
        { ...ctx, currentToolCallId: 'pipe-benign', approvedToolCallId: 'pipe-benign' },
      )
      expect(benign.success, benign.output).toBe(true)
    },
    20_000,
  )

  it.skipIf(process.platform !== 'win32')(
    'enforces default foreground timeout on Windows AppContainer when timeoutMs is omitted and reports ipc_pipe diagnosis on silent timeout',
    async () => {
      vi.stubEnv('AETHER_WIN_APPCONTAINER_DEFAULT_TIMEOUT_MS', '1200')
      setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')
      const res = await cmdTool.execute(
        { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 15000)'] },
        { ...ctx, currentToolCallId: 'appcontainer-default-timeout', approvedToolCallId: 'appcontainer-default-timeout' },
      )
      expect(res.success).toBe(false)
      expect(res.error).toBe('COMMAND_TIMEOUT')
      const receipt = JSON.parse(res.output)
      expect(receipt.status).toBe('timed_out')
      expect(receipt.sandbox).toMatchObject({
        enforced: true,
        mechanism: 'windows-appcontainer',
        blockedCategory: 'ipc_pipe',
      })
      expect(receipt.notice).toContain('[sandbox:blocked category=ipc_pipe')
      expect(receipt.notice).toContain('unsandboxed=true')
    },
    20_000,
  )

  it.skipIf(process.platform !== 'win32')(
    'terminates silent AppContainer cpu_spin early (including real stdio:pipe hang) while allowing high-CPU commands that emit output',
    async () => {
      vi.stubEnv('AETHER_WIN_APPCONTAINER_DEFAULT_TIMEOUT_MS', '30000')
      vi.stubEnv('AETHER_WIN_APPCONTAINER_CPU_SPIN_POLL_MS', '300')
      vi.stubEnv('AETHER_WIN_APPCONTAINER_CPU_SPIN_WINDOWS', '3')
      vi.stubEnv('AETHER_WIN_APPCONTAINER_CPU_SPIN_SILENT_MS', '900')
      setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')

      // 1) Real libuv global named-pipe busy-loop (`stdio: 'pipe'` inside AppContainer) -> killed early by cpu_spin + zero-output
      const started = Date.now()
      const hung = await cmdTool.execute(
        {
          command: process.execPath,
          args: ['-e', `require('node:child_process').spawn(process.execPath, ['-v'], { stdio: 'pipe' })`],
        },
        { ...ctx, currentToolCallId: 'appcontainer-cpu-spin-hang', approvedToolCallId: 'appcontainer-cpu-spin-hang' },
      )
      const elapsed = Date.now() - started
      expect(hung.success).toBe(false)
      expect(hung.error).toBe('COMMAND_TIMEOUT')
      expect(elapsed).toBeLessThan(10_000)
      const hungReceipt = JSON.parse(hung.output)
      expect(hungReceipt.status).toBe('timed_out')
      expect(hungReceipt.error?.message).toContain('sustained high CPU with zero output')
      expect(hungReceipt.sandbox).toMatchObject({
        enforced: true,
        mechanism: 'windows-appcontainer',
        blockedCategory: 'ipc_pipe',
      })
      expect(hungReceipt.notice).toContain('[sandbox:blocked category=ipc_pipe')

      // 2) High-CPU command that DOES emit output must NOT be killed early by cpu_spin
      const noisy = await cmdTool.execute(
        {
          command: process.execPath,
          args: ['-e', `console.log('working'); const end = Date.now() + 1400; while (Date.now() < end) {} console.log('done')`],
        },
        { ...ctx, currentToolCallId: 'appcontainer-cpu-spin-noisy', approvedToolCallId: 'appcontainer-cpu-spin-noisy' },
      )
      expect(noisy.success, noisy.output).toBe(true)
      expect(noisy.output).toContain('done')
    },
    30_000,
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

  it('computeWindowsAppContainerProfileName derives stable distinct ro/ws names and returns undefined for absent/temp/test paths', () => {
    expect(computeWindowsAppContainerProfileName('read-only', undefined)).toBeUndefined()
    expect(computeWindowsAppContainerProfileName('workspace-write', 'C:\\')).toBeUndefined()
    expect(computeWindowsAppContainerProfileName('workspace-write', path.join(os.tmpdir(), 'sandbox-probe'))).toBeUndefined()
    expect(computeWindowsAppContainerProfileName('workspace-write', 'D:\\dev\\ai-agent-engine\\.e2e-tmp\\command-receipts\\aether-cmd-sandbox-abc')).toBeUndefined()
    expect(computeWindowsAppContainerProfileName('read-only', 'D:\\dev\\myrepo\\.tmp\\fixture')).toBeUndefined()
    expect(computeWindowsAppContainerProfileName('workspace-write', 'D:\\dev\\myrepo\\test-results\\case-1')).toBeUndefined()

    const ro1 = computeWindowsAppContainerProfileName('read-only', 'D:\\Dev\\MyRepo\\')
    const ro2 = computeWindowsAppContainerProfileName('read-only', 'd:\\dev\\myrepo')
    const ws = computeWindowsAppContainerProfileName('workspace-write', 'D:\\Dev\\MyRepo')
    expect(ro1).toMatch(/^aether\.ro\.[a-f0-9]{16}$/)
    expect(ro1).toBe(ro2)
    expect(ws).toMatch(/^aether\.ws\.[a-f0-9]{16}$/)
    expect(ws).not.toBe(ro1)

    vi.stubEnv('AETHER_SANDBOX_EPHEMERAL_PROFILE', '1')
    expect(computeWindowsAppContainerProfileName('workspace-write', 'D:\\Dev\\MyRepo')).toBeUndefined()
  })
})
