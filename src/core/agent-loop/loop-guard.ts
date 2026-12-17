/**
 * Lightweight anti-loop & turn-budget guard for the ReAct agent loop.
 *
 * Prevents models from spinning indefinitely on repeated read-only file/search
 * calls (e.g. re-reading the same files dozens of times for hours) while
 * leaving normal write/execute/multi-step workflows untouched.
 */

import { createHash } from 'node:crypto'
import type { ToolResult } from '../agent-context/types.js'
import { isTaskPlanControl } from '../task-plan/control.js'
import { isTransientToolFailure } from './tool-progress.js'

export const DEFAULT_MAX_ITERATIONS = Number.POSITIVE_INFINITY
export const DEFAULT_MAX_DURATION_MS = Number.POSITIVE_INFINITY
export const DEFAULT_CONSECUTIVE_FAILURE_WARNING_THRESHOLD = 4
export const DEFAULT_CONSECUTIVE_FAILURE_BREAK_THRESHOLD = 8
export const DEFAULT_GLOBAL_CONSECUTIVE_FAILURE_BREAK_THRESHOLD = 15

const READONLY_EXPLORATION_TOOLS = new Set([
  'read_file',
  'grep',
  'glob',
  'list_files',
  'codegraph',
  'get_skill',
  'list_skills',
])

export const READONLY_LOOP_WARNING_PROMPT =
  'Notice: You have repeatedly called read-only file/search tools on the same targets across many consecutive iterations without making progress. Stop re-reading files you already inspected; immediately synthesize your findings and answer the user, or perform the next concrete action.'

export const CONSECUTIVE_FAILURE_WARNING_PROMPT =
  'Notice: Recent tool calls have failed repeatedly with non-transient errors. Stop guessing parameters or retrying the same failing call pattern. Read the exact error message and any listed valid options, switch to a different approach, or proceed without that call. Continued deterministic failures will automatically stop this turn.'

export interface LoopGuardToolCall {
  name: string
  args?: Record<string, unknown>
}

export interface ReadonlyLoopGuardOptions {
  warningThreshold?: number
  breakThreshold?: number
}

export type ReadonlyLoopStatus =
  | { action: 'ok' }
  | { action: 'warn'; prompt: string; repeatedTargets: string[]; streak: number }
  | { action: 'break'; message: string; repeatedTargets: string[]; streak: number }

function normalizeTargetPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim().replace(/\\/g, '/').toLowerCase()
  return trimmed || undefined
}

function normalizeRangePart(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  if (typeof raw === 'string' && raw.trim()) return raw.trim().toLowerCase()
  if (typeof raw === 'boolean') return raw ? '1' : '0'
  return ''
}

function readTargetKey(item: Record<string, unknown>): string | undefined {
  const path = normalizeTargetPath(item.path)
  if (!path) return undefined
  // Include explicit read range & mode so paginating through different chunks
  // of a large file is recognized as forward exploration, not a repeat loop.
  const mode = normalizeRangePart(item.mode)
  const startLine = normalizeRangePart(item.start_line)
  const endLine = normalizeRangePart(item.end_line)
  const startCol = normalizeRangePart(item.start_column)
  const range = [mode, startLine, endLine, startCol].some(Boolean)
    ? `@${mode}:${startLine}-${endLine}:${startCol}`
    : ''
  return `read:${path}${range}`
}

function resultFingerprint(result: ToolResult | undefined): string | undefined {
  if (!result) return undefined
  const payload = typeof result.output === 'string'
    ? result.output
    : JSON.stringify(result.output ?? '')
  const err = typeof result.error === 'string' ? result.error : ''
  const digest = createHash('sha256').update(payload).update('\0').update(err).digest('hex').slice(0, 16)
  return `${result.status ?? (result.success ? 'succeeded' : 'failed')}:${digest}`
}

