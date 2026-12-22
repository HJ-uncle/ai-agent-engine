/** Real Windows Job Object supervisor tests: detached grandchild cleanup, interactive stdin, cmd.exe verbatim quotes, env scrubbing, and SHA-256 integrity hard-fail. */
import { createClient, type Client } from '@libsql/client'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CommandJobManager } from '../manager.js'
import {
  PACKAGED_COMMAND_SUPERVISOR_SHA256,
  resetWindowsCommandSupervisorCache,
  resolveWindowsCommandSupervisor,
} from '../windows-supervisor.js'
import type { CommandJobLaunch, CommandJobOutput, CommandJobScope } from '../types.js'

const fixtureRoot = path.resolve('.e2e-tmp/command-receipts/windows-supervisor')
const scope: CommandJobScope = { tenantId: 'tenant-sup', sessionId: 'root-session' }
const exactScope: CommandJobScope = { ...scope, runId: 'root-run', ownerSessionId: 'child-session', ownerRunId: 'child-run' }

let fixture: string
let db: Client
let manager: CommandJobManager
const managers: CommandJobManager[] = []
const trackedPids = new Set<number>()

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function outputText(result: CommandJobOutput | null, stream?: 'stdout' | 'stderr'): string {
  if (!result) return ''
  return result.entries
    .filter(entry => !stream || entry.stream === stream)
    .map(entry => entry.text)
    .join('')
}

function launch(command: string, args: string[], overrides: Partial<CommandJobLaunch> = {}): CommandJobLaunch {
  return {
    ...scope,
    ownerSessionId: 'child-session',
    runId: 'root-run',
    ownerRunId: 'child-run',
    turnId: 'turn-1',
    toolCallId: 'tool-1',
    command,
    args,
    cwd: fixture,
    background: true,
    timeoutMs: 15_000,
    env: { ...process.env },
    ...overrides,
  }
}

async function waitForPidFile(name: string): Promise<number> {
  const filePath = path.join(fixture, name)
  await expect.poll(() => {
    try {
      const value = Number(fs.readFileSync(filePath, 'utf8').trim())
      return Number.isInteger(value) && value > 0 ? value : 0
    } catch {
      return 0
    }
  }, { timeout: 8_000 }).toBeGreaterThan(0)
  const pid = Number(fs.readFileSync(filePath, 'utf8').trim())
  trackedPids.add(pid)
  return pid
}

beforeEach(async () => {
  resetWindowsCommandSupervisorCache()
  fs.mkdirSync(fixtureRoot, { recursive: true })
  fixture = fs.mkdtempSync(path.join(fixtureRoot, 'sup-'))
  db = createClient({ url: `file:${path.join(fixture, 'jobs.db').replace(/\\/g, '/')}` })
  manager = new CommandJobManager({ db })
  managers.push(manager)
  await manager.initialize()
})

afterEach(async () => {
  const shutdowns = await Promise.allSettled(managers.splice(0).map(instance => instance.shutdown('test_cleanup')))
  for (const pid of trackedPids) {
    if (alive(pid)) {
      if (process.platform === 'win32') {
        spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 3_000 })
      } else {
        try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ }
      }
    }
  }
  trackedPids.clear()
  db.close()
  resetWindowsCommandSupervisorCache()
  const resolved = path.resolve(fixture)
  if (path.dirname(resolved) !== fixtureRoot || !path.basename(resolved).startsWith('sup-')) {
    throw new Error('Unsafe fixture cleanup path')
  }
  try {
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  } catch (error) {
    if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
  }
  const failedShutdown = shutdowns.find(result => result.status === 'rejected')
  if (failedShutdown?.status === 'rejected') throw failedShutdown.reason
})

afterAll(() => {
  if (fs.existsSync(fixtureRoot) && !fs.lstatSync(fixtureRoot).isSymbolicLink() && fs.readdirSync(fixtureRoot).length === 0) {
    fs.rmdirSync(fixtureRoot)
  }
})

