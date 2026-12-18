import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ProgressEvidence, ProgressObservation } from './progress-types.js'

export interface LoopSignal {
  scopeKey: string
  scopeKeys?: readonly string[]
  operationKey?: string
  /** Complete pause targets for this pattern, never the surrounding batch. */
  operationKeys?: readonly string[]
  kind: 'exact_repeat' | 'sequence_repeat' | 'state_oscillation' | 'control_only' | 'idle_polling' | 'repeated_failure'
  occurrences: number
  confidence: 'low' | 'medium' | 'high'
  patternKey: string
}

const WINDOW = 48
const MAX_PERIOD = 6
const MAX_BATCH = 32

type Frame = {
  scopeKey: string
  scopeKeys: string[]
  operationKeys: string[]
  protectedKeys: string[]
  paths?: Map<string, Pick<Frame, 'scopeKey' | 'key' | 'kind'>>
  kind: Exclude<LoopSignal['kind'], 'sequence_repeat'>
  key: string
  before?: string
  after?: string
}

const id = z.string().regex(/^[a-f0-9]{32}$/)
const pathSchema = z.object({ scopeKey: id, key: id, kind: z.enum(['exact_repeat', 'repeated_failure']) }).strict()
const frameSchema = pathSchema.extend({
  kind: z.enum(['exact_repeat', 'repeated_failure', 'state_oscillation', 'control_only', 'idle_polling']),
  scopeKeys: id.array().min(1).max(MAX_BATCH), operationKeys: id.array().min(1).max(MAX_BATCH),
  protectedKeys: id.array().max(MAX_BATCH), paths: z.tuple([id, pathSchema]).array().max(MAX_BATCH).optional(),
  before: id.optional(), after: id.optional(),
})
export const detectorState = z.object({
  runId: id.nullable(), settled: id.array().max(WINDOW), frames: frameSchema.array().max(WINDOW),
}).strict()