function extractReadonlyTargets(call: LoopGuardToolCall): string[] {
  const args = call.args ?? {}
  const targets: string[] = []
  if (call.name === 'read_file') {
    const single = readTargetKey(args)
    if (single) targets.push(single)
    if (Array.isArray(args.files)) {
      for (const item of args.files) {
        if (item && typeof item === 'object') {
          const key = readTargetKey(item as Record<string, unknown>)
          if (key) targets.push(key)
        }
      }
    }
  } else if (call.name === 'grep') {
    const p = normalizeTargetPath(args.path) ?? '*'
    const pat = typeof args.pattern === 'string' ? args.pattern.trim().slice(0, 128) : ''
    const fp = normalizeRangePart(args.filePattern)
    const offset = normalizeRangePart(args.offset)
    const cs = normalizeRangePart(args.caseSensitive)
    targets.push(`grep:${p}:${pat}:${fp}:${offset}:${cs}`)
  } else if (call.name === 'glob' || call.name === 'list_files') {
    const p = normalizeTargetPath(args.path ?? args.cwd) ?? '*'
    const pat = typeof args.pattern === 'string' ? args.pattern.trim().slice(0, 128) : ''
    const extra = [
      normalizeRangePart(args.recursive),
      normalizeRangePart(args.offset),
      normalizeRangePart(args.limit),
      normalizeRangePart(args.countOnly),
    ].join(':')
    targets.push(`${call.name}:${p}:${pat}:${extra}`)
  } else if (call.name === 'codegraph') {
    const action = typeof args.action === 'string' ? args.action : ''
    const p = normalizeTargetPath(args.path) ?? ''
    const query = typeof args.query === 'string' ? args.query.trim().slice(0, 128) : ''
    const nodeId = normalizeRangePart(args.nodeId)
    const depth = normalizeRangePart(args.depth)
    targets.push(`codegraph:${action}:${p}:${query}:${nodeId}:${depth}`)
  } else if (call.name === 'get_skill') {
    const skillName = typeof args.name === 'string' ? args.name.trim().toLowerCase() : ''
    const resource = typeof args.resource === 'string' ? args.resource.trim().toLowerCase() : ''
    targets.push(`get_skill:${skillName}:${resource}`)
  } else if (call.name === 'list_skills') {
    targets.push('list_skills')
  }
  return targets.length ? targets : [`tool:${call.name}`]
}

export class ReadonlyLoopGuard {
  private readonly warningThreshold: number
  private readonly breakThreshold: number
  private readonly targetCounts = new Map<string, number>()
  private readonly targetFingerprints = new Map<string, string>()
  private stagnantStreak = 0
  private previousTargets?: string
  private warned = false

  constructor(options: ReadonlyLoopGuardOptions = {}) {
    this.warningThreshold = options.warningThreshold ?? 8
    this.breakThreshold = options.breakThreshold ?? 12
  }

