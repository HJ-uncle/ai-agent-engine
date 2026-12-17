/** Real Node child processes and SQLite: interactive stdin writing, EOF, non-interactive rejection and scope isolation. */
import { createClient, type Client } from '@libsql/client'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CommandJobManager } from '../manager.js'
import { COMMAND_STDIN_MAX_BYTES, type CommandJobLaunch, type CommandJobOutput, type CommandJobScope } from '../types.js'

let fixture: string
let db: Client
let manager: CommandJobManager
const managers: CommandJobManager[] = []
const fixtureRoot = path.resolve('.e2e-tmp/command-receipts/interactive-stdin')
const scope: CommandJobScope = { tenantId: 'tenant-a', sessionId: 'root-session' }
const exactScope: CommandJobScope = { ...scope, runId: 'root-run', ownerSessionId: 'child-session', ownerRunId: 'child-run' }

function launch(script: string, overrides: Partial<CommandJobLaunch> = {}): CommandJobLaunch {
  return {
    ...scope,
    ownerSessionId: 'child-session',
    runId: 'root-run',
    ownerRunId: 'child-run',
    turnId: 'turn-1',
    toolCallId: 'tool-1',
    command: process.execPath,
    args: ['-e', script],
    cwd: fixture,
    background: true,
    timeoutMs: 10_000,
    env: { ...process.env },
    ...overrides,
  }
}

function outputText(result: CommandJobOutput | null): string {
  return result ? result.entries.map(entry => entry.text).join('') : ''
}

beforeEach(async () => {
  fs.mkdirSync(fixtureRoot, { recursive: true })
  fixture = fs.mkdtempSync(path.join(fixtureRoot, 'stdin-'))
  db = createClient({ url: `file:${path.join(fixture, 'jobs.db').replace(/\\/g, '/')}` })
  manager = new CommandJobManager({ db })
  managers.push(manager)
  await manager.initialize()
})

afterEach(async () => {
  const shutdowns = await Promise.allSettled(managers.splice(0).map(instance => instance.shutdown('test_cleanup')))
  db.close()
  const resolved = path.resolve(fixture)
  if (path.dirname(resolved) !== fixtureRoot || !path.basename(resolved).startsWith('stdin-')) throw new Error('Unsafe fixture cleanup path')
  try { fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) }
  catch (error) { if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error }
  const failedShutdown = shutdowns.find(result => result.status === 'rejected')
  if (failedShutdown?.status === 'rejected') throw failedShutdown.reason
})

afterAll(() => {
  if (fs.existsSync(fixtureRoot) && !fs.lstatSync(fixtureRoot).isSymbolicLink() && fs.readdirSync(fixtureRoot).length === 0) fs.rmdirSync(fixtureRoot)
})

describe('CommandJobManager interactive stdin', () => {
  it('writes stdin to an interactive running process, reads stdout, and closes stdin for EOF', async () => {
    const job = await manager.start(launch(`
      process.stdin.setEncoding('utf8');
      process.stdout.write('READY\\n');
      let buf = '';
      process.stdin.on('data', chunk => {
        buf += chunk;
        const lines = buf.split('\\n');
        buf = lines.pop();
        for (const line of lines) process.stdout.write('ECHO:' + line + '\\n');
      });
      process.stdin.on('end', () => {
        if (buf) process.stdout.write('TAIL:' + buf + '\\n');
        process.stdout.write('EOF\\n');
        process.exit(0);
      });
    `, { interactive: true }))
    expect(job.interactive).toBe(true)

    await expect.poll(async () => outputText(await manager.output(scope, job.jobId)), { timeout: 5_000 }).toContain('READY\n')

    const first = await manager.writeStdin(exactScope, job.jobId, 'hello\n')
    expect(first).not.toBeNull()
    expect(first).toMatchObject({ bytesWritten: 6, stdinClosed: false, job: { jobId: job.jobId, status: 'running' } })
    await expect.poll(async () => outputText(await manager.output(scope, job.jobId)), { timeout: 5_000 }).toContain('ECHO:hello\n')

    const second = await manager.writeStdin(exactScope, job.jobId, 'world', { closeStdin: true })
    expect(second).not.toBeNull()
    expect(second).toMatchObject({ bytesWritten: 5, stdinClosed: true })

    const finished = await manager.wait(exactScope, job.jobId)
    expect(finished).toMatchObject({ status: 'succeeded', exitCode: 0 })
    const all = outputText(await manager.output(scope, job.jobId))
    expect(all).toBe('READY\nECHO:hello\nTAIL:world\nEOF\n')

    await expect(manager.writeStdin(exactScope, job.jobId, 'after-exit\n')).rejects.toMatchObject({
      statusCode: 409,
      code: 'COMMAND_JOB_NOT_RUNNING',
    })
  }, 15_000)

  it('rejects writeStdin for non-interactive jobs and preserves default stdio ignore behavior', async () => {
    const job = await manager.start(launch(`
      process.stdout.write('NON_INTERACTIVE\\n');
      setInterval(() => {}, 1000);
    `))
    expect(job.interactive).toBeUndefined()
    await expect.poll(async () => outputText(await manager.output(scope, job.jobId)), { timeout: 5_000 }).toContain('NON_INTERACTIVE\n')

    await expect(manager.writeStdin(exactScope, job.jobId, 'nope\n')).rejects.toMatchObject({
      statusCode: 409,
      code: 'COMMAND_STDIN_NOT_INTERACTIVE',
    })
    await manager.cancel(exactScope, job.jobId, 'cleanup')
  }, 15_000)

  it('enforces scope isolation and 64KB input size limit', async () => {
    const job = await manager.start(launch(`
      process.stdin.resume();
      process.stdin.on('data', chunk => process.stdout.write('GOT:' + chunk.toString('utf8')));
      process.stdin.on('end', () => process.exit(0));
    `, { interactive: true }))

    const foreignScopes: CommandJobScope[] = [
      { tenantId: 'other-tenant', sessionId: scope.sessionId },
      { tenantId: scope.tenantId, sessionId: 'other-session' },
      { ...scope, runId: 'other-run' },
      { ...scope, ownerSessionId: 'sibling-session' },
      { ...scope, ownerRunId: 'sibling-run' },
    ]
    for (const foreign of foreignScopes) {
      await expect(manager.writeStdin(foreign, job.jobId, 'intruder\n')).resolves.toBeNull()
    }

    const oversized = 'a'.repeat(COMMAND_STDIN_MAX_BYTES + 1)
    await expect(manager.writeStdin(exactScope, job.jobId, oversized)).rejects.toMatchObject({
      statusCode: 400,
      code: 'COMMAND_STDIN_TOO_LARGE',
    })

    // Close stdin cleanly; subsequent writes while still running or exited must fail.
    await expect(manager.writeStdin(exactScope, job.jobId, 'ok', { closeStdin: true })).resolves.toMatchObject({
      bytesWritten: 2,
      stdinClosed: true,
    })
    const finished = await manager.wait(exactScope, job.jobId)
    expect(finished).toMatchObject({ status: 'succeeded', exitCode: 0 })
    expect(outputText(await manager.output(scope, job.jobId))).toBe('GOT:ok')
  }, 15_000)
})
