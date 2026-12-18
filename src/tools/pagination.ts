/**
 * 轻量公共工具分页协议辅助模块（纯函数）
 * 统一 offset/limit 非负整数边界校验、nextOffset 计算及 hasMore/truncated 语义。
 */

export interface OffsetPaginationMeta {
  offset: number
  limit: number
  count: number
  hasMore: boolean
  nextOffset: number | null
  truncated: boolean
}

export interface OffsetLimitOptions {
  defaultOffset?: number
  defaultLimit: number
  minLimit?: number
  maxLimit?: number
  maxOffset?: number
  /** 确保 offset + limit + safeSumExtra 仍为安全整数（如 grep 需要 offset + maxResults + 1） */
  safeSumExtra?: number
}

export type NormalizeOffsetLimitResult =
  | { ok: true; offset: number; limit: number }
  | { ok: false; reason: 'invalid_offset' | 'invalid_limit' | 'unsafe_sum'; message: string }

export function normalizeOffsetLimit(
  rawOffset: unknown,
  rawLimit: unknown,
  options: OffsetLimitOptions,
): NormalizeOffsetLimitResult {
  const defaultOffset = options.defaultOffset ?? 0
  const minLimit = options.minLimit ?? 1
  const maxLimit = options.maxLimit ?? Number.MAX_SAFE_INTEGER
  const maxOffset = options.maxOffset ?? Number.MAX_SAFE_INTEGER

  const offset = rawOffset === undefined ? defaultOffset : rawOffset
  const limit = rawLimit === undefined ? options.defaultLimit : rawLimit

  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > maxOffset) {
    return {
      ok: false,
      reason: 'invalid_offset',
      message: maxOffset < Number.MAX_SAFE_INTEGER
        ? `offset must be a safe integer between 0 and ${maxOffset}`
        : 'offset must be a non-negative safe integer',
    }
  }

  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < minLimit || limit > maxLimit) {
    return {
      ok: false,
      reason: 'invalid_limit',
      message: maxLimit < Number.MAX_SAFE_INTEGER
        ? `limit must be a safe integer between ${minLimit} and ${maxLimit}`
        : `limit must be a safe integer >= ${minLimit}`,
    }
  }

  if (options.safeSumExtra !== undefined) {
    const sum = offset + limit + options.safeSumExtra
    if (!Number.isSafeInteger(sum)) {
      return {
        ok: false,
        reason: 'unsafe_sum',
        message: `offset + limit + ${options.safeSumExtra} must be a safe integer`,
      }
    }
  }

  return { ok: true, offset, limit }
}

export interface BuildOffsetPaginationInput {
  offset: number
  limit: number
  count: number
  hasMore: boolean
  /** 显式截断标记（例如超时或输出预算截断）；省略时默认等同于 hasMore */
  truncated?: boolean
}

export function buildOffsetPaginationMeta(input: BuildOffsetPaginationInput): OffsetPaginationMeta {
  const offset = Number.isSafeInteger(input.offset) && input.offset >= 0 ? input.offset : 0
  const limit = Number.isSafeInteger(input.limit) && input.limit >= 1 ? input.limit : 1
  const count = Number.isSafeInteger(input.count) && input.count >= 0 ? input.count : 0
  const hasMore = Boolean(input.hasMore)
  const nextOffset = hasMore ? offset + count : null
  const truncated = input.truncated !== undefined ? Boolean(input.truncated) : hasMore

  return {
    offset,
    limit,
    count,
    hasMore,
    nextOffset,
    truncated,
  }
}
