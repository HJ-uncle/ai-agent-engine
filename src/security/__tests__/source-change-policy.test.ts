import { describe, it, expect, beforeEach } from 'vitest'
import {
  DEFAULT_SOURCE_CHANGE_PROTECTION,
  MAX_CONFLICT_RETRIES_PER_FILE,
  clearWriteVersionConflict,
  isSourceChangeProtectionEnabled,
  recordWriteVersionConflict,
  resetWriteVersionConflictsForTest,
  saveSourceChangeProtection,
  setSourceChangeProtectionForTest,
} from '../source-change-policy.js'

describe('source-change-policy', () => {
  beforeEach(() => {
    setSourceChangeProtectionForTest(undefined)
    resetWriteVersionConflictsForTest()
  })

  it('defaults to disabled and toggles cleanly', async () => {
    expect(DEFAULT_SOURCE_CHANGE_PROTECTION).toBe(false)
    expect(await isSourceChangeProtectionEnabled()).toBe(false)
    expect(await saveSourceChangeProtection(true)).toBe(true)
    expect(await isSourceChangeProtectionEnabled()).toBe(true)
    expect(await saveSourceChangeProtection(false)).toBe(false)
    expect(await isSourceChangeProtectionEnabled()).toBe(false)
  })

  it('counts consecutive conflicts per turn + file and exhausts after 5 retries', () => {
    expect(MAX_CONFLICT_RETRIES_PER_FILE).toBe(5)
    for (let i = 1; i <= 5; i++) {
      const state = recordWriteVersionConflict('turn-1', '/repo/a.ts')
      expect(state).toEqual({ count: i, limit: 5, exhausted: false })
    }
    expect(recordWriteVersionConflict('turn-1', '/repo/a.ts')).toEqual({ count: 6, limit: 5, exhausted: true })
    // Different file or different turn stays independent.
    expect(recordWriteVersionConflict('turn-1', '/repo/b.ts')).toEqual({ count: 1, limit: 5, exhausted: false })
    expect(recordWriteVersionConflict('turn-2', '/repo/a.ts')).toEqual({ count: 1, limit: 5, exhausted: false })
    // Clearing after a successful write resets the counter.
    clearWriteVersionConflict('turn-1', '/repo/a.ts')
    expect(recordWriteVersionConflict('turn-1', '/repo/a.ts')).toEqual({ count: 1, limit: 5, exhausted: false })
  })
})
