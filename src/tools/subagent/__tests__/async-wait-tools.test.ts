import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../core/agent-context/types.js'
import { boundedToolContext } from '../../../core/agent-loop/tool-output-limit.js'
import { subagentWaitTool, subagentCancelTool, subagentSendTool } from '../async-tools.js'

const fixture = vi.hoisted(() => ({
  wait: vi.fn(), waitMany: vi.fn(), waitAll: vi.fn(),
  cancel: vi.fn(), cancelMany: vi.fn(), cancelAll: vi.fn(),
  projection: vi.fn(), assertProducer: vi.fn(),
  executionInvocations: vi.fn(), getRunHeader: vi.fn(), send: vi.fn(), receipt: vi.fn(),
}))
vi.mock('../../../core/agent-loop/steer-queue.js', () => ({ admitInput: fixture.send }))
vi.mock('../../../core/subagent/runner.js', () => ({ getSubagentRunner: () => ({
  waitOwned: fixture.wait, waitManyOwned: fixture.waitMany, waitAllOwned: fixture.waitAll,
  cancelOwned: fixture.cancel, cancelManyOwned: fixture.cancelMany, cancelAllOwned: fixture.cancelAll,
  store: { ownedParentProjection: fixture.projection, getRunHeader: fixture.getRunHeader },
}) }))
vi.mock('../../../core/collaboration/execution-owner.js', () => ({ serviceForOwner: () => ({
  db: {}, producerForExecution: () => ({}), collaboration: {
    executionBinding: () => ({ tenantId: 'tenant', sessionId: 'parent', rootSessionId: 'parent', rootRunId: 'root', turnId: 'turn', kind: 'root' }),
    store: { assertProducer: fixture.assertProducer, executionInvocations: fixture.executionInvocations },
    receipt: fixture.receipt,
  },
}) }))
const ctx = { tenantId: 'tenant', sessionId: 'parent', rootRunId: 'root', turnId: 'turn', currentToolCallId: 'tool-call-1', executionOwner: {} } as AgentContext
const completed = (runId: string, status = 'succeeded') => ({ state: 'completed', run: {
  runId, childSessionId: `child-${runId}`, lastSeq: 7, status,
  resultSummary: 'UNIQUE_BODY_MUST_NOT_BE_REPEATED'.repeat(1000),
  partialOutput: 'PARTIAL_BODY_MUST_NOT_BE_REPEATED'.repeat(1000),
  ...(status !== 'succeeded' ? { error: { code: 'EXECUTOR_FAILED', message: 'FAILED_BODY' } } : {}),
} })
beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('OSM_MODE', 'balanced'); vi.stubEnv('TOOL_OUTPUT_MAX_CHARS', '4000')
  fixture.projection.mockResolvedValue({ acknowledged: true, disposition: 'appended' })
  fixture.assertProducer.mockResolvedValue(undefined)
  fixture.executionInvocations.mockResolvedValue([])
})
afterEach(() => vi.unstubAllEnvs())

