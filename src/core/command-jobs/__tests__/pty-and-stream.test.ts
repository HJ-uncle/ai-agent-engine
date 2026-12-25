/**
 * Real ConPTY (node-pty), CommandOutputSubscriber throttling/UTF-8/budget protection,
 * StreamProjection __command_output_delta__ rolling liveOutput, and HTTP resize/stream SSE routes.
 */
import { createClient, type Client } from '@libsql/client'
import Fastify from 'fastify'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandJobManager, commandJobs } from '../manager.js'
import { CommandOutputSubscriber, splitUtf8Safe } from '../output-stream.js'
import type { CommandJobLaunch, CommandJobOutput, CommandJobScope, CommandJobSnapshot, CommandOutputDeltaEvent } from '../types.js'
import { CurrentTurnProjection, decodeStreamChunk } from '../../stream-pipeline/stream-projection.js'
import { StreamBus, busToIterable } from '../../stream-pipeline/stream-bus.js'
import { commandJobRoutes } from '../../../api/http/routes/command-jobs.js'
import { initDb, closeDb } from '../../../storage/sqlite/db.js'

let fixture: string
let db: Client
let manager: CommandJobManager
const managers: CommandJobManager[] = []
const fixtureRoot = path.resolve('.e2e-tmp/command-receipts/pty-and-stream')
const scope: CommandJobScope = { tenantId: 'tenant-pty', sessionId: 'session-pty' }

function launch(script: string, overrides: Partial<CommandJobLaunch> = {}): CommandJobLaunch {
  return {
    ...scope,
    ownerSessionId: scope.sessionId,
    runId: 'run-pty',
    ownerRunId: 'run-pty',
    turnId: 'turn-pty',
    toolCallId: 'tool-pty-1',
    command: process.execPath,
    args: ['-e', script],
    cwd: fixture,
    background: true,
    timeoutMs: 15_000,
    env: { ...process.env },
    ...overrides,
  }
}

function outputText(result: CommandJobOutput | null): string {
  return result ? result.entries.map(entry => entry.text).join('') : ''
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

beforeEach(async () => {
  fs.mkdirSync(fixtureRoot, { recursive: true })
  fixture = fs.mkdtempSync(path.join(fixtureRoot, 'pty-'))
  db = createClient({ url: `file:${path.join(fixture, 'jobs.db').replace(/\\/g, '/')}` })
  manager = new CommandJobManager({ db })
  managers.push(manager)
  await manager.initialize()
})

afterEach(async () => {
  const shutdowns = await Promise.allSettled(managers.splice(0).map(instance => instance.shutdown('test_cleanup')))
  db.close()
  const resolved = path.resolve(fixture)
  if (path.dirname(resolved) !== fixtureRoot || !path.basename(resolved).startsWith('pty-')) {
    throw new Error('Unsafe fixture cleanup path')
  }
  try { fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) }
  catch (error) { if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error }
  const failedShutdown = shutdowns.find(result => result.status === 'rejected')
  if (failedShutdown?.status === 'rejected') throw failedShutdown.reason
})

afterAll(() => {
  if (fs.existsSync(fixtureRoot) && !fs.lstatSync(fixtureRoot).isSymbolicLink() && fs.readdirSync(fixtureRoot).length === 0) {
    fs.rmdirSync(fixtureRoot)
  }
})

