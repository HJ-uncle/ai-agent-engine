import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, DeferredToolCall, Pending } from '../../core/agent-context/types.js'
import type { RootPending, RootRun } from '../../storage/root-runs/index.js'
import type { CapabilityAccess } from '../capability-runtime.js'
import { executePluginAgentRoot } from '../agent-execution-root.js'

const fixture = vi.hoisted(() => ({
  owner: { identity: 'execution-owner' },
  get: vi.fn(), finishOwned: vi.fn(), admitRoot: vi.fn(), registerCompletion: vi.fn(), releaseRoot: vi.fn(),
}))
vi.mock('../../storage/root-runs/index.js', () => ({ rootRunStore: { get: fixture.get, finishOwned: fixture.finishOwned } }))
vi.mock('../../core/collaboration/execution-owner.js', () => ({
  getExecutionOwners: () => ({ admitRoot: fixture.admitRoot, registerCompletion: fixture.registerCompletion, releaseRoot: fixture.releaseRoot }),
}))
vi.mock('../../core/collaboration/production-boundary.js', () => ({ installProductionCollaborationBoundary: () => undefined }))
vi.mock('../../storage/root-admission/projection.js', () => ({
  readAdmissionSeed: async () => ({ anchor: {} }), admissionProjectingHistory: (history: unknown) => history,
}))
vi.mock('../../storage/sqlite/db.js', () => ({ getDb: () => ({}) }))
vi.mock('../../workspace/index.js', () => ({ workspaceManager: { inheritPluginRootWorkspace: () => undefined } }))
vi.mock('../workbench-binding.js', () => ({ bindPluginWorkbench: () => () => undefined }))

const access: CapabilityAccess = {
  id: 'fixture-plugin', revision: 1, grants: ['agents.manage'],
  manifest: { apiVersion: 1, id: 'fixture-plugin', name: 'Fixture', description: 'Fixture', version: '1.0.0', runtime: 'node', tools: [] },
  getSettings: async () => ({}), setSettings: async value => value,
}
const root: RootRun = {
  schemaVersion: 1, runId: 'root-run', sessionId: 'child-session', turnId: 'turn', userMessageId: 'user', assistantMessageId: 'assistant',
  seq: 1, version: 1, attemptId: 'current-attempt', status: 'running', modelId: 'fixture-model', workspacePaths: ['/workspace'], createdAt: 1, updatedAt: 1, pending: [],
}
const pending: RootPending = { requestId: 'ask', toolCallId: 'ask', toolName: 'ask_user', kind: 'ask', args: { question: 'Continue?' },
  messageId: 'ask-message', status: 'answered', output: 'yes', parkedAttemptId: 'parked-attempt' }
const deferred = (id: string, parkedAttemptId = 'parked-attempt', name = 'run_command'): DeferredToolCall => ({
  toolCall: { id, name, args: { original: id } }, messageId: id + '-message', batchIndex: 1, parkedAttemptId,
})

function context(available = ['execute_cmd', 'ask_user']): AgentContext {
  return { tenantId: 'tenant', sessionId: root.sessionId, workspaceDir: '/workspace', history: {} as AgentContext['history'], logger: {} as AgentContext['logger'],
    tools: { has: (name: string) => available.includes(name), list: () => [], register: () => undefined, unregister: () => undefined, execute: async () => ({ success: true, output: '' }) },
  }
}
async function execute(overrides: { root?: RootRun; resumedPending?: RootPending[]; available?: string[]; run?: (ctx: AgentContext) => Promise<void> } = {}) {
  const run = overrides.run ?? vi.fn(async () => undefined)
  const ctx = context(overrides.available)
  const selected = overrides.root ?? root
  fixture.get.mockImplementation(async () => ({ ...structuredClone(selected), request: { pluginAgentOwner: { pluginId: access.id, revision: 1, boundSessionId: 'bound-session' } } }))
  const operation = executePluginAgentRoot({ root: overrides.root ?? root, context: ctx, access, boundSessionId: 'bound-session',
    workspaceContext: { tenantId: 'tenant', sessionId: 'bound-session' }, workspace: { root: '/workspace', epoch: 'epoch' },
    ...(Object.hasOwn(overrides, 'resumedPending') ? { resumedPending: overrides.resumedPending } : {}),
    onPending: async () => undefined, run })
  return { operation, run, ctx }
}
beforeEach(() => {
  vi.clearAllMocks()
  fixture.admitRoot.mockResolvedValue(fixture.owner)
  fixture.get.mockImplementation(async () => ({ ...structuredClone(root), request: { pluginAgentOwner: { pluginId: access.id, revision: 1, boundSessionId: 'bound-session' } } }))
  fixture.finishOwned.mockImplementation(async (_owner, change) => ({ ...root, ...change }))
})

