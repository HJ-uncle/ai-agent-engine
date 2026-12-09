import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClient, type Client } from '@libsql/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as database from '../sqlite/db.js'
import { RootRunStore } from './index.js'
import { createConversationHistory } from '../conversation/factory.js'
import { withHistoryLock, bindHistoryGeneration, invalidateSessionHistory } from '../conversation/serialization.js'
import type { DeferredToolCall } from '../../core/agent-context/types.js'

let fixture: string
let db: Client
let store: RootRunStore
beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-d3-runs-'))
  vi.stubEnv('DATA_DIR', path.join(fixture, 'agent.db'))
  vi.stubEnv('HISTORY_BACKEND', 'jsonl')
  db = createClient({ url: `file:${path.join(fixture, 'agent.db')}` })
  vi.spyOn(database, 'getDb').mockImplementation(() => db)
  store = new RootRunStore()
})
afterEach(() => {
  db.close(); vi.restoreAllMocks(); vi.unstubAllEnvs()
  try { fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error }
})

const pending = { requestId: 'approve-1', toolCallId: 'approve-1', kind: 'permission' as const,
  toolName: 'execute_cmd', args: { command: 'node', args: ['--version'] }, question: 'Run command?' }

describe('durable root run identity and pending claims', () => {
  it('merges first output with a terminal estimated-token sample and accepts only exact retries', async () => {
    const run = await store.create('tenant', 'output-metrics', 'model-A', [], {})
    const first = (await store.recordOutputMetrics('tenant', 'output-metrics', run.runId, { firstOutputMs: 125.5, measuredAt: 1000 }))!
    expect(first.outputMetrics).toEqual({ schemaVersion: 1, reporter: 'aether-renderer', firstOutputMs: 125.5, measuredAt: 1000 })
    const retry = (await store.recordOutputMetrics('tenant', 'output-metrics', run.runId, { firstOutputMs: 125.5, measuredAt: 1100 }))!
    expect(retry).toEqual(first)
    await store.update('tenant', run.runId, { status: 'succeeded' })
    const settledVersion = (await store.get('tenant', run.runId))!.version
    const complete = (await store.recordOutputMetrics('tenant', 'output-metrics', run.runId, {
      firstOutputMs: 125.5, sampleTokens: 48, sampleDurationMs: 1250, measuredAt: 2000,
    }))!
    expect(complete).toMatchObject({ status: 'succeeded', version: settledVersion + 1, outputMetrics: {
      schemaVersion: 1, reporter: 'aether-renderer', firstOutputMs: 125.5, sampleTokens: 48, sampleDurationMs: 1250, measuredAt: 2000,
    } })
    expect((await store.list('tenant', 'output-metrics'))[0].outputMetrics).toEqual(complete.outputMetrics)
    expect(await store.recordOutputMetrics('tenant', 'output-metrics', run.runId, {
      firstOutputMs: 125.5, sampleTokens: 48, sampleDurationMs: 1250, measuredAt: 2000,
    })).toEqual(complete)
    // A delayed first-output write cannot erase the terminal sample or change measuredAt/version.
    expect(await store.recordOutputMetrics('tenant', 'output-metrics', run.runId, { firstOutputMs: 125.5, measuredAt: 9999 })).toEqual(complete)
    await expect(store.recordOutputMetrics('tenant', 'output-metrics', run.runId, { firstOutputMs: 999, measuredAt: 10_000 }))
      .rejects.toMatchObject({ code: 'OUTPUT_METRICS_CONFLICT' })
    expect((await store.get('tenant', run.runId))!.outputMetrics).toEqual(complete.outputMetrics)
  })

  it('isolates output observations by session and run and forgets deleted runs', async () => {
    const first = await store.create('tenant', 'output-isolation', 'model-A', [], {})
    const other = await store.create('tenant', 'output-other', 'model-A', [], {})
    await expect(store.recordOutputMetrics('tenant', 'output-other', first.runId, { firstOutputMs: 1, measuredAt: 2 })).resolves.toBeNull()
    await expect(store.recordOutputMetrics('other', 'output-isolation', first.runId, { firstOutputMs: 1, measuredAt: 2 })).resolves.toBeNull()
    await store.recordOutputMetrics('tenant', 'output-isolation', first.runId, { firstOutputMs: 20, measuredAt: 100 })
    expect((await store.get('tenant', other.runId))!.outputMetrics).toBeUndefined()
    await expect(store.recordOutputMetrics('tenant', 'output-isolation', first.runId, { sampleTokens: 4, measuredAt: 100 }))
      .rejects.toMatchObject({ code: 'OUTPUT_METRICS_INVALID' })
    await store.deleteTurns('tenant', 'output-isolation', [first.turnId])
    expect(await store.recordOutputMetrics('tenant', 'output-isolation', first.runId, { firstOutputMs: 20, measuredAt: 100 })).toBeNull()
  })

  it('rejects competing turns and assigns distinct stable IDs to repeated user text', async () => {
    const first = await store.create('tenant', 'session', 'model-A', ['workspace-A'], { message: '继续', model: 'model-A' })
    await expect(store.create('tenant', 'session', 'model-B', [], { message: '继续' })).rejects.toThrow('already has')
    await store.update('tenant', first.runId, { status: 'succeeded' })
    const second = await store.create('tenant', 'session', 'model-A', [], { message: '继续' })
    expect(second.seq).toBeGreaterThan(first.seq)
    expect(new Set([first.runId, first.turnId, first.userMessageId, second.runId, second.turnId, second.userMessageId]).size).toBe(6)
    await store.deleteTurns('tenant', 'session', [second.turnId])
    expect((await store.list('tenant', 'session')).map(run => run.turnId)).toEqual([first.turnId])
  })

  it('atomically accepts one approval, rejects conflicting or foreign answers, and never persists credentials', async () => {
    const run = await store.create('tenant', 'session', 'model-A', ['workspace-A'], {
      model: 'model-A', modelApiKey: 'SECRET-1', extraHeaders: { authorization: 'SECRET-2' },
      metadata: { apiKey: 'SECRET-3', harmless: 'retained' }, workspacePaths: ['workspace-A'],
    })
    await store.pending('tenant', run.runId, pending)
    await expect(store.answer('other', 'session', run.runId, pending.requestId, pending.toolCallId, pending.toolName, 'approved')).rejects.toThrow('not found')
    await expect(store.answer('tenant', 'other', run.runId, pending.requestId, pending.toolCallId, pending.toolName, 'approved')).rejects.toThrow('not found')
    const claims = await Promise.all([1, 2, 3].map(() => store.answer('tenant', 'session', run.runId, pending.requestId, pending.toolCallId, pending.toolName, 'approved')))
    expect(claims.filter(claim => !claim.duplicate)).toHaveLength(1)
    await expect(store.answer('tenant', 'session', run.runId, pending.requestId, pending.toolCallId, pending.toolName, 'rejected')).rejects.toThrow('differently')
    expect((await store.get('tenant', run.runId))?.request).toEqual({ model: 'model-A', metadata: { harmless: 'retained' }, workspacePaths: ['workspace-A'] })
    expect(JSON.stringify((await db.execute('SELECT state FROM root_runs')).rows)).not.toContain('SECRET')
    expect((await store.list('tenant', 'session'))[0]).not.toHaveProperty('request')
  })

  it('accepts only canonical source-change choices and never treats them as ordinary approvals', async () => {
    const action = { type: 'source_change', protocolVersion: 1, phase: 'write', operation: 'write_file', root: '/workspace',
      before: { protocolVersion: 1, kind: 'files', root: '/workspace', files: [], capturedAt: 1 },
      after: { protocolVersion: 1, kind: 'files', root: '/workspace', files: [], capturedAt: 2 }, changes: [],
      choices: ['pause', 'skip'], defaultChoice: 'pause', reason: 'changed', risk: 'external-source-change' } as const
    const acceptedRun = await store.create('tenant', 'source-accepted', 'model-A', [], {})
    const acceptedPending = { ...pending, requestId: 'source-accepted', toolCallId: 'source-accepted', pendingAction: action }
    await store.pending('tenant', acceptedRun.runId, acceptedPending)
    await expect(store.answer('tenant', 'source-accepted', acceptedRun.runId, acceptedPending.requestId, acceptedPending.toolCallId, acceptedPending.toolName, 'skip')).resolves.toMatchObject({ duplicate: false })

    for (const output of ['approved', 'rejected', 'rebuild']) {
      const run = await store.create('tenant', `source-${output}`, 'model-A', [], {})
      const item = { ...pending, requestId: `source-${output}`, toolCallId: `source-${output}`, pendingAction: action }
      await store.pending('tenant', run.runId, item)
      await expect(store.answer('tenant', `source-${output}`, run.runId, item.requestId, item.toolCallId, item.toolName, output)).rejects.toMatchObject({ statusCode: 400 })
    }
    const malformed = await store.create('tenant', 'source-malformed', 'model-A', [], {})
    const malformedPending = { ...pending, requestId: 'source-malformed', toolCallId: 'source-malformed', pendingAction: { ...action, choices: ['skip', 'skip'] } }
    await store.pending('tenant', malformed.runId, malformedPending)
    await expect(store.answer('tenant', 'source-malformed', malformed.runId, malformedPending.requestId, malformedPending.toolCallId, malformedPending.toolName, 'skip')).rejects.toMatchObject({ statusCode: 400 })
  })

  it('survives reopening: waiting can be answered but prior running work is interrupted without reexecution', async () => {
    const running = await store.create('tenant', 'running', 'model-A', [], {})
    const waiting = await store.create('tenant', 'waiting', 'model-A', ['workspace-A'], { model: 'model-A', memoryScope: 'session', thinkingMode: 'medium', skills: [], mcpServers: ['mcp-A'], utilityModel: '' })
    await store.update('tenant', waiting.runId, { actualModelId: 'fallback-B' })
    await store.pending('tenant', waiting.runId, pending)
    db.close()
    db = createClient({ url: `file:${path.join(fixture, 'agent.db')}` })
    store = new RootRunStore()
    await store.initialize()
    expect(await store.get('tenant', running.runId)).toMatchObject({ status: 'interrupted', error: { code: 'ENGINE_RESTARTED' } })
    expect(await store.get('tenant', waiting.runId)).toMatchObject({ status: 'waiting', modelId: 'model-A', actualModelId: 'fallback-B',
      request: { model: 'model-A', memoryScope: 'session', thinkingMode: 'medium', skills: [], mcpServers: ['mcp-A'], utilityModel: '' }, workspacePaths: ['workspace-A'], pending: [{ status: 'pending' }] })
    const accepted = await store.answer('tenant', 'waiting', waiting.runId, pending.requestId, pending.toolCallId, pending.toolName, 'approved')
    expect(accepted).toMatchObject({ duplicate: false, run: { status: 'running', modelId: 'model-A', actualModelId: 'fallback-B',
      turnId: waiting.turnId, userMessageId: waiting.userMessageId,
      requestConfig: { memoryScope: 'session', thinkingMode: 'medium', skills: [], mcpServers: ['mcp-A'], utilityModel: '' } } })
  })

  it('publishes only safe requested composer values and preserves omitted versus explicitly empty resources', async () => {
    const run = await store.create('tenant', 'session', 'model-A', [], {
      agentId: 'agent-A', thinkingMode: false, subagentModel: 'sub-A', utilityModel: '',
      skills: [], mcpServers: ['mcp-A'], memoryScope: 'off',
      modelBaseUrl: 'https://SECRET-endpoint', systemPrompt: 'SECRET-system',
      inlineSkills: [{ name: 'SECRET-inline', content: 'SECRET-body' }],
      inlineAgents: [{ apiKey: 'SECRET-key', prompt: 'SECRET-prompt' }], metadata: { harmless: 'SECRET-metadata' },
    })
    expect(run.requestConfig).toEqual({ agentId: 'agent-A', thinkingMode: false, subagentModel: 'sub-A', utilityModel: '', skills: [], mcpServers: ['mcp-A'], memoryScope: 'off' })
    expect(run.requestConfig).not.toHaveProperty('knowledgeBases')
    expect(JSON.stringify(run)).not.toContain('SECRET')
    // A persisted unsolicited public config must not bypass the private-request whitelist.
    await store.update('tenant', run.runId, { requestConfig: { knowledgeBases: ['injected'] }, status: 'succeeded' })
    expect((await store.list('tenant', 'session'))[0].requestConfig).toEqual(run.requestConfig)
    const next = await store.create('tenant', 'session', 'model-A', [], { knowledgeBases: [], thinkingMode: true })
    expect(next.requestConfig).toEqual({ knowledgeBases: [], thinkingMode: true })
    expect(next.requestConfig).not.toHaveProperty('skills')
    expect(next.requestConfig).not.toHaveProperty('memoryScope')
  })

  it('persists compaction progress for replay and clears stale running progress on restart without changing a finished task outcome', async () => {
    const active = await store.create('tenant', 'active-compaction', 'model-A', [], {})
    const finished = await store.create('tenant', 'finished-compaction', 'model-A', [], {})
    const priorFinishedAt = Date.now() - 1000
    const progress = { phase: 'running' as const, startedAt: Date.now() - 500, beforeTokens: 110_000 }
    await store.update('tenant', active.runId, { compaction: progress })
    await store.update('tenant', finished.runId, { status: 'succeeded', compaction: progress })
    // Persist an older completion time to verify recovery changes only progress.
    await db.execute({ sql: 'UPDATE root_runs SET state=json_set(state,\'$.finishedAt\',?) WHERE run_id=?', args: [priorFinishedAt, finished.runId] })
    const before = (await store.list('tenant', 'finished-compaction'))[0]
    expect(before.compaction).toEqual(progress)
    db.close()
    db = createClient({ url: `file:${path.join(fixture, 'agent.db')}` })
    store = new RootRunStore()
    await store.initialize()
    const recovered = (await store.list('tenant', 'finished-compaction'))[0]
    expect(recovered).toMatchObject({ status: 'succeeded', finishedAt: priorFinishedAt, version: before.version + 1,
      compaction: { ...progress, phase: 'failed', finishedAt: expect.any(Number), error: expect.stringContaining('Engine restarted') } })
    expect(recovered.error).toBeUndefined()
    expect(await store.get('tenant', active.runId)).toMatchObject({ status: 'interrupted', error: { code: 'ENGINE_RESTARTED' },
      compaction: { ...progress, phase: 'failed', error: expect.stringContaining('original history was preserved') } })
    const version = recovered.version
    await store.initialize()
    expect((await store.list('tenant', 'finished-compaction'))[0].version).toBe(version)
  })

  it('keeps the execution completion time through running, successful and failed compaction maintenance updates', async () => {
    let clock = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const run = await store.create('tenant', 'maintenance-time', 'model-A', [], {})
    clock += 100
    const completed = (await store.update('tenant', run.runId, { status: 'succeeded' }))!
    const completedAt = clock
    expect(completed.finishedAt).toBe(completedAt)
    let previousVersion = completed.version
    const startedAt = completedAt + 50
    for (const phase of ['running', 'succeeded', 'failed'] as const) {
      clock += 100
      const updated = (await store.update('tenant', run.runId, { compaction: {
        phase, startedAt, beforeTokens: 95_000,
        ...(phase === 'running' ? {} : { finishedAt: clock }),
        ...(phase === 'succeeded' ? { afterTokens: 15_000 } : {}),
        ...(phase === 'failed' ? { error: 'Synthetic compaction failure' } : {}),
      } }))!
      expect(updated).toMatchObject({ status: 'succeeded', finishedAt: completedAt, updatedAt: clock,
        version: previousVersion + 1, compaction: { phase, startedAt } })
      expect(updated.error).toBeUndefined()
      expect((await store.list('tenant', 'maintenance-time'))[0]).toEqual(updated)
      previousVersion = updated.version
    }
    // Old terminal rows without a completion timestamp are healed only once.
    await db.execute({ sql: 'UPDATE root_runs SET state=json_remove(state,\'$.finishedAt\') WHERE run_id=?', args: [run.runId] })
    clock += 100
    const repaired = (await store.update('tenant', run.runId, { compaction: { phase: 'running', startedAt: clock } }))!
    expect(repaired.finishedAt).toBe(clock)
    const repairedAt = clock
    clock += 100
    expect((await store.update('tenant', run.runId, { compaction: { phase: 'succeeded', startedAt: repairedAt, finishedAt: clock } }))!.finishedAt).toBe(repairedAt)
  })

  it.each([true, false, 'low', 'medium', 'high'] as const)('retains exact thinking value %s through pending approval', async thinkingMode => {
    const run = await store.create('tenant', 'session', 'model-A', [], { thinkingMode, memoryScope: 'session' })
    await store.pending('tenant', run.runId, pending)
    const answered = await store.answer('tenant', 'session', run.runId, pending.requestId, pending.toolCallId, pending.toolName, 'approved')
    expect(answered.run.requestConfig).toEqual({ thinkingMode, memoryScope: 'session' })
    expect((await store.get('tenant', run.runId))?.request).toEqual({ thinkingMode, memoryScope: 'session' })
  })

  it('prevents an old waiting attempt from overwriting an immediate answer or cancellation', async () => {
    const run = await store.create('tenant', 'session', 'model-A', [], {})
    const attemptId = (await store.get('tenant', run.runId))!.attemptId
    await store.pending('tenant', run.runId, pending, attemptId)
    await store.answer('tenant', 'session', run.runId, pending.requestId, pending.toolCallId, pending.toolName, 'approved')
    expect(await store.update('tenant', run.runId, { status: 'waiting' }, attemptId)).toBeNull()
    expect((await store.get('tenant', run.runId))!.status).toBe('running')
    await store.update('tenant', run.runId, { status: 'cancelled' })
    expect(await store.update('tenant', run.runId, { status: 'waiting' })).toBeNull()
    expect((await store.get('tenant', run.runId))!.status).toBe('cancelled')
  })

  it('records multi-pending answers step-by-step and resumes only the current parked batch once all items are answered', async () => {
    const run = await store.create('tenant', 'multi-pending-session', 'model-A', ['workspace-A'], { model: 'model-A' })
    const initialAttempt = (await store.get('tenant', run.runId))!.attemptId
    const p1 = { ...pending, requestId: 'cmd-1', toolCallId: 'cmd-1' }
    const p2 = { requestId: 'ask-1', toolCallId: 'ask-1', kind: 'ask' as const, toolName: 'ask_user', args: { question: 'Q1', options: [{ label: 'A' }, { label: 'B' }] }, question: 'Q1' }
    const p3 = { requestId: 'ask-2', toolCallId: 'ask-2', kind: 'ask' as const, toolName: 'ask_user', args: { question: 'Q2', options: [{ label: 'C' }, { label: 'D' }] }, question: 'Q2' }

    const parked = await store.pending('tenant', run.runId, [p1, p2, p3], initialAttempt)
    expect(parked?.status).toBe('waiting')
    expect(parked?.pending.map(item => item.requestId)).toEqual(['cmd-1', 'ask-1', 'ask-2'])
    expect(parked?.pending.every(item => !Object.hasOwn(item, 'parkedAttemptId'))).toBe(true)

    const prepared = vi.fn()
    const first = await store.answer('tenant', 'multi-pending-session', run.runId, 'ask-2', 'ask-2', 'ask_user', 'C', undefined, prepared)
    expect(first).toMatchObject({ duplicate: false, readyToResume: false, batchAnswers: [], run: { status: 'waiting', attemptId: initialAttempt } })
    expect(prepared).not.toHaveBeenCalled()

    const duplicateFirst = await store.answer('tenant', 'multi-pending-session', run.runId, 'ask-2', 'ask-2', 'ask_user', 'C', undefined, prepared)
    expect(duplicateFirst).toMatchObject({ duplicate: true, readyToResume: false, batchAnswers: [], run: { status: 'waiting', attemptId: initialAttempt } })

    const second = await store.answer('tenant', 'multi-pending-session', run.runId, 'cmd-1', 'cmd-1', 'execute_cmd', 'approved', undefined, prepared)
    expect(second).toMatchObject({ duplicate: false, readyToResume: false, batchAnswers: [], run: { status: 'waiting', attemptId: initialAttempt } })
    expect(prepared).not.toHaveBeenCalled()

    const final = await store.answer('tenant', 'multi-pending-session', run.runId, 'ask-1', 'ask-1', 'ask_user', 'A', undefined, prepared)
    expect(final.duplicate).toBe(false)
    expect(final.readyToResume).toBe(true)
    expect(final.run.status).toBe('running')
    expect(final.run.attemptId).not.toBe(initialAttempt)
    expect(prepared).toHaveBeenCalledWith(run.runId, final.run.attemptId)
    expect(final.batchAnswers.map(item => [item.requestId, item.output])).toEqual([
      ['cmd-1', 'approved'],
      ['ask-1', 'A'],
      ['ask-2', 'C'],
    ])

    // Parking a second batch on the resumed attempt must isolate batchAnswers to the new batch only.
    const nextAttempt = (await store.get('tenant', run.runId))!.attemptId
    const p4 = { requestId: 'ask-3', toolCallId: 'ask-3', kind: 'ask' as const, toolName: 'ask_user', args: { question: 'Q3', options: [{ label: 'X' }, { label: 'Y' }] }, question: 'Q3' }
    await store.pending('tenant', run.runId, [p4], nextAttempt)
    const secondBatchFinal = await store.answer('tenant', 'multi-pending-session', run.runId, 'ask-3', 'ask-3', 'ask_user', 'X')
    expect(secondBatchFinal.readyToResume).toBe(true)
    expect(secondBatchFinal.batchAnswers.map(item => [item.requestId, item.output])).toEqual([['ask-3', 'X']])
  })
  it('keeps original deferred invocations private, resumes the answered batch and survives reopening', async () => {
    const run = await store.create('tenant', 'deferred-session', 'model-A', [], {})
    const attempt = (await store.get('tenant', run.runId))!.attemptId
    const original: DeferredToolCall = { toolCall: { id: 'next', name: 'run_command', args: { original: 'preserved' } }, messageId: 'next-message', batchIndex: 4 }
    await store.pending('tenant', run.runId, pending, undefined, [original])
    expect(await store.get('tenant', run.runId)).toMatchObject({ deferredToolCalls: [{ ...original, parkedAttemptId: attempt }] })
    expect(await store.latest('tenant', 'deferred-session')).toMatchObject({ deferredToolCallIds: ['next'] })
    expect((await store.latest('tenant', 'deferred-session'))).not.toHaveProperty('deferredToolCalls')
    expect(await createConversationHistory().getFullHistory({ tenantId: 'tenant', sessionId: 'deferred-session' })).toEqual([])

    db.close()
    db = createClient({ url: `file:${path.join(fixture, 'agent.db')}` })
    store = new RootRunStore()
    await store.initialize()
    const accepted = await store.answer('tenant', 'deferred-session', run.runId, pending.requestId, pending.toolCallId, pending.toolName, 'approved')
    expect(accepted.readyToResume).toBe(true)
    expect(accepted.batchAnswers).toMatchObject([{ toolCallId: pending.toolCallId, parkedAttemptId: attempt }])
    expect(await store.get('tenant', run.runId)).toMatchObject({ status: 'running', deferredToolCalls: [{ ...original, parkedAttemptId: attempt }] })
  })

  it('settles deferred tools as not executed on inactive cancellation without duplicating history', async () => {
    const run = await store.create('tenant', 'deferred-cancel', 'model-A', [], {})
    await store.pending('tenant', run.runId, pending, undefined, [{ toolCall: { id: 'next', name: 'execute_cmd', args: { original: true } }, messageId: 'next-message', batchIndex: 2 }])
    await store.update('tenant', run.runId, { status: 'cancelled', stopReason: 'User stopped' })
    const history = createConversationHistory()
    const messages = await history.getFullHistory({ tenantId: 'tenant', sessionId: 'deferred-cancel' })
    expect(messages).toMatchObject([{ id: `tool-result:${run.runId}:next`, role: 'tool', toolCallId: 'next', toolName: 'execute_cmd',
      metadata: { status: 'cancelled', notExecuted: true, notExecutedReason: 'run_cancelled' } }])
    expect((await store.get('tenant', run.runId))?.deferredToolCalls).toBeUndefined()
    await store.update('tenant', run.runId, { status: 'cancelled', stopReason: 'User stopped' })
    expect((await history.getFullHistory({ tenantId: 'tenant', sessionId: 'deferred-cancel' })).filter(message => message.toolCallId === 'next')).toHaveLength(1)
  })
})

