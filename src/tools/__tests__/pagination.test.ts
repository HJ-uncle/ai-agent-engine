import { describe, expect, it } from 'vitest'
import { buildOffsetPaginationMeta, normalizeOffsetLimit } from '../pagination.js'

describe('tools/pagination', () => {
  describe('normalizeOffsetLimit', () => {
    it('applies defaults when offset and limit are omitted', () => {
      expect(normalizeOffsetLimit(undefined, undefined, { defaultLimit: 50 })).toEqual({
        ok: true,
        offset: 0,
        limit: 50,
      })
      expect(normalizeOffsetLimit(undefined, undefined, { defaultOffset: 10, defaultLimit: 20 })).toEqual({
        ok: true,
        offset: 10,
        limit: 20,
      })
    })

    it('accepts valid boundary values', () => {
      expect(normalizeOffsetLimit(0, 1, { defaultLimit: 100, minLimit: 1, maxLimit: 2000, maxOffset: 100000 })).toEqual({
        ok: true,
        offset: 0,
        limit: 1,
      })
      expect(normalizeOffsetLimit(100000, 2000, { defaultLimit: 100, minLimit: 1, maxLimit: 2000, maxOffset: 100000 })).toEqual({
        ok: true,
        offset: 100000,
        limit: 2000,
      })
    })

    it('rejects negative, fractional, non-number, or out-of-range offsets', () => {
      for (const badOffset of [-1, 1.5, NaN, Infinity, '0', null, 100001]) {
        const result = normalizeOffsetLimit(badOffset, 10, { defaultLimit: 50, maxOffset: 100000 })
        expect(result.ok).toBe(false)
        if (!result.ok) expect(result.reason).toBe('invalid_offset')
      }
    })

    it('rejects zero, negative, fractional, non-number, or out-of-range limits', () => {
      for (const badLimit of [0, -5, 2.5, NaN, Infinity, '10', null, 2001]) {
        const result = normalizeOffsetLimit(0, badLimit, { defaultLimit: 50, minLimit: 1, maxLimit: 2000 })
        expect(result.ok).toBe(false)
        if (!result.ok) expect(result.reason).toBe('invalid_limit')
      }
    })

    it('enforces safeSumExtra to prevent safe-integer overflow', () => {
      const result = normalizeOffsetLimit(Number.MAX_SAFE_INTEGER, 1, { defaultLimit: 50, safeSumExtra: 1 })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toBe('unsafe_sum')
    })
  })

  describe('buildOffsetPaginationMeta', () => {
    it('computes nextOffset when hasMore is true and null when hasMore is false', () => {
      expect(buildOffsetPaginationMeta({ offset: 0, limit: 50, count: 50, hasMore: true })).toEqual({
        offset: 0,
        limit: 50,
        count: 50,
        hasMore: true,
        nextOffset: 50,
        truncated: true,
      })
      expect(buildOffsetPaginationMeta({ offset: 50, limit: 50, count: 12, hasMore: false })).toEqual({
        offset: 50,
        limit: 50,
        count: 12,
        hasMore: false,
        nextOffset: null,
        truncated: false,
      })
    })

    it('advances nextOffset by actual returned count when budget-capped', () => {
      expect(buildOffsetPaginationMeta({ offset: 10, limit: 100, count: 23, hasMore: true })).toEqual({
        offset: 10,
        limit: 100,
        count: 23,
        hasMore: true,
        nextOffset: 33,
        truncated: true,
      })
    })

    it('supports explicit truncated override (e.g. timeout)', () => {
      expect(buildOffsetPaginationMeta({ offset: 0, limit: 50, count: 5, hasMore: false, truncated: true })).toEqual({
        offset: 0,
        limit: 50,
        count: 5,
        hasMore: false,
        nextOffset: null,
        truncated: true,
      })
    })
  })
})
