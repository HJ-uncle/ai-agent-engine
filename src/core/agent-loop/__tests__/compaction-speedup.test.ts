import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildCompactSummarizeFn } from '../compact-prompt.js'
import { preCompactEnabled, preCompactRatio } from '../compaction-metrics.js'
import type { Message } from '../../agent-context/types.js'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('compaction speedup: single-pass, bounded concurrent paging, and fallback', () => {
  it('uses a single LLM call when archived history fits within the 200k single-pass budget', async () => {
    // ~480k chars ≈ 120k tokens: previously split into 6+ serial 24k pages + merge.
    // Under a 200k window, single-pass budget is ~160k tokens, so this completes in 1 call.
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'EARLY_CONSTRAINT=keep-api-stable\n' + 'context detail line.\n'.repeat(4000) },
      { id: 'a1', role: 'assistant', content: 'implementation progress.\n'.repeat(6000) },
      { id: 'u2', role: 'user', content: 'middle details.\n'.repeat(6000) + 'TAIL_MARKER=verify-prefix-splice' },
    ]
    const prompts: string[] = []
    const complete = vi.fn(async (req: Message[]) => {
      const content = String(req[0].content)
      prompts.push(content)
      return { content: '<summary>Single pass preserved EARLY_CONSTRAINT and TAIL_MARKER.</summary>' }
    })

    const summarize = buildCompactSummarizeFn({ complete }, { archiveAvailable: true, contextWindow: 200_000, maxOutputTokens: 4096 })
    const result = await summarize(messages)

    expect(complete).toHaveBeenCalledTimes(1)
    expect(prompts[0]).toContain('EARLY_CONSTRAINT=keep-api-stable')
    expect(prompts[0]).toContain('TAIL_MARKER=verify-prefix-splice')
    expect(result).toContain('Single pass preserved EARLY_CONSTRAINT and TAIL_MARKER.')
  })

  it('runs oversized archive pages concurrently up to the configured cap and merges in original order', async () => {
    vi.stubEnv('AETHER_COMPACT_PAGE_TOKENS', '4000')
    vi.stubEnv('AETHER_COMPACT_CONCURRENCY', '3')

    const messages: Message[] = Array.from({ length: 8 }, (_, idx) => ({
      id: `m-${idx + 1}`,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: `SEGMENT_${idx + 1}\n` + 'ordinary work log entry.\n'.repeat(650),
    }))

    let inFlight = 0
    let maxInFlight = 0
    let mergePrompt = ''
    const complete = vi.fn(async (req: Message[]) => {
      const text = String(req[0].content)
      if (text.includes('[part 1]')) {
        mergePrompt = text
        return { content: '<summary>Ordered merged summary.</summary>' }
      }
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      // Reverse completion timing so later pages finish faster than earlier ones.
      const match = /SEGMENT_(\d+)/.exec(text)
      const seg = match ? Number(match[1]) : 1
      await new Promise(resolve => setTimeout(resolve, Math.max(5, (10 - seg) * 8)))
      inFlight--
      return { content: `<summary>Digest for first segment ${seg}</summary>` }
    })

    const summarize = buildCompactSummarizeFn({ complete }, { archiveAvailable: true, contextWindow: 12_000, maxOutputTokens: 1024 })
    const result = await summarize(messages)

    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(3)
    expect(mergePrompt).toContain('[part 1]\nDigest for first segment 1')
    expect(mergePrompt.indexOf('[part 1]')).toBeLessThan(mergePrompt.indexOf('[part 2]'))
    expect(result).toContain('Ordered merged summary.')
  })

  it('aborts sibling in-flight page requests immediately when one page fails', async () => {
    vi.stubEnv('AETHER_COMPACT_PAGE_TOKENS', '3000')
    vi.stubEnv('AETHER_COMPACT_CONCURRENCY', '3')

    const messages: Message[] = Array.from({ length: 6 }, (_, idx) => ({
      id: `abort-${idx + 1}`,
      role: 'user',
      content: `PART_${idx + 1}\n` + 'detailed execution transcript.\n'.repeat(500),
    }))

    const siblingSignals: AbortSignal[] = []
    let callNum = 0
    const complete = vi.fn(async (_req: Message[], opts?: { signal?: AbortSignal }) => {
      const current = ++callNum
      if (current === 1) {
        await new Promise(resolve => setTimeout(resolve, 15))
        throw new Error('Synthetic upstream 500')
      }
      if (opts?.signal) siblingSignals.push(opts.signal)
      return await new Promise<{ content: string }>((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('Aborted sibling')), { once: true })
      })
    })

    const summarize = buildCompactSummarizeFn({ complete }, { archiveAvailable: true, contextWindow: 10_000, maxOutputTokens: 1024 })
    await expect(summarize(messages)).rejects.toThrow('Synthetic upstream 500')
    expect(siblingSignals.length).toBeGreaterThan(0)
    expect(siblingSignals.every(s => s.aborted)).toBe(true)
  })

  it('splits a page in half and succeeds when upstream rejects it with a context-length error', async () => {
    const messages: Message[] = [
      { id: 'u-split-1', role: 'user', content: 'LEFT_FACT=alpha\n' + 'work note.\n'.repeat(200) },
      { id: 'u-split-2', role: 'assistant', content: 'middle note.\n'.repeat(200) + 'RIGHT_FACT=beta' },
    ]
    let failedOnce = false
    const seenPrompts: string[] = []
    const complete = vi.fn(async (req: Message[]) => {
      const text = String(req[0].content)
      seenPrompts.push(text)
      if (!failedOnce) {
        failedOnce = true
        throw Object.assign(new Error('maximum context length exceeded'), { code: 'context_length_exceeded' })
      }
      if (text.includes('[part 1]')) return { content: '<summary>Merged LEFT_FACT and RIGHT_FACT.</summary>' }
      if (text.includes('LEFT_FACT=alpha')) return { content: '<summary>Captured LEFT_FACT=alpha.</summary>' }
      return { content: '<summary>Captured RIGHT_FACT=beta.</summary>' }
    })

    const summarize = buildCompactSummarizeFn({ complete }, { archiveAvailable: true, contextWindow: 200_000, maxOutputTokens: 4096 })
    const result = await summarize(messages)

    expect(failedOnce).toBe(true)
    expect(seenPrompts.length).toBeGreaterThanOrEqual(3)
    expect(result).toContain('LEFT_FACT')
    expect(result).toContain('RIGHT_FACT')
  })

  it('enables pre-compaction by default at 80% ratio and honors explicit disable flags', () => {
    vi.stubEnv('AETHER_PRECOMPACT_ENABLED', '')
    vi.stubEnv('AETHER_PRECOMPACT_RATIO', '')
    expect(preCompactEnabled()).toBe(true)
    expect(preCompactRatio()).toBe(0.8)

    vi.stubEnv('AETHER_PRECOMPACT_ENABLED', '0')
    expect(preCompactEnabled()).toBe(false)

    vi.stubEnv('AETHER_PRECOMPACT_ENABLED', 'false')
    expect(preCompactEnabled()).toBe(false)
  })
})