export function digest(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

function unique(keys: string[]): string[] {
  return [...new Set(keys)].sort()
}

function uncertain(e: ProgressEvidence): boolean {
  return !!(e.blocked || e.unknownEffect || e.kind === 'unknown' || e.kind === 'verified_wait'
    || e.kind === 'evidence' || e.effect === 'unknown')
}

// One settled decision contributes at most one frame. A conflicting receipt
// protects the whole operation, including duplicates elsewhere in the batch.
function frameFor(batch: readonly ProgressEvidence[]): Frame | undefined {
  if (!batch.length || batch.length > MAX_BATCH || batch.some(e => !e.scopeKey || !e.operationKey)) return
  const { beforeVersion, afterVersion } = batch[0]

  if (batch.length === 1 && !uncertain(batch[0]) && beforeVersion && afterVersion && beforeVersion !== afterVersion
    && batch[0].effect === 'mutation' && !batch[0].errorFingerprint) {
    const { scopeKey, operationKey } = batch[0]
    return { scopeKey, scopeKeys: [scopeKey], operationKeys: [operationKey], protectedKeys: [],
      kind: 'state_oscillation', before: digest([beforeVersion]), after: digest([afterVersion]),
      key: digest([scopeKey, beforeVersion, afterVersion]) }
  }
  const protectedKeys = new Set(batch.filter(e => uncertain(e) || e.kind === 'progress'
    || (!e.idlePoll && e.effect !== 'control' && !e.errorFingerprint && !e.outcomeHash)).map(e => e.operationKey))
  const items = batch.filter(e => !protectedKeys.has(e.operationKey))
  if (!items.length) return
  const scopeKeys = unique(items.map(e => e.scopeKey))
  const scopeKey = scopeKeys.length === 1 ? scopeKeys[0] : digest(['batch', ...scopeKeys])
  const operationKeys = unique(items.map(e => e.operationKey))
  const tokens = items.map(e => digest([e.scopeKey, e.toolName, e.operationKey, e.effect, e.errorFingerprint,
    e.errorFingerprint ? undefined : e.outcomeHash, e.beforeVersion, e.afterVersion, !!e.idlePoll]))
  const base = { scopeKey, scopeKeys, operationKeys, protectedKeys: [...protectedKeys], key: digest(unique(tokens)) }
  if (items.every(e => e.idlePoll)) return { ...base, kind: 'idle_polling' }
  if (items.some(e => e.idlePoll)) return
  if (items.every(e => e.effect === 'control')) return { ...base, kind: 'control_only' }
  if (items.some(e => e.effect === 'control')) return
  const frame: Frame = { ...base, kind: items.every(e => e.errorFingerprint) ? 'repeated_failure' : 'exact_repeat' }
  // Store independent signatures inside the bounded round. If receipts for
  // one operation disagree, only the complete batch can establish a repeat.
  if (operationKeys.length > 1) {
    frame.paths = new Map()
    const conflicts = new Set<string>()
    items.forEach((e, i) => {
      const key = digest([tokens[i]])
      const previous = frame.paths!.get(e.operationKey)
      if (previous && previous.key !== key) conflicts.add(e.operationKey)
      frame.paths!.set(e.operationKey, { scopeKey: e.scopeKey, key, kind: e.errorFingerprint ? 'repeated_failure' : 'exact_repeat' })
    })
    for (const key of conflicts) frame.paths.delete(key)
  }
  return frame
}

function repeatedSuffix(frames: readonly Frame[], period: number): number {
  let i = frames.length - period - 1
  while (i >= 0 && frames[i].key === frames[i + period].key) i--
  return Math.floor((frames.length - i - 1) / period)
}

// Rotating A,B,A,B to B,A,B,A must not create a new governance key.
function patternKey(kind: LoopSignal['kind'], cycle: readonly Pick<Frame, 'key'>[]): string {
  const keys = cycle.map(f => f.key)
  const rotations = keys.map((_, i) => keys.slice(i).concat(keys.slice(0, i)).join(''))
  return digest([kind, rotations.sort()[0]])
}

/** Request-local suffix detector. Policy thresholds and actions belong to the governor. */
export class LoopDetector {
  private runId?: string
  private readonly settled = new Set<string>()
  private readonly frames: Frame[] = []

  checkpoint() {
    return { runId: this.runId ?? null, settled: [...this.settled],
      frames: this.frames.map(f => ({ ...f, paths: f.paths && [...f.paths] })) }
  }

  restore(state: z.infer<typeof detectorState>) {
    this.runId = state.runId ?? undefined
    this.settled.clear()
    for (const round of state.settled) this.settled.add(round)
    this.frames.length = 0
    for (const frame of state.frames) this.frames.push({ ...frame, paths: frame.paths && new Map(frame.paths) })
  }

  hasSettled(observation: ProgressObservation) {
    return this.runId === digest([observation.runId]) && this.settled.has(digest([observation.decisionRoundId]))
  }

  observe(observation: ProgressObservation): readonly LoopSignal[] {
    if (observation.phase !== 'settled') return []
    const runId = digest([observation.runId])
    if (this.runId !== runId) {
      this.runId = runId
      this.settled.clear()
      this.frames.length = 0
    }
    const round = digest([observation.decisionRoundId])
    if (this.settled.has(round)) return []
    this.settled.add(round)
    if (this.settled.size > WINDOW) this.settled.delete(this.settled.values().next().value!)

    const frame = frameFor(observation.evidence)
    const previous = this.frames.at(-1)
    if (!frame) {
      this.frames.length = 0
      return []
    }
    // A version transition is meaningful only within a continuous chain.
    if (previous && (previous.after !== frame.before || (frame.before && previous.scopeKey !== frame.scopeKey))) {
      this.frames.length = 0
    }
    this.frames.push(frame)
    if (this.frames.length > WINDOW) this.frames.shift()

    for (let period = 1; period <= Math.min(MAX_PERIOD, this.frames.length / 2); period++) {
      let occurrences = repeatedSuffix(this.frames, period)
      if (occurrences < 2) continue
      const cycle = this.frames.slice(-period)
      let kind: LoopSignal['kind'] = frame.kind
      if (period > 1 && kind !== 'state_oscillation') {
        if (cycle.some(f => f.kind !== 'exact_repeat' && f.kind !== 'repeated_failure')) return []
        kind = 'sequence_repeat'
      }
      const advisory = kind === 'control_only' || kind === 'idle_polling'
      if (advisory && occurrences < 3) return []
      const operationKeys = unique(cycle.flatMap(f => f.operationKeys))
      // A different step in the same cycle can be productive for a target.
      const targets = new Set(operationKeys)
      for (let i = 0; i < occurrences * period; i++) {
        if (this.frames[this.frames.length - 1 - i].protectedKeys.some(key => targets.has(key))) {
          occurrences = Math.floor(i / period)
          break
        }
      }
      if (occurrences < 2) break
      return [{ scopeKey: frame.scopeKey, scopeKeys: unique(cycle.flatMap(f => f.scopeKeys)), operationKeys, operationKey: operationKeys.length === 1 ? operationKeys[0] : undefined,
        kind, occurrences, confidence: occurrences >= 3 && !advisory ? 'high' : 'medium',
        patternKey: patternKey(kind, cycle) }]
    }
    if (frame.kind !== 'exact_repeat' && frame.kind !== 'repeated_failure') return []
    const signals: LoopSignal[] = []
    for (const operationKey of frame.operationKeys) {
      const path = frame.paths ? frame.paths.get(operationKey) : frame
      if (!path) continue
      let occurrences = 1
      for (let i = this.frames.length - 2; i >= 0; i--) {
        const previous = this.frames[i]
        if ((previous.paths?.get(operationKey) ?? previous).key !== path.key) break
        occurrences++
      }
      if (occurrences >= 2) signals.push({ scopeKey: path.scopeKey, operationKey, operationKeys: [operationKey],
        kind: path.kind, occurrences, confidence: occurrences >= 3 ? 'high' : 'medium', patternKey: patternKey(path.kind, [path]) })
    }
    return signals
  }

  invalidate(change: { scopeKey: string; operationKey?: string; reason?: string }): void {
    // Cutting the prefix avoids manufacturing adjacency across an invalidated step.
    for (let i = this.frames.length - 1; i >= 0; i--) {
      if (this.frames[i].scopeKey === change.scopeKey || this.frames[i].scopeKeys.includes(change.scopeKey)) {
        this.frames.splice(0, i + 1)
        break
      }
    }
  }

  snapshot(): Readonly<{ rounds: number; frames: number }> {
    return { rounds: this.settled.size, frames: this.frames.length }
  }
}
