import { describe, it, expect, beforeEach, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { initDb, closeDb } from '../../storage/sqlite/db.js'
import {
  detectInjection,
  detectPathTraversal,
  policyEngine,
  approveCommand,
  clearSecurityMode,
  isCommandApproved,
  isReadOnlyCommand,
  resolveCommandSandbox,
  setSecurityMode,
} from '../policy-engine.js'
import { isPrivateIP, parseCidr } from '../network-policy.js'
import { createPool } from '../../core/utils/concurrency-pool.js'

// The runner supplies a per-spec DB before imports; never reset the operator's policy table.
beforeAll(async () => { await initDb() })
afterAll(() => { closeDb() })

describe('policy-engine injection detection', () => {
  it('detects shell metacharacters', () => {
    expect(detectInjection(['hello'])).toHaveLength(0)
    expect(detectInjection(['a', 'b; rm -rf /'])).toContain('b; rm -rf /')
    expect(detectInjection(['--help', '$(whoami)'])).toContain('$(whoami)')
    expect(detectInjection(['abc', '`id`'])).toContain('`id`')
    expect(detectInjection(['foo', 'bar | cat'])).toContain('bar | cat')
    expect(detectInjection(['line1\nline2'])).toContain('line1\nline2')
  })

  it('detects path traversal', () => {
    expect(detectPathTraversal(['../../etc/passwd'])).toContain('../../etc/passwd')
    expect(detectPathTraversal(['/etc/shadow'])).toContain('/etc/shadow')
    expect(detectPathTraversal(['normal/path'])).toHaveLength(0)
  })
})

describe('policy-engine evaluation and approval', () => {
  beforeEach(async () => {
    await policyEngine.resetDefaults()
  })

  it('hard-blocks delete commands in every mode and redirects to delete_file', async () => {
    const tenantId = 'test-tenant'
    const sessionId = 'test-session'
    setSecurityMode(tenantId, sessionId, 'safe')

    // 纯命令名拦截：不触发注入检测，safe 下也必须直接 deny（而非 ask）
    for (const [command, args] of [
      ['rm', ['foo']],
      ['del', ['foo.txt']],
      ['erase', ['foo.txt']],
      ['rmdir', ['foo']],
      ['unlink', ['foo.txt']],
      ['C:\\tools\\bin\\rm.exe', ['foo']],
    ] as const) {
      const decision = await policyEngine.evaluate({ command, args: [...args], tenantId, sessionId })
      expect(decision.action).toBe('deny')
      expect(decision.reason).toContain('delete_file')
    }

    // 注入敏感的删除形式（; 等元字符会在 safe 下先被注入检测拦截，ask/deny 均不执行）：
    // 在 full-access 下注入检测跳过，删除硬拦截必须兜住
    setSecurityMode(tenantId, sessionId, 'full-access')
    for (const [command, args] of [
      ['git', ['clean', '-fd']],
      ['node', ['-e', "require('fs').rmSync('a', { recursive: true })"]],
      ['python', ['-c', 'import shutil; shutil.rmtree("a")']],
      ['Remove-Item', ['-Recurse', 'foo']],
    ] as const) {
      const decision = await policyEngine.evaluate({ command, args: [...args], tenantId, sessionId })
      expect(decision.action).toBe('deny')
      expect(decision.reason).toContain('delete_file')
    }
    setSecurityMode(tenantId, sessionId, 'safe')
  })

  it('delete commands stay blocked even after user approval and in full-access mode', async () => {
    const tenantId = 'test-tenant'
    const sessionId = 'test-session'
    approveCommand(tenantId, sessionId, 'rm', ['-rf', 'foo'])
    let decision = await policyEngine.evaluate({ command: 'rm', args: ['-rf', 'foo'], tenantId, sessionId, approved: true })
    expect(decision.action).toBe('deny')

    setSecurityMode(tenantId, sessionId, 'full-access')
    decision = await policyEngine.evaluate({ command: 'rm', args: ['-rf', 'foo'], tenantId, sessionId })
    expect(decision.action).toBe('deny')
    setSecurityMode(tenantId, sessionId, 'safe')
  })

  it('allows approved non-delete commands even if they are high risk', async () => {
    const tenantId = 'test-tenant'
    const sessionId = 'test-session'
    setSecurityMode(tenantId, sessionId, 'safe')

    let decision = await policyEngine.evaluate({
      command: 'taskkill',
      args: ['/PID', '1234', '/F'],
      tenantId,
      sessionId
    })
    expect(decision.action).toBe('ask')

    approveCommand(tenantId, sessionId, 'taskkill', ['/PID', '1234', '/F'])

    decision = await policyEngine.evaluate({
      command: 'taskkill',
      args: ['/PID', '1234', '/F'],
      tenantId,
      sessionId
    })
    expect(decision.action).toBe('allow')
    expect(decision.reason).toContain('审批通过')
  })
})

describe('network-policy IP checks', () => {
  it('identifies private IPv4', () => {
    expect(isPrivateIP('127.0.0.1')).toBe(true)
    expect(isPrivateIP('10.1.2.3')).toBe(true)
    expect(isPrivateIP('192.168.0.5')).toBe(true)
    expect(isPrivateIP('172.20.5.1')).toBe(true)
    expect(isPrivateIP('169.254.169.254')).toBe(true) // cloud metadata
    expect(isPrivateIP('8.8.8.8')).toBe(false)
    expect(isPrivateIP('1.1.1.1')).toBe(false)
  })

  it('identifies private IPv6', () => {
    expect(isPrivateIP('::1')).toBe(true)
    expect(isPrivateIP('fe80::1')).toBe(true)
    expect(isPrivateIP('fc00::1')).toBe(true)
    expect(isPrivateIP('2001:4860:4860::8888')).toBe(false)
  })

  it('parses CIDR', () => {
    expect(parseCidr('10.0.0.0/8')).not.toBeNull()
    expect(parseCidr('invalid')).toBeNull()
    expect(parseCidr('10.0.0.0/33')).toBeNull()
  })
})

describe('concurrency pool', () => {
  it('respects concurrency limit', async () => {
    const pool = createPool(2)
    let active = 0
    let peak = 0
    const job = async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 20))
      active--
      return 'ok'
    }
    const results = await Promise.all(
      Array.from({ length: 10 }, () => pool(job)),
    )
    expect(results).toHaveLength(10)
    expect(results.every((r) => r === 'ok')).toBe(true)
    expect(peak).toBeLessThanOrEqual(2)
  })

  it('resize increases concurrency immediately', async () => {
    const pool = createPool(1)
    pool.resize(5)
    expect(pool.size).toBe(5)
  })
})