describe('plugin root deferred tool queue', () => {
  it('resumes original invocations under canonical registry names and excludes older attempts', async () => {
    const parkedRoot = { ...root, pending: [pending], deferredToolCalls: [deferred('before'), deferred('old', 'older-attempt'), deferred('after')] }
    const { operation, run, ctx } = await execute({ root: parkedRoot, resumedPending: [pending] })
    await expect(operation).resolves.toBeUndefined()
    expect(ctx.resumeToolCalls).toMatchObject([{ toolCall: { id: 'ask', name: 'ask_user' }, decision: 'answered', output: 'yes' }])
    expect(ctx.resumeDeferredToolCalls).toEqual([
      { toolCall: { id: 'before', name: 'execute_cmd', args: { original: 'before' } }, messageId: 'before-message', batchIndex: 1, parkedAttemptId: 'parked-attempt' },
      { toolCall: { id: 'after', name: 'execute_cmd', args: { original: 'after' } }, messageId: 'after-message', batchIndex: 1, parkedAttemptId: 'parked-attempt' },
    ])
    expect(run).toHaveBeenCalledOnce()
    // A fresh root cannot accidentally inherit a queue from a shared context.
    expect(ctx.resumeDeferredToolCalls).toHaveLength(2)
    expect(parkedRoot.deferredToolCalls).toHaveLength(3)
  })

  it('restores a deferred-only batch from the stored answered attempt even with no pending answer', async () => {
    const parkedRoot = { ...root, pending: [pending], deferredToolCalls: [deferred('only')] }
    const { operation, ctx } = await execute({ root: parkedRoot, resumedPending: [] })
    await expect(operation).resolves.toBeUndefined()
    expect(ctx.resumeToolCalls).toBeUndefined()
    expect(ctx.resumeDeferredToolCalls).toMatchObject([{ toolCall: { id: 'only', name: 'execute_cmd', args: { original: 'only' } }, messageId: 'only-message' }])
  })

  it.each([
    { label: 'a missing legacy anchor', deferred: [deferred('legacy')], pending: [{ ...pending, parkedAttemptId: undefined }], expected: 'DEFERRED_TOOL_BATCH_AMBIGUOUS' },
    { label: 'an ambiguous anchor', deferred: [deferred('one'), deferred('two')], pending: [pending, { ...pending, requestId: 'other', toolCallId: 'other', parkedAttemptId: 'other-attempt' }], expected: 'DEFERRED_TOOL_BATCH_AMBIGUOUS' },
    { label: 'a duplicate id', deferred: [deferred('duplicate'), deferred('duplicate')], expected: 'DEFERRED_TOOL_CALL_DUPLICATE' },
    { label: 'a pending collision', deferred: [deferred('ask')], expected: 'DEFERRED_TOOL_CALL_DUPLICATE' },
    { label: 'an unavailable canonical tool', deferred: [deferred('removed')], available: ['ask_user'], expected: 'DEFERRED_TOOL_UNAVAILABLE' },
  ])('rejects $label before invoking tools', async ({ deferred: calls, pending: answers, available, expected }) => {
    const parkedRoot = { ...root, pending: answers ?? [pending], deferredToolCalls: calls }
    const { operation, run } = await execute({ root: parkedRoot, resumedPending: answers ?? [pending], available })
    await expect(operation).rejects.toThrow(expected)
    expect(run).not.toHaveBeenCalled()
    expect(fixture.finishOwned).toHaveBeenCalledWith(fixture.owner, expect.objectContaining({ status: 'failed' }))
  })

  it('leaves a fresh root without deferred work', async () => {
    const { operation, ctx } = await execute()
    await expect(operation).resolves.toBeUndefined()
    expect(ctx.resumeDeferredToolCalls).toEqual([])
  })

  it('persists deferred candidates with their exact original invocation when parking again', async () => {
    const interaction: Pending = { requestId: 'new-ask', toolCallId: 'new-ask', toolName: 'ask_user', kind: 'ask', args: { question: 'Again?' }, status: 'pending' }
    const calls = [deferred('next', undefined as unknown as string, 'run_command')]
    fixture.finishOwned.mockResolvedValue({ ...root, status: 'waiting' })
    const { operation, ctx } = await execute({ run: async current => {
      current.onPendingBatch!([interaction], calls)
      await current.commitPendingBatch!([interaction], calls)
    } })
    await expect(operation).resolves.toBeUndefined()
    expect(fixture.finishOwned).toHaveBeenCalledWith(fixture.owner, { status: 'waiting' },
      [expect.objectContaining({ requestId: 'new-ask', toolCallId: 'new-ask' })],
      [expect.objectContaining({ toolCall: { id: 'next', name: 'run_command', args: { original: 'next' } }, messageId: 'next-message' })])
    expect(ctx.resumeDeferredToolCalls).toEqual([])
  })

  it('rejects changed deferred candidates instead of persisting a different invocation', async () => {
    const interaction: Pending = { requestId: 'ask-next', toolCallId: 'ask-next', toolName: 'ask_user', kind: 'ask', args: {}, status: 'pending' }
    const { operation } = await execute({ run: async current => {
      current.onPendingBatch!([interaction], [deferred('staged')])
      await current.commitPendingBatch!([interaction], [deferred('substituted')])
    } })
    await expect(operation).rejects.toThrow('DEFERRED_TOOL_CANDIDATE_MISMATCH')
    expect(fixture.finishOwned).not.toHaveBeenCalledWith(fixture.owner, { status: 'waiting' }, expect.anything(), expect.anything())
  })
})