describe('subagent wait, cancel and send tool contracts', () => {
  it.each([
    {}, { runId: 'one', runIds: ['two'] }, { runId: 'one', all: true }, { runIds: ['one'], all: true },
    { all: false }, { all: 'true' }, { runIds: [] }, { runIds: [''] }, { runIds: ['  '] },
    { runIds: ['one', 'one'] }, { runIds: Array.from({ length: 9 }, (_, i) => String(i)) },
    { runIds: ['one', 2] }, { runIds: 'one' }, { runIds: ['one'], tenantId: 'other' },
    { runIds: ['one'], timeoutMs: -1 }, { runIds: ['one'], timeoutMs: 3_600_001 }, { runIds: ['one'], timeoutMs: 0.5 },
  ])('rejects invalid or authority-bearing wait arguments before starting an observation: %j', async args => {
    expect((await subagentWaitTool.execute(args, ctx)).success).toBe(false)
    expect(fixture.wait).not.toHaveBeenCalled(); expect(fixture.waitMany).not.toHaveBeenCalled(); expect(fixture.waitAll).not.toHaveBeenCalled()
  })
  it('collects eight terminal states in one valid bounded JSON without repeating their bodies', async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    fixture.waitMany.mockResolvedValue({ state: 'completed', runs: ids.map((id, i) => completed(id, i ? 'succeeded' : 'failed')) })
    const result = await subagentWaitTool.execute({ runIds: ids, timeoutMs: 60000 }, ctx)
    expect(fixture.waitMany).toHaveBeenCalledTimes(1)
    expect(fixture.waitMany).toHaveBeenCalledWith(ctx, ids, { timeoutMs: 60000 })
    expect(fixture.wait).not.toHaveBeenCalled(); expect(result.success).toBe(true)
    expect(result.output.length).toBeLessThanOrEqual(4000)
    expect(result.output).not.toContain('BODY')
    expect(JSON.parse(result.output).runs.map((run: any) => run.runId)).toEqual(ids)
    expect(JSON.parse(result.output).runs[0]).toMatchObject({ state: 'completed', status: 'failed', resultMessageId: 'subagent-result:' + ids[0] })
  })
  it('waits for all owned runs via all:true and handles empty sets cleanly', async () => {
    fixture.waitAll.mockResolvedValueOnce({ state: 'completed', runs: [completed('one'), completed('two')] })
      .mockResolvedValueOnce({ state: 'completed', runs: [] })
    const result = await subagentWaitTool.execute({ all: true, timeoutMs: 3_600_000 }, ctx)
    expect(fixture.waitAll).toHaveBeenCalledWith(ctx, { timeoutMs: 3_600_000 })
    expect(result.success).toBe(true)
    expect(JSON.parse(result.output).runs.map((run: any) => run.runId)).toEqual(['one', 'two'])
    const empty = await subagentWaitTool.execute({ all: true }, ctx)
    expect(empty.success).toBe(true)
    expect(JSON.parse(empty.output)).toMatchObject({ state: 'completed', runs: [] })
  })
  it('retains partial completion and message interruption in a single response', async () => {
    fixture.waitMany.mockResolvedValue({ state: 'pending', reason: 'message', runs: [completed('one'), { state: 'pending', runId: 'two' }] })
    const result = await subagentWaitTool.execute({ runIds: ['one', 'two'] }, ctx)
    expect(JSON.parse(result.output)).toMatchObject({ state: 'pending', reason: 'message', runs: [
      { runId: 'one', status: 'succeeded' }, { runId: 'two', state: 'pending' },
    ] })
  })
  it('keeps legacy single target and pending shape, but references completed bodies once', async () => {
    fixture.wait.mockResolvedValueOnce({ state: 'pending', runId: 'one' }).mockResolvedValueOnce(completed('one'))
    const pending = await subagentWaitTool.execute({ runId: 'one', timeoutMs: 0 }, ctx)
    expect(JSON.parse(pending.output)).toEqual({ state: 'pending', runId: 'one' })
    const done = await subagentWaitTool.execute({ runId: 'one' }, ctx)
    expect(JSON.parse(done.output)).toMatchObject({ state: 'completed', runId: 'one', resultMessageId: 'subagent-result:one' })
    expect(done.output).not.toContain('BODY'); expect(fixture.waitMany).not.toHaveBeenCalled()
  })
  it('does not claim a suppressed notification exists or accept an unacknowledged projection', async () => {
    fixture.waitMany.mockResolvedValue({ state: 'completed', runs: [completed('one')] })
    fixture.projection.mockResolvedValueOnce({ acknowledged: true, disposition: 'suppressed' }).mockResolvedValueOnce({ acknowledged: false })
    const suppressed = JSON.parse((await subagentWaitTool.execute({ runIds: ['one'] }, ctx)).output)
    expect(suppressed.runs[0]).toMatchObject({ projection: 'suppressed' })
    expect(suppressed.runs[0]).not.toHaveProperty('resultMessageId')
    expect((await subagentWaitTool.execute({ runIds: ['one'] }, ctx)).success).toBe(false)
  })
  it('never returns chopped JSON when a per-invocation output allowance is too small', async () => {
    fixture.waitMany.mockResolvedValue({ state: 'completed', runs: [completed('one')] })
    const result = await subagentWaitTool.execute({ runIds: ['one'] }, boundedToolContext(ctx, 160))
    expect(result.success).toBe(false); expect(result.output).toContain('allowance')
    expect(result.output.startsWith('{')).toBe(false)
  })
  it.each([
    {}, { runId: 'one', runIds: ['two'] }, { runId: 'one', all: true }, { runIds: ['one'], all: true },
    { all: false }, { runIds: [] }, { runIds: ['one', 'one'] },
    { runIds: Array.from({ length: 9 }, (_, i) => String(i)) },
  ])('rejects invalid cancel arguments before cancelling: %j', async args => {
    expect((await subagentCancelTool.execute(args, ctx)).success).toBe(false)
    expect(fixture.cancel).not.toHaveBeenCalled(); expect(fixture.cancelMany).not.toHaveBeenCalled(); expect(fixture.cancelAll).not.toHaveBeenCalled()
  })
  it('supports single, batch and all:true cancellation with lightweight receipts', async () => {
    fixture.cancel.mockResolvedValueOnce({ state: 'pending', runId: 'one' }).mockResolvedValueOnce(completed('one', 'cancelled'))
    const pending = await subagentCancelTool.execute({ runId: 'one', timeoutMs: 0 }, ctx)
    expect(JSON.parse(pending.output)).toEqual({ state: 'pending', runId: 'one' })
    const single = await subagentCancelTool.execute({ runId: 'one', timeoutMs: 5000 }, ctx)
    expect(single.success).toBe(true)
    expect(single.output).not.toContain('BODY')
    expect(JSON.parse(single.output)).toMatchObject({ state: 'completed', runId: 'one', status: 'cancelled', resultMessageId: 'subagent-result:one' })
    expect(single.metadata?.subagentObservation).toMatchObject({ state: 'completed', run: { runId: 'one', status: 'cancelled' } })

    fixture.cancelMany.mockResolvedValueOnce({ state: 'completed', runs: [completed('one', 'cancelled'), completed('two', 'cancelled')] })
    const batch = await subagentCancelTool.execute({ runIds: ['one', 'two'], timeoutMs: 10000 }, ctx)
    expect(fixture.cancelMany).toHaveBeenCalledWith(ctx, ['one', 'two'], { timeoutMs: 10000 })
    expect(batch.success).toBe(true)
    expect(batch.output).not.toContain('BODY')
    expect(JSON.parse(batch.output).runs.map((run: any) => run.runId)).toEqual(['one', 'two'])

    fixture.cancelAll.mockResolvedValueOnce({ state: 'completed', runs: [completed('three', 'cancelled')] })
    const all = await subagentCancelTool.execute({ all: true }, ctx)
    expect(fixture.cancelAll).toHaveBeenCalledWith(ctx, { timeoutMs: undefined })
    expect(all.success).toBe(true)
    expect(JSON.parse(all.output).runs[0]).toMatchObject({ runId: 'three', status: 'cancelled' })
  })
  it('routes subagent_send by runId within the active root and rejects mutually exclusive or terminal targets', async () => {
    expect((await subagentSendTool.execute({ message: 'hi' }, ctx)).success).toBe(false)
    expect((await subagentSendTool.execute({ recipientParticipantId: 'child:c1', runId: 'r1', message: 'hi' }, ctx)).success).toBe(false)

    fixture.getRunHeader.mockResolvedValueOnce({ runId: 'foreign', rootSessionId: 'other', status: 'running' })
    expect((await subagentSendTool.execute({ runId: 'foreign', message: 'hi' }, ctx)).success).toBe(false)
    fixture.getRunHeader.mockResolvedValueOnce({ runId: 'r-done', rootSessionId: 'parent', status: 'succeeded' })
    const terminal = await subagentSendTool.execute({ runId: 'r-done', message: 'update' }, ctx)
    expect(terminal.success).toBe(false)
    expect(terminal.output).toContain('subagent_followup')
    expect(fixture.send).not.toHaveBeenCalled()

    fixture.getRunHeader.mockResolvedValueOnce({ runId: 'r-live', childSessionId: 'child-live', rootSessionId: 'parent', status: 'running' })
    fixture.send.mockResolvedValueOnce({ ok: true, state: 'queued' })
    const sent = await subagentSendTool.execute({ runId: 'r-live', message: 'focus on API' }, ctx)
    expect(sent.success).toBe(true)
    expect(fixture.send).toHaveBeenCalledTimes(1)
    expect(fixture.send).toHaveBeenCalledWith('child-live', {
      recipientParticipantId: 'child:child-live', senderParticipantId: 'root:root', message: 'focus on API',
      clientMessageId: 'tool-call-1', source: 'subagent_send', collaborationKind: 'progress', enqueuedAt: expect.any(Number),
    }, 'r-live')
  })
})