  recordIteration(calls: LoopGuardToolCall[], results?: ToolResult[]): ReadonlyLoopStatus {
    if (!calls.length) return { action: 'ok' }

    const allReadonly = calls.every(call => READONLY_EXPLORATION_TOOLS.has(call.name))
    // Failed calls belong to the failure guard, not a second read-only limit.
    if (!allReadonly || results?.some(result => !result.success)) {
      this.reset()
      return { action: 'ok' }
    }

    let madeProgress = false
    const repeatedTargets: string[] = []
    const seenInIteration = new Set<string>()
    for (let index = 0; index < calls.length; index++) {
      const call = calls[index]
      const fp = results ? resultFingerprint(results[index]) : undefined
      for (const target of extractReadonlyTargets(call)) {
        if (seenInIteration.has(target)) continue
        seenInIteration.add(target)
        const prevCount = this.targetCounts.get(target)
        const prevFp = this.targetFingerprints.get(target)
        // A brand-new target or changed evidence (e.g. file changed on disk)
        // indicates real exploration progress rather than a stagnant repeat loop.
        if (prevCount === undefined) {
          madeProgress = true
          if (fp !== undefined) this.targetFingerprints.set(target, fp)
          this.targetCounts.set(target, 1)
          continue
        }
        if (fp !== undefined && prevFp !== undefined && fp !== prevFp) {
          madeProgress = true
          this.targetFingerprints.set(target, fp)
          this.targetCounts.set(target, 1)
          continue
        }
        if (fp !== undefined) this.targetFingerprints.set(target, fp)
        const nextCount = prevCount + 1
        this.targetCounts.set(target, nextCount)
        repeatedTargets.push(target)
      }
    }

    // Cross-query cycles already receive request-local advice. Only identical
    // consecutive target sets qualify for the no-progress circuit breaker.
    const targets = JSON.stringify([...seenInIteration].sort())
    const changed = this.previousTargets !== targets
    this.previousTargets = targets
    if (changed || madeProgress || repeatedTargets.length === 0) {
      this.stagnantStreak = 0
      this.warned = false
      return { action: 'ok' }
    }

    this.stagnantStreak += 1

    if (this.stagnantStreak >= this.breakThreshold) {
      return {
        action: 'break',
        repeatedTargets,
        streak: this.stagnantStreak,
        message: `检测到连续 ${this.stagnantStreak} 轮重复执行相同只读文件/搜索调用且无新进展，已触发防死循环保护并自动停止本轮执行。请基于已有信息继续，或缩小问题范围后重试。`,
      }
    }

    if (this.stagnantStreak >= this.warningThreshold && !this.warned) {
      this.warned = true
      return {
        action: 'warn',
        repeatedTargets,
        streak: this.stagnantStreak,
        prompt: READONLY_LOOP_WARNING_PROMPT,
      }
    }

    return { action: 'ok' }
  }

  reset(): void {
    this.previousTargets = undefined
    this.stagnantStreak = 0
    this.targetCounts.clear()
    this.targetFingerprints.clear()
    this.warned = false
  }
}

export interface ConsecutiveFailureGuardOptions {
  warningThreshold?: number
  breakThreshold?: number
  globalBreakThreshold?: number
}

export type ConsecutiveFailureStatus =
  | { action: 'ok' }
  | { action: 'warn'; prompt: string; toolName?: string; streak: number }
  | { action: 'break'; message: string; toolName?: string; streak: number }

const TARGET_SCOPED_TOOLS = new Set(['read_file', 'edit_file', 'write_file', 'delete_file', 'execute_cmd'])

function isCancellationError(result: ToolResult): boolean {
  const code = String(result.metadata?.errorCode ?? result.metadata?.code ?? '').toLowerCase()
  const err = String(result.error ?? '').toLowerCase()
  return code === 'cancelled' || code === 'aborted' || code === 'aborterror'
    || /\b(?:aborterror|cancelled|canceled|aborted by user)\b/i.test(err)
}

function extractTargetScope(call: LoopGuardToolCall): string | undefined {
  if (!TARGET_SCOPED_TOOLS.has(call.name)) return undefined
  const args = call.args ?? {}
  if (typeof args.path === 'string' && args.path.trim()) {
    return normalizeTargetPath(args.path)
  }
  if (typeof args.command === 'string' && args.command.trim()) {
    return args.command.trim().toLowerCase()
  }
  return undefined
}

/**
 * Normalizes a tool failure into a deterministic fingerprint:
 * `toolName | errorCode | firstMeaningfulLine[0..120]` (+ target scope for
 * file/command tools so exploring different files/commands is not misclassified
 * as a loop). Returns `null` for cancellations that should be excluded.
 */
