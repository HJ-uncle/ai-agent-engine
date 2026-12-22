import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createClient, type Client } from '@libsql/client'
import { CommandJobManager } from '../manager.js'
import {
  PACKAGED_SANDBOX_RUNNER_SHA256,
  resetWindowsSandboxRunnerCache,
  resolveWindowsSandboxRunner,
  runWindowsSandboxSelfTest,
} from '../windows-sandbox-runner.js'

const describeWin32 = process.platform === 'win32' ? describe : describe.skip

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describeWin32('Windows OS sandbox runner (aether-sandbox-runner.exe)', () => {
  let tmpDir: string
  let db: Client
  let manager: CommandJobManager
  const savedEnvPath = process.env.AETHER_SANDBOX_RUNNER_PATH

  beforeEach(() => {
    delete process.env.AETHER_SANDBOX_RUNNER_PATH
    resetWindowsSandboxRunnerCache()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-sandbox-runner-test-'))
    db = createClient({ url: ':memory:' })
    manager = new CommandJobManager({ db })
  })

  afterEach(async () => {
    if (savedEnvPath === undefined) delete process.env.AETHER_SANDBOX_RUNNER_PATH
    else process.env.AETHER_SANDBOX_RUNNER_PATH = savedEnvPath
    resetWindowsSandboxRunnerCache()
    await manager.shutdown()
    db.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('passes --self-test with kernel-verified Low Integrity SID S-1-16-4096 and Job UI limits', async () => {
    const resolved = resolveWindowsSandboxRunner()
    expect(fs.existsSync(resolved)).toBe(true)

    const result = await runWindowsSandboxSelfTest()
    expect(result.ok).toBe(true)
    expect(result.protocolVersion).toBe(1)
    expect(result.runner).toBe('aether-sandbox-runner')
    expect(result.integritySid).toBe('S-1-16-4096')
    expect(result.integrityLevel).toBe('low')
    expect(result.restrictedToken).toBe(true)
    expect(result.jobObject).toBe(true)
    expect(result.uiLimitAll).toBe(true)
  })

  it('fails closed with SANDBOX_BINARY_MISSING and SANDBOX_INTEGRITY_MISMATCH on missing or tampered runner', async () => {
    const missingPath = path.join(tmpDir, 'missing-runner.exe')
    expect(() => resolveWindowsSandboxRunner({ executablePath: missingPath })).toThrowError(
      expect.objectContaining({ code: 'SANDBOX_BINARY_MISSING' }),
    )

    const packagedPath = resolveWindowsSandboxRunner()
    const tamperedPath = path.join(tmpDir, 'tampered-runner.exe')
    const bytes = Buffer.from(fs.readFileSync(packagedPath))
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff
    fs.writeFileSync(tamperedPath, bytes)
    fs.writeFileSync(path.join(tmpDir, 'tampered-runner.sha256'), `${PACKAGED_SANDBOX_RUNNER_SHA256}  tampered-runner.exe\n`, 'utf8')

    expect(() => resolveWindowsSandboxRunner({ executablePath: tamperedPath })).toThrowError(
      expect.objectContaining({ code: 'SANDBOX_INTEGRITY_MISMATCH' }),
    )

    // Manager Fail-Closed when allowFallback is false/omitted
    process.env.AETHER_SANDBOX_RUNNER_PATH = tamperedPath
    await expect(manager.start({
      tenantId: 't1',
      sessionId: 's1',
      ownerSessionId: 's1',
      command: 'cmd.exe',
      args: ['/c', 'echo should-not-run'],
      cwd: tmpDir,
      background: false,
      env: process.env,
      sandbox: { mode: 'read-only', allowFallback: false },
    })).rejects.toMatchObject({
      code: 'COMMAND_SANDBOX_UNAVAILABLE',
      sandboxErrorCode: 'SANDBOX_INTEGRITY_MISMATCH',
    })

    // Explicit allowFallback: true records honest unenforced fallback status
    const fallbackJob = await manager.start({
      tenantId: 't1',
      sessionId: 's1',
      ownerSessionId: 's1',
      command: 'cmd.exe',
      args: ['/c', 'echo fallback-ok'],
      cwd: tmpDir,
      background: false,
      env: process.env,
      sandbox: { mode: 'read-only', allowFallback: true },
    })
    const fallbackDone = await manager.wait({ tenantId: 't1', sessionId: 's1' }, fallbackJob.jobId)
    expect(fallbackDone?.status).toBe('succeeded')
    expect(fallbackDone?.sandbox?.enforced).toBe(false)
    expect(fallbackDone?.sandbox?.effectiveMode).toBe('none')
    expect(fallbackDone?.sandbox?.fallbackReason).toContain('SANDBOX_INTEGRITY_MISMATCH')
  })

  it('executes cmd.exe /c echo ok and node.exe version cleanly inside read-only sandbox', async () => {
    const scope = { tenantId: 't1', sessionId: 's-ok' }

    const cmdJob = await manager.start({
      ...scope,
      ownerSessionId: 's-ok',
      command: 'cmd.exe',
      args: ['/c', 'echo ok'],
      cwd: tmpDir,
      background: false,
      env: process.env,
      sandbox: { mode: 'read-only', allowFallback: false },
    })
    const cmdDone = await manager.wait(scope, cmdJob.jobId)
    expect(cmdDone?.status).toBe('succeeded')
    expect(cmdDone?.exitCode).toBe(0)
    expect(cmdDone?.sandbox).toMatchObject({
      requestedMode: 'read-only',
      effectiveMode: 'read-only',
      enforced: true,
      mechanism: 'windows-restricted-token-low-il-job',
      integrityLevel: 'low',
      integritySid: 'S-1-16-4096',
    })
    const cmdOut = await manager.output(scope, cmdJob.jobId, { cursor: 0 })
    const cmdText = cmdOut?.entries.map(e => e.text).join('') ?? ''
    expect(cmdText.trim()).toBe('ok')

    const nodeJob = await manager.start({
      ...scope,
      ownerSessionId: 's-ok',
      command: process.execPath,
      args: ['-e', 'console.log(process.version)'],
      cwd: tmpDir,
      background: false,
      env: process.env,
      sandbox: { mode: 'read-only', allowFallback: false },
    })
    const nodeDone = await manager.wait(scope, nodeJob.jobId)
    expect(nodeDone?.status).toBe('succeeded')
    expect(nodeDone?.exitCode).toBe(0)
    expect(nodeDone?.sandbox?.enforced).toBe(true)
    const nodeOut = await manager.output(scope, nodeJob.jobId, { cursor: 0 })
    const nodeText = nodeOut?.entries.map(e => e.text).join('') ?? ''
    expect(nodeText.trim()).toBe(process.version)
  })

  it('genuinely blocks writes to Medium IL directory via OS MIC NO_WRITE_UP (control succeeds, read-only fails)', async () => {
    const scope = { tenantId: 't1', sessionId: 's-mic' }
    const controlFile = path.join(tmpDir, 'control-write.txt')
    const blockedFile = path.join(tmpDir, 'sandbox-blocked.txt')

    // Control: sandbox mode = 'none' writes successfully
    const controlJob = await manager.start({
      ...scope,
      ownerSessionId: 's-mic',
      command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(controlFile)}, 'allowed')`],
      cwd: tmpDir,
      background: false,
      env: process.env,
      sandbox: { mode: 'none' },
    })
    const controlDone = await manager.wait(scope, controlJob.jobId)
    expect(controlDone?.status).toBe('succeeded')
    expect(controlDone?.exitCode).toBe(0)
    expect(fs.readFileSync(controlFile, 'utf8')).toBe('allowed')

    // Enforced read-only sandbox: Low IL token cannot write to Medium IL tmpDir
    const blockedJob = await manager.start({
      ...scope,
      ownerSessionId: 's-mic',
      command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(blockedFile)}, 'blocked')`],
      cwd: tmpDir,
      background: false,
      env: process.env,
      sandbox: { mode: 'read-only', allowFallback: false },
    })
    const blockedDone = await manager.wait(scope, blockedJob.jobId)
    expect(blockedDone?.status).toBe('failed')
    expect(blockedDone?.exitCode).not.toBe(0)
    expect(blockedDone?.sandbox?.enforced).toBe(true)
    expect(fs.existsSync(blockedFile)).toBe(false)

    const blockedOut = await manager.output(scope, blockedJob.jobId, { cursor: 0 })
    const errText = blockedOut?.entries.map(e => e.text).join('') ?? ''
    expect(errText).toMatch(/EACCES|EPERM/i)
  })

  it('supports isolated --sandbox-temp-dir for scratch TEMP without altering workspace ACL and cleans it up on exit', async () => {
    const scope = { tenantId: 't1', sessionId: 's-temp' }
    const scratchBase = path.join(tmpDir, 'scratch-temp')
    const blockedWorkspaceFile = path.join(tmpDir, 'ws-blocked.txt')

    const job = await manager.start({
      ...scope,
      ownerSessionId: 's-temp',
      command: process.execPath,
      args: [
        '-e',
        [
          `const fs = require('node:fs'), path = require('node:path');`,
          `const p = path.join(process.env.TEMP, 'ok.txt');`,
          `fs.writeFileSync(p, 'temp-ok');`,
          `console.log('TEMP_OK:' + fs.readFileSync(p, 'utf8') + ':' + process.env.TEMP);`,
          `try { fs.writeFileSync(${JSON.stringify(blockedWorkspaceFile)}, 'no'); process.exit(2); } catch (e) { console.log('WS_BLOCKED:' + e.code); }`,
        ].join(' '),
      ],
      cwd: tmpDir,
      background: false,
      env: process.env,
      sandbox: { mode: 'restricted', allowFallback: false, sandboxTempDir: scratchBase },
    })
    const done = await manager.wait(scope, job.jobId)
    expect(done?.status).toBe('succeeded')
    expect(done?.exitCode).toBe(0)
    const out = await manager.output(scope, job.jobId, { cursor: 0 })
    const text = out?.entries.map(e => e.text).join('') ?? ''
    expect(text).toContain('TEMP_OK:temp-ok:')
    expect(text).toMatch(/WS_BLOCKED:(EACCES|EPERM)/)
    expect(fs.existsSync(blockedWorkspaceFile)).toBe(false)
    // Runner cleans up its owned temp directory on exit
    expect(fs.existsSync(scratchBase)).toBe(false)
  })

  it('kills entire process tree including grandchildren on cancel() with no orphans', async () => {
    const scope = { tenantId: 't1', sessionId: 's-tree' }
    const spawnerScript = [
      `const { spawn } = require('node:child_process');`,
      `const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });`,
      `console.log('GRANDCHILD_PID=' + grand.pid);`,
      `setInterval(() => {}, 10000);`,
    ].join(' ')

    const job = await manager.start({
      ...scope,
      ownerSessionId: 's-tree',
      command: process.execPath,
      args: ['-e', spawnerScript],
      cwd: tmpDir,
      background: true,
      env: process.env,
      sandbox: { mode: 'read-only', allowFallback: false },
    })

    let grandchildPid: number | undefined
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && grandchildPid === undefined) {
      const out = await manager.output(scope, job.jobId, { cursor: 0 })
      const text = out?.entries.map(e => e.text).join('') ?? ''
      const match = /GRANDCHILD_PID=(\d+)/.exec(text)
      if (match) {
        grandchildPid = Number(match[1])
        break
      }
      await new Promise(r => setTimeout(r, 80))
    }

    expect(grandchildPid).toBeGreaterThan(0)
    expect(isPidAlive(grandchildPid!)).toBe(true)

    const cancelled = await manager.cancel(scope, job.jobId)
    expect(cancelled?.status).toBe('cancelled')

    // Give kernel a brief moment to reap the terminated Job Object processes
    const reapDeadline = Date.now() + 4000
    while (Date.now() < reapDeadline && isPidAlive(grandchildPid!)) {
      await new Promise(r => setTimeout(r, 50))
    }
    expect(isPidAlive(grandchildPid!)).toBe(false)
  }, 15000)

  it('enforces hard mutual exclusion between sandbox and pty without breaking unsandboxed ConPTY', async () => {
    const scope = { tenantId: 't1', sessionId: 's-pty' }

    await expect(manager.start({
      ...scope,
      ownerSessionId: 's-pty',
      command: 'cmd.exe',
      args: ['/c', 'echo nope'],
      cwd: tmpDir,
      background: false,
      pty: true,
      env: process.env,
      sandbox: { mode: 'read-only', allowFallback: false },
    })).rejects.toMatchObject({
      code: 'COMMAND_SANDBOX_PTY_UNSUPPORTED',
    })

    // Also mutually exclusive even if allowFallback: true (never silently strip sandbox on pty)
    await expect(manager.start({
      ...scope,
      ownerSessionId: 's-pty',
      command: 'cmd.exe',
      args: ['/c', 'echo nope'],
      cwd: tmpDir,
      background: false,
      pty: true,
      env: process.env,
      sandbox: { mode: 'read-only', allowFallback: true },
    })).rejects.toMatchObject({
      code: 'COMMAND_SANDBOX_PTY_UNSUPPORTED',
    })

    // Verify existing unsandboxed ConPTY path still works untouched
    const ptyJob = await manager.start({
      ...scope,
      ownerSessionId: 's-pty',
      command: 'cmd.exe',
      args: ['/c', 'echo pty-still-works'],
      cwd: tmpDir,
      background: false,
      pty: true,
      env: process.env,
    })
    const ptyDone = await manager.wait(scope, ptyJob.jobId)
    expect(ptyDone?.status).toBe('succeeded')
    expect(ptyDone?.pty).toBe(true)
    const ptyOut = await manager.output(scope, ptyJob.jobId, { cursor: 0 })
    const ptyText = ptyOut?.entries.map(e => e.text).join('') ?? ''
    expect(ptyText).toContain('pty-still-works')
  }, 15000)
})
