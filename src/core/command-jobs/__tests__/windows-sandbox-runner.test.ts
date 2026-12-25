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

  it('passes --self-test with Protocol v2 AppContainer SID (S-1-15-2-*) and v1 Low IL backward compatibility', async () => {
    const resolved = resolveWindowsSandboxRunner()
    expect(fs.existsSync(resolved)).toBe(true)

    const resultV2 = await runWindowsSandboxSelfTest()
    expect(resultV2.ok).toBe(true)
    expect(resultV2.protocolVersion).toBe(2)
    expect(resultV2.backend).toBe('appcontainer')
    expect(resultV2.runner).toBe('aether-sandbox-runner')
    expect(resultV2.integritySid).toBe('S-1-16-4096')
    expect(resultV2.integrityLevel).toBe('low')
    expect(resultV2.restrictedToken).toBe(true)
    expect(resultV2.jobObject).toBe(true)
    expect(resultV2.uiLimitAll).toBe(true)
    expect(resultV2.appContainerSupported).toBe(true)
    expect(resultV2.appContainerSid).toMatch(/^S-1-15-2-/)
    expect(resultV2.workspaceWriteFsEnforced).toBe(true)
    expect(resultV2.networkIsolated).toBe(true)

    const resultV1 = await runWindowsSandboxSelfTest({ protocolVersion: 1 })
    expect(resultV1.ok).toBe(true)
    expect(resultV1.protocolVersion).toBe(1)
    expect(resultV1.backend).toBe('low-il')
    expect(resultV1.integritySid).toBe('S-1-16-4096')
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

    // Tampered runner MUST hard-fail even when allowFallback: true (never downgrade on integrity mismatch)
    await expect(manager.start({
      tenantId: 't1',
      sessionId: 's1',
      ownerSessionId: 's1',
      command: 'cmd.exe',
      args: ['/c', 'echo must-not-fallback'],
      cwd: tmpDir,
      background: false,
      env: process.env,
      sandbox: { mode: 'read-only', allowFallback: true },
    })).rejects.toMatchObject({
      code: 'COMMAND_SANDBOX_UNAVAILABLE',
      sandboxErrorCode: 'SANDBOX_INTEGRITY_MISMATCH',
    })

    // Missing (non-tampered) runner with explicit allowFallback: true records honest unenforced fallback status
    process.env.AETHER_SANDBOX_RUNNER_PATH = missingPath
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
    expect(fallbackDone?.sandbox?.fallbackReason).toContain('SANDBOX_BINARY_MISSING')
  })

  it('handles concurrent workspace-write commands sharing a deterministic profile with .git/hooks protection intact', async () => {
    const wsDir = path.join(tmpDir, 'concurrent-ws')
    const hooksDir = path.join(wsDir, '.git', 'hooks')
    fs.mkdirSync(hooksDir, { recursive: true })
    const hookFile = path.join(hooksDir, 'pre-commit')
    fs.writeFileSync(hookFile, '#!/bin/sh\necho ORIGINAL\n', 'utf8')

    const runOne = async (idx: number) => {
      const scope = { tenantId: 't1', sessionId: `s-conc-${idx}` }
      const outFile = path.join(wsDir, `worker-${idx}.txt`)
      const script = [
        `const fs = require('node:fs');`,
        `fs.writeFileSync(${JSON.stringify(outFile)}, 'OK_${idx}');`,
        `let hookBlocked = false; try { fs.writeFileSync(${JSON.stringify(hookFile)}, 'PWN_${idx}'); } catch { hookBlocked = true; }`,
        `console.log(JSON.stringify({ idx: ${idx}, hookBlocked }));`,
      ].join(' ')
      const job = await manager.start({
        ...scope,
        ownerSessionId: scope.sessionId,
        command: process.execPath,
        args: ['-e', script],
        cwd: wsDir,
        workspacePaths: [wsDir],
        background: false,
        env: process.env,
        sandbox: { mode: 'workspace-write', networkMode: 'none', allowFallback: false },
      })
      const done = await manager.wait(scope, job.jobId)
      const out = await manager.output(scope, job.jobId, { cursor: 0 })
      return { done, text: out?.entries.map(e => e.text).join('') ?? '' }
    }

    const [r1, r2] = await Promise.all([runOne(1), runOne(2)])
    expect(r1.done?.status).toBe('succeeded')
    expect(r2.done?.status).toBe('succeeded')
    expect(JSON.parse(r1.text.trim())).toEqual({ idx: 1, hookBlocked: true })
    expect(JSON.parse(r2.text.trim())).toEqual({ idx: 2, hookBlocked: true })
    expect(fs.readFileSync(path.join(wsDir, 'worker-1.txt'), 'utf8')).toBe('OK_1')
    expect(fs.readFileSync(path.join(wsDir, 'worker-2.txt'), 'utf8')).toBe('OK_2')
    expect(fs.readFileSync(hookFile, 'utf8')).toContain('ORIGINAL')
  }, 25000)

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
      mechanism: 'windows-appcontainer',
      integrityLevel: 'low',
      networkIsolated: true,
    })
    expect(cmdDone?.sandbox?.integritySid).toMatch(/^S-1-15-2-/)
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
  }, 20000)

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
  }, 20000)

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
  }, 20000)

  it('enforces selective workspace-write, .git/hooks read-only protection, and kernel network=none isolation via AppContainer v2', async () => {
    const scope = { tenantId: 't1', sessionId: 's-ac-rw' }
    const wsDir = path.join(tmpDir, 'ws')
    const outsideDir = path.join(tmpDir, 'outside')
    const hooksDir = path.join(wsDir, '.git', 'hooks')
    fs.mkdirSync(hooksDir, { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })
    const hookFile = path.join(hooksDir, 'pre-commit')
    fs.writeFileSync(hookFile, '#!/bin/sh\necho ORIGINAL\n', 'utf8')
    const insideTarget = path.join(wsDir, 'inside.txt')
    const outsideTarget = path.join(outsideDir, 'escape.txt')

    const script = [
      `const fs = require('node:fs'), net = require('node:net');`,
      `fs.writeFileSync(${JSON.stringify(insideTarget)}, 'IN_WS_OK');`,
      `let outsideErr = null; try { fs.writeFileSync(${JSON.stringify(outsideTarget)}, 'NO'); } catch (e) { outsideErr = e.code; }`,
      `let hookErr = null; try { fs.writeFileSync(${JSON.stringify(hookFile)}, 'PWN'); } catch (e) { hookErr = e.code; }`,
      `const s = net.connect({ host: '223.5.5.5', port: 53 });`,
      `s.on('connect', () => { console.log(JSON.stringify({ outsideErr, hookErr, netErr: 'CONNECTED' })); s.destroy(); process.exit(0); });`,
      `s.on('error', (e) => { console.log(JSON.stringify({ outsideErr, hookErr, netErr: e.code })); process.exit(0); });`,
    ].join(' ')

    const job = await manager.start({
      ...scope,
      ownerSessionId: 's-ac-rw',
      command: process.execPath,
      args: ['-e', script],
      cwd: wsDir,
      background: false,
      env: process.env,
      sandbox: {
        mode: 'workspace-write',
        fsMode: 'workspace-write',
        networkMode: 'none',
        writableRoots: [wsDir],
        readableRoots: [wsDir],
        allowFallback: false,
      },
    })
    const done = await manager.wait(scope, job.jobId)
    expect(done?.status).toBe('succeeded')
    expect(done?.exitCode).toBe(0)
    expect(done?.sandbox).toMatchObject({
      enforced: true,
      mechanism: 'windows-appcontainer',
      fsMode: 'workspace-write',
      networkMode: 'none',
      networkIsolated: true,
    })
    expect(done?.sandbox?.integritySid).toMatch(/^S-1-15-2-/)

    const out = await manager.output(scope, job.jobId, { cursor: 0 })
    const parsed = JSON.parse((out?.entries.map(e => e.text).join('') ?? '').trim()) as {
      outsideErr: string | null
      hookErr: string | null
      netErr: string | null
    }
    expect(fs.readFileSync(insideTarget, 'utf8')).toBe('IN_WS_OK')
    expect(fs.existsSync(outsideTarget)).toBe(false)
    expect(parsed.outsideErr).toMatch(/EACCES|EPERM/)
    expect(parsed.hookErr).toMatch(/EACCES|EPERM/)
    expect(fs.readFileSync(hookFile, 'utf8')).toContain('ORIGINAL')
    expect(parsed.netErr).toBe('EACCES')
  }, 20000)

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

  it('runs pty=true inside Windows AppContainer ConPTY without weakening sandbox isolation or breaking unsandboxed ConPTY', async () => {
    const scope = { tenantId: 't1', sessionId: 's-pty' }

    // 1) Sandboxed ConPTY: pty=true + read-only AppContainer sandbox must BOTH be enforced
    const blockedPath = path.join(tmpDir, 'pty-blocked-write.txt')
    const sandboxPtyJob = await manager.start({
      ...scope,
      ownerSessionId: 's-pty',
      command: process.execPath,
      args: [
        '-e',
        'const fs = require("node:fs"); console.log("IS_TTY=" + Boolean(process.stdout.isTTY)); try { fs.writeFileSync(process.argv[1], "nope"); console.log("WRITE=OK"); } catch (e) { console.log("WRITE=DENIED:" + e.code); }',
        blockedPath,
      ],
      cwd: tmpDir,
      background: false,
      pty: true,
      cols: 100,
      rows: 24,
      env: process.env,
      sandbox: { mode: 'read-only', allowFallback: false },
    })
    const sandboxPtyDone = await manager.wait(scope, sandboxPtyJob.jobId)
    expect(sandboxPtyDone?.status).toBe('succeeded')
    expect(sandboxPtyDone?.pty).toBe(true)
    expect(sandboxPtyDone?.cols).toBe(100)
    expect(sandboxPtyDone?.rows).toBe(24)
    expect(sandboxPtyDone?.sandbox?.enforced).toBe(true)
    expect(sandboxPtyDone?.sandbox?.mechanism).toBe('windows-appcontainer')
    const sandboxPtyOut = ((await manager.output(scope, sandboxPtyJob.jobId))?.entries ?? []).map(e => e.text).join('')
    expect(sandboxPtyOut).toContain('IS_TTY=true')
    expect(sandboxPtyOut).toContain('WRITE=DENIED:')
    expect(fs.existsSync(blockedPath)).toBe(false)

    // 2) Sandboxed ConPTY interactive stdin + live resize
    const interactivePtyJob = await manager.start({
      ...scope,
      ownerSessionId: 's-pty',
      command: process.execPath,
      args: [
        '-e',
        'process.stdin.setEncoding("utf8"); console.log("READY"); process.stdin.on("data", d => { if (d.includes("ping")) { console.log("PONG"); process.exit(0); } }); setTimeout(() => process.exit(2), 8000);',
      ],
      cwd: tmpDir,
      background: true,
      pty: true,
      cols: 90,
      rows: 28,
      env: process.env,
      sandbox: { mode: 'read-only', allowFallback: false },
    })
    const readyDeadline = Date.now() + 8000
    while (Date.now() < readyDeadline) {
      const out = ((await manager.output(scope, interactivePtyJob.jobId))?.entries ?? []).map(e => e.text).join('')
      if (out.includes('READY')) break
      await new Promise(r => setTimeout(r, 80))
    }
    const resized = await manager.resize(interactivePtyJob.jobId, 132, 40, scope)
    expect(resized.cols).toBe(132)
    expect(resized.rows).toBe(40)
    await manager.writeStdin(scope, interactivePtyJob.jobId, 'ping\r\n')
    const interactiveDone = await manager.wait(scope, interactivePtyJob.jobId)
    expect(interactiveDone?.status).toBe('succeeded')
    expect(interactiveDone?.sandbox?.enforced).toBe(true)
    const interactiveOut = ((await manager.output(scope, interactivePtyJob.jobId))?.entries ?? []).map(e => e.text).join('')
    expect(interactiveOut).toContain('PONG')

    // 3) Verify existing unsandboxed ConPTY path still works untouched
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
