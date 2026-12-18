import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  drainPendingSteers,
  registerSteerSession,
  unregisterSteerSession,
} from '../../../core/agent-loop/steer-queue.js'

const mockStore = {
  getRunHeader: vi.fn(),
  latestChildHeader: vi.fn(),
  followupAdmission: vi.fn(),
  reserveFollowup: vi.fn(),
}

const mockExecuteSubagent = vi.fn()

vi.mock('../../../core/subagent/runner.js', () => ({
  getSubagentRunner: () => ({ store: mockStore }),
}))

vi.mock('../subagent-tool.js', () => ({
  executeSubagent: (...args: unknown[]) => mockExecuteSubagent(...args),
}))

vi.mock('../workspace-scope.js', () => ({
  captureSubagentWorkspace: () => ({ assertCurrent: () => {} }),
  subagentWorkspaceMatches: () => true,
}))

import { subagentSendTool } from '../async-tools.js'
import { subagentFollowupTool } from '../team-tools.js'

function makeCtx(overrides: Record<string, unknown> = {}) {
  return {
    tenantId: 'default',
    sessionId: 'parent-session',
    rootSessionId: 'parent-session',
    rootRunId: 'root-run-1',
    currentToolCallId: 'tc-1',
    currentMessageId: 'msg-1',
    ...overrides,
  } as any
}

describe('subagent_send & subagent_followup steer-queue routing', () => {
  afterEach(() => {
    vi.clearAllMocks()
    unregisterSteerSession('child-session-1', 'child-run-1')
    unregisterSteerSession('parent-session', 'root-run-1')
  })

  it('subagent_send enqueues into steer-queue with requestKey dedup and sender metadata', async () => {
    registerSteerSession('child-session-1', 'child-run-1')
    mockStore.getRunHeader.mockResolvedValue({
      runId: 'child-run-1',
      childSessionId: 'child-session-1',
      parentSessionId: 'parent-session',
      rootSessionId: 'parent-session',
      status: 'running',
    })

    const res1 = await subagentSendTool.execute(
      { runId: 'child-run-1', message: 'hello child', requestKey: 'rk-1' },
      makeCtx(),
    )
    expect(res1.success).toBe(true)
    expect(JSON.parse(res1.output)).toMatchObject({
      status: 'queued',
      requestKey: 'rk-1',
      recipientParticipantId: 'child:child-session-1',
      runId: 'child-run-1',
    })

    // Duplicate requestKey is idempotent
    const res2 = await subagentSendTool.execute(
      { runId: 'child-run-1', message: 'hello child', requestKey: 'rk-1' },
      makeCtx(),
    )
    expect(res2.success).toBe(true)

    const drained = drainPendingSteers('child-session-1', 'child-run-1')
    expect(drained).toHaveLength(1)
    expect(drained[0]).toMatchObject({
      clientMessageId: 'rk-1',
      message: 'hello child',
      senderParticipantId: 'root:root-run-1',
      recipientParticipantId: 'child:child-session-1',
      source: 'subagent_send',
    })
  })

  it('routes child replies to the active root once, including retries after drain', async () => {
    registerSteerSession('parent-session', 'root-run-1')
    mockStore.getRunHeader.mockResolvedValue({ childSessionId: 'child-session-1', rootSessionId: 'parent-session', planStepId: 'step-7' })
    const child = makeCtx({ sessionId: 'child-session-1', parentSessionId: 'parent-session', runId: 'child-run-1' })
    const args = { message: 'ready', requestKey: 'reply-1' }
    expect((await subagentSendTool.execute(args, child)).success).toBe(true)
    expect(drainPendingSteers('parent-session', 'root-run-1')).toMatchObject([{
      planStepId: 'step-7', clientMessageId: 'reply-1', source: 'subagent_send', senderParticipantId: 'child:child-session-1',
      recipientParticipantId: 'root:root-run-1',
    }])
    expect((await subagentSendTool.execute(args, child)).success).toBe(true)
    expect(drainPendingSteers('parent-session', 'root-run-1')).toEqual([])
  })

  it('subagent_followup queues directly when child is actively running', async () => {
    registerSteerSession('child-session-1', 'child-run-1')
    mockStore.followupAdmission.mockResolvedValue(null)
    mockStore.latestChildHeader.mockResolvedValue({
      runId: 'child-run-1',
      childSessionId: 'child-session-1',
      parentSessionId: 'parent-session',
      rootSessionId: 'parent-session',
      status: 'running',
      description: 'worker', planStepId: 'step-2',
      continuation: {},
    })

    const res = await subagentFollowupTool.execute(
      { childSessionId: 'child-session-1', message: 'add unit tests for steer', requestKey: 'fk-1' },
      makeCtx(),
    )
    expect(res.success).toBe(true)
    expect(JSON.parse(res.output)).toMatchObject({
      action: 'queued',
      childSessionId: 'child-session-1',
      runId: 'child-run-1',
    })

    const drained = drainPendingSteers('child-session-1', 'child-run-1')
    expect(drained).toHaveLength(1)
    expect(drained[0]).toMatchObject({ source: 'subagent_followup', planStepId: 'step-2' })
  })

  it('subagent_followup short-polls winding-down child until terminal and seamlessly resumes', async () => {
    // Not registered in steer-queue (simulating child already exited react.ts finally block)
    mockStore.followupAdmission.mockResolvedValue(null)
    let pollCount = 0
    mockStore.latestChildHeader.mockImplementation(async () => {
      pollCount++
      return {
        runId: 'child-run-1',
        childSessionId: 'child-session-1',
        parentSessionId: 'parent-session',
        rootSessionId: 'parent-session',
        status: pollCount >= 3 ? 'succeeded' : 'running',
        description: 'worker',
        continuation: {},
      }
    })
    mockStore.reserveFollowup.mockResolvedValue({
      resumeFromRunId: 'child-run-1',
      parentToolCallId: 'tc-1',
      parentMessageId: 'msg-1',
      description: 'worker',
    })
    mockExecuteSubagent.mockResolvedValue({
      success: true,
      output: JSON.stringify({ runId: 'child-run-2', childSessionId: 'child-session-1' }),
    })

    const res = await subagentFollowupTool.execute(
      { childSessionId: 'child-session-1', message: 'continue with phase 2', requestKey: 'fk-2' },
      makeCtx(),
    )
    expect(res.success).toBe(true)
    expect(pollCount).toBeGreaterThanOrEqual(3)
    expect(JSON.parse(res.output)).toMatchObject({
      action: 'started',
      runId: 'child-run-2',
      childSessionId: 'child-session-1',
    })
    expect(mockExecuteSubagent).toHaveBeenCalledWith(
      { task: 'continue with phase 2', resumeRunId: 'child-run-1', description: 'worker' },
      expect.anything(),
      { asynchronous: true },
    )
  })
})
