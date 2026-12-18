import { describe, expect, it } from 'vitest'
import { ExecutionGovernor, GOVERNANCE_MODES, type GovernanceMode } from '../execution-governor.js'
import type { ProgressEvidence } from '../progress-types.js'

const before = 'sha256:' + 'a'.repeat(64)
const after = 'sha256:' + 'b'.repeat(64)
const item = (name: string, extra: Partial<ProgressEvidence> = {}): ProgressEvidence => ({
  toolCallId: 'private-call', toolName: 'read_file', operationKey: `private-op-${name}`,
  scopeKey: `private-scope-${name}`, effect: 'readonly', outcomeHash: 'private-outcome', kind: 'no_progress', ...extra,
})
const a = item('a'), b = item('b')
const progress = item('write', { kind: 'progress', effect: 'mutation', scopeKey: a.scopeKey })
function harness(mode: GovernanceMode = 'enforce') {
  let governor = new ExecutionGovernor(mode), n = 0
  return {
    get governor() { return governor },
    restore() { governor = ExecutionGovernor.restore(JSON.parse(JSON.stringify(governor.checkpoint()))) },
    step(...evidence: ProgressEvidence[]) {
      return governor.observe({ runId: 'private-run', decisionRoundId: `private-${++n}`, batchId: 'private-batch',
        phase: 'settled', revision: 0, evidence }).action
    },
  }
}

