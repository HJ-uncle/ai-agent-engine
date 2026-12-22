import { describe, expect, it } from 'vitest'
import { parseCapabilityOverridePatch, GATEWAY_CHAT_CAPABILITY_OVERRIDE_KEYS } from '../overrides.js'

describe('ultraReasoningEffort override', () => {
  it('is an importable chat capability key', () => {
    expect(GATEWAY_CHAT_CAPABILITY_OVERRIDE_KEYS.has('ultraReasoningEffort')).toBe(true)
  })

  it('accepts a real effort and trims it', () => {
    expect(parseCapabilityOverridePatch({ ultraReasoningEffort: ' xhigh ' })).toEqual({ ultraReasoningEffort: 'xhigh' })
    expect(parseCapabilityOverridePatch({ ultraReasoningEffort: 'vendor:tier-1' })).toEqual({ ultraReasoningEffort: 'vendor:tier-1' })
  })

  it('treats null as inherit', () => {
    expect(parseCapabilityOverridePatch({ ultraReasoningEffort: null })).toEqual({ ultraReasoningEffort: null })
  })

  it('rejects ultra itself, off switches, reserved aliases and malformed values', () => {
    for (const value of ['ultra', 'ULTRA', 'none', 'disabled', 'auto', 'off', 'on', '', 'has space', 'x'.repeat(65), 42]) {
      expect(() => parseCapabilityOverridePatch({ ultraReasoningEffort: value })).toThrow(/ultraReasoningEffort/)
    }
  })
})
