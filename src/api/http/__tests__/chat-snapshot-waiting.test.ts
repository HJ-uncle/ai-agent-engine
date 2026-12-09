import { describe, expect, it } from 'vitest'
import { persistedTurnProjection } from '../chat-snapshot.js'
import type { DeferredToolCall, Message } from '../../../core/agent-context/types.js'
import type { RootRun, RootRunStatus } from '../../../storage/root-runs/index.js'

type WaitingRun = Omit<RootRun, 'pending'> & {
  pending: Array<RootRun['pending'][number] & { parkedAttemptId?: string }>
  deferredToolCalls?: DeferredToolCall[]
}

const baseRun = {
  runId: 'run-waiting', turnId: 'turn-waiting', userMessageId: 'user-waiting',
  actualModelId: 'model-a', pending: [],
} as unknown as WaitingRun

function deferred(id: string, name: string, batchIndex: number, parkedAttemptId = 'attempt-parked'): DeferredToolCall {
  return { toolCall: { id, name, args: { id } }, messageId: `message-${id}`, batchIndex, parkedAttemptId }
}

function pending(id: string, status: 'pending' | 'answered' = 'pending', parkedAttemptId = 'attempt-parked') {
  return { requestId: id, kind: 'ask' as const, toolCallId: id, toolName: 'ask_user', args: {}, status, parkedAttemptId }
}

function assistantCall(call: DeferredToolCall): Message {
  return { id: call.messageId, role: 'assistant', content: '', toolCall: call.toolCall } as Message
}

describe('persisted waiting tool projection', () => {
  it('restores matching deferred calls in batch order with waiting outcomes', () => {
    const later = deferred('call-later', 'write_file', 2)
    const earlier = deferred('call-earlier', 'read_file', 1)
    const run = { ...baseRun, status: 'waiting', attemptId: 'attempt-current',
      pending: [pending('interaction-pending')], deferredToolCalls: [later, earlier] } as WaitingRun
    const projection = persistedTurnProjection([assistantCall(later), assistantCall(earlier)], run)

    expect(projection.filter(frame => frame.toolStart).slice(-2)).toEqual([
      { toolStart: { name: 'read_file', toolName: 'read_file', toolCallId: 'call-earlier', args: { id: 'call-earlier' },
        messageId: 'message-call-earlier', rootRunId: run.runId, turnId: run.turnId } },
      { toolStart: { name: 'write_file', toolName: 'write_file', toolCallId: 'call-later', args: { id: 'call-later' },
        messageId: 'message-call-later', rootRunId: run.runId, turnId: run.turnId } },
    ])
    expect(projection.at(-1)).toEqual({ run: { ...baseRun, status: 'waiting', attemptId: 'attempt-current',
      pending: [{ ...pending('interaction-pending'), parkedAttemptId: undefined }], deferredToolCallIds: ['call-earlier', 'call-later'] } })
    expect(projection.at(-1)?.run).not.toHaveProperty('deferredToolCalls')
    expect(projection.at(-1)?.run).not.toHaveProperty('pending[0].parkedAttemptId')
    expect(projection.filter(frame => frame.toolResult)).toEqual([
      { toolResult: { toolCallId: 'call-earlier', name: 'read_file', toolName: 'read_file',
        output: '', status: 'waiting', metadata: { status: 'waiting', deferred: true, waitingReason: 'batch_waiting' },
        rootRunId: run.runId, turnId: run.turnId } },
      { toolResult: { toolCallId: 'call-later', name: 'write_file', toolName: 'write_file',
        output: '', status: 'waiting', metadata: { status: 'waiting', deferred: true, waitingReason: 'batch_waiting' },
        rootRunId: run.runId, turnId: run.turnId } },
    ])
  })

  it('requires an equal parked attempt and a still-pending interaction', () => {
    const run = { ...baseRun, status: 'waiting', pending: [pending('call-stale', 'pending', 'attempt-current'), pending('call-answered', 'answered')],
      deferredToolCalls: [deferred('call-stale', 'read_file', 1, 'attempt-old'), deferred('call-answered', 'read_file', 2),
        deferred('call-missing', 'read_file', 3)] } as WaitingRun
    expect(persistedTurnProjection([], run).filter(frame => frame.toolStart || frame.toolResult)).toEqual([])
  })

  it.each<RootRunStatus>(['cancelled', 'succeeded', 'failed', 'interrupted', 'running'])('does not project waiting tools for a %s run', status => {
    const run = { ...baseRun, status, pending: [pending('interaction')], deferredToolCalls: [deferred('call-waiting', 'read_file', 1)] } as WaitingRun
    expect(persistedTurnProjection([], run).filter(frame => frame.toolStart || frame.toolResult)).toEqual([])
  })
})