export function normalizeErrorFingerprint(call: LoopGuardToolCall, result: ToolResult): string | null {
  if (isCancellationError(result)) return null
  const code = String(result.metadata?.errorCode ?? result.metadata?.code ?? result.metadata?.errorType ?? '').trim().toLowerCase()
  const rawText = typeof result.error === 'string' && result.error.trim()
    ? result.error
    : typeof result.output === 'string'
      ? result.output
      : ''
  const firstLine = rawText
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(l => l.length > 0 && !/^at\s+/.test(l)) ?? ''
  const normalizedLine = firstLine
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<ts>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b(?:sha256:)?[0-9a-f]{16,64}\b/gi, '<hash>')
    .replace(/:\d+:\d+\b/g, ':<pos>')
    .replace(/\b\d+\s*ms\b/gi, '<ms>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 120)
  const target = extractTargetScope(call)
  return `${call.name}|${code || 'err'}|${target ?? '*'}|${normalizedLine || 'unknown'}`
}

/**
 * Tracks consecutive deterministic (non-transient) tool failures by normalized
 * error fingerprint (tool + error code + root-cause message + optional target)
 * with a lenient global fallback so genuine multi-step troubleshooting is never
 * cut short while true same-error spinning triggers soft-landing promptly.
 */
export class ConsecutiveFailureGuard {
  private readonly warningThreshold: number
  private readonly breakThreshold: number
  private readonly globalBreakThreshold: number
  private readonly perToolLastFingerprint = new Map<string, string>()
  private readonly perToolStreak = new Map<string, number>()
  private readonly warnedFingerprints = new Set<string>()
  private globalStreak = 0
  private globalWarned = false

  constructor(options: ConsecutiveFailureGuardOptions = {}) {
    this.warningThreshold = options.warningThreshold ?? DEFAULT_CONSECUTIVE_FAILURE_WARNING_THRESHOLD
    this.breakThreshold = options.breakThreshold ?? DEFAULT_CONSECUTIVE_FAILURE_BREAK_THRESHOLD
    this.globalBreakThreshold = options.globalBreakThreshold ?? Math.max(DEFAULT_GLOBAL_CONSECUTIVE_FAILURE_BREAK_THRESHOLD, this.breakThreshold)
  }

  recordBatch(calls: LoopGuardToolCall[], results: ToolResult[]): ConsecutiveFailureStatus {
    let anySuccess = false
    let worstBreak: { toolName?: string; streak: number } | undefined
    let worstWarn: { toolName?: string; fingerprint?: string; streak: number } | undefined

    for (let index = 0; index < calls.length; index++) {
      const call = calls[index]
      const result = results[index]
      if (!call || !result || isTaskPlanControl(call.name)) continue
      if (isTransientToolFailure(result)) continue

      if (result.status === 'succeeded') {
        anySuccess = true
        this.perToolStreak.delete(call.name)
        this.perToolLastFingerprint.delete(call.name)
      } else if (result.status === 'failed') {
        const fp = normalizeErrorFingerprint(call, result)
        if (!fp) continue // Cancellation excluded

        const prevFp = this.perToolLastFingerprint.get(call.name)
        const nextToolStreak = prevFp === fp ? (this.perToolStreak.get(call.name) ?? 0) + 1 : 1
        this.perToolLastFingerprint.set(call.name, fp)
        this.perToolStreak.set(call.name, nextToolStreak)
        this.globalStreak += 1

        if (nextToolStreak >= this.breakThreshold && (!worstBreak || nextToolStreak > worstBreak.streak)) {
          worstBreak = { toolName: call.name, streak: nextToolStreak }
        } else if (
          nextToolStreak >= this.warningThreshold
          && !this.warnedFingerprints.has(fp)
          && (!worstWarn || nextToolStreak > worstWarn.streak)
        ) {
          worstWarn = { toolName: call.name, fingerprint: fp, streak: nextToolStreak }
        }
      }
    }

    if (anySuccess) {
      this.globalStreak = 0
      this.globalWarned = false
    } else if (this.globalStreak >= this.globalBreakThreshold && (!worstBreak || this.globalStreak > worstBreak.streak)) {
      worstBreak = { streak: this.globalStreak }
    } else if (
      this.globalStreak >= Math.max(this.warningThreshold, Math.floor(this.globalBreakThreshold * 0.6))
      && !this.globalWarned
      && (!worstWarn || this.globalStreak > worstWarn.streak)
    ) {
      worstWarn = { streak: this.globalStreak }
    }

    if (worstBreak) {
      const subject = worstBreak.toolName ? `工具 ${worstBreak.toolName} ` : '工具调用'
      return {
        action: 'break',
        toolName: worstBreak.toolName,
        streak: worstBreak.streak,
        message: `检测到${subject}连续 ${worstBreak.streak} 次非瞬时失败，已触发防死循环熔断并自动停止本轮执行。请检查报错原因或调整指令后重试。`,
      }
    }

    if (worstWarn) {
      if (worstWarn.fingerprint) this.warnedFingerprints.add(worstWarn.fingerprint)
      if (!worstWarn.toolName) this.globalWarned = true
      return {
        action: 'warn',
        toolName: worstWarn.toolName,
        streak: worstWarn.streak,
        prompt: CONSECUTIVE_FAILURE_WARNING_PROMPT,
      }
    }

    return { action: 'ok' }
  }