describe.skipIf(process.platform !== 'win32')('Windows Job Object command supervisor', () => {
  it('resolves and verifies the packaged command-supervisor.exe binary', () => {
    const resolved = resolveWindowsCommandSupervisor({ requireSupervisor: true })
    expect(resolved).toBeTruthy()
    expect(resolved!.toLowerCase()).toMatch(/command-supervisor\.exe$/)
    expect(fs.existsSync(resolved!)).toBe(true)
  })

  it.each(['cancel', 'timeout'] as const)(
    'terminates an entire process tree including a detached stdio-ignored grandchild on %s',
    async mode => {
      const grandchildScript = [
        "const fs = require('node:fs');",
        "fs.writeFileSync('grandchild.pid', String(process.pid));",
        'setInterval(() => {}, 1000);',
      ].join('\n')

      const childScript = [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "fs.writeFileSync('child.pid', String(process.pid));",
        `const gc = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { detached: true, stdio: 'ignore', windowsHide: true });`,
        'gc.unref();',
        'setInterval(() => {}, 1000);',
      ].join('\n')

      const parentScript = [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "fs.writeFileSync('parent.pid', String(process.pid));",
        `spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { detached: true, stdio: 'ignore', windowsHide: true }).unref();`,
        'setInterval(() => {}, 1000);',
      ].join('\n')

      const job = await manager.start(
        launch(process.execPath, ['-e', parentScript], {
          timeoutMs: mode === 'timeout' ? 1_200 : 15_000,
        }),
      )

      const parentPid = await waitForPidFile('parent.pid')
      const childPid = await waitForPidFile('child.pid')
      const grandchildPid = await waitForPidFile('grandchild.pid')

      expect(alive(parentPid)).toBe(true)
      expect(alive(childPid)).toBe(true)
      expect(alive(grandchildPid)).toBe(true)

      const startedStopAt = Date.now()
      let finished
      if (mode === 'cancel') {
        finished = await manager.cancel(exactScope, job.jobId, 'supervisor_tree_cancel')
      } else {
        finished = await manager.wait(scope, job.jobId)
      }
      const elapsedMs = Date.now() - startedStopAt

      expect(finished?.status).toBe(mode === 'timeout' ? 'timed_out' : 'cancelled')
      // Kernel Job Object termination must clear every descendant promptly without slow WMI queries.
      expect(elapsedMs).toBeLessThan(3_000)
      expect(alive(parentPid)).toBe(false)
      expect(alive(childPid)).toBe(false)
      expect(alive(grandchildPid)).toBe(false)
    },
    20_000,
  )

  it('supports interactive stdin/stdout streaming, closeStdin EOF, and scrubs supervisor spec env', async () => {
    const script = [
      "process.stdin.setEncoding('utf8');",
      "const leaked = Object.keys(process.env).filter(k => k.toLowerCase() === 'aether_cmd_supervisor_spec');",
      "process.stdout.write('LEAKED=' + leaked.length + '\\nREADY\\n');",
      "let buf = '';",
      "process.stdin.on('data', chunk => {",
      '  buf += chunk;',
      "  const lines = buf.split('\\n');",
      '  buf = lines.pop();',
      "  for (const line of lines) process.stdout.write('GOT:' + line + '\\n');",
      '});',
      "process.stdin.on('end', () => {",
      "  if (buf) process.stdout.write('TAIL:' + buf + '\\n');",
      "  process.stdout.write('DONE\\n');",
      '  process.exit(0);',
      '});',
    ].join('\n')

    const job = await manager.start(launch(process.execPath, ['-e', script], { interactive: true }))
    expect(job.interactive).toBe(true)

    await expect
      .poll(async () => outputText(await manager.output(scope, job.jobId), 'stdout'), { timeout: 5_000 })
      .toContain('LEAKED=0\nREADY\n')

    const first = await manager.writeStdin(exactScope, job.jobId, 'alpha\n')
    expect(first).toMatchObject({ bytesWritten: 6, stdinClosed: false })
    await expect
      .poll(async () => outputText(await manager.output(scope, job.jobId), 'stdout'), { timeout: 5_000 })
      .toContain('GOT:alpha\n')

    const second = await manager.writeStdin(exactScope, job.jobId, 'omega', { closeStdin: true })
    expect(second).toMatchObject({ bytesWritten: 5, stdinClosed: true })

    const finished = await manager.wait(scope, job.jobId)
    expect(finished).toMatchObject({ status: 'succeeded', exitCode: 0 })
    const out = outputText(await manager.output(scope, job.jobId), 'stdout')
    expect(out).toContain('TAIL:omega\nDONE\n')
  }, 15_000)

  it('preserves nested quotes verbatim for cmd.exe /d /s /c commands', async () => {
    const inner = `"${process.execPath}" -e "console.log(JSON.stringify({ ok: true, text: 'hello \\"quoted\\" world', space: 'a b' }))"`
    const job = await manager.start(launch('cmd.exe', ['/d', '/s', '/c', inner]))
    const finished = await manager.wait(scope, job.jobId)
    expect(finished).toMatchObject({ status: 'succeeded', exitCode: 0 })
    const stdout = outputText(await manager.output(scope, job.jobId), 'stdout').trim()
    expect(JSON.parse(stdout)).toEqual({
      ok: true,
      text: 'hello "quoted" world',
      space: 'a b',
    })
  }, 15_000)

  it('hard-fails with COMMAND_SUPERVISOR_INTEGRITY_FAILED when the binary or sha256 file is tampered', async () => {
    const realExe = resolveWindowsCommandSupervisor({ requireSupervisor: true })!
    const fakeDir = path.join(fixture, 'tampered')
    fs.mkdirSync(fakeDir, { recursive: true })

    // 1. Tamper binary bytes while keeping valid .sha256
    const tamperedExe = path.join(fakeDir, 'command-supervisor.exe')
    const tamperedSha = path.join(fakeDir, 'command-supervisor.sha256')
    const bytes = Buffer.from(fs.readFileSync(realExe))
    bytes[bytes.length - 1] ^= 0xff
    fs.writeFileSync(tamperedExe, bytes)
    fs.writeFileSync(tamperedSha, `${PACKAGED_COMMAND_SUPERVISOR_SHA256}\n`, 'utf8')

    expect(() =>
      resolveWindowsCommandSupervisor({
        executablePath: tamperedExe,
        sha256Path: tamperedSha,
      }),
    ).toThrow(/SHA-256 mismatch/i)

    try {
      resolveWindowsCommandSupervisor({ executablePath: tamperedExe, sha256Path: tamperedSha })
      expect.unreachable('should have thrown COMMAND_SUPERVISOR_INTEGRITY_FAILED')
    } catch (error) {
      expect((error as { code?: string }).code).toBe('COMMAND_SUPERVISOR_INTEGRITY_FAILED')
    }

    // 2. End-to-end through CommandJobManager: must hard-fail and never silently fall back
    const strictManager = new CommandJobManager({
      db,
      windowsSupervisor: {
        executablePath: tamperedExe,
        sha256Path: tamperedSha,
      },
    })
    managers.push(strictManager)
    await expect(
      strictManager.start(launch(process.execPath, ['-e', "console.log('must-not-run')"])),
    ).rejects.toMatchObject({
      code: 'COMMAND_SUPERVISOR_INTEGRITY_FAILED',
    })

    // 3. Valid binary paired with a tampered .sha256 file must also hard-fail
    const cleanExe = path.join(fakeDir, 'clean-supervisor.exe')
    const badSha = path.join(fakeDir, 'clean-supervisor.sha256')
    fs.copyFileSync(realExe, cleanExe)
    fs.writeFileSync(badSha, `${'0'.repeat(64)}\n`, 'utf8')

    expect(() =>
      resolveWindowsCommandSupervisor({
        executablePath: cleanExe,
        sha256Path: badSha,
      }),
    ).toThrow(/SHA-256 mismatch/i)

    // 4. Missing binary: degrades to null when optional, hard-fails when required
    const missingExe = path.join(fakeDir, 'does-not-exist.exe')
    expect(resolveWindowsCommandSupervisor({ executablePath: missingExe, requireSupervisor: false })).toBeNull()
    expect(() =>
      resolveWindowsCommandSupervisor({ executablePath: missingExe, requireSupervisor: true }),
    ).toThrow(/missing/i)
  })
})
