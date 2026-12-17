import { afterEach, describe, expect, it } from 'vitest'
import {
  drainPendingSteers,
  enqueueSteer,
  hasPendingSteer,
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
