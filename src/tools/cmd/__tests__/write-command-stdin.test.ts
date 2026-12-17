/** End-to-end tool tests for execute_cmd(interactive=true) + write_command_stdin + registry exposure. */
import fs from 'node:fs'
import path from 'node:path'
import { createClient, type Client } from '@libsql/client'
import { pino } from 'pino'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../core/agent-context/index.js'
import { commandJobs, COMMAND_STDIN_MAX_BYTES, type CommandJobSnapshot } from '../../../core/command-jobs/index.js'
import * as database from '../../../storage/sqlite/db.js'
import { up } from '../../../storage/sqlite/migrations/011_add_security_and_perf.js'
import { clearSecurityMode, policyEngine, setSecurityMode } from '../../../security/policy-engine.js'
import { auditLogStore } from '../../../security/audit-log.js'
import { skillsRegistry } from '../../../skills/index.js'
import { createToolRegistry } from '../../registry-factory.js'
import { cmdTool, commandJobScope } from '../cmd-tool.js'
import { cancelCommandTool, commandOutputTool, writeCommandStdinTool } from '../job-tools.js'

let db: Client
let fixture: string
let ctx: AgentContext
const fixtureRoot = path.resolve('.e2e-tmp/command-receipts/interactive-tool')
const jobOf = (result: { metadata?: Record<string, unknown> }) => result.metadata!.commandJob as CommandJobSnapshot
const logOf = (result: { output: string }): string => JSON.parse(result.output).entries.map((entry: { text: string }) => entry.text).join('')

beforeEach(async () => {
  fs.mkdirSync(fixtureRoot, { recursive: true })
  fixture = fs.mkdtempSync(path.join(fixtureRoot, 'aether-stdin-tool-'))
  db = createClient({ url: 'file::memory:' })
  vi.spyOn(database, 'getDb').mockReturnValue(db)
  vi.spyOn(auditLogStore, 'append').mockResolvedValue(undefined)
  await up(db)
  await policyEngine.resetDefaults()
  ctx = {
    tenantId: 'command-stdin-tools',
    sessionId: path.basename(fixture),
    rootRunId: 'root-run',
    turnId: 'turn',
    currentToolCallId: 'launch-tool',
    workspaceDir: fixture,
    scratchDir: fixture,
    cwd: fixture,
    projectRoot: fixture,
    workspacePaths: [fixture],
    toolProfile: 'code',
    logger: pino({ level: 'silent' }),
  } as AgentContext
  setSecurityMode(ctx.tenantId, ctx.sessionId, 'full-access')
})

afterEach(async () => {
  await commandJobs.cancelScope(commandJobScope(ctx), 'test_cleanup')
  clearSecurityMode(ctx.tenantId, ctx.sessionId)
  db.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (path.dirname(fixture) !== fixtureRoot || !path.basename(fixture).startsWith('aether-stdin-tool-')) throw new Error('Unsafe cleanup path')
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
})

afterAll(() => {
  if (fs.existsSync(fixtureRoot) && !fs.lstatSync(fixtureRoot).isSymbolicLink() && fs.readdirSync(fixtureRoot).length === 0) fs.rmdirSync(fixtureRoot)
})

