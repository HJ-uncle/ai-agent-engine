import { describe, expect, it } from 'vitest'
import { LoopDetector } from '../loop-detector.js'
import type { ProgressEvidence, ProgressObservation } from '../progress-types.js'

function read(overrides: Partial<ProgressEvidence> = {}): ProgressEvidence {
  return { toolCallId: 'call', toolName: 'read_file', scopeKey: 'file', operationKey: 'A',
    effect: 'readonly', outcomeHash: 'same', kind: 'no_progress', ...overrides }
}

function harness() {
  const detector = new LoopDetector()
  let round = 0
  function observe(evidence: ProgressEvidence[], overrides: Partial<ProgressObservation> = {}) {
    return detector.observe({ runId: 'run', decisionRoundId: String(++round), batchId: `batch-${round}`,
      revision: 1, phase: 'settled', evidence, ...overrides })
  }
  return { detector, observe }
}

describe('LoopDetector', () => {
  it('counts settled decisions, not calls, retries or revisions', () => {
    const { observe, detector } = harness()
    const batch = [read(), read({ toolCallId: 'second' })]
    expect(observe(batch, { phase: 'partial' })).toEqual([])
    expect(observe(batch, { decisionRoundId: '1', revision: 2 })).toEqual([])
    expect(observe(batch, { decisionRoundId: '1', revision: 3 })).toEqual([])
    expect(detector.snapshot()).toEqual({ rounds: 1, frames: 1 })
    expect(observe(batch)[0]).toMatchObject({ occurrences: 2, confidence: 'medium' })
    expect(observe([read()])[0]).toMatchObject({ kind: 'exact_repeat', occurrences: 3, confidence: 'high' })
  })

  it('recognizes a stable sequence across rotations, but not changed outcomes', () => {
    const { observe } = harness()
    const signals = [...'ABABABAB'].map(operationKey => observe([read({ operationKey })])[0])
    expect(signals[3]).toMatchObject({ kind: 'sequence_repeat', occurrences: 2 })
    expect(signals[4].patternKey).toBe(signals[3].patternKey)
    expect(signals[5]).toMatchObject({ confidence: 'high', occurrences: 3 })
    expect(signals[7].occurrences).toBe(4)
    expect(observe([read({ outcomeHash: 'new' })])).toEqual([])
  })

  it('requires a closed chain of observed state transitions in one scope', () => {
    const { observe } = harness()
    const change = (beforeVersion: string, afterVersion: string, scopeKey = 'file') => observe([read({
      effect: 'mutation', kind: 'progress', beforeVersion, afterVersion, scopeKey,
    })])
    for (let i = 0; i < 5; i++) expect(change('A', 'B')).toEqual([])
    change('B', 'A', 'other')
    const states = 'ABCABCA'
    const signals = [...states.slice(1)].map((after, i) => change(states[i], after))
    expect(signals.slice(0, 5)).toEqual([[], [], [], [], []])
    expect(signals[5][0]).toMatchObject({ kind: 'state_oscillation', occurrences: 2 })
    change('A', 'B'); change('B', 'C')
    expect(change('C', 'A')[0]).toMatchObject({ occurrences: 3, confidence: 'high' })
  })

  it.each<Partial<ProgressEvidence>>([
    { kind: 'verified_wait', idlePoll: true }, { kind: 'unknown' }, { unknownEffect: true },
    { blocked: true }, { kind: 'progress' }, { kind: 'evidence' },
  ])('does not amplify a repeated call alongside %o', extra => {
    const { observe } = harness()
    observe([read()]); observe([read()])
    expect(observe([read(), read(extra)])).toEqual([])
    expect(observe([read()])).toEqual([])
    for (let i = 0; i < 8; i++) expect(observe([read(extra)])).toEqual([])
  })

  it('does not confuse unrelated failure fingerprints or changed operations', () => {
    const { observe } = harness()
    const fail = (errorFingerprint = 'missing', operationKey = 'A') => observe([read({ errorFingerprint, operationKey })])
    fail(); fail()
    expect(observe([read({ errorFingerprint: 'missing', outcomeHash: 'different timestamp' })])[0])
      .toMatchObject({ kind: 'repeated_failure', confidence: 'high' })
    expect(fail('conflict')).toEqual([])
    expect(fail('conflict', 'B')).toEqual([])
  })

  it.each([['control_only', read({ effect: 'control' })], ['idle_polling', read({ idlePoll: true })]] as const)(
    'keeps %s advisory', (kind, item) => {
      const { observe } = harness()
      observe([item]); observe([item])
      for (let i = 3; i <= 10; i++) expect(observe([item])[0]).toMatchObject({ kind, occurrences: i, confidence: 'medium' })
    })

  it('invalidating either scope breaks a cross-scope sequence without splicing unrelated steps', () => {
    const { observe, detector } = harness()
    const step = (scopeKey: string) => observe([read({ scopeKey })])
    step('A'); step('B'); step('A')
    expect(step('B')[0]).toMatchObject({ kind: 'sequence_repeat', occurrences: 2 })
    detector.invalidate({ scopeKey: 'A' })
    expect(step('A')).toEqual([])
    expect(step('B')).toEqual([])
  })

  it('canonicalizes unordered multi-file decisions and invalidates any constituent scope', () => {
    const { observe, detector } = harness()
    const a = read(), b = read({ scopeKey: 'other', operationKey: 'B' })
    expect(observe([a, b, a])).toEqual([])
    const [signal] = observe([b, a])
    expect(signal).toMatchObject({ kind: 'exact_repeat', occurrences: 2, operationKeys: ['A', 'B'] })
    expect(signal.operationKey).toBeUndefined()
    expect(observe([a, b])[0]).toMatchObject({ patternKey: signal.patternKey, occurrences: 3 })
    detector.invalidate({ scopeKey: 'other' })
    expect(observe([a, b])).toEqual([])
    expect(observe([a, { ...b, outcomeHash: 'changed' }])).toMatchObject([{ operationKeys: ['A'], occurrences: 2 }])
    expect(observe(Array(33).fill(a))).toEqual([])
    expect(detector.snapshot().frames).toBe(0)
  })

  it('targets only independent stale operations alongside productive or excluded receipts', () => {
    const { observe } = harness()
    const step = (id: string) => observe([read(), read({ operationKey: id, kind: 'progress' }),
      read({ operationKey: 'blocked', blocked: true }), read({ operationKey: 'unknown', effect: 'unknown' }),
      read({ operationKey: 'wait', kind: 'verified_wait' }), read({ operationKey: 'new', kind: 'evidence' })])
    expect(step('1')).toEqual([])
    expect(step('2')).toMatchObject([{ operationKey: 'A', operationKeys: ['A'], occurrences: 2 }])
    expect(step('A')).toEqual([])
    expect(step('3')).toEqual([])
  })

  it('targets the entire cross-scope cycle but not productive companions', () => {
    const { observe } = harness()
    const step = (id: string, progress = 'P') => observe([read({ scopeKey: id, operationKey: id }),
      read({ scopeKey: 'productive', operationKey: progress, kind: 'progress' })])
    step('A'); step('B'); step('A')
    const [signal] = step('B')
    expect(signal).toMatchObject({ kind: 'sequence_repeat', operationKeys: ['A', 'B'] })
    expect(step('A')[0].patternKey).toBe(signal.patternKey)
    expect(step('B', 'A')).toEqual([])
  })

  it('bounds retained state, respects invalidation and isolates runs', () => {
    const { observe, detector } = harness()
    for (let i = 0; i < 200; i++) observe([read()])
    const snapshot = detector.snapshot()
    expect(snapshot).toEqual({ rounds: 48, frames: 48 })
    detector.invalidate({ scopeKey: 'other' })
    expect(observe([read()])[0].confidence).toBe('high')
    detector.invalidate({ scopeKey: 'file' })
    expect(observe([read()])).toEqual([])
    expect(observe([read()], { runId: 'new' })).toEqual([])
    expect(detector.snapshot()).toEqual({ rounds: 1, frames: 1 })
    expect(snapshot.frames).toBe(48)
  })
})
