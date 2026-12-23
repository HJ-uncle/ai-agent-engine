import { describe, expect, it } from 'vitest'
import { persistedTurnProjection } from '../chat-snapshot.js'
import type { Message } from '../../../core/agent-context/types.js'
import type { RootRun } from '../../../storage/root-runs/index.js'

const run: RootRun = {
  schemaVersion: 1, runId: 'run-1', sessionId: 'session-1', turnId: 'turn-1',
  userMessageId: 'user-1', assistantMessageId: 'assistant-1', seq: 1, version: 1,
  status: 'running', modelId: 'model-a', actualModelId: 'model-a',
  workspacePaths: [], createdAt: 1, updatedAt: 1, pending: [],
}
const assistant = (id: string, usage: Record<string, number>): Message => ({
  id, role: 'assistant', content: '', conversationId: run.turnId, usage,
}) as Message

describe('persisted context and billing snapshots', () => {
  it('replays the stored plan association on both tool frames', () => {
    const metadata = { planStepId: 'step-1' }
    const projection = persistedTurnProjection([
      { ...assistant('a', {}), toolCall: { id: 'call', name: 'read_file', args: {} }, metadata },
      { role: 'tool', toolCallId: 'call', toolName: 'read_file', content: 'ok', conversationId: run.turnId, metadata },
    ], run)
    expect(projection.slice(0, 2)).toMatchObject([{ toolStart: { ...metadata, toolCallId: 'call' } },
      { toolResult: { ...metadata, toolCallId: 'call' } }])
  })
  it('keeps legacy untagged rows on the immutable original attempt after repeated continuation', () => {
    const continuedRun = { ...run, attemptId: 'third', assistantMessageId: 'third-segment', createdAt: 1,
      serverAdmissionReceipt: { attemptId: 'first' },
      continuationReceipt: { previousAttemptId: 'second', assistantAnchorId: 'original-segment' },
    } as unknown as RootRun
    const projection = persistedTurnProjection([{ ...assistant('original-segment', { promptTokens: 10 }), content: 'Original evidence.' }], continuedRun)
    expect(projection[0]).toEqual({ assistantSegment: { runId: run.runId, turnId: run.turnId,
      attemptId: 'first', messageId: 'original-segment', createdAt: 1 } })
  })
  it('marks each retained attempt once without splitting tool iterations or repeating usage', () => {
    const continuedRun = { ...run, attemptId: 'attempt-3', assistantMessageId: 'segment-3', createdAt: 1 } as RootRun
    const history = [
      { ...assistant('tool-row', { promptTokens: 10 }), content: 'first;', metadata: { attemptId: 'attempt-1', assistantSegmentId: 'segment-1' } },
      { ...assistant('segment-1', { promptTokens: 20 }), content: 'partial;', metadata: { attemptId: 'attempt-1', assistantSegmentId: 'segment-1' } },
      { ...assistant('segment-2', { promptTokens: 30 }), content: 'continued;', metadata: { attemptId: 'attempt-2', assistantSegmentId: 'segment-2' } },
    ]
    const projection = persistedTurnProjection(history, continuedRun)
    expect(projection.filter(frame => frame.assistantSegment).map(frame => frame.assistantSegment)).toEqual([
      { runId: run.runId, turnId: run.turnId, attemptId: 'attempt-1', messageId: 'segment-1', createdAt: 1 },
      { runId: run.runId, turnId: run.turnId, attemptId: 'attempt-2', messageId: 'segment-2', createdAt: 1 },
    ])
    expect(projection.filter(frame => frame.content).map(frame => frame.content).join('')).toBe('first;partial;continued;')
    expect(projection.find(frame => frame.usage)?.usage).toMatchObject({ promptTokens: 60, currentPromptTokens: 30 })
  })
  it('pairs input estimate provenance with its own invocation across recovery', () => {
    const first = { ...assistant('estimated', { promptTokens: 17 }), metadata: { contextUsageEstimated: true } }
    expect(persistedTurnProjection([first], run).find(frame => frame.usage)?.usage).toMatchObject({
      currentPromptTokens: 17, contextUsageEstimated: true,
    })
    const measured = { ...assistant('measured', { promptTokens: 21 }), metadata: { contextUsageEstimated: false, usageEstimated: true } }
    expect(persistedTurnProjection([first, measured], run).find(frame => frame.usage)?.usage).toMatchObject({
      promptTokens: 38, currentPromptTokens: 21, contextUsageEstimated: false,
    })
    expect(persistedTurnProjection([first, assistant('legacy', { promptTokens: 23 })], run).find(frame => frame.usage)?.usage)
      .not.toHaveProperty('contextUsageEstimated')
  })

  it('rehydrates shrinking context with increasing billing and clears a previous model window', () => {
    const history = [
      assistant('a', { promptTokens: 12_000, currentPromptTokens: 12_000, contextWindow: 100_000 }),
      assistant('b', { promptTokens: 22_000, currentPromptTokens: 22_000, contextWindow: 100_000 }),
      assistant('c', { promptTokens: 10_000, currentPromptTokens: 10_000 }),
      { ...assistant('other', { promptTokens: 90_000 }), conversationId: 'other-turn' },
    ]
    expect(persistedTurnProjection(history, run).find(frame => frame.usage)?.usage).toEqual({
      promptTokens: 44_000, currentPromptTokens: 10_000, modelId: 'model-a',
    })
  })

  it('derives the latest legacy input snapshot before adding persisted invocation increments', () => {
    const history = [assistant('a', { promptTokens: 12_000 }), assistant('b', { promptTokens: 22_000 }),
      assistant('c', { promptTokens: 10_000 }), assistant('model-only', {})]
    expect(persistedTurnProjection(history, run).find(frame => frame.usage)?.usage).toEqual({
      promptTokens: 44_000, currentPromptTokens: 10_000, modelId: 'model-a',
    })
  })

  it('keeps the context model when a later model-only row has no new input', () => {
    const history = [{ ...assistant('input', { promptTokens: 12_000 }), modelId: 'input-model' },
      { ...assistant('model-only', {}), modelId: 'new-model' }]
    expect(persistedTurnProjection(history, run).find(frame => frame.usage)?.usage).toEqual({
      promptTokens: 12_000, currentPromptTokens: 12_000, modelId: 'new-model', contextModelId: 'input-model',
    })
  })

  it('recovers a provisional interrupted request without replacing the previous confirmed input', () => {
    const history = [
      { ...assistant('confirmed', { promptTokens: 55_327, contextWindow: 128_000 }), modelId: 'confirmed-model',
        metadata: { contextUsageEstimated: false, contextUsageProvisional: false, requestInputTokenEstimate: 63_000 } },
      { ...assistant('interrupted', { promptTokens: 19_848, contextWindow: 128_000 }), modelId: 'active-model',
        metadata: { partial: true, contextUsageEstimated: false, contextUsageProvisional: true, requestInputTokenEstimate: 64_673 } },
    ]
    expect(persistedTurnProjection(history, run).find(frame => frame.usage)?.usage).toEqual({
      promptTokens: 75_175, currentPromptTokens: 19_848, contextWindow: 128_000, modelId: 'active-model', contextModelId: 'active-model',
      contextUsageEstimated: false, contextUsageProvisional: true, requestInputTokenEstimate: 64_673,
      confirmedContext: { used: 55_327, contextWindow: 128_000, modelId: 'confirmed-model' },
    })
  })

  it('keeps request estimates out of billing and confirms terminal reported counts including explicit zero', () => {
    const measured = { ...assistant('measured', { promptTokens: 56_306, completionTokens: 1_295, totalTokens: 57_601, contextWindow: 128_000 }),
      metadata: { contextUsageEstimated: false, contextUsageProvisional: false, requestInputTokenEstimate: 64_673 } }
    expect(persistedTurnProjection([measured], run).find(frame => frame.usage)?.usage).toMatchObject({
      totalTokens: 57_601, requestInputTokenEstimate: 64_673, confirmedContext: { used: 56_306, contextWindow: 128_000 },
    })
    const zero = { ...assistant('zero', { promptTokens: 0 }), metadata: { contextUsageEstimated: false } }
    expect(persistedTurnProjection([measured, zero], run).find(frame => frame.usage)?.usage).toMatchObject({ confirmedContext: { used: 0 } })
    expect(persistedTurnProjection([measured, zero], run).find(frame => frame.usage)?.usage).not.toHaveProperty('requestInputTokenEstimate')
    expect(persistedTurnProjection([measured, zero], run).find(frame => frame.usage)?.usage).not.toHaveProperty('contextUsageProvisional')
  })

  it('closes orphaned persisted tool calls without tool results while preserving active waiting tools', () => {
    const interruptedCall = {
      ...assistant('orphan-grep', {}),
      toolCall: { id: 'c10BoD26', name: 'grep', args: {} },
      metadata: {
        attemptId: 'attempt-1',
        interruptedToolArguments: { raw: '{"path":"D:\\\\dev\\\\ai-agent-engine\\\\src"' },
      },
    }
    const laterCall = {
      ...assistant('later-grep', {}),
      toolCall: { id: 'xKxmn7GK', name: 'grep', args: { path: 'src' } },
      metadata: { attemptId: 'attempt-2' },
    }
    const laterResult: Message = {
      id: 'tool-res-1', role: 'tool', toolCallId: 'xKxmn7GK', toolName: 'grep',
      content: 'Found 1 match', conversationId: run.turnId, metadata: { status: 'succeeded', success: true },
    } as Message
    const continuedRun = { ...run, attemptId: 'attempt-2', status: 'running' as const }
    const projection = persistedTurnProjection([interruptedCall, laterCall, laterResult], continuedRun)
    const orphanResults = projection.filter(frame => (frame.toolResult as { toolCallId?: string } | undefined)?.toolCallId === 'c10BoD26')
    expect(orphanResults).toHaveLength(1)
    expect(orphanResults[0]).toMatchObject({
      toolResult: {
        toolCallId: 'c10BoD26',
        name: 'grep',
        success: false,
        status: 'interrupted',
        metadata: { status: 'interrupted', notExecuted: true, interrupted: true, syntheticRecovery: true },
      },
    })

    const waitingRun = {
      ...run,
      status: 'waiting' as const,
      pending: [{
        id: 'perm-1', kind: 'permission' as const, status: 'pending' as const,
        toolCallId: 'wait-call', toolName: 'delete_file', createdAt: 1,
      }],
    } as unknown as RootRun
    const waitingAnnouncement = {
      ...assistant('wait-row', {}),
      toolCall: { id: 'wait-call', name: 'delete_file', args: { path: 'a.txt' } },
    }
    const waitingProjection = persistedTurnProjection([waitingAnnouncement], waitingRun)
    expect(waitingProjection.some(frame => (frame.toolResult as { toolCallId?: string } | undefined)?.toolCallId === 'wait-call')).toBe(false)
  })

  it('replays every batch fileChange from metadata.changes without duplicating metadata.change', () => {
    const batchCall = {
      ...assistant('batch-del', {}),
      toolCall: { id: 'del-batch-1', name: 'delete_file', args: { paths: ['a.txt', 'b.txt'] } },
    }
    const batchResult: Message = {
      id: 'tool-del-1',
      role: 'tool',
      toolCallId: 'del-batch-1',
      toolName: 'delete_file',
      content: '{"batch":true,"batchStatus":"all_succeeded"}',
      conversationId: run.turnId,
      metadata: {
        status: 'succeeded',
        success: true,
        change: { id: 'chg-1', path: 'a.txt', kind: 'delete' },
        changes: [
          { id: 'chg-1', path: 'a.txt', kind: 'delete' },
          { id: 'chg-2', path: 'b.txt', kind: 'delete' },
        ],
      },
    } as Message
    const projection = persistedTurnProjection([batchCall, batchResult], run)
    const fileChanges = projection
      .map(frame => frame.fileChange as { id?: string; path?: string; toolCallId?: string } | undefined)
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
    expect(fileChanges).toEqual([
      { id: 'chg-1', path: 'a.txt', kind: 'delete', toolCallId: 'del-batch-1' },
      { id: 'chg-2', path: 'b.txt', kind: 'delete', toolCallId: 'del-batch-1' },
    ])
  })
})
