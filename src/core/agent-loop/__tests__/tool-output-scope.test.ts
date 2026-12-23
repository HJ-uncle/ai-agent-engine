import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../agent-context/types.js'
import { boundedToolContext, getToolOutputLimit } from '../tool-output-limit.js'
import { truncateToolOutput } from '../react.js'

afterEach(() => vi.unstubAllEnvs())

describe('per-invocation batch output allowance', () => {
  it('isolates concurrent siblings and clamps descendants without mutating the parent', () => {
    vi.stubEnv('OSM_MODE', 'off')
    vi.stubEnv('TOOL_OUTPUT_MAX_CHARS', '4000')
    const ctx = { toolProfile: 'general', signal: new AbortController().signal } as AgentContext
    const first = boundedToolContext(ctx, 1000), second = boundedToolContext(ctx, 2000)
    expect(getToolOutputLimit(ctx.toolProfile, ctx)).toBe(4000)
    expect(getToolOutputLimit(first.toolProfile, first)).toBe(1000)
    expect(getToolOutputLimit(second.toolProfile, second)).toBe(2000)
    expect(getToolOutputLimit(first.toolProfile, boundedToolContext(first, 9000))).toBe(1000)
    expect(first.signal).toBe(ctx.signal)
    expect(Object.keys(first)).toEqual(Object.keys(ctx))
    expect(JSON.stringify(first)).toBe(JSON.stringify(ctx))
  })

  it.each([0, -1, NaN, Infinity])('rejects invalid scope allowance %s', limit => {
    expect(() => boundedToolContext({} as AgentContext, limit)).toThrow()
  })

  it('aligns default output allowances with Codex (~40k balanced, 64KB code) and uses middle truncation for structured JSON', () => {
    vi.stubEnv('TOOL_OUTPUT_MAX_CHARS', '')
    vi.stubEnv('CODE_TOOL_OUTPUT_MAX_CHARS', '')
    vi.stubEnv('OSM_MODE', 'balanced')
    expect(getToolOutputLimit('general')).toBe(40_000)
    expect(getToolOutputLimit('code')).toBe(65_536)

    vi.stubEnv('OSM_MODE', 'off')
    expect(getToolOutputLimit('general')).toBe(20_000)

    const payload = JSON.stringify({
      path: 'build.log',
      content: 'HEAD_START_' + 'm'.repeat(3000) + '_TAIL_ERROR_SUMMARY',
      hasMore: false,
    })
    const truncated = truncateToolOutput(payload, 500)
    expect(truncated.length).toBeLessThanOrEqual(500)
    const parsed = JSON.parse(truncated) as { path: string; content: string; truncated: boolean }
    expect(parsed.path).toBe('build.log')
    expect(parsed.truncated).toBe(true)
    expect(parsed.content).toContain('HEAD_START_')
    expect(parsed.content).toContain('_TAIL_ERROR_SUMMARY')
    expect(parsed.content).toMatch(/\.\.\. \[truncated \d+ chars\] \.\.\./)
  })
})
