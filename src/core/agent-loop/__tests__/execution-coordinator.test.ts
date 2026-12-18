import { describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../agent-context/index.js'
import { ExecutionCoordinator } from '../execution-coordinator.js'

const item = { call: { id: 'w', name: 'write_file', args: { path: 'one.txt', data: 'one' } }, messageId: 'msg' }
const resume = { decision: 'approved' as const, toolCall: item.call }
const routes = [
  { kind: 'ordinary' as const, items: [item], block: () => undefined },
  { kind: 'approved' as const, item, resume },
  { kind: 'deferred' as const, items: [item], prior: {} },
]
function fixture() {
  const execute = vi.fn(async (_name: string, _args: unknown, _ctx: AgentContext) => ({ success: true, output: 'ok' }))
  const preflight = vi.fn()
  const ctx = { sessionId: 's', tools: { execute, preflight, executionMode: () => 'serial' } } as unknown as AgentContext
  return { ctx, execute, preflight }
}

describe.each(routes)('$kind governance', route => {
  it.each(['observe', 'advisory', 'enforce'] as const)('records intent before dispatch and observes one receipt in %s', async mode => {
    const { ctx, execute, preflight } = fixture()
    if (route.kind === 'deferred') Object.assign(ctx, { resumeToolCall: resume, approvedToolCallId: 'other' })
    const coordinator = await ExecutionCoordinator.restore(ctx, mode, false)
    const intent = vi.spyOn(coordinator.journal, 'begin')
    const observe = vi.spyOn(coordinator.journal.tracker, 'observeBatch')
    const batch = await coordinator.dispatch(ctx, route)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(preflight).toHaveBeenCalledTimes(route.kind === 'approved' ? 0 : 1)
    expect(execute.mock.calls[0][2].approvedToolCallId).toBe(route.kind === 'approved' ? 'w' : undefined)
    expect(intent).toHaveBeenCalledTimes(1)
    expect(intent.mock.invocationCallOrder[0]).toBeLessThan(execute.mock.invocationCallOrder[0])
    expect(observe).not.toHaveBeenCalled()
    await coordinator.settle([item], batch)
    expect(observe).toHaveBeenCalledTimes(1)
    expect(coordinator.journal.round).toBe(1)
  })
  it('respects admission without writing intent or charging failures', async () => {
    const { ctx, execute } = fixture()
    const coordinator = await ExecutionCoordinator.restore(ctx, 'observe', false)
    const admission = vi.spyOn(coordinator.journal.governor, 'admission').mockReturnValue('blocked')
    const intent = vi.spyOn(coordinator.journal, 'begin')
    const batch = await coordinator.dispatch(ctx, route)
    expect(batch.results[0].metadata?.governanceBlocked).toBe(true)
    await coordinator.settle([item], batch)
    expect(intent).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(admission).toHaveBeenCalledWith(expect.anything(), true)
    expect(coordinator.journal.tracker.checkpoint().consecutive).toBe(0)
  })
  it('does not execute after cancellation during intent persistence', async () => {
    const { ctx, execute } = fixture()
    const abort = new AbortController()
    const coordinator = await ExecutionCoordinator.restore(ctx, 'advisory', false)
    vi.spyOn(coordinator.journal, 'begin').mockImplementation(async () => abort.abort())
    const batch = await coordinator.dispatch({ ...ctx, signal: abort.signal }, route)
    expect(batch.results[0].status).toBe('cancelled')
    expect(execute).not.toHaveBeenCalled()
  })
})

it.each(['readonly', 'serial'])('keeps repeated reports and failures advisory in %s mode', async mode => {
  vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '')
  try {
    const { ctx } = fixture()
    Object.assign(ctx.tools, { executionMode: () => mode })
    const coordinator = await ExecutionCoordinator.restore(ctx, 'advisory', false)
    const read = { ...item, call: { id: 'r', name: 'read_file', args: { path: 'test' } } }
    const admission = vi.spyOn(coordinator.journal.governor, 'admission')
    for (let i = 0; i < 24; i++) {
      coordinator.report()
      await coordinator.settle([read], { results: [{ success: false, status: 'failed', output: 'ENOENT' }] })
      expect(coordinator.failureStop).toBeUndefined()
      expect([...coordinator.journal.warnings(), coordinator.reportHint].filter(Boolean).length).toBeLessThanOrEqual(1)
    }
    await coordinator.dispatch(ctx, { kind: 'ordinary', items: [read], block: () => undefined })
    expect(admission).toHaveBeenCalledWith(expect.anything(), mode !== 'readonly')
    vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '2')
    await coordinator.settle([read], { results: [{ success: false, status: 'failed', output: 'ENOENT' }] })
    expect(coordinator.failureStop).toBeTruthy()
  } finally { vi.unstubAllEnvs() }
})
