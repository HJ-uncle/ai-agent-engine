import { describe, expect, it, vi } from 'vitest'
import type { Message } from '../../agent-context/types.js'
import { fallbackSummary, finalizationMessages, partialEvidence, TerminalCommitter } from '../finalization.js'

describe('TerminalCommitter', () => {
  it('shares an attempt during and after observer work, even if aborted after dispatch', async () => {
    const controller = new AbortController()
    let finish!: () => void
    const onOutcome = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    const terminal = new TerminalCommitter({ onOutcome }, controller.signal)
    expect(terminal.started).toBe(false)
    const first = terminal.commitOnce({ status: 'succeeded', finalOutput: 'done' })
    expect(terminal.started).toBe(true)
    expect(terminal.commitOnce({ status: 'failed' })).toBe(first)
    await Promise.resolve()
    controller.abort()
    expect(terminal.commitOnce({ status: 'cancelled' })).toBe(first)
    finish()
    await expect(first).resolves.toEqual({ status: 'succeeded', finalOutput: 'done' })
    expect(terminal.commitOnce({ status: 'blocked' })).toBe(first)
    expect(onOutcome).toHaveBeenCalledTimes(1)
  })

  it.each(['aborted', 'abort before dispatch', 'competing cancellation'])('prioritizes cancellation: %s', async mode => {
    const controller = new AbortController()
    if (mode === 'aborted') controller.abort()
    const onOutcome = vi.fn()
    const terminal = new TerminalCommitter({ onOutcome }, controller.signal)
    const first = terminal.commitOnce({ status: 'succeeded', output: 'done', finalOutput: 'done', partialOutput: 'prefix' })
    if (mode === 'abort before dispatch') controller.abort()
    if (mode === 'competing cancellation') expect(terminal.commitOnce({ status: 'cancelled', partialOutput: 'prefix' })).toBe(first)
    const expected = { status: 'cancelled', stopReason: 'cancelled', partialOutput: 'prefix' }
    await expect(first).resolves.toEqual(expected)
    expect(onOutcome).toHaveBeenCalledWith(expected)
    expect(onOutcome).toHaveBeenCalledTimes(1)
  })

  it.each(['throw', 'reject'])('shares a failed attempt without reporting success or retrying: %s', async mode => {
    const error = new Error('write failed')
    const onOutcome = vi.fn(() => {
      if (mode === 'throw') throw error
      return Promise.reject(error)
    })
    const terminal = new TerminalCommitter({ onOutcome })
    const first = terminal.commitOnce({ status: 'succeeded' })
    await expect(first).rejects.toBe(error)
    expect(terminal.started).toBe(true)
    expect(terminal.commitOnce({ status: 'failed' })).toBe(first)
    expect(onOutcome).toHaveBeenCalledTimes(1)
  })

  it('uses the confirmed cancellation when the durable transaction overrides success', async () => {
    const terminal = new TerminalCommitter({ onOutcome: async () => ({ status: 'cancelled', stopReason: 'cancelled' }) })
    await expect(terminal.commitOnce({ status: 'succeeded', output: 'done' })).resolves.toEqual({ status: 'cancelled', stopReason: 'cancelled' })
  })

  it('supports a missing observer', async () => {
    await expect(new TerminalCommitter(undefined).commitOnce({ status: 'blocked' })).resolves.toEqual({ status: 'blocked' })
  })
})

describe('fallbackSummary', () => {
  it('uses only current-turn structured results and does not repeat text or expose arguments', () => {
    const messages: Message[] = [
      { role: 'tool', content: 'previous', metadata: { success: true } },
      { role: 'user', content: 'request' },
      { role: 'assistant', content: 'already streamed', reasoningContent: 'hidden',
        toolCall: { id: '1', name: 'read_file', args: { path: 'private-argument' } } },
      { role: 'tool', toolCallId: '1', content: 'untrusted', metadata: { status: 'succeeded', success: true } },
      { role: 'tool', content: 'private-error', metadata: { success: false } },
      { role: 'tool', content: '{"success":true}', toolName: 'untrusted' },
      { role: 'tool', content: '', metadata: { status: 'waiting', success: true } },
      { role: 'tool', content: '', metadata: { notExecuted: true, success: false } },
    ]
    const text = fallbackSummary(messages, 'private-reason', 2)
    expect(text).toBe(fallbackSummary(messages, 'private-reason', 2))
    expect(text).toContain('5 条工具记录，其中明确成功 1 条、失败 1 条')
    expect(text).toContain('2 项结果未知')
    expect(text).not.toMatch(/private|untrusted|hidden|already streamed|request|previous|success|已完成/)
    expect(partialEvidence(messages)).not.toContain('private-argument')
    expect(finalizationMessages(messages)[0].content).not.toContain('private-argument')
  })

  it('stays conservative without evidence, including unrecognized reasons and invalid counts', () => {
    expect(fallbackSummary([], 'budget', 0)).toContain('预算不足')
    const text = fallbackSummary([], '__proto__', Infinity)
    expect(text).toContain('尚未取得工具证据')
    expect(text).not.toMatch(/__proto__|Infinity|结果未知|已完成/)
  })
})
