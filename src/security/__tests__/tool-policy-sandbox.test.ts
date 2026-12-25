import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { initDb } from '../../storage/sqlite/db.js'
import {
  policyEngine,
  SAFE_COMMANDS,
  setSecurityMode,
} from '../policy-engine.js'
import {
  extensionPolicy,
  getCommandSandboxPolicy,
  getOsSandboxCapabilities,
  SECURITY_MODE_SANDBOX_POLICY,
} from '../tool-policy.js'
import { cmdTool, preflightCommand } from '../../tools/cmd/execute-command.js'
import {
  PACKAGED_SANDBOX_RUNNER_SHA256,
  resetWindowsSandboxRunnerCache,
  resolveWindowsSandboxRunner,
} from '../../core/command-jobs/windows-sandbox-runner.js'
import { commandJobs } from '../../core/command-jobs/index.js'
import { workspaceManager } from '../../workspace/index.js'
import type { AgentContext } from '../../core/agent-context/index.js'

function createCtx(tmpDir: string, sessionId: string): AgentContext {
  return {
    tenantId: 'default',
    sessionId,
    rootSessionId: sessionId,
    cwd: tmpDir,
    projectRoot: tmpDir,
    workspacePaths: [tmpDir],
    scratchDir: tmpDir,
    messages: [],
    iteration: 0,
    maxIterations: 1,
  } as unknown as AgentContext
}