  reset(): void {
    this.perToolLastFingerprint.clear()
    this.perToolStreak.clear()
    this.warnedFingerprints.clear()
    this.globalStreak = 0
    this.globalWarned = false
  }
}

export interface TurnBudgetSnapshot {
  iteration: number
  maxIterations: number
  elapsedMs: number
  maxDurationMs: number
}

/**
 * Emits one-shot tiered reminders (e.g. at 50% and 80% of step or duration
 * budget) so the model can converge and wrap up cleanly before hitting limits.
 */
export class TurnBudgetReminder {
  private readonly thresholds: readonly number[]
  private readonly fired = new Set<number>()

  constructor(thresholds: readonly number[] = [0.5, 0.8]) {
    this.thresholds = [...thresholds].sort((a, b) => a - b)
  }

  check(snapshot: TurnBudgetSnapshot): string | undefined {
    const iterRatio = Number.isFinite(snapshot.maxIterations) && snapshot.maxIterations > 0
      ? snapshot.iteration / snapshot.maxIterations
      : 0
    const timeRatio = Number.isFinite(snapshot.maxDurationMs) && snapshot.maxDurationMs > 0
      ? snapshot.elapsedMs / snapshot.maxDurationMs
      : 0
    const ratio = Math.max(iterRatio, timeRatio)
    if (ratio <= 0) return undefined

    let highestCrossed: number | undefined
    for (const threshold of this.thresholds) {
      if (ratio >= threshold && !this.fired.has(threshold)) {
        highestCrossed = threshold
      }
    }
    if (highestCrossed === undefined) return undefined

    // Mark all thresholds up to the crossed one so a sudden jump does not spam older notices.
    for (const threshold of this.thresholds) {
      if (threshold <= highestCrossed) this.fired.add(threshold)
    }

    const parts: string[] = []
    if (Number.isFinite(snapshot.maxIterations) && snapshot.maxIterations > 0) {
      const remainingSteps = Math.max(0, snapshot.maxIterations - snapshot.iteration)
      parts.push(`remaining steps: ${remainingSteps}/${snapshot.maxIterations}`)
    }
    if (Number.isFinite(snapshot.maxDurationMs) && snapshot.maxDurationMs > 0) {
      const remainingMin = Math.max(0, Math.ceil((snapshot.maxDurationMs - snapshot.elapsedMs) / 60000))
      parts.push(`remaining time: ~${remainingMin} min`)
    }
    const pct = Math.round(highestCrossed * 100)
    const guidance = highestCrossed >= 0.8
      ? 'Start wrapping up now: finish essential verification and deliver a concise summary of completed work and any remaining items.'
      : 'Stay focused on the primary goal and avoid unnecessary exploratory detours.'
    return `Budget reminder (${pct}% used; ${parts.join(', ')}): ${guidance}`
  }
}
