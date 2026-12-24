import { randomUUID } from 'node:crypto'
import type { AgentContext } from '../agent-context/types.js'
import type { LLMRequestAttemptEvent } from '../llm-adapter/types.js'

export function preCompactEnabled(): boolean {
  const raw = process.env.AETHER_PRECOMPACT_ENABLED?.trim()
  if (!raw) return true
  return !/^(0|false|off|no)$/i.test(raw)
}

export function preCompactRatio(): number {
  const value = Number(process.env.AETHER_PRECOMPACT_RATIO)
  return value > 0 && value < 1 ? value : 0.80
}

type Source = 'background' | 'foreground' | 'post_turn'
type Fields = Record<string, unknown>

/** One collector per run, never a session cache. No transcript, provider errors or identity fields. */
export class CompactionMetrics {
  private readonly skips: Record<string, number> = {}
  private checks = 0
  private peakTokens = 0
  readonly ratio = preCompactRatio()
  readonly enabled = preCompactEnabled()
  readonly id = randomUUID()
  cleanup?: () => void

  constructor(private readonly logger: AgentContext['logger'], private readonly runId?: string) {}

  event(event: string, fields: Fields) {
    try {
      this.logger.info({ compactionEvent: event, traceId: this.id, runId: this.runId, ...fields }, 'Compaction metrics')
    } catch { /* Diagnostics must not affect admission, billing or history. */ }
  }

  check(tokens: number) {
    this.checks++
    this.peakTokens = Math.max(this.peakTokens, tokens)
  }

  skip(reason: string) { this.skips[reason] = (this.skips[reason] ?? 0) + 1 }

  finish() {
    this.cleanup?.()
    if (this.checks) this.event('decisions', { enabled: this.enabled, ratio: this.ratio, checks: this.checks, peakTokens: this.peakTokens, skips: this.skips })
  }

  // The adapter reports physical attempts (including retries and archive pages).
  // Forward the original accounting hook exactly once; a denied start is not a request.
  attempts(source: Source, forward?: AgentContext['onRequestAttempt'], candidateId?: string) {
    const starts = new Map<string, number>()
    let sequence = 0
    return async (event: LLMRequestAttemptEvent) => {
      if (event.type === 'start') {
        await forward?.(event)
        starts.set(event.requestAttemptId, performance.now())
        this.event('request_start', { source, candidateId, attemptId: event.requestAttemptId, sequence: ++sequence })
        return
      }
      try { await forward?.(event) } finally {
        const start = starts.get(event.requestAttemptId)
        starts.delete(event.requestAttemptId)
        const usage = event.usage
        this.event('request_finish', { source, candidateId, attemptId: event.requestAttemptId, outcome: event.outcome,
          elapsedMs: start === undefined ? undefined : performance.now() - start,
          usageUnknown: !usage || !!usage.unknown, inputTokens: usage?.promptTokens, outputTokens: usage?.completionTokens })
      }
    }
  }

  commit(source: 'foreground' | 'post_turn', details: Fields = {}) {
    const start = performance.now()
    const receipt: { covered?: number } = {}
    let settled = false
    return {
      receipt,
      end: (stats?: { preTokens: number; postTokens: number }, candidateId?: string, conflict = false, preempted = false) => {
        if (settled) return
        settled = true
        const outcome = !stats ? (preempted ? 'preempted' : conflict ? 'conflict' : 'failed') : receipt.covered === undefined ? 'unconfirmed'
          : receipt.covered === 0 ? 'noop' : 'committed'
        this.event('commit', { ...details, source, outcome, candidateId, covered: receipt.covered,
          beforeTokens: stats?.preTokens, afterTokens: stats?.postTokens, elapsedMs: performance.now() - start })
      },
    }
  }
}
