/**
 * Glob 工具 — 文件模式匹配搜索
 * 在工作区中用 glob 模式匹配文件路径
 */
import { globIterate } from 'glob'
import { performance } from 'node:perf_hooks'
import path from 'node:path'
import type { Tool, AgentContext, ToolResult } from '../../core/agent-context/index.js'
import { workspaceManager } from '../../workspace/index.js'
import { getToolOutputLimit } from '../../core/agent-loop/tool-output-limit.js'
import { throwIfAborted } from '../../core/utils/abort.js'
import { buildOffsetPaginationMeta, normalizeOffsetLimit } from '../pagination.js'

const SCAN_TIMEOUT_MS = 2000
const COUNT_SCAN_LIMIT = 100_000

export const globTool: Tool = {
  name: 'glob',
  displayName: 'Glob 文件搜索',
  description: 'Glob 模式搜索文件路径（如 **/*.ts）；仅统计数量用 countOnly=true，分页续查用返回的 nextOffset。',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string' },
      cwd: { type: 'string', description: '起始目录（也兼容 path 参数），默认当前工作区' },
      path: { type: 'string', description: 'cwd 的别名' },
      limit: { type: 'integer', minimum: 1, maximum: 2000, description: '每页最多条数，默认 100' },
      offset: { type: 'integer', minimum: 0, maximum: 100000, description: '上一页返回的 nextOffset' },
      countOnly: { type: 'boolean', description: '仅返回匹配数量，不可与非零 offset 合用' },
    },
    required: ['pattern'],
  },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
      return { success: false, output: 'glob: 请提供 pattern 和可选分页参数。' }
    }
    const { pattern, cwd: rawCwd, path: pathAlias, limit: rawLimit, offset: rawOffset, countOnly = false } = rawArgs as { pattern: string; cwd?: string; path?: string; limit?: number; offset?: number; countOnly?: boolean }
    const cwd = rawCwd ?? pathAlias ?? '.'
    const pageArgs = normalizeOffsetLimit(rawOffset, rawLimit, { defaultLimit: 100, minLimit: 1, maxLimit: 2000, maxOffset: 100000 })
    if (typeof pattern !== 'string' || !pattern.trim() || typeof cwd !== 'string' || typeof countOnly !== 'boolean'
      || !pageArgs.ok || countOnly && pageArgs.offset !== 0) {
      return { success: false, output: 'glob: pattern 必须非空；limit 为1至2000的整数；offset 为0至100000的整数；countOnly 需为布尔值且不接受非零offset。' }
    }
    const { offset, limit } = pageArgs
    try {
      throwIfAborted(ctx.signal)
      const basePath = workspaceManager.resolveReadPath(ctx, cwd)
      const results: string[] = []
      const started = performance.now()
      const outputLimit = getToolOutputLimit(ctx.toolProfile, ctx)
      // Reserve the continuation receipt before adding paths so ReAct never
      // truncates away the only cursor that can read the remainder.
      const headerReserve = 180
      let scanned = 0, characters = 0, hasMore = false
      let incompleteReason: 'time' | 'scan-limit' | undefined
      for await (const match of globIterate(pattern, {
        cwd: basePath,
        nodir: false,
        dot: false,
        absolute: false,
      })) {
        throwIfAborted(ctx.signal)
        if (performance.now() - started > SCAN_TIMEOUT_MS) { incompleteReason = 'time'; hasMore = true; break }
        // cwd alone is insufficient: a glob can contain ../ or traverse a
        // directory link. Neither path output nor counts may escape the scope.
        workspaceManager.resolveReadPath(ctx, path.resolve(basePath, match))
        if (countOnly) {
          if (scanned >= COUNT_SCAN_LIMIT) { incompleteReason = 'scan-limit'; break }
          scanned++
          continue
        }
        if (scanned++ < offset) continue
        if (results.length >= limit) { hasMore = true; break }
        if (characters + match.length + 1 + headerReserve > outputLimit) {
          if (!results.length) return { success: false, output: 'glob: 当前输出预算无法容纳单条路径及分页回执，请缩小 cwd 或提高工具输出预算。', metadata: { code: 'GLOB_OUTPUT_BUDGET', offset } }
          hasMore = true; break
        }
        results.push(match)
        characters += match.length + 1
      }
      throwIfAborted(ctx.signal)
      if (countOnly) {
        const complete = incompleteReason === undefined
        return { success: true,
          output: `Glob count=${scanned} complete=${complete}${complete ? '' : ` (lower bound; reason=${incompleteReason}; narrow cwd or pattern for an exact count)`}`,
          metadata: { countOnly: true, count: scanned, complete, ...(complete ? { totalCount: scanned } : { lowerBound: scanned, incompleteReason, ...(incompleteReason === 'time' ? { truncatedByTimeout: true } : {}) }) } }
      }
      if (incompleteReason && !results.length) {
        return { success: false, output: 'glob: 扫描超时，未取得可继续的页面；请缩小 cwd 或 pattern。', metadata: { code: 'GLOB_SCAN_TIMEOUT', offset } }
      }
      const timedOut = incompleteReason === 'time'
      const pagination = buildOffsetPaginationMeta({
        offset,
        limit,
        count: results.length,
        hasMore,
        truncated: hasMore || timedOut,
      })
      const { nextOffset } = pagination
      // Expose the timeout both in the header (model-visible) and metadata.
      const header = `Glob page offset=${offset} count=${results.length} limit=${limit} hasMore=${hasMore} nextOffset=${nextOffset}${timedOut ? ' truncatedByTimeout=true' : ''}`
      return {
        success: true,
        output: `${header}\n${results.length ? results.join('\n') : offset ? 'Search page exhausted' : 'No files matched'}${incompleteReason ? '\n[Scan deadline reached; continue with nextOffset.]' : ''}`,
        metadata: { count: results.length, offset, limit, hasMore, nextOffset, ...(incompleteReason ? { incompleteReason } : {}), ...(timedOut ? { truncatedByTimeout: true } : {}) },
      }
    } catch (err) {
      return { success: false, output: err instanceof Error ? err.message : 'Unknown error' }
    }
  },
}