describe('CommandJobManager real PTY (ConPTY)', () => {
  it('runs with isTTY=true, echoes writeStdin, handles resize, and safely handles closeStdin', async () => {
    const script = [
      'const reportSize = (prefix) => {',
      '  if (typeof process.stdout._refreshSize === "function") process.stdout._refreshSize();',
      '  const ws = typeof process.stdout.getWindowSize === "function" ? process.stdout.getWindowSize() : [process.stdout.columns, process.stdout.rows];',
      '  process.stdout.write(prefix + "=" + process.stdout.columns + "x" + process.stdout.rows + " WS=" + ws[0] + "x" + ws[1] + "\\n");',
      '};',
      'process.stdout.write("TTY=" + Boolean(process.stdout.isTTY) + " SIZE=" + process.stdout.columns + "x" + process.stdout.rows + "\\n");',
      'let lastKey = process.stdout.columns + "x" + process.stdout.rows;',
      'const checkResize = () => {',
      '  if (typeof process.stdout._refreshSize === "function") process.stdout._refreshSize();',
      '  const key = process.stdout.columns + "x" + process.stdout.rows;',
      '  if (key !== lastKey) { lastKey = key; reportSize("RESIZED"); }',
      '};',
      'process.stdout.on("resize", checkResize);',
      'setInterval(checkResize, 50);',
      'process.stdin.setEncoding("utf8");',
      'let buf = "";',
      'process.stdin.on("data", chunk => {',
      '  buf += chunk;',
      '  if (buf.includes("PING")) {',
      '    process.stdout.write("PONG_OK\\n");',
      '    buf = "";',
      '  }',
      '  if (chunk.includes("QUIT") || chunk.includes("\\x04")) {',
      '    process.stdout.write("BYE_OK\\n");',
      '    setTimeout(() => process.exit(0), 50);',
      '  }',
      '});',
    ].join('\n')

    const deltas: CommandOutputDeltaEvent[] = []
    let completedJobStatus: string | undefined
    const job = await manager.start(launch(script, { pty: true, cols: 100, rows: 28 }))
    expect(job.pty).toBe(true)
    expect(job.interactive).toBe(true)
    expect(job.cols).toBe(100)
    expect(job.rows).toBe(28)

    const unsub = manager.subscribeOutput(job.jobId, ev => deltas.push(ev), scope, {
      flushIntervalMs: 25,
      onComplete: finalJob => { completedJobStatus = finalJob.status },
    })

    try {
      await expect.poll(async () => outputText(await manager.output(scope, job.jobId)), { timeout: 8_000 })
        .toContain('TTY=true SIZE=100x28')

      const resized = await manager.resize(job.jobId, 132, 40, scope)
      expect(resized.cols).toBe(132)
      expect(resized.rows).toBe(40)
      expect(resized.job.cols).toBe(132)
      expect(resized.job.rows).toBe(40)

      await expect.poll(async () => outputText(await manager.output(scope, job.jobId)), { timeout: 8_000 })
        .toContain('RESIZED=132x40')

      // Out-of-bounds resize clamps safely to 20..500 and 5..200
      const clamped = await manager.resize(job.jobId, 999, 2, scope)
      expect(clamped.cols).toBe(500)
      expect(clamped.rows).toBe(5)

      const writeRes = await manager.writeStdin(scope, job.jobId, 'PING\r')
      expect(writeRes).not.toBeNull()
      expect(writeRes!.bytesWritten).toBe(5)

      await expect.poll(async () => outputText(await manager.output(scope, job.jobId)), { timeout: 8_000 })
        .toContain('PONG_OK')

      // closeStdin on PTY must never throw an uncaught error; sends \x04 and returns notice
      const closeRes = await manager.writeStdin(scope, job.jobId, 'QUIT\r', { closeStdin: true })
      expect(closeRes).not.toBeNull()
      expect(closeRes!.stdinClosed).toBe(false)
      expect(closeRes!.notice).toMatch(/PTY/i)

      const finished = await manager.wait(scope, job.jobId)
      expect(finished).toMatchObject({ status: 'succeeded', exitCode: 0, pty: true })
      expect(completedJobStatus).toBe('succeeded')
      expect(deltas.length).toBeGreaterThan(0)
      expect(deltas.every(d => d.stream === 'pty' && d.pty === true && d.jobId === job.jobId)).toBe(true)
      const combinedDelta = deltas.map(d => d.delta).join('')
      expect(combinedDelta).toContain('TTY=true')
      expect(combinedDelta).toContain('PONG_OK')
      expect(combinedDelta).toContain('BYE_OK')
    } finally {
      unsub()
    }
  }, 20_000)

  it('rejects resize on non-PTY jobs with COMMAND_NOT_PTY', async () => {
    const job = await manager.start(launch('setInterval(() => {}, 1000);', { interactive: true, pty: false }))
    try {
      await expect(manager.resize(job.jobId, 80, 24, scope)).rejects.toMatchObject({
        code: 'COMMAND_NOT_PTY',
        statusCode: 409,
      })
    } finally {
      await manager.cancel(scope, job.jobId)
    }
  }, 15_000)

  it('cleanly cancels a silent PTY job and kills child process tree without leaving orphans', async () => {
    const pidFile = path.join(fixture, 'child-pid.txt')
    const script = [
      `const fs = require('node:fs');`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `setInterval(() => {}, 1000);`,
    ].join('\n')

    const job = await manager.start(launch(script, { pty: true, timeoutMs: 30_000 }))
    await expect.poll(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim().length > 0, { timeout: 8_000 }).toBe(true)
    const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true)

    const cancelled = await manager.cancel(scope, job.jobId, 'Test cancel PTY')
    expect(cancelled).toMatchObject({ status: 'cancelled' })
    await expect.poll(() => isPidAlive(childPid), { timeout: 5_000 }).toBe(false)
  }, 20_000)

  it('times out a PTY job cleanly and terminates the process tree', async () => {
    const pidFile = path.join(fixture, 'timeout-pid.txt')
    const script = [
      `const fs = require('node:fs');`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `process.stdout.write("START_TIMEOUT\\n");`,
      `setInterval(() => {}, 1000);`,
    ].join('\n')

    const job = await manager.start(launch(script, { pty: true, timeoutMs: 800 }))
    const finished = await manager.wait(scope, job.jobId)
    expect(finished).toMatchObject({ status: 'timed_out' })
    expect(finished?.error?.code).toBe('COMMAND_TIMEOUT')
    if (fs.existsSync(pidFile)) {
      const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
      if (Number.isInteger(childPid) && childPid > 0) {
        await expect.poll(() => isPidAlive(childPid), { timeout: 5_000 }).toBe(false)
      }
    }
  }, 20_000)
})

