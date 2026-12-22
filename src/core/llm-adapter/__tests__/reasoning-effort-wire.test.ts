/** The ultra tier is a client-only alias; its wire value follows the model catalog like Codex. */
import { describe, expect, it } from 'vitest'
import { resolveWireReasoningEffort } from '../thinking.js'

const ASTRA = { supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], ultraReasoningEffort: 'xhigh' }

describe('resolveWireReasoningEffort', () => {
  it('forwards every non-ultra effort verbatim, including custom vendor tiers', () => {
    for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'none', 'vendor:ultra-v2', 'Ultra-v2']) {
      expect(resolveWireReasoningEffort(effort, ASTRA)).toBe(effort)
    }
    expect(resolveWireReasoningEffort(undefined, ASTRA)).toBeUndefined()
  })

  it('maps ultra to the declared target when it is a listed non-ultra effort (Codex step 1)', () => {
    expect(resolveWireReasoningEffort('ultra', ASTRA)).toBe('xhigh')
    expect(resolveWireReasoningEffort('ULTRA', ASTRA)).toBe('xhigh')
  })

  it('ignores a declared target that is ultra itself or absent from the supported list', () => {
    expect(resolveWireReasoningEffort('ultra', { ...ASTRA, ultraReasoningEffort: 'ultra' })).toBe('max')
    expect(resolveWireReasoningEffort('ultra', { ...ASTRA, ultraReasoningEffort: 'banana' })).toBe('max')
  })

  it('falls back to max, then the last listed non-ultra effort, then medium', () => {
    expect(resolveWireReasoningEffort('ultra', { supportedReasoningEfforts: ['low', 'high', 'max'] })).toBe('max')
    expect(resolveWireReasoningEffort('ultra', { supportedReasoningEfforts: ['low', 'high', 'xhigh', 'ultra'] })).toBe('xhigh')
    expect(resolveWireReasoningEffort('ultra', { supportedReasoningEfforts: ['ultra'] })).toBe('medium')
    expect(resolveWireReasoningEffort('ultra', { supportedReasoningEfforts: [] })).toBe('medium')
  })

  it('falls back to medium when the model has no catalog at all', () => {
    expect(resolveWireReasoningEffort('ultra', undefined)).toBe('medium')
    expect(resolveWireReasoningEffort('ultra', {})).toBe('medium')
  })
})
