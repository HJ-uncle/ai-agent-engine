import { z } from 'zod'
import { LoopDetector, detectorState, digest } from './loop-detector.js'
import { EffectLedger, effectState } from './effect-ledger.js'
import type { ProgressEvidence, ProgressObservation } from './progress-types.js'

export const GOVERNANCE_MODES = ['observe', 'advisory', 'enforce'] as const
export type GovernanceMode = typeof GOVERNANCE_MODES[number]
const DEFAULT_GOVERNANCE_MODE: GovernanceMode = 'advisory'

export function isGovernanceMode(value: unknown): value is GovernanceMode {
  return GOVERNANCE_MODES.some(mode => mode === value)
}

export function configuredGovernanceMode(value = process.env.GOVERNANCE_MODE): GovernanceMode {
  return isGovernanceMode(value) ? value : DEFAULT_GOVERNANCE_MODE
}

type Decision = { action: 'continue' | 'warn' | 'replan' | 'pause'; notice?: string }
const proceed: Decision = { action: 'continue' }
const paused = '该操作未执行：重复尝试未取得进展。请改用独立路径，或先核实目标状态是否变化。'
function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key)
  if (map.size >= 64) map.delete(map.keys().next().value!)
  map.set(key, value)
}

const id = z.string().regex(/^[a-f0-9]{32}$/)
const bindings = z.tuple([id, id]).array().max(64)
const levelState = z.object({ level: z.number().int().min(1).max(3), scopes: id.array().min(1).max(6 * 32) }).strict()
const stateSchema = z.object({
  version: z.literal(1), mode: z.enum(GOVERNANCE_MODES),
  scopes: bindings, pauses: bindings, levels: z.tuple([id, levelState]).array().max(64),
  blockedRounds: z.number().int().min(0).max(2), detector: detectorState, effects: effectState,
}).strict()
const checkpointSchema = stateSchema.extend({ checksum: id })
const interruptedSchema = z.object({
  version: z.literal(1), checksum: id,
  pending: effectState.shape.pending.refine(entries => entries.length > 0 && entries.every(([, , applied]) => !applied.length)),
}).strict()

// Normalize both admission and observation at the boundary. No caller-provided
// identifiers, tool names, receipt payloads or arbitrary versions are persisted.
function identity(value: string) { return digest([value]) }
function compact(item: ProgressEvidence): ProgressEvidence {
  return { ...item, operationKey: identity(item.operationKey), scopeKey: identity(item.scopeKey),
    mutationScopes: item.mutationScopes?.map(identity),
    reconciliation: item.reconciliation?.map(t => ({ ...t, scopeKey: identity(t.scopeKey) })) }
}

/** Per-run only. Never infer permission or successful completion from a signal. */
export class ExecutionGovernor {
  private readonly detector = new LoopDetector()
  private readonly pauses = new Map<string, string>()
  private readonly effects = new EffectLedger()
  private readonly scopes = new Map<string, string>()
  private readonly levels = new Map<string, z.infer<typeof levelState>>()
  constructor(private readonly mode: GovernanceMode = DEFAULT_GOVERNANCE_MODE) {}

  checkpoint(): z.infer<typeof checkpointSchema> {
    const state = stateSchema.parse({ version: 1, mode: this.mode,
      scopes: [...this.scopes], pauses: [...this.pauses], levels: [...this.levels],
      blockedRounds: 0, detector: this.detector.checkpoint(), effects: this.effects.checkpoint() })
    return { ...state, checksum: digest([state]) }
  }

  // The write-ahead record describes this dispatch only. Preparing it must not
  // block normal execution or publish any of the run's existing observations.
  interruptedCheckpoint(items: readonly ProgressEvidence[]): z.infer<typeof interruptedSchema> {
    const intents = new EffectLedger()
    intents.observe(items.map(item => {
      if (!item.operationKey || !item.scopeKey || item.blocked || item.effect === 'readonly') {
        throw new Error('Invalid interrupted operation')
      }
      return { ...compact(item), kind: 'unknown', unknownEffect: true }
    }))
    const pending = interruptedSchema.shape.pending.parse(intents.checkpoint().pending)
    return { version: 1, pending, checksum: digest(['interrupted', 1, pending]) }
  }

  restoreInterrupted(value: unknown): void {
    const parsed = interruptedSchema.safeParse(value)
    if (!parsed.success || parsed.data.checksum !== digest(['interrupted', 1, parsed.data.pending])) {
      throw new Error('Invalid interrupted operation checkpoint')
    }
    this.effects.mergePending(parsed.data.pending)
  }