describe('CommandOutputSubscriber throttling, UTF-8 surrogate safety, and budget protection', () => {
  it('slices multibyte CJK and emoji surrogate pairs without splitting or corrupting characters', () => {
    const sample = '你好世界🚀🎉✨测试'.repeat(300)
    const chunks = splitUtf8Safe(sample, 127)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(127)
      // Round-trip through UTF-8 buffer must never produce U+FFFD replacement chars
      expect(Buffer.from(chunk, 'utf8').toString('utf8')).toBe(chunk)
      expect(chunk.includes('\uFFFD')).toBe(false)
    }
    expect(chunks.join('')).toBe(sample)
  })

  it('batches rapid small pushes within 75ms window and flushes immediately at 4KB threshold', async () => {
    const events: CommandOutputDeltaEvent[] = []
    let completed = false
    const sub = new CommandOutputSubscriber({
      jobId: 'job-batch',
      toolCallId: 'tc-1',
      listener: ev => events.push(ev),
      onComplete: () => { completed = true },
    })

    // Small pushes are batched together until 75ms window elapses
    sub.push('stdout', 'hello ', 0, 1)
    sub.push('stdout', 'world', 6, 2)
    expect(events.length).toBe(0)

    await new Promise(resolve => setTimeout(resolve, 110))
    expect(events.length).toBe(1)
    expect(events[0]).toMatchObject({
      toolCallId: 'tc-1',
      jobId: 'job-batch',
      stream: 'stdout',
      delta: 'hello world',
      offset: 0,
      seq: 2,
    })

    // Pushing >= 4KB flushes immediately without waiting for timer
    const big = 'A'.repeat(4096)
    sub.push('stdout', big, 11, 3)
    expect(events.length).toBe(2)
    expect(events[1].delta.length).toBe(4096)

    // Trailing buffered data flushes BEFORE onComplete fires
    sub.push('stdout', 'tail-end', 4107, 4)
    expect(events.length).toBe(2)
    sub.finish({
      schemaVersion: 1, jobId: 'job-batch', sessionId: 's', ownerSessionId: 's',
      version: 2, status: 'succeeded', command: 'node', args: [], cwd: '.',
      background: false, createdAt: 0, updatedAt: 0, exitCode: 0, signal: null, cursor: 4, earliestCursor: 0,
    })
    expect(completed).toBe(true)
    expect(events.length).toBe(3)
    expect(events[2].delta).toBe('tail-end')
  })

  it('enforces cumulative byte/frame budgets and accumulates droppedBytes accurately', () => {
    const events: CommandOutputDeltaEvent[] = []
    const sub = new CommandOutputSubscriber({
      jobId: 'job-flood',
      pty: true,
      flushBytes: 1024,
      maxFrameBytes: 1024,
      maxTotalBytes: 4096,
      maxTotalFrames: 4,
      listener: ev => events.push(ev),
    })

    let offset = 0
    for (let i = 1; i <= 20; i++) {
      const chunk = 'X'.repeat(1024)
      sub.push('pty', chunk, offset, i)
      offset += 1024
    }
    sub.finish({
      schemaVersion: 1, jobId: 'job-flood', sessionId: 's', ownerSessionId: 's',
      version: 2, status: 'succeeded', command: 'node', args: [], cwd: '.',
      background: false, createdAt: 0, updatedAt: 0, exitCode: 0, signal: null, cursor: 20, earliestCursor: 0,
    })

    // At most 4 data frames + 1 final droppedBytes summary frame
    expect(events.length).toBeLessThanOrEqual(5)
    const deliveredBytes = events.reduce((sum, ev) => sum + Buffer.byteLength(ev.delta, 'utf8'), 0)
    expect(deliveredBytes).toBe(4096)
    const finalEvent = events[events.length - 1]
    expect(finalEvent.droppedBytes).toBe(20 * 1024 - 4096)
    expect(finalEvent.pty).toBe(true)
  })
})