describe('governance recovery', () => {
  it('restarts escalation only for changed scopes and keeps unrelated pauses', () => {
    const h = harness()
    for (const path of [a, b]) for (let i = 0; i < 8; i++) h.step(path)
    h.restore()
    expect(h.step({ ...progress, unknownEffect: true })).toBe('replan')
    expect(h.governor.admission(a)).toBeUndefined()
    h.step({ ...progress, scopeKey: 'batch', mutationScopes: [a.scopeKey] })
    expect(h.governor.admission(a)).toBeUndefined()
    expect(h.governor.admission(b)).toBeTruthy()
    expect(h.governor.unknownCount).toBe(1)
    // A pending effect in this scope must not prevent verification reads.
    expect([h.step(a), h.step(a), h.step(a)]).toEqual(['continue', 'continue', 'warn'])
    expect(h.governor.checkpoint().levels.map(([, v]) => v.level)).toEqual([3, 1])
  })

  it('warns again after progress and keeps counting a stale sibling in the same batch', () => {
    const h = harness()
    for (let i = 0; i < 8; i++) h.step(a)
    h.step(b); h.step(b)
    expect(h.step(a, progress, b)).toBe('warn')
    expect(h.governor.admission(a)).toBeUndefined()
    expect([h.step(a), h.step(a), h.step(a), h.step(a), h.step(a)])
      .toEqual(['continue', 'continue', 'warn', 'continue', 'replan'])
  })

  it('restores cross-scope pauses without ending the run or echoing blocked receipts', () => {
    const h = harness()
    for (let i = 0; i < 4; i++) { h.step(a); h.step(b) }
    h.restore()
    expect(h.governor.admission(a)).toBeTruthy()
    expect(h.governor.admission(b)).toBeTruthy()
    expect(h.step({ ...a, blocked: true })).toBe('continue')
    h.restore()
    expect(h.step({ ...a, blocked: true })).toBe('continue')
    expect(h.governor.admission(item('other'))).toBeUndefined()
    h.step(progress)
    expect(h.governor.checkpoint().levels).toEqual([])
    expect(h.governor.admission(b)).toBeTruthy()
  })

  it('keeps medium confidence polling advisory and deduplicates after restore', () => {
    const h = harness()
    const poll = { ...a, idlePoll: true }
    const actions = Array.from({ length: 12 }, () => { h.restore(); return h.step(poll) })
    expect(actions.filter(value => value !== 'continue')).toEqual(['warn', 'replan'])
    expect(h.governor.admission(poll)).toBeUndefined()
  })

  it('preserves continuous oscillations without warning on every rotation', () => {
    const h = harness()
    const states = [...'ABABABABA'].map(v => `private-version-${v}`)
    const actions = states.slice(1).map((afterVersion, i) => {
      h.restore()
      return h.step({ ...progress, beforeVersion: states[i], afterVersion })
    })
    expect(actions).toEqual(['continue', 'continue', 'continue', 'warn', 'continue', 'replan', 'continue', 'pause'])
    expect(JSON.stringify(h.governor.checkpoint())).not.toContain('private-')
  })

  it.each(GOVERNANCE_MODES)('retains %s mode, paths, escalation and deduplication', mode => {
    const h = harness(mode)
    const step = (i: number) => h.step(a, item(String(i)))
    step(1); step(2); h.restore()
    expect(h.governor.checkpoint().mode).toBe(mode)
    h.governor.observe({ runId: 'private-run', decisionRoundId: 'private-2', batchId: 'duplicate',
      phase: 'settled', revision: 2, evidence: [progress] })
    expect(step(3)).toBe(mode === 'observe' ? 'continue' : 'warn')
    h.restore()
    expect(step(4)).toBe('continue')
    expect(step(5)).toBe(mode === 'observe' ? 'continue' : 'replan')
    step(6); step(7); h.restore(); step(8)
    expect(!!h.governor.admission(a)).toBe(mode === 'enforce')
  })

  it('round-trips partial reconciliation and never stores raw receipts', () => {
    const h = harness()
    const write = item('batch', { kind: 'unknown', unknownEffect: true, effect: 'mutation',
      reconciliation: [a, b].map(e => ({ scopeKey: e.scopeKey, beforeVersion: before, afterVersion: after })) })
    h.step(write, { ...a, afterVersion: after }); h.restore()
    expect(h.governor.unknownCount).toBe(1)
    h.step({ ...a, afterVersion: after }); h.restore()
    expect(h.governor.admission({ ...a, mutationScopes: [a.scopeKey] })).toContain('已核实')
    expect(h.governor.admission({ ...b, mutationScopes: [b.scopeKey] })).toContain('尚未确认')
    h.step({ ...b, afterVersion: before }); h.restore()
    expect(h.governor.unknownCount).toBe(0)
    expect(h.governor.admission(write)).toContain('已核实')
    expect(JSON.stringify(h.governor.checkpoint())).not.toContain('private-')
  })

  it('does not replace earlier uncertain scopes on a duplicate operation', () => {
    const h = harness()
    const write = { ...progress, unknownEffect: true, kind: 'unknown' as const }
    h.step(write); h.restore()
    h.step({ ...write, scopeKey: b.scopeKey }); h.restore()
    for (const e of [a, b]) expect(h.governor.admission({ ...e, mutationScopes: [e.scopeKey] })).toContain('尚未确认')
  })

  it('isolates intent snapshots, merging only unknowns without replacing governance state', () => {
    const h = harness()
    for (let i = 0; i < 8; i++) h.step(b)
    h.step({ ...progress, unknownEffect: true }); h.step(a); h.step(a)
    const original = h.governor.checkpoint()
    const interrupted = item('external', { effect: 'external', beforeVersion: 'private-version' })
    const record = h.governor.interruptedCheckpoint([interrupted])
    expect(JSON.stringify(record)).not.toContain('private-')
    expect(h.governor.checkpoint()).toEqual(original)
    const fresh = new ExecutionGovernor()
    fresh.restoreInterrupted(record)
    expect(fresh.unknownCount).toBe(1)
    expect(fresh.admission(progress)).toBeUndefined()
    expect(fresh.admission(b)).toBeUndefined()
    h.governor.restoreInterrupted(JSON.parse(JSON.stringify(record)))
    h.governor.restoreInterrupted(record); h.restore()
    expect(h.governor.unknownCount).toBe(2)
    expect(h.governor.admission(interrupted)).toContain('尚未确认')
    expect(h.governor.admission(progress)).toContain('尚未确认')
    const restored = h.governor.checkpoint()
    expect(restored.detector).toEqual(original.detector)
    expect(restored.pauses).toEqual(original.pauses)
    expect(restored.levels).toEqual(original.levels)
  })

  it('rejects corrupted and overflowing intent merges atomically', () => {
    const g = new ExecutionGovernor()
    const operation = { ...progress, mutationScopes: Array.from({ length: 64 }, (_, i) => `target-${i}`), scopeKey: 'target-0' }
    g.restoreInterrupted(g.interruptedCheckpoint([operation]))
    const original = g.checkpoint()
    const overflow = g.interruptedCheckpoint([{ ...progress, operationKey: 'independent' }, progress])
    for (const value of [null, {}, original, overflow, { ...overflow, pending: [] },
      { ...overflow, pending: overflow.pending.slice(1) }, { ...overflow, version: 9 }]) {
      expect(() => g.restoreInterrupted(value)).toThrow()
      expect(g.checkpoint()).toEqual(original)
    }
  })

  it('bounds retained history and rejects missing, corrupt and oversized state', () => {
    const h = harness()
    for (let i = 0; i < 120; i++) h.step(item(String(i)))
    const state = h.governor.checkpoint()
    expect(state.detector.frames).toHaveLength(48)
    expect(state.scopes).toHaveLength(64)
    expect(JSON.stringify(state)).not.toContain('private-')
    state.scopes.length = 0
    expect(h.governor.checkpoint().scopes).toHaveLength(64)
    for (const value of [null, {}, state, { ...state, mode: 'off' }, { ...state, effects: null },
      { ...state, scopes: Array(65).fill(['x', 'y']) }]) expect(() => ExecutionGovernor.restore(value)).toThrow()
    h.step({ ...progress, unknownEffect: true })
    const damaged = h.governor.checkpoint()
    damaged.effects.pending.length = 0
    expect(() => ExecutionGovernor.restore(damaged)).toThrow()
  })
})