describe('history serialization across instances', () => {
  it('rejects stale compaction without losing concurrent appends, then serializes fresh compaction and truncate', async () => {
    // No source database rows; JSONL is the configured backend.
    const historyA = createConversationHistory()
    const historyB = createConversationHistory()
    const ctx = { tenantId: 'tenant', sessionId: 'session' }
    for (let i = 0; i < 8; i++) await historyA.append({ id: `m${i}`, role: 'user', content: `message ${i}`, tokens: 10 }, ctx)
    let release!: () => void
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const compact = historyA.compress(ctx, async () => { entered(); await gate; return 'Keep the critical constraint' }, 4)
    const rejected = expect(compact).rejects.toMatchObject({ code: 'HISTORY_COMPRESSION_CONFLICT' })
    await started
    await historyB.append({ id: 'new', role: 'user', content: 'new during summary generation', tokens: 10 }, ctx)
    expect((await historyB.getFullHistory(ctx)).map(message => message.id)).toEqual([...Array.from({ length: 8 }, (_, index) => `m${index}`), 'new'])
    release()
    await rejected
    await historyA.compress(ctx, async () => 'Keep the critical constraint', 4)
    expect((await historyB.getFullHistory(ctx)).map(message => message.id)).toContain('new')
    expect((await historyB.getFullHistory(ctx)).some(message => String(message.content).includes('critical constraint'))).toBe(true)
    const last = await historyA.getMessageById('new', ctx.tenantId)
    await withHistoryLock(ctx.tenantId, async () => {
      await historyA.deleteMessagesAfterId(last!.dbId, ctx.sessionId, ctx.tenantId)
      await historyA.deleteMessage('new', ctx.tenantId)
    })
    expect((await historyB.getFullHistory(ctx)).map(message => message.id)).not.toContain('new')
    // The fresh summary was appended after the target event. Rolling back to
    // that event retracts the summary and faithfully restores the original facts.
    expect((await historyB.getFullHistory(ctx)).map(message => ({ id: message.id, content: message.content }))).toEqual(
      Array.from({ length: 8 }, (_, index) => ({ id: `m${index}`, content: `message ${index}` })))
  })

  it('does not append a queued write after cancellation and history clear', async () => {
    const history = bindHistoryGeneration(createConversationHistory(), 'tenant', 'session')
    const controller = new AbortController()
    const ctx = { tenantId: 'tenant', sessionId: 'session', signal: controller.signal }
    let release!: () => void
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const blocker = withHistoryLock(ctx.tenantId, async () => { entered(); await gate })
    await started
    const append = history.append({ id: 'late', role: 'assistant', content: 'late' }, ctx)
    const check = expect(append).rejects.toThrow('may no longer append')
    invalidateSessionHistory(ctx.tenantId, ctx.sessionId)
    controller.abort(); release()
    await blocker; await check
    expect(await history.getFullHistory(ctx)).toEqual([])
  })
})