describe('StreamProjection & StreamBus commandOutputDelta integration', () => {
  it('decodes __command_output_delta__, maintains 16KB rolling liveOutput, and clears on toolResult/toolEnd', () => {
    const raw = '\x00__command_output_delta__' + JSON.stringify({
      toolCallId: 'call-1',
      jobId: 'job-1',
      stream: 'pty',
      delta: 'hello',
      offset: 0,
      seq: 1,
      pty: true,
    })
    const decoded = decodeStreamChunk(raw)
    expect(decoded).toEqual({
      commandOutputDelta: {
        toolCallId: 'call-1',
        jobId: 'job-1',
        stream: 'pty',
        delta: 'hello',
        offset: 0,
        seq: 1,
        pty: true,
      },
    })

    const projection = new CurrentTurnProjection()
    projection.apply({ toolCall: { toolCallId: 'call-1', name: 'execute_cmd' } })

    // Push 20KB of ASCII + multibyte emoji to test 16KB rolling tail
    const chunkA = 'A'.repeat(10 * 1024)
    const chunkB = '🚀'.repeat(2500) + 'TAIL_MARKER' // 10,000 + 11 bytes
    projection.apply({
      commandOutputDelta: { toolCallId: 'call-1', jobId: 'job-1', stream: 'pty', delta: chunkA, offset: 0, seq: 1, pty: true },
    })
    projection.apply({
      commandOutputDelta: { toolCallId: 'call-1', jobId: 'job-1', stream: 'pty', delta: chunkB, offset: 10240, seq: 2, pty: true },
    })

    const snapDuring = projection.snapshot()
    const liveDelta = snapDuring.find(env => 'commandOutputDelta' in env)?.commandOutputDelta as CommandOutputDeltaEvent | undefined
    expect(liveDelta).toBeDefined()
    expect(Buffer.byteLength(liveDelta!.delta, 'utf8')).toBeLessThanOrEqual(16 * 1024)
    expect(liveDelta!.delta.endsWith('TAIL_MARKER')).toBe(true)
    expect(liveDelta!.delta.includes('\uFFFD')).toBe(false)

    // toolResult clears liveOutput
    projection.apply({ toolResult: { toolCallId: 'call-1', output: 'done' } })
    const snapAfterResult = projection.snapshot()
    expect(snapAfterResult.some(env => 'commandOutputDelta' in env)).toBe(false)

    // Also verify toolEnd clears liveOutput
    projection.apply({ toolCall: { toolCallId: 'call-2', name: 'execute_cmd' } })
    projection.apply({
      commandOutputDelta: { toolCallId: 'call-2', jobId: 'job-2', stream: 'stdout', delta: 'running...', offset: 0, seq: 1 },
    })
    expect(projection.snapshot().some(env => 'commandOutputDelta' in env)).toBe(true)
    projection.apply({ toolEnd: { toolCallId: 'call-2', output: 'ended' } })
    expect(projection.snapshot().some(env => 'commandOutputDelta' in env)).toBe(false)
  })

  it('publishes transient commandOutputDelta frames to live StreamBus subscribers without polluting replay buffer', async () => {
    const bus = new StreamBus(new AbortController(), { maxReplayEvents: 16 })
    const iterable = busToIterable(bus)

    const ok = bus.publishTransient('\x00__command_output_delta__' + JSON.stringify({
      toolCallId: 'call-live',
      jobId: 'job-live',
      stream: 'stdout',
      delta: 'live-chunk',
      offset: 0,
      seq: 1,
    }))
    expect(ok).toBe(true)
    // Replay events buffer remains untouched (0 durable events)
    expect(bus.events.length).toBe(0)

    const first = await iterable.next()
    expect(first.done).toBe(false)
    expect(first.value?.id).toBe('')
    expect(decodeStreamChunk(first.value!.chunk)).toEqual({
      commandOutputDelta: {
        toolCallId: 'call-live',
        jobId: 'job-live',
        stream: 'stdout',
        delta: 'live-chunk',
        offset: 0,
        seq: 1,
      },
    })

    // Projection reflects live output until toolResult clears it
    expect(bus.snapshot().projection.some(env => 'commandOutputDelta' in env)).toBe(true)
    bus.end()
    await iterable.return?.()
  })

  it('decodes __command_job__, projects latest foreground snapshot, and clears on toolResult/toolEnd/terminal run', async () => {
    const jobV1: CommandJobSnapshot = {
      schemaVersion: 1,
      jobId: 'job-fg-1',
      sessionId: 'sess-1',
      ownerSessionId: 'sess-1',
      toolCallId: 'call-fg-1',
      version: 1,
      status: 'running',
      command: 'npm',
      args: ['test'],
      cwd: '/tmp/project',
      background: false,
      createdAt: 1000,
      updatedAt: 1000,
      exitCode: null,
      signal: null,
      cursor: 0,
      earliestCursor: 0,
    }
    const decoded = decodeStreamChunk('\x00__command_job__' + JSON.stringify(jobV1))
    expect(decoded).toEqual({ commandJob: jobV1 })

    const projection = new CurrentTurnProjection()
    projection.apply({ toolCall: { toolCallId: 'call-fg-1', name: 'execute_cmd' } })
    projection.apply({ commandJob: { ...jobV1, version: 2, updatedAt: 2000 } })
    // Stale lower-version snapshot must not overwrite newer version
    projection.apply({ commandJob: jobV1 })

    const during = projection.snapshot()
    const projectedJob = during.find(env => 'commandJob' in env)?.commandJob as CommandJobSnapshot | undefined
    expect(projectedJob?.jobId).toBe('job-fg-1')
    expect(projectedJob?.version).toBe(2)

    // toolResult clears live commandJob slot and prevents late frames from reviving it
    projection.apply({ toolResult: { toolCallId: 'call-fg-1', output: 'ok' } })
    expect(projection.snapshot().some(env => 'commandJob' in env)).toBe(false)
    projection.apply({ commandJob: { ...jobV1, version: 3, updatedAt: 3000 } })
    expect(projection.snapshot().some(env => 'commandJob' in env)).toBe(false)

    // Terminal run frame also clears live commandJob slot
    const bus = new StreamBus(new AbortController(), { maxReplayEvents: 16 })
    const jobV2 = { ...jobV1, jobId: 'job-fg-2', toolCallId: 'call-fg-2' }
    expect(bus.publishTransient('\x00__command_job__' + JSON.stringify(jobV2))).toBe(true)
    expect(bus.events.length).toBe(0)
    expect(bus.snapshot().projection.some(env => 'commandJob' in env)).toBe(true)
    await bus.publish('\x00__run__' + JSON.stringify({ runId: 'r1', status: 'cancelled' }))
    expect(bus.snapshot().projection.some(env => 'commandJob' in env)).toBe(false)
    bus.end()
  })
})