  static restore(value: unknown): ExecutionGovernor {
    const parsed = checkpointSchema.safeParse(value)
    if (!parsed.success) throw new Error('Invalid governance checkpoint')
    const { checksum, ...state } = parsed.data
    // Detect accidental deletions as well as invalid field types. Never fall back
    // to an empty ledger when the checkpoint is incomplete.
    if (checksum !== digest([state])) throw new Error('Corrupt governance checkpoint')
    const governor = new ExecutionGovernor(state.mode)
    for (const [key, scope] of state.scopes) governor.scopes.set(key, scope)
    for (const [key, scope] of state.pauses) governor.pauses.set(key, scope)
    for (const [key, level] of state.levels) governor.levels.set(key, level)
    governor.detector.restore(state.detector)
    governor.effects.restore(state.effects)
    return governor
  }

  get unknownCount() { return this.effects.size }
  admission(key: { operationKey: string; scopeKey?: string; mutationScopes?: readonly string[]; mutationVersions?: readonly (string | undefined)[] },
    risky = !!key.mutationScopes): string | undefined {
    const operationKey = identity(key.operationKey)
    const refusal = this.effects.admission({ operationKey, mutationScopes: key.mutationScopes?.map(identity), mutationVersions: key.mutationVersions })
    if (refusal) return refusal
    // Leave room in the 128-entry snapshot for the last concurrent dispatch.
    if (risky && this.effects.size >= 64) return '本次未执行。待核实操作已满，请先只读核实已有操作。'
    if (this.mode !== 'enforce' || !this.pauses.has(operationKey)) return
    if (!risky && key.scopeKey && this.effects.needsRead(identity(key.scopeKey))) return
    return paused
  }

  observe(batch: ProgressObservation): Decision {
    if (batch.phase !== 'settled' || this.detector.hasSettled(batch)) return proceed
    const items = batch.evidence.map(compact)
    const changed = new Set<string>()
    const notice = this.effects.observe(items)
    for (const item of items) {
      remember(this.scopes, item.operationKey, item.scopeKey)
      if (item.blocked || item.unknownEffect || item.errorFingerprint || item.effect === 'unknown') continue
      if ((item.kind === 'progress' && (!item.beforeVersion || item.beforeVersion !== item.afterVersion))
        || (item.kind === 'evidence' && item.afterVersion)) {
        changed.add(item.scopeKey)
        for (const scope of item.mutationScopes ?? []) changed.add(scope)
      }
    }
    // Preserve a continuous version chain: an individual transition may be
    // productive but a repeated closed walk is still an oscillation.
    const evidence = items.length > 1 && changed.size
      ? items.map(e => changed.has(e.scopeKey) ? { ...e, kind: 'progress' as const } : e) : items
    const signals = this.detector.observe({ ...batch, evidence })
    if (changed.size) {
      const activeCycle = signals.find(s => s.kind === 'state_oscillation')?.patternKey
      for (const [key, scope] of this.pauses) if (changed.has(scope)) this.pauses.delete(key)
      for (const [key, state] of this.levels) {
        if (key !== activeCycle && state.scopes.some(scope => changed.has(scope))) this.levels.delete(key)
      }
    }
    // Refusal receipts already explain the next step; do not echo them as a second notice.
    let decision: Decision = notice ? { action: 'replan', notice } : proceed
    if (this.mode === 'observe') return decision
    for (const signal of signals) {
      const cycle = signal.kind === 'sequence_repeat' || signal.kind === 'state_oscillation'
      const [warn, change, stop] = cycle ? [2, 3, 4] : [3, 5, 8]
      const n = signal.occurrences
      const canPause = this.mode === 'enforce' && signal.confidence === 'high'
      const level = n >= stop && canPause ? 3 : n >= change ? 2 : n >= warn ? 1 : 0
      if (!level || level <= (this.levels.get(signal.patternKey)?.level ?? 0)) continue
      if (level === 3) {
        // Only pause matching operations. A productive sibling remains dispatchable.
        const targets = signal.operationKeys ?? (signal.operationKey ? [signal.operationKey] : [])
        for (const key of targets) {
          const scope = this.scopes.get(key)
          if (!scope || this.effects.needsRead(scope)) continue
          remember(this.pauses, key, scope)
          decision = { action: 'pause', notice: '仅暂停重复操作。请重新规划，继续独立工作或改用其他方法。' + (notice ?? '') }
        }
      }
      remember(this.levels, signal.patternKey, { level, scopes: [...(signal.scopeKeys ?? [signal.scopeKey])] })
      if (decision.action === 'pause' || notice) continue
      if (level >= 2) decision = { action: 'replan', notice: '请停止重复同一路径，改用可验证的新方法；等待任务时请使用阻塞等待。' }
      else if (decision.action === 'continue') decision = { action: 'warn', notice: '近期操作重复，请核对是否获得了新证据。' }
    }
    return decision
  }
}
