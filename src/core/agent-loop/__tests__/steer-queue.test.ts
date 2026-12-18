import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message } from '../../agent-context/types.js'
import { ReActStrategy } from '../react.js'

vi.mock('../../../storage/todo/index.js', () => ({ TodoStore: class { async list() { return [] } } }))
vi.mock('../../../storage/results/index.js', () => ({ finalResults: { prepare: async () => undefined, stalePaths: async () => [] }, TOOL_RESULT_IMAGE_ASSETS: '__assets' }))
import {
  drainPendingSteers,
  enqueueSteer,
  hasPendingSteer, pendingInterrupt, subscribeInterrupt, finishInput, admitInput, peekPendingSteers,
  registerSteerSession,
  unregisterSteerSession,
} from '../steer-queue.js'
import { publicHistoryMessage } from '../../../api/http/history-projection.js'

describe('steer-queue', () => {
  const sessionId = 'test-steer-session'

  afterEach(() => {
    unregisterSteerSession(sessionId, 'run-1')
    unregisterSteerSession(sessionId, 'run-2')
  })

  it('returns no_active_run when session is not registered', () => {
    const res = enqueueSteer(sessionId, {
      clientMessageId: 'cm-1',
      message: 'hello',
      enqueuedAt: 1000,
    })
    expect(res).toEqual({ ok: false, reason: 'no_active_run' })
    expect(hasPendingSteer(sessionId)).toBe(false)
    expect(drainPendingSteers(sessionId)).toEqual([])
  })

  it('enqueues, deduplicates by clientMessageId, and drains in FIFO order', () => {
    registerSteerSession(sessionId, 'run-1')

    expect(enqueueSteer(sessionId, {
      clientMessageId: 'cm-1',
      message: 'first',
      enqueuedAt: 1000,
    })).toEqual({ ok: true, runId: 'run-1' })

    // Duplicate clientMessageId is accepted idempotently without duplicating queue entry
    expect(enqueueSteer(sessionId, {
      clientMessageId: 'cm-1',
      message: 'first duplicate',
      enqueuedAt: 1001,
    })).toEqual({ ok: true, runId: 'run-1' })

    expect(enqueueSteer(sessionId, {
      clientMessageId: 'cm-2',
      message: 'second',
      attachments: [{ type: 'file', path: 'a.txt' }],
      enqueuedAt: 1002,
    }, 'run-1')).toEqual({ ok: true, runId: 'run-1' })

    expect(hasPendingSteer(sessionId)).toBe(true)
    expect(hasPendingSteer(sessionId, 'run-1')).toBe(true)
    expect(hasPendingSteer(sessionId, 'run-2')).toBe(false)

    const drained = drainPendingSteers(sessionId, 'run-1')
    expect(drained).toHaveLength(2)
    expect(drained[0].clientMessageId).toBe('cm-1')
    expect(drained[0].message).toBe('first')
    expect(drained[1].clientMessageId).toBe('cm-2')
    expect(drained[1].attachments).toEqual([{ type: 'file', path: 'a.txt' }])

    expect(hasPendingSteer(sessionId, 'run-1')).toBe(false)
    expect(drainPendingSteers(sessionId, 'run-1')).toEqual([])

    // Duplicate after drain is still deduplicated within the same run
    expect(enqueueSteer(sessionId, {
      clientMessageId: 'cm-1',
      message: 'late retry',
      enqueuedAt: 1003,
    }, 'run-1')).toEqual({ ok: true, runId: 'run-1' })
    expect(hasPendingSteer(sessionId, 'run-1')).toBe(false)
  })

  it('returns run_mismatch when expectedRunId does not match active run', () => {
    registerSteerSession(sessionId, 'run-1')
    const res = enqueueSteer(sessionId, {
      clientMessageId: 'cm-1',
      message: 'hi',
      enqueuedAt: 1000,
    }, 'run-old')
    expect(res).toEqual({ ok: false, reason: 'run_mismatch', activeRunId: 'run-1' })
    expect(hasPendingSteer(sessionId)).toBe(false)
  })

  it('separates passive reports from interrupts and closes admission without losing a late report', async () => {
    registerSteerSession(sessionId, 'run-1')
    const wake = vi.fn()
    const off = subscribeInterrupt(sessionId, 'run-1', wake)
    const progress = { clientMessageId: 'same', message: 'question', enqueuedAt: 1, senderParticipantId: 'child:a', source: 'subagent_send' }
    enqueueSteer(sessionId, progress)
    enqueueSteer(sessionId, { ...progress, clientMessageId: 'done', collaborationKind: 'final' })
    expect(pendingInterrupt(sessionId)).toBe(false)
    expect(wake).not.toHaveBeenCalled()
    expect(await finishInput(sessionId, 'run-1')).toBeUndefined()
    enqueueSteer(sessionId, { ...progress, clientMessageId: 'ask', collaborationKind: 'question' })
    expect(pendingInterrupt(sessionId)).toBe('collaboration_pending')
    expect(hasPendingSteer(sessionId)).toBe(false)
    expect(wake).toHaveBeenCalledOnce()
    off()
    enqueueSteer(sessionId, { clientMessageId: 'same', enqueuedAt: 2, message: 'stop' })
    expect(pendingInterrupt(sessionId)).toBe(true)
    expect(peekPendingSteers(sessionId)).toHaveLength(3)
    expect(drainPendingSteers(sessionId).map(item => item.collaborationKind ?? 'user')).toEqual(['user', 'question', 'final', 'progress'])
    expect(pendingInterrupt(sessionId)).toBe(false)
    expect(await finishInput(sessionId, 'run-1')).toEqual([])
    expect(enqueueSteer(sessionId, progress).ok).toBe(false)
  })

  it('waits for a racing commit before sealing and rejects late sends', async () => {
    const journal = { put: vi.fn(async () => true) } as unknown as import('../steer-journal.js').SteerJournal
    registerSteerSession(sessionId, 'run-1', journal)
    const progress = { clientMessageId: 'p', message: 'update', source: 'subagent_send', enqueuedAt: 10 }
    const delivery = admitInput(sessionId, progress)
    const sealing = finishInput(sessionId, 'run-1')
    expect((await delivery).ok).toBe(true)
    expect(await sealing).toMatchObject([{ ...progress, deliveryId: expect.any(String) }])
    expect((await admitInput(sessionId, progress)).ok).toBe(false)
  })

  it('only unregisters when runId matches to prevent race conditions', () => {
    registerSteerSession(sessionId, 'run-1')
    registerSteerSession(sessionId, 'run-2')

    // Stale run-1 unregister must not remove run-2
    unregisterSteerSession(sessionId, 'run-1')
    expect(enqueueSteer(sessionId, {
      clientMessageId: 'cm-1',
      message: 'for run-2',
      enqueuedAt: 1000,
    }, 'run-2')).toEqual({ ok: true, runId: 'run-2' })

    // Matching run-2 unregister removes it
    unregisterSteerSession(sessionId, 'run-2')
    expect(enqueueSteer(sessionId, {
      clientMessageId: 'cm-2',
      message: 'after unregister',
      enqueuedAt: 1001,
    })).toEqual({ ok: false, reason: 'no_active_run' })
  })

  it.each([false, true])('projects each steer once with receiving turn identity (child=%s)', async child => {
    const history: Message[] = []
    const turnId = child ? 'local-turn' : 'root-turn'
    const ctx = {
      tenantId: 'tenant', sessionId, rootRunId: 'run-1', turnId, userMessageId: 'input', executionAttemptId: 'attempt',
      ...(child ? { parentSessionId: 'parent', runId: 'run-2' } : {}),
      tokenBudget: 100000, logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      history: { append: async (m: Message) => { history.push(m); return m.id },
        getHistory: async () => [...history], getRawTokenCount: async () => 0 },
      tools: { list: () => [], has: () => false },
    } as unknown as AgentContext
    const strategy = new ReActStrategy({ model: 'test', provider: 'test', complete: vi.fn(), countTokens: () => 0,
      stream: async function* () { yield { done: true, content: 'ok' } } })
    const events = []
    const participants = child
      ? { senderParticipantId: 'root:run-1', recipientParticipantId: `child:${sessionId}` }
      : { senderParticipantId: 'child:worker', recipientParticipantId: 'root:run-1' }
    const source = child ? 'subagent_followup' : 'subagent_send'
    const prefix = '\x00__user_message__'
    for await (const frame of strategy.run('initial', ctx)) {
      if (frame.startsWith('\x00__user_msg_id__')) {
        const item = { message: 'update', clientMessageId: 'cm', enqueuedAt: Date.now() }
        enqueueSteer(sessionId, item)
        enqueueSteer(sessionId, item)
        enqueueSteer(sessionId, { ...item, clientMessageId: 'reply', ...participants, source })
      }
      if (frame.startsWith(prefix)) events.push(JSON.parse(frame.slice(prefix.length)))
      if (events.length === 2) break
    }
    const saved = history.filter(m => m.metadata?.steer)
    expect(saved).toHaveLength(2)
    expect(events).toEqual(saved.map(publicHistoryMessage))
    const identity = { steer: true, turnId, rootRunId: 'run-1', executionAttemptId: 'attempt',
      ...(child ? { subagentRunId: 'run-2' } : { rootUserMessageId: 'input' }) }
    expect(events[0]).toMatchObject({ conversationId: turnId, clientMessageId: 'cm', metadata: { ...identity, steerSource: 'user' } })
    expect(events[1]).toMatchObject({ conversationId: turnId, clientMessageId: 'reply', metadata: { ...identity, ...participants, steerSource: source } })
    if (child) expect(events[1].metadata).not.toHaveProperty('rootUserMessageId')
  })

  it.each(['progress', 'final'] as const)('handles a late %s at the provider boundary', async kind => {
    const history: Message[] = []
    const ctx = {
      tenantId: 'tenant', sessionId, rootRunId: 'run-1', turnId: 'turn', userMessageId: 'input', executionAttemptId: 'attempt',
      tokenBudget: 100000, logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      history: { append: async (m: Message) => { history.push(m); return m.id },
        getHistory: async () => [...history], getRawTokenCount: async () => 0 },
      tools: { list: () => [], has: () => false },
    } as unknown as AgentContext
    let requests = 0
    const strategy = new ReActStrategy({ model: 'test', provider: 'test', complete: vi.fn(), countTokens: () => 0,
      stream: async function* () {
        if (++requests === 1) await admitInput(sessionId, { clientMessageId: 'late', enqueuedAt: Date.now(), message: 'report',
          source: 'subagent_send', senderParticipantId: 'child:worker', collaborationKind: kind }, 'run-1')
        yield { done: true, content: 'ok' }
      } })
    const events = []
    for await (const frame of strategy.run('initial', ctx)) events.push(frame)
    expect(events.join('')).not.toContain('[Error:')
    expect(history.filter(m => m.metadata?.clientMessageId === 'late')).toHaveLength(1)
    expect(requests).toBe(kind === 'progress' ? 1 : 2)
  })

  it('publicHistoryMessage projects metadata.clientMessageId to top-level clientMessageId', () => {
    const projected = publicHistoryMessage({
      id: 'm-1',
      role: 'user',
      content: 'steer msg',
      metadata: { clientMessageId: 'cm-42', steer: true },
    })
    expect(projected.clientMessageId).toBe('cm-42')
  })
})