describe('HTTP /command-jobs/:jobId/resize and /stream SSE routes', () => {
  let routeFixture: string

  beforeEach(async () => {
    fs.mkdirSync(fixtureRoot, { recursive: true })
    routeFixture = fs.mkdtempSync(path.join(fixtureRoot, 'http-'))
    vi.stubEnv('DATA_DIR', path.join(routeFixture, 'http.db'))
    await initDb()
    await commandJobs.initialize()
  })

  afterEach(async () => {
    await commandJobs.shutdown('route_test_cleanup')
    closeDb()
    vi.unstubAllEnvs()
    try { fs.rmSync(routeFixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }) }
    catch (error) { if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error }
  })

  it('enforces auth/scope on POST /:jobId/resize and streams real-time SSE deltas + done on GET /:jobId/stream', async () => {
    const app = Fastify()
    app.addHook('preHandler', async request => {
      const tenant = typeof request.headers['x-tenant-id'] === 'string' ? request.headers['x-tenant-id'] : 'default'
      ;(request as unknown as { authContext?: { tenantId: string } }).authContext = { tenantId: tenant }
    })
    await app.register(commandJobRoutes)
    const address = await app.listen({ port: 0, host: '127.0.0.1' })

    try {
      const routeScope: CommandJobScope = { tenantId: 'tenant-http', sessionId: 'sess-http' }
      const script = [
        'process.stdout.write("BOOT_HTTP\\n");',
        'let last = process.stdout.columns + "x" + process.stdout.rows;',
        'const check = () => {',
        '  if (typeof process.stdout._refreshSize === "function") process.stdout._refreshSize();',
        '  const next = process.stdout.columns + "x" + process.stdout.rows;',
        '  if (next !== last) {',
        '    last = next;',
        '    process.stdout.write("HTTP_RESIZED=" + next + "\\n");',
        '    setTimeout(() => process.exit(0), 120);',
        '  }',
        '};',
        'process.stdout.on("resize", check);',
        'setInterval(check, 50);',
      ].join('\n')

      const job = await commandJobs.start({
        ...routeScope,
        ownerSessionId: routeScope.sessionId,
        command: process.execPath,
        args: ['-e', script],
        cwd: routeFixture,
        background: true,
        pty: true,
        cols: 90,
        rows: 25,
        timeoutMs: 15_000,
        env: { ...process.env },
      })

      // Non-PTY job rejects POST /:jobId/resize with 409 COMMAND_NOT_PTY
      const nonPtyJob = await commandJobs.start({
        ...routeScope,
        ownerSessionId: routeScope.sessionId,
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000);'],
        cwd: routeFixture,
        background: true,
        pty: false,
        timeoutMs: 15_000,
        env: { ...process.env },
      })
      try {
        const nonPtyResize = await app.inject({
          method: 'POST',
          url: `/command-jobs/${nonPtyJob.jobId}/resize`,
          headers: { 'x-tenant-id': routeScope.tenantId },
          payload: { sessionId: routeScope.sessionId, cols: 100, rows: 30 },
        })
        expect(nonPtyResize.statusCode).toBe(409)
        expect((nonPtyResize.json() as { metadata?: { code?: string } }).metadata?.code).toBe('COMMAND_NOT_PTY')
      } finally {
        await commandJobs.cancel(routeScope, nonPtyJob.jobId)
      }

      // Wrong tenant/session rejected with 404
      const deniedResize = await app.inject({
        method: 'POST',
        url: `/command-jobs/${job.jobId}/resize`,
        headers: { 'x-tenant-id': 'other-tenant' },
        payload: { sessionId: routeScope.sessionId, cols: 110, rows: 32 },
      })
      expect(deniedResize.statusCode).toBe(404)

      const deniedStream = await app.inject({
        method: 'GET',
        url: `/command-jobs/${job.jobId}/stream?sessionId=wrong-session`,
        headers: { 'x-tenant-id': routeScope.tenantId },
      })
      expect(deniedStream.statusCode).toBe(404)

      // Connect real HTTP SSE client to /command-jobs/:jobId/stream
      const sseTextPromise = new Promise<string>((resolve, reject) => {
        const req = http.request(
          `${address}/command-jobs/${job.jobId}/stream?sessionId=${encodeURIComponent(routeScope.sessionId)}&offset=0`,
          { method: 'GET', headers: { 'x-tenant-id': routeScope.tenantId } },
          res => {
            expect(res.statusCode).toBe(200)
            expect(res.headers['content-type']).toContain('text/event-stream')
            let body = ''
            res.setEncoding('utf8')
            res.on('data', chunk => { body += chunk })
            res.on('end', () => resolve(body))
            res.on('error', reject)
          },
        )
        req.on('error', reject)
        req.end()
      })

      await expect.poll(async () => outputText(await commandJobs.output(routeScope, job.jobId)), { timeout: 8_000 })
        .toContain('BOOT_HTTP')

      // Trigger resize via HTTP route, which prints HTTP_RESIZED=110x32 and exits cleanly
      const okResize = await app.inject({
        method: 'POST',
        url: `/command-jobs/${job.jobId}/resize`,
        headers: { 'x-tenant-id': routeScope.tenantId },
        payload: { sessionId: routeScope.sessionId, cols: 110, rows: 32 },
      })
      expect(okResize.statusCode).toBe(200)
      const resizeJson = okResize.json() as { data: { cols: number; rows: number } }
      expect(resizeJson.data.cols).toBe(110)
      expect(resizeJson.data.rows).toBe(32)

      const sseBody = await sseTextPromise
      expect(sseBody).toContain('commandOutputDelta')
      expect(sseBody).toContain('BOOT_HTTP')
      expect(sseBody).toContain('HTTP_RESIZED=110x32')
      expect(sseBody).toContain('event: done')
    } finally {
      await app.close()
    }
  }, 25_000)
})
