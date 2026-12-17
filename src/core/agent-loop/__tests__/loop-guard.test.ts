import { describe, expect, it } from 'vitest'
import { ConsecutiveFailureGuard, DEFAULT_MAX_DURATION_MS, DEFAULT_MAX_ITERATIONS, normalizeErrorFingerprint, ReadonlyLoopGuard, TurnBudgetReminder } from '../loop-guard.js'
import type { ToolResult } from '../../agent-context/types.js'
import { sanitizeGeminiMessages } from '../../llm-adapter/openai.js'

describe('ReadonlyLoopGuard & turn budget defaults', () => {
  it('provides unbounded default turn limits for 7x24 execution', () => {
    expect(DEFAULT_MAX_ITERATIONS).toBe(Number.POSITIVE_INFINITY)
    expect(DEFAULT_MAX_DURATION_MS).toBe(Number.POSITIVE_INFINITY)
  })

  it('warns and then breaks when repeatedly reading the same files without progress', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 4, breakThreshold: 6 })
    // First read establishes baseline; next 3 identical reads reach stagnantStreak = 3.
    for (let i = 0; i < 4; i++) {
      expect(guard.recordIteration([{ name: 'read_file', args: { path: 'src/Composer.tsx' } }]).action).toBe('ok')
    }
    const warn = guard.recordIteration([{ name: 'read_file', args: { path: 'src/Composer.tsx' } }])
    expect(warn.action).toBe('warn')
    expect(guard.recordIteration([{ name: 'read_file', args: { path: 'src/Composer.tsx' } }]).action).toBe('ok')
    const broken = guard.recordIteration([{ name: 'read_file', args: { path: 'src/Composer.tsx' } }])
    expect(broken.action).toBe('break')
  })

  it('does not false-positive when deep readonly exploration revisits a file alongside new targets', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 4, breakThreshold: 6 })
    for (let i = 0; i < 20; i++) {
      const status = guard.recordIteration([
        { name: 'read_file', args: { files: [{ path: 'src/shared.ts' }, { path: `src/module-${i}.ts` }] } },
      ])
      expect(status.action).toBe('ok')
    }
  })

  it('resets streak when a mutating or execution tool runs', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 4, breakThreshold: 6 })
    for (let i = 0; i < 3; i++) {
      guard.recordIteration([{ name: 'read_file', args: { path: 'src/Composer.tsx' } }])
    }
    expect(guard.recordIteration([{ name: 'edit_file', args: { path: 'src/Composer.tsx' } }]).action).toBe('ok')
    for (let i = 0; i < 3; i++) {
      expect(guard.recordIteration([{ name: 'read_file', args: { path: 'src/Composer.tsx' } }]).action).toBe('ok')
    }
  })

  it('does not trigger on normal exploration of distinct files', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 4, breakThreshold: 6 })
    for (let i = 0; i < 10; i++) {
      expect(guard.recordIteration([{ name: 'read_file', args: { path: `src/file-${i}.ts` } }]).action).toBe('ok')
    }
  })

  it('monitors get_skill and list_skills as read-only exploration tools', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 3, breakThreshold: 5 })
    expect(guard.recordIteration([{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: '' } }]).action).toBe('ok')
    expect(guard.recordIteration([{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: '' } }]).action).toBe('ok')
    expect(guard.recordIteration([{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: '' } }]).action).toBe('ok')
    expect(guard.recordIteration([{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: '' } }]).action).toBe('warn')
    expect(guard.recordIteration([{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: '' } }]).action).toBe('ok')
    expect(guard.recordIteration([{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: '' } }]).action).toBe('break')
  })

  it('does not count distinct line ranges of the same file as repeats', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 4, breakThreshold: 6 })
    for (let i = 0; i < 15; i++) {
      const start = i * 100 + 1
      const end = start + 99
      expect(
        guard.recordIteration(
          [{ name: 'read_file', args: { path: 'src/Composer.tsx', start_line: start, end_line: end } }],
          [makeResult('succeeded', `chunk-${i}`)],
        ).action,
      ).toBe('ok')
    }
  })

  it('resets repeat count when the same read target returns changed content', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 3, breakThreshold: 5 })
    for (let i = 0; i < 8; i++) {
      expect(
        guard.recordIteration(
          [{ name: 'read_file', args: { path: 'src/Composer.tsx', start_line: 1, end_line: 100 } }],
          [makeResult('succeeded', `version-${i}`)],
        ).action,
      ).toBe('ok')
    }
  })

  it('still warns and breaks when the exact same range returns identical output repeatedly', () => {
    const guard = new ReadonlyLoopGuard({ warningThreshold: 3, breakThreshold: 5 })
    const call = [{ name: 'read_file', args: { path: 'src/Composer.tsx', start_line: 1, end_line: 100 } }]
    const same = [makeResult('succeeded', 'unchanged-body')]
    expect(guard.recordIteration(call, same).action).toBe('ok')
    expect(guard.recordIteration(call, same).action).toBe('ok')
    expect(guard.recordIteration(call, same).action).toBe('ok')
    expect(guard.recordIteration(call, same).action).toBe('warn')
    expect(guard.recordIteration(call, same).action).toBe('ok')
    expect(guard.recordIteration(call, same).action).toBe('break')
  })
})

