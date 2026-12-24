import { describe, it, expect } from 'vitest'
import { fitOutputCap, DEFAULT_MIN_OUTPUT_CAP, MAX_OUTPUT_SAFETY_MARGIN } from '../context-budget.js'
import { prepareRequestContext } from '../llm-adapter/request-attempt.js'
import { reconcileAnthropicThinkingBudget } from '../llm-adapter/anthropic.js'

describe('fitOutputCap', () => {
  it('applies a 1/4 safety margin capped at 32768 for large remaining rooms', () => {
    // room = 200_000, floor(room / 4) = 50_000 -> capped at 32_768 -> fittedRoom = 167_232
    const res = fitOutputCap({
      contextWindow: 250_000,
      estimatedInputTokens: 50_000,
    })
    expect(res.room).toBe(200_000)
    expect(res.safetyMargin).toBe(MAX_OUTPUT_SAFETY_MARGIN)
    expect(res.maxTokens).toBe(200_000 - MAX_OUTPUT_SAFETY_MARGIN)
  })

  it('applies floor(room / 4) safety margin for medium remaining rooms', () => {
    // room = 40_000 -> margin = 10_000 -> fittedRoom = 30_000
    const res = fitOutputCap({
      contextWindow: 100_000,
      estimatedInputTokens: 60_000,
    })
    expect(res.room).toBe(40_000)
    expect(res.safetyMargin).toBe(10_000)
    expect(res.maxTokens).toBe(30_000)
  })

  it('respects requestedMaxTokens when smaller than fitted room', () => {
    const res = fitOutputCap({
      contextWindow: 100_000,
      estimatedInputTokens: 60_000,
      requestedMaxTokens: 8_192,
    })
    expect(res.maxTokens).toBe(8_192)
  })

  it('preserves minOutputTokens floor when safety margin would dip below 1024', () => {
    // room = 1_200, floor(1200 / 4) = 300 -> 1200 - 300 = 900 < 1024 -> clamped up to 1024
    const res = fitOutputCap({
      contextWindow: 10_000,
      estimatedInputTokens: 8_800,
    })
    expect(res.maxTokens).toBe(DEFAULT_MIN_OUTPUT_CAP)
    expect(res.safetyMargin).toBe(1_200 - DEFAULT_MIN_OUTPUT_CAP)
  })

  it('never exceeds room when room is smaller than minOutputTokens', () => {
    const res = fitOutputCap({
      contextWindow: 10_000,
      estimatedInputTokens: 9_600,
    })
    expect(res.room).toBe(400)
    expect(res.maxTokens).toBe(400)
    expect(res.safetyMargin).toBe(0)
  })

  it('integrates with prepareRequestContext to fit maxTokens inside contextWindow', () => {
    const context = prepareRequestContext(
      { model: 'test-model', contextWindow: 50_000 },
      { messages: [{ role: 'user', content: 'hello world' }] },
      64_000,
    )
    const estimatedInput = context.requestInputTokenEstimate ?? 0
    const expected = fitOutputCap({
      contextWindow: 50_000,
      estimatedInputTokens: estimatedInput,
      requestedMaxTokens: 64_000,
    })
    expect(context.maxTokens).toBe(expected.maxTokens)
    expect(context.maxTokens).toBeLessThan(50_000 - estimatedInput)
  })
})

describe('reconcileAnthropicThinkingBudget', () => {
  it('leaves budget untouched when strictly below max_tokens', () => {
    const params: Record<string, unknown> = {
      max_tokens: 16_000,
      thinking: { type: 'enabled', budget_tokens: 8_000 },
      temperature: 1,
    }
    reconcileAnthropicThinkingBudget(params, 0.7)
    expect(params.thinking).toEqual({ type: 'enabled', budget_tokens: 8_000 })
    expect(params.temperature).toBe(1)
  })

  it('clamps budget_tokens strictly below max_tokens when max_tokens > 1024', () => {
    const params: Record<string, unknown> = {
      max_tokens: 4_000,
      thinking: { type: 'enabled', budget_tokens: 10_000 },
      temperature: 1,
    }
    reconcileAnthropicThinkingBudget(params, 0.7)
    const thinking = params.thinking as { type: string; budget_tokens: number }
    expect(thinking.type).toBe('enabled')
    expect(thinking.budget_tokens).toBeGreaterThanOrEqual(1024)
    expect(thinking.budget_tokens).toBeLessThan(4_000)
  })

  it('disables thinking and restores fallback temperature when max_tokens <= 1024', () => {
    const params: Record<string, unknown> = {
      max_tokens: 1_024,
      thinking: { type: 'enabled', budget_tokens: 8_000 },
      temperature: 1,
    }
    reconcileAnthropicThinkingBudget(params, 0.3)
    expect(params.thinking).toBeUndefined()
    expect(params.temperature).toBe(0.3)
  })
})