describe('OS sandbox default command policy & sandbox_escalation', () => {
  const tenantId = 'sandbox-policy-tenant'
  let sessionSeq = 0
  let sessionId = 'sandbox-policy-session-0'

  beforeEach(() => {
    sessionId = `sandbox-policy-session-${++sessionSeq}`
  })

  afterEach(() => {
    clearSecurityMode(tenantId, sessionId)
    vi.unstubAllEnvs()
  })

  it('classifies read-only commands and excludes mutating flags/subcommands', () => {
    expect(isReadOnlyCommand('ls', ['-la'])).toBe(true)
    expect(isReadOnlyCommand('rg', ['foo', 'src'])).toBe(true)
    expect(isReadOnlyCommand('head', ['-n', '20', 'README.md'])).toBe(true)
    expect(isReadOnlyCommand('git', ['status', '-s'])).toBe(true)
    expect(isReadOnlyCommand('git', ['diff', 'HEAD~1'])).toBe(true)
    expect(isReadOnlyCommand('git', ['log', '-n', '5'])).toBe(true)
    expect(isReadOnlyCommand('git', ['show', 'HEAD'])).toBe(true)
    expect(isReadOnlyCommand('git', ['rev-parse', '--short', 'HEAD'])).toBe(true)
    expect(isReadOnlyCommand('git', ['ls-files'])).toBe(true)
    expect(isReadOnlyCommand('git', ['branch', '--list'])).toBe(true)
    expect(isReadOnlyCommand('git', ['branch', '-a'])).toBe(true)
    expect(isReadOnlyCommand('find', ['.', '-name', '*.ts'])).toBe(true)
    expect(isReadOnlyCommand('fd', ['test'])).toBe(true)

    // Mutating / exec flags must NOT be read-only
    expect(isReadOnlyCommand('git', ['branch', '-d', 'feat'])).toBe(false)
    expect(isReadOnlyCommand('git', ['branch', '-D', 'feat'])).toBe(false)
    expect(isReadOnlyCommand('git', ['branch', '-m', 'old', 'new'])).toBe(false)
    expect(isReadOnlyCommand('git', ['branch', 'new-branch'])).toBe(false)
    expect(isReadOnlyCommand('git', ['-c', 'core.fsmonitor=evil', 'status'])).toBe(false)
    expect(isReadOnlyCommand('git', ['commit', '-m', 'msg'])).toBe(false)
    expect(isReadOnlyCommand('find', ['.', '-delete'])).toBe(false)
    expect(isReadOnlyCommand('find', ['.', '-exec', 'rm', '{}', ';'])).toBe(false)
    expect(isReadOnlyCommand('fd', ['-x', 'rm'])).toBe(false)
    expect(isReadOnlyCommand('npm', ['test'])).toBe(false)
  })

  it('assigns read-only and workspace-write sandboxes across safe, standard, full-access, strict, and legacy modes', async () => {
    // Pure resolver matrix
    expect(resolveCommandSandbox('rg', ['foo'], 'safe', 'allow')).toEqual({ mode: 'read-only', allowFallback: false })
    expect(resolveCommandSandbox('npm', ['test'], 'safe', 'allow')).toEqual({ mode: 'workspace-write', allowFallback: false })
    expect(resolveCommandSandbox('git', ['status'], 'standard', 'allow')).toEqual({ mode: 'read-only', allowFallback: true })
    expect(resolveCommandSandbox('npm', ['test'], 'standard', 'allow')).toEqual({ mode: 'workspace-write', allowFallback: true })
    expect(resolveCommandSandbox('npm', ['test'], 'standard', 'allow', { strict: true })).toEqual({ mode: 'workspace-write', allowFallback: false })
    expect(resolveCommandSandbox('npm', ['test'], 'full-access', 'allow')).toBeUndefined()
    expect(resolveCommandSandbox('rg', ['foo'], 'full-access', 'allow')).toBeUndefined()

    // Emergency legacy fallback switch
    vi.stubEnv('AETHER_COMMAND_SANDBOX_DEFAULT', 'legacy')
    expect(resolveCommandSandbox('ls', [], 'safe', 'allow')).toEqual({ mode: 'read-only', allowFallback: false })
    expect(resolveCommandSandbox('rg', ['foo'], 'safe', 'allow')).toBeUndefined()
    expect(resolveCommandSandbox('npm', ['test'], 'standard', 'allow')).toBeUndefined()
    vi.unstubAllEnvs()

    // PolicyEngine.evaluate() in safe mode (approved & session-approved paths must still carry workspace-write sandbox)
    setSecurityMode(tenantId, sessionId, 'safe')
    const safeApproved = await policyEngine.evaluate({
      tenantId, sessionId, command: 'npm', args: ['test'], approved: true,
    })
    expect(safeApproved.action).toBe('allow')
    expect(safeApproved.sandbox).toEqual({ mode: 'workspace-write', allowFallback: false })

    approveCommand(tenantId, sessionId, 'npm', ['run', 'build'])
    const safeSessionApproved = await policyEngine.evaluate({
      tenantId, sessionId, command: 'npm', args: ['run', 'build'],
    })
    expect(safeSessionApproved.action).toBe('allow')
    expect(safeSessionApproved.sandbox).toEqual({ mode: 'workspace-write', allowFallback: false })

    // PolicyEngine.evaluate() in standard mode (default fallback & read-only)
    setSecurityMode(tenantId, sessionId, 'standard')
    const stdRo = await policyEngine.evaluate({
      tenantId, sessionId, command: 'git', args: ['status'],
    })
    expect(stdRo.action).toBe('allow')
    expect(stdRo.sandbox).toEqual({ mode: 'read-only', allowFallback: true })

    const stdRw = await policyEngine.evaluate({
      tenantId, sessionId, command: 'npm', args: ['test'],
    })
    expect(stdRw.action).toBe('allow')
    expect(stdRw.sandbox).toEqual({ mode: 'workspace-write', allowFallback: true })

    // full-access never attaches sandbox
    setSecurityMode(tenantId, sessionId, 'full-access')
    const fullRes = await policyEngine.evaluate({
      tenantId, sessionId, command: 'npm', args: ['test'],
    })
    expect(fullRes.action).toBe('allow')
    expect(fullRes.sandbox).toBeUndefined()
  })

  it('enforces sandbox_escalation: no Guardian, no session whitelist pollution, cannot bypass rm hard-block or injection deny', async () => {
    setSecurityMode(tenantId, sessionId, 'safe')

    // Pre-approve command in session whitelist — unsandboxed MUST still skip it and ask!
    approveCommand(tenantId, sessionId, 'npm', ['install'])
    expect(isCommandApproved(tenantId, sessionId, 'npm', ['install'])).toBe(true)

    const askRes = await policyEngine.evaluate({
      tenantId,
      sessionId,
      command: 'npm',
      args: ['install'],
      unsandboxed: true,
      escalationReason: '需要访问 npmjs.org 拉取依赖',
    })
    expect(askRes.action).toBe('ask')
    expect(askRes.policyCategory).toBe('sandbox_escalation')
    expect(askRes.guardianEligible).toBe(false)
    expect(askRes.reason).toContain('[脱离 OS 沙箱在宿主执行]')
    expect(askRes.reason).toContain('需要访问 npmjs.org 拉取依赖')

    // One-shot approval yields sandbox: { mode: 'none' }
    const allowedOnce = await policyEngine.evaluate({
      tenantId,
      sessionId,
      command: 'npm',
      args: ['install'],
      unsandboxed: true,
      escalationReason: '需要访问 npmjs.org 拉取依赖',
      approved: true,
    })
    expect(allowedOnce.action).toBe('allow')
    expect(allowedOnce.sandbox).toEqual({ mode: 'none' })
    expect(allowedOnce.policyCategory).toBe('sandbox_escalation')
    expect(allowedOnce.guardianEligible).toBe(false)

    // approveCommand MUST refuse persisting sandbox_escalation into session whitelist
    approveCommand(tenantId, sessionId, 'curl', ['https://example.com'], { policyCategory: 'sandbox_escalation' })
    expect(isCommandApproved(tenantId, sessionId, 'curl', ['https://example.com'])).toBe(false)

    // Hard delete (`rm`) MUST NEVER be bypassed by unsandboxed=true (even with approved=true)
    const rmBlocked = await policyEngine.evaluate({
      tenantId,
      sessionId,
      command: 'rm',
      args: ['-rf', 'foo.txt'],
      unsandboxed: true,
      escalationReason: 'trying to delete',
      approved: true,
    })
    expect(rmBlocked.action).toBe('deny')
    expect(rmBlocked.policyCategory).toBe('hard_delete')

    // Shell injection in safe mode MUST NEVER be bypassed by unsandboxed=true
    const injBlocked = await policyEngine.evaluate({
      tenantId,
      sessionId,
      command: 'echo',
      args: ['a; whoami'],
      unsandboxed: true,
      escalationReason: 'trying injection',
      approved: true,
    })
    expect(injBlocked.action).toBe('deny')
    expect(injBlocked.policyCategory).toBe('injection')
  })
})