function makeResult(status: 'succeeded' | 'failed', error?: string): ToolResult {
  return {
    success: status === 'succeeded',
    status,
    output: error ?? '',
    error,
    durationMs: 1,
  }
}

describe('ConsecutiveFailureGuard', () => {
  it('warns at 4 consecutive deterministic failures and breaks at 8 even when arguments vary', () => {
    const guard = new ConsecutiveFailureGuard()
    for (let i = 1; i <= 3; i++) {
      const status = guard.recordBatch(
        [{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: `references/guess-${i}.md` } }],
        [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')],
      )
      expect(status.action).toBe('ok')
    }
    const warn = guard.recordBatch(
      [{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: 'references/guess-4.md' } }],
      [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')],
    )
    expect(warn.action).toBe('warn')

    for (let i = 5; i <= 7; i++) {
      const status = guard.recordBatch(
        [{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: `references/guess-${i}.md` } }],
        [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')],
      )
      expect(status.action).toBe('ok')
    }
    const brk = guard.recordBatch(
      [{ name: 'get_skill', args: { name: 'ui-ux-pro-max', resource: 'references/guess-8.md' } }],
      [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')],
    )
    expect(brk.action).toBe('break')
  })

  it('keeps per-tool failure streak across unrelated successful tool calls and resets when the same tool succeeds', () => {
    const guard = new ConsecutiveFailureGuard()
    for (let i = 0; i < 3; i++) {
      guard.recordBatch([{ name: 'get_skill', args: {} }], [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')])
    }
    guard.recordBatch([{ name: 'read_file', args: {} }], [makeResult('succeeded')])
    const warn = guard.recordBatch([{ name: 'get_skill', args: {} }], [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')])
    expect(warn.action).toBe('warn')

    guard.recordBatch([{ name: 'get_skill', args: {} }], [makeResult('succeeded')])
    const afterReset = guard.recordBatch([{ name: 'get_skill', args: {} }], [makeResult('failed', 'SKILL_RESOURCE_UNAVAILABLE')])
    expect(afterReset.action).toBe('ok')
  })

  it('ignores transient failures', () => {
    const guard = new ConsecutiveFailureGuard()
    for (let i = 0; i < 10; i++) {
      const status = guard.recordBatch(
        [{ name: 'web_fetch', args: {} }],
        [makeResult('failed', 'ETIMEDOUT: request timed out')],
      )
      expect(status.action).toBe('ok')
    }
  })
})

describe('sanitizeGeminiMessages', () => {
  it('drops empty assistant/system messages without tool_calls and fills empty user/tool messages', () => {
    const cleaned = sanitizeGeminiMessages([
      { role: 'system', content: '   ' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '' },
      { role: 'user', content: '' },
    ])
    expect(cleaned).toHaveLength(4)
    expect(cleaned[0]).toEqual({ role: 'user', content: 'hi' })
    expect(cleaned[1].role).toBe('assistant')
    expect((cleaned[1] as any).tool_calls).toHaveLength(1)
    expect(cleaned[2]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '(empty)' })
    expect(cleaned[3]).toEqual({ role: 'user', content: '(empty)' })
  })
})

describe('TurnBudgetReminder', () => {
  it('emits one-shot reminders at 50% and 80% without repeating', () => {
    const reminder = new TurnBudgetReminder()
    expect(reminder.check({ iteration: 2, maxIterations: 10, elapsedMs: 1000, maxDurationMs: 600_000 })).toBeUndefined()
    const half = reminder.check({ iteration: 5, maxIterations: 10, elapsedMs: 1000, maxDurationMs: 600_000 })
    expect(half).toContain('50% used')
    expect(reminder.check({ iteration: 6, maxIterations: 10, elapsedMs: 1000, maxDurationMs: 600_000 })).toBeUndefined()
    const high = reminder.check({ iteration: 8, maxIterations: 10, elapsedMs: 1000, maxDurationMs: 600_000 })
    expect(high).toContain('80% used')
    expect(reminder.check({ iteration: 9, maxIterations: 10, elapsedMs: 1000, maxDurationMs: 600_000 })).toBeUndefined()
  })

  it('does not trigger when both step and duration limits are unbounded', () => {
    const reminder = new TurnBudgetReminder()
    expect(reminder.check({ iteration: 500, maxIterations: Number.POSITIVE_INFINITY, elapsedMs: 999_999, maxDurationMs: Number.POSITIVE_INFINITY })).toBeUndefined()
  })
})

describe('normalizeErrorFingerprint & fingerprint-aware ConsecutiveFailureGuard', () => {
  const fail = (error: string): ToolResult => ({ success: false, status: 'failed', output: '', error })

  it('excludes cancellations and strips dynamic noise while keeping target scope for file/cmd tools', () => {
    expect(normalizeErrorFingerprint({ name: 'read_file', args: { path: 'a.ts' } }, fail('AbortError: cancelled'))).toBeNull()
    const fp1 = normalizeErrorFingerprint({ name: 'subagent_send' }, fail('Provide recipientParticipantId at 2026-12-16T10:00:01Z (120ms)'))
    const fp2 = normalizeErrorFingerprint({ name: 'subagent_send' }, fail('Provide recipientParticipantId at 2026-12-16T10:00:09Z (450ms)'))
    expect(fp1).toBe(fp2)
    const fileA = normalizeErrorFingerprint({ name: 'read_file', args: { path: 'src/a.ts' } }, fail('ENOENT'))
    const fileB = normalizeErrorFingerprint({ name: 'read_file', args: { path: 'src/b.ts' } }, fail('ENOENT'))
    expect(fileA).not.toBe(fileB)
  })

  it('does not trip early when exploring different files/errors, but breaks at 6 on same-fingerprint spinning and 15 globally', () => {
    const guard = new ConsecutiveFailureGuard()
    // 10 different file reads failing with ENOENT -> normal exploration, should not break
    for (let i = 1; i <= 10; i++) {
      const status = guard.recordBatch(
        [{ name: 'read_file', args: { path: `src/f${i}.ts` } }],
        [fail('ENOENT: file not found')],
      )
      expect(status.action).not.toBe('break')
    }
    // 5 more different failures reach global fallback threshold 15 -> break
    let lastStatus = guard.recordBatch([{ name: 'read_file', args: { path: 'src/f11.ts' } }], [fail('ENOENT')])
    for (let i = 12; i <= 15; i++) {
      lastStatus = guard.recordBatch([{ name: 'read_file', args: { path: `src/f${i}.ts` } }], [fail('ENOENT')])
    }
    expect(lastStatus.action).toBe('break')

    // Same tool + same fingerprint: warns at 4, breaks at 8
    guard.reset()
    for (let i = 1; i <= 3; i++) {
      expect(guard.recordBatch([{ name: 'subagent_send' }], [fail('Provide recipientParticipantId')]).action).toBe('ok')
    }
    expect(guard.recordBatch([{ name: 'subagent_send' }], [fail('Provide recipientParticipantId')]).action).toBe('warn')
    for (let i = 5; i <= 7; i++) {
      expect(guard.recordBatch([{ name: 'subagent_send' }], [fail('Provide recipientParticipantId')]).action).toBe('ok')
    }
    expect(guard.recordBatch([{ name: 'subagent_send' }], [fail('Provide recipientParticipantId')]).action).toBe('break')
  })
})