describe('OS sandbox tool-policy & policy-engine integration', () => {
  const savedEnvPath = process.env.AETHER_SANDBOX_RUNNER_PATH
  let tmpDir: string

  beforeAll(async () => {
    await initDb()
  })

  beforeEach(() => {
    delete process.env.AETHER_SANDBOX_RUNNER_PATH
    resetWindowsSandboxRunnerCache()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-policy-sandbox-test-'))
  })

  afterEach(async () => {
    if (savedEnvPath === undefined) delete process.env.AETHER_SANDBOX_RUNNER_PATH
    else process.env.AETHER_SANDBOX_RUNNER_PATH = savedEnvPath
    resetWindowsSandboxRunnerCache()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('reports honest OsSandboxCapabilities and per-mode commandSandbox policies', () => {
    const winCaps = getOsSandboxCapabilities('win32')
    expect(winCaps).toEqual({
      platform: 'win32',
      mechanism: 'windows-appcontainer',
      readOnlyFsEnforced: true,
      processAndUiIsolated: true,
      workspaceWriteFsEnforced: true,
      networkIsolated: true,
      ptySupported: true,
      integrityLevel: 'low',
      integritySid: 'S-1-16-4096',
    })

    const linuxCaps = getOsSandboxCapabilities('linux')
    expect(linuxCaps).toEqual({
      platform: 'linux',
      mechanism: 'none',
      readOnlyFsEnforced: false,
      processAndUiIsolated: false,
      workspaceWriteFsEnforced: false,
      networkIsolated: false,
    })

    expect(SECURITY_MODE_SANDBOX_POLICY.safe.commandSandbox).toBe('require-readonly-for-auto-allow')
    expect(SECURITY_MODE_SANDBOX_POLICY.standard.commandSandbox).toBe('optional-readonly')
    expect(SECURITY_MODE_SANDBOX_POLICY['full-access'].commandSandbox).toBe('none')
    expect(getCommandSandboxPolicy('safe')).toBe('require-readonly-for-auto-allow')
    expect(getCommandSandboxPolicy('standard')).toBe('optional-readonly')
    expect(getCommandSandboxPolicy('full-access')).toBe('none')

    // extensionPolicy in safe mode still blocks uncontained extensions and surfaces honest capabilities
    setSecurityMode('default', 'sess-safe-sbx', 'safe')
    const extResult = extensionPolicy({ tenantId: 'default', sessionId: 'sess-safe-sbx' })
    expect(extResult?.success).toBe(false)
    expect(extResult?.metadata?.blocked).toBe(true)
    expect(extResult?.metadata?.commandSandbox).toBe('require-readonly-for-auto-allow')
    expect(extResult?.metadata?.osSandboxCapabilities).toEqual(getOsSandboxCapabilities())
  })

  it('attaches appropriate sandbox policy decisions for SAFE_COMMANDS across safe/standard/full-access', async () => {
    expect(SAFE_COMMANDS.has('echo')).toBe(true)
    expect(SAFE_COMMANDS.has('dir')).toBe(true)
    expect(SAFE_COMMANDS.has('ls')).toBe(true)

    setSecurityMode('default', 'sess-safe-sbx', 'safe')
    const safeDecision = await policyEngine.evaluate({
      tenantId: 'default',
      sessionId: 'sess-safe-sbx',
      command: 'echo',
      args: ['hello'],
      ignoreSessionApproval: true,
    })
    expect(safeDecision.action).toBe('allow')
    expect(safeDecision.sandbox).toEqual({ mode: 'read-only', allowFallback: false })

    // Non-whitelist command in safe mode still asks for confirmation
    const safeNonWhitelist = await policyEngine.evaluate({
      tenantId: 'default',
      sessionId: 'sess-safe-sbx',
      command: 'npm',
      args: ['test'],
      ignoreSessionApproval: true,
    })
    expect(safeNonWhitelist.action).toBe('ask')
    expect(safeNonWhitelist.sandbox).toBeUndefined()

    setSecurityMode('default', 'sess-std-sbx', 'standard')
    const stdDecision = await policyEngine.evaluate({
      tenantId: 'default',
      sessionId: 'sess-std-sbx',
      command: 'echo',
      args: ['hello'],
      ignoreSessionApproval: true,
    })
    expect(stdDecision.action).toBe('allow')
    expect(stdDecision.sandbox).toEqual({ mode: 'read-only', allowFallback: true })

    setSecurityMode('default', 'sess-full-sbx', 'full-access')
    const fullDecision = await policyEngine.evaluate({
      tenantId: 'default',
      sessionId: 'sess-full-sbx',
      command: 'echo',
      args: ['hello'],
      ignoreSessionApproval: true,
    })
    expect(fullDecision.action).toBe('allow')
    expect(fullDecision.sandbox).toBeUndefined()
  })

  it('previews the approved command scope without granting permission or claiming enforcement', async () => {
    const ctx = createCtx(tmpDir, 'preview-command-scope')
    workspaceManager.init(ctx)
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'safe')
    const requested = await preflightCommand({ command: 'npm', args: ['test'] }, ctx)
    expect(requested?.needsConfirmation).toBe(true)
    expect(requested?.pendingAction).toMatchObject({ reason: expect.stringContaining('请求工作区可写沙箱') })
    const escalated = await preflightCommand({ command: 'echo', args: ['test'], unsandboxed: true, escalationReason: '单次测试' }, ctx)
    expect(escalated?.needsConfirmation).toBe(true)
    expect(escalated?.pendingAction).toMatchObject({ reason: expect.stringContaining('OS 沙箱外运行'), policyCategory: 'sandbox_escalation' })
    expect(await commandJobs.list({ tenantId: ctx.tenantId, sessionId: ctx.sessionId })).toEqual([])
  })

  const itWin32 = process.platform === 'win32' ? it : it.skip

  itWin32('executes safe-mode whitelist command inside OS read-only sandbox and falls back to confirmation when runner is tampered', async () => {
    const sessionId = 'sess-safe-sbx'
    setSecurityMode('default', sessionId, 'safe')
    const ctx = createCtx(tmpDir, sessionId)
    workspaceManager.init(ctx)

    // 1. Healthy sandbox runner executes whitelist command inside enforced Windows AppContainer read-only sandbox
    const okRes = await cmdTool.execute({ command: 'echo', args: ['sandbox-safe-ok'] }, ctx)
    expect(okRes.success).toBe(true)
    expect(okRes.output).toContain('sandbox-safe-ok')
    expect(okRes.metadata?.sandbox).toMatchObject({
      requestedMode: 'read-only',
      effectiveMode: 'read-only',
      enforced: true,
      mechanism: 'windows-appcontainer',
      integrityLevel: 'low',
      networkIsolated: true,
    })
    expect((okRes.metadata?.sandbox as { integritySid?: string } | undefined)?.integritySid).toMatch(/^S-1-15-2-/)

    // 2. Tampered sandbox binary MUST hard-block (never downgrade to confirmation or run unsandboxed)
    const packagedPath = resolveWindowsSandboxRunner()
    const tamperedPath = path.join(tmpDir, 'tampered-runner.exe')
    const tamperedBytes = Buffer.from(fs.readFileSync(packagedPath))
    tamperedBytes[tamperedBytes.length - 1] = tamperedBytes[tamperedBytes.length - 1]! ^ 0xff
    fs.writeFileSync(tamperedPath, tamperedBytes)
    fs.writeFileSync(path.join(tmpDir, 'tampered-runner.sha256'), `${PACKAGED_SANDBOX_RUNNER_SHA256}  tampered-runner.exe\n`, 'utf8')
    process.env.AETHER_SANDBOX_RUNNER_PATH = tamperedPath
    resetWindowsSandboxRunnerCache()

    const preflightRes = await preflightCommand({ command: 'echo', args: ['must-block'] }, ctx)
    expect(preflightRes?.success).toBe(false)
    expect(preflightRes?.needsConfirmation).toBeUndefined()
    expect(preflightRes?.error).toBe('SANDBOX_INTEGRITY_MISMATCH')
    expect(preflightRes?.metadata?.sandboxUnavailable).toBe(true)
    expect(preflightRes?.metadata?.sandboxErrorCode).toBe('SANDBOX_INTEGRITY_MISMATCH')

    const execRes = await cmdTool.execute({ command: 'echo', args: ['must-block'] }, ctx)
    expect(execRes.success).toBe(false)
    expect(execRes.needsConfirmation).toBeUndefined()
    expect(execRes.error).toBe('SANDBOX_INTEGRITY_MISMATCH')
    expect(execRes.metadata?.sandboxUnavailable).toBe(true)
    expect(execRes.metadata?.sandboxErrorCode).toBe('SANDBOX_INTEGRITY_MISMATCH')

    await commandJobs.shutdown()
  }, 20000)
})