describe('write_command_stdin tool and interactive execute_cmd', () => {
  it('writes stdin to an interactive background command, reads echoed output, and closes stdin for EOF', async () => {
    const scriptFile = path.join(fixture, 'echo-stdin.cjs')
    fs.writeFileSync(scriptFile, `
      process.stdin.setEncoding('utf8');
      process.stdout.write('BOOT\\n');
      process.stdin.on('data', chunk => process.stdout.write('IN:' + chunk));
      process.stdin.on('end', () => { process.stdout.write('DONE\\n'); process.exit(0); });
    `)

    const started = await cmdTool.execute({
      command: process.execPath,
      args: [scriptFile],
      background: true,
      interactive: true,
    }, ctx)
    expect(started.success).toBe(true)
    const job = jobOf(started)
    expect(job.interactive).toBe(true)

    await expect.poll(async () => {
      const read = await commandOutputTool.execute({ jobId: job.jobId, cursor: 0 }, ctx)
      return read.success ? logOf(read) : ''
    }, { timeout: 5_000 }).toContain('BOOT\n')

    const write1 = await writeCommandStdinTool.execute({ jobId: job.jobId, input: 'ping\n' }, ctx)
    expect(write1.success).toBe(true)
    expect(JSON.parse(write1.output)).toMatchObject({
      type: 'command_stdin_result',
      version: 1,
      jobId: job.jobId,
      bytesWritten: 5,
      stdinClosed: false,
    })

    await expect.poll(async () => {
      const read = await commandOutputTool.execute({ jobId: job.jobId, cursor: 0 }, ctx)
      return read.success ? logOf(read) : ''
    }, { timeout: 5_000 }).toContain('IN:ping\n')

    const write2 = await writeCommandStdinTool.execute({ jobId: job.jobId, input: 'bye\n', closeStdin: true }, ctx)
    expect(write2.success).toBe(true)
    expect(JSON.parse(write2.output)).toMatchObject({ bytesWritten: 4, stdinClosed: true })

    await expect.poll(async () => (await commandJobs.get(commandJobScope(ctx), job.jobId))?.status, { timeout: 5_000 }).toBe('succeeded')
    const finalRead = await commandOutputTool.execute({ jobId: job.jobId, cursor: 0 }, ctx)
    expect(finalRead.success).toBe(true)
    expect(logOf(finalRead)).toBe('BOOT\nIN:ping\nIN:bye\nDONE\n')
  }, 15_000)

  it('rejects writing to non-interactive jobs, oversized input, invalid args, and foreign scopes', async () => {
    const idleFile = path.join(fixture, 'idle.cjs')
    fs.writeFileSync(idleFile, "process.stdout.write('IDLE\\n'); setInterval(() => {}, 1000);")

    // Default execute_cmd stays non-interactive.
    const nonInteractive = await cmdTool.execute({ command: process.execPath, args: [idleFile], background: true }, ctx)
    expect(nonInteractive.success).toBe(true)
    const nonInteractiveJob = jobOf(nonInteractive)
    expect(nonInteractiveJob.interactive).toBeUndefined()

    const denied = await writeCommandStdinTool.execute({ jobId: nonInteractiveJob.jobId, input: 'hello\n' }, ctx)
    expect(denied).toMatchObject({ success: false, error: 'COMMAND_STDIN_NOT_INTERACTIVE' })
    await cancelCommandTool.execute({ jobId: nonInteractiveJob.jobId }, ctx)

    // Interactive job enforces scope isolation and input validation.
    const childCtx = { ...ctx, rootSessionId: ctx.sessionId, sessionId: 'child-owner', runId: 'child-run' }
    setSecurityMode(childCtx.tenantId, childCtx.sessionId, 'full-access')
    try {
      const owned = await cmdTool.execute({
        command: process.execPath,
        args: [idleFile],
        background: true,
        interactive: true,
      }, childCtx)
      const ownedJob = jobOf(owned)

      for (const foreign of [
        { ...ctx, sessionId: 'foreign-session' },
        { ...childCtx, sessionId: 'sibling-owner' },
        { ...childCtx, runId: 'sibling-run' },
      ]) {
        const res = await writeCommandStdinTool.execute({ jobId: ownedJob.jobId, input: 'x\n' }, foreign)
        expect(res).toMatchObject({ success: false, error: 'COMMAND_JOB_NOT_FOUND' })
      }

      const invalidArgs = await writeCommandStdinTool.execute({ jobId: ownedJob.jobId, input: 123 as unknown as string }, childCtx)
      expect(invalidArgs).toMatchObject({ success: false, error: 'COMMAND_INVALID_ARGUMENTS' })

      const invalidInteractive = await cmdTool.execute({
        command: process.execPath,
        args: ['-v'],
        interactive: 'yes' as unknown as boolean,
      }, childCtx)
      expect(invalidInteractive).toMatchObject({ success: false, error: 'COMMAND_INVALID_ARGUMENTS' })

      const tooLarge = await writeCommandStdinTool.execute({
        jobId: ownedJob.jobId,
        input: 'z'.repeat(COMMAND_STDIN_MAX_BYTES + 1),
      }, childCtx)
      expect(tooLarge).toMatchObject({ success: false, error: 'COMMAND_STDIN_TOO_LARGE' })

      await cancelCommandTool.execute({ jobId: ownedJob.jobId }, ctx)
    } finally {
      clearSecurityMode(childCtx.tenantId, childCtx.sessionId)
    }
  }, 15_000)

  it('registers write_command_stdin in both general and code tool registries as a serial tool', async () => {
    vi.spyOn(skillsRegistry, 'getSkills').mockReturnValue([])
    for (const toolProfile of ['general', 'code'] as const) {
      const { registry } = await createToolRegistry({ toolProfile, allowedMcpServers: [], memoryScopes: [] })
      expect(registry.has('write_command_stdin')).toBe(true)
      expect(registry.executionMode('write_command_stdin', {})).toBe('serial')
      const cmdDef = registry.list().find(tool => tool.name === 'execute_cmd')
      expect(cmdDef?.parameters?.properties).toHaveProperty('interactive')
    }
  })
})
