import { describe, expect, it, vi } from 'vitest'
import type { AgentContext, ToolResult } from '../../agent-context/index.js'
import { registerSteerSession, pendingInterrupt, enqueueSteer, drainPendingSteers, unregisterSteerSession } from '../steer-queue.js'
import { executeToolBatch } from '../tool-batch.js'

const item = (name: string, args: Record<string, unknown> = {}, id = name) => ({ call: { id, name, args }, messageId: id })
const step = { step: 'verify', status: 'in_progress' }
const progress = item('plan_update', { plan: [step] })
function fixture() {
  const preflight = vi.fn(async (_name: string): Promise<ToolResult | undefined> => undefined)
  const execute = vi.fn(async (name: string, _args: Record<string, unknown>): Promise<ToolResult> => ({ success: true, output: name }))
  const executionMode = vi.fn(() => 'parallel')
  const ctx = { tools: { preflight, execute, executionMode } } as unknown as AgentContext
  return { ctx, preflight, execute, executionMode }
}

describe('session plan lane', () => {
  it.each(['preflight', 'execute', 'unknown'] as const)('withholds even an earlier completion after %s failure', async kind => {
    const { ctx, execute, preflight } = fixture()
    if (kind === 'preflight') preflight.mockImplementation(async name => name === 'edit_file' ? { success: false, output: 'denied' } : undefined)
    else execute.mockResolvedValueOnce({ success: kind === 'unknown', output: 'no evidence', metadata: { unknownEffect: kind === 'unknown' } })
    const finish = item('plan_update', { plan: [{ ...step, status: 'completed' }] })
    const batch = await executeToolBatch([finish, item('edit_file')], ctx, undefined, undefined, undefined, 2)
    expect(execute.mock.calls.map(([name]) => name)).toEqual(kind === 'preflight' ? [] : ['edit_file'])
    expect(batch.results[0].metadata).toMatchObject({ code: 'PLAN_COMPLETION_UNVERIFIED', notExecuted: true })
  })

  it('never advances from the revision of a failed control', async () => {
    const { ctx, execute } = fixture()
    execute.mockResolvedValueOnce({ success: false, output: '{"revision":8}', metadata: { planRevision: 8 } })
    await executeToolBatch([progress, item('plan_update', { plan: [step] }, 'second')], ctx, undefined, undefined, undefined, 2)
    expect(execute.mock.calls.map(([, args]) => args.expectedRevision)).toEqual([2, 2])
  })

  it.each(['progress', 'final', 'question', 'user'] as const)('routes %s arriving at preflight without replay', async kind => {
    const { ctx, execute, preflight } = fixture()
    registerSteerSession('batch', 'root')
    try {
      preflight.mockImplementationOnce(async () => {
        enqueueSteer('batch', { message: 'note', clientMessageId: 'incoming', enqueuedAt: 1,
          ...(kind === 'user' ? {} : { source: 'subagent_send', collaborationKind: kind }) }, 'root')
        return undefined
      })
      const batch = await executeToolBatch([item('edit_file'), progress], ctx, undefined, async () => pendingInterrupt('batch', 'root'))
      if (kind === 'progress' || kind === 'final') {
        expect(execute.mock.calls.map(([name]) => name)).toEqual(['plan_update', 'edit_file'])
      } else {
        expect(execute).not.toHaveBeenCalled()
        for (const result of batch.results) expect(result).toMatchObject({
          error: kind === 'user' ? 'USER_INPUT_PENDING' : 'COLLABORATION_PENDING',
          metadata: { notExecuted: true, notExecutedReason: kind === 'user' ? 'user_input_pending' : 'collaboration_pending' },
        })
      }
      expect(drainPendingSteers('batch', 'root')).toHaveLength(1)
    } finally { unregisterSteerSession('batch', 'root') }
  })
  it('runs independent progress after all checks without splitting ordinary work or changing receipt order', async () => {
    const { ctx, execute, preflight, executionMode } = fixture()
    const calls = [item('a'), progress, item('b')]
    const batch = await executeToolBatch(calls, ctx, undefined, undefined, undefined, 0)
    expect(preflight.mock.invocationCallOrder.at(-1)).toBeLessThan(execute.mock.invocationCallOrder[0])
    expect(execute.mock.calls.map(([name]) => name)).toEqual(['plan_update', 'a', 'b'])
    expect(executionMode.mock.calls).toEqual([['a', {}], ['b', {}]])
    expect(execute.mock.calls[0][1]).toMatchObject({ expectedRevision: 0 })
    expect(progress.call.args).not.toHaveProperty('expectedRevision')
    expect(batch.results.map(result => result.output)).toEqual(['a', 'plan_update', 'b'])
  })

  it('does not treat a failed plan read as permission to replace the plan', async () => {
    const { ctx, execute } = fixture()
    const batch = await executeToolBatch([progress, item('read_file')], ctx, undefined, undefined, undefined, null)
    expect(batch.results[0].metadata).toMatchObject({ notExecuted: true, code: 'PLAN_SNAPSHOT_UNAVAILABLE' })
    expect(execute.mock.calls.map(([name]) => name)).toEqual(['read_file'])
  })

  it('preserves the approval barrier and snapshot through deferral', async () => {
    const { ctx, execute, preflight } = fixture()
    preflight.mockResolvedValueOnce({ success: false, output: 'wait', needsConfirmation: true })
    const batch = await executeToolBatch([item('execute_cmd'), progress], ctx, undefined, undefined, undefined, 9)
    expect(execute).not.toHaveBeenCalled()
    expect(batch.deferredToolCalls).toMatchObject([{ batchIndex: 1, call: { args: { expectedRevision: 9 } } }])
  })

  it('does not launch a dependency hook before the referenced task exists', async () => {
    const { ctx, execute } = fixture()
    const args = { plan: [{ ...step, wakeWhen: { allSucceeded: ['task:x'] } }], awaitDependencies: true }
    await executeToolBatch([item('subagent_start', { taskKey: 'x' }), item('plan_update', args)], ctx)
    expect(execute.mock.calls.map(([name]) => name)).toEqual(['subagent_start', 'plan_update'])
    expect(execute.mock.calls[1][1]).toEqual(args)
  })

  it('does not replay a sibling or overwrite an explicit stale revision after a conflict', async () => {
    const { ctx, execute } = fixture()
    execute.mockResolvedValueOnce({ success: false, output: 'conflict', metadata: { code: 'PLAN_REVISION_CONFLICT' } })
    const first = item('plan_update', { ...progress.call.args, expectedRevision: 3 })
    const batch = await executeToolBatch([first, item('write_file'), item('plan_update', { plan: [] }, 'clear')], ctx, undefined, undefined, undefined, 4)
    expect(execute.mock.calls.map(([name]) => name)).toEqual(['plan_update', 'write_file'])
    expect(execute.mock.calls[0][1]).toMatchObject({ expectedRevision: 3 })
    expect(batch.results[2].metadata).toMatchObject({ notExecuted: true, code: 'PLAN_RECONCILIATION_REQUIRED' })
  })

  it('keeps completed control results when priority collaboration interrupts subsequent work', async () => {
    const { ctx, execute } = fixture()
    const batch = await executeToolBatch([progress, item('write_file')], ctx, undefined, async () => execute.mock.calls.length ? 'collaboration_pending' as const : false)
    expect(batch.results[0].success).toBe(true)
    expect(batch.results[1]).toMatchObject({ error: 'COLLABORATION_PENDING', metadata: { notExecutedReason: 'collaboration_pending' } })
    expect(batch.results[1].output).not.toContain('用户补充')
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('honors cancellation during the start notification', async () => {
    const { ctx, execute } = fixture()
    const controller = new AbortController()
    const batch = await executeToolBatch([progress], { ...ctx, signal: controller.signal, runObserver: { onToolStart: () => controller.abort() } } as AgentContext)
    expect(execute).not.toHaveBeenCalled()
    expect(batch.results[0].status).toBe('cancelled')
  })
})
