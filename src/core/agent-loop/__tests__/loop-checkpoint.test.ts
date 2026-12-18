import { describe, expect, it } from 'vitest'
import { ReadonlyLoopGuard, ConsecutiveFailureGuard } from '../loop-guard.js'
import { ToolProgressTracker } from '../tool-progress.js'

const read = { id: 'private-call', name: 'read_file', args: { path: 'private-path' } }
const ok = { success: true, status: 'succeeded' as const, output: 'private-output' }
const failed = { success: false, status: 'failed' as const, output: 'private-error' }
const options = { warningThreshold: 2 }
const tracker = () => new ToolProgressTracker(call => call.name === 'read_file' ? 'readonly' : 'serial')
function roundtrip(instance: { checkpoint(): unknown }) {
  const json = JSON.stringify(instance.checkpoint())
  expect(json).not.toContain('private-')
  return JSON.parse(json)
}

describe('guard checkpoints', () => {
  it('preserves the read streak and one-shot warning, returning current targets rather than saved data', () => {
    const guard = new ReadonlyLoopGuard(options)
    for (let i = 0; i < 2; i++) guard.recordIteration([read], [ok])
    const restored = new ReadonlyLoopGuard(options)
    restored.restore(roundtrip(guard))
    expect(restored.recordIteration([read], [ok])).toMatchObject({ action: 'warn', streak: 2, repeatedTargets: ['read:private-path'] })
    guard.restore(roundtrip(restored))
    expect(guard.recordIteration([read], [ok])).toEqual({ action: 'ok' })
    expect(guard.recordIteration([read], [ok])).toEqual({ action: 'ok' })
    expect(guard.recordIteration([read], [{ ...ok, output: 'new' }])).toEqual({ action: 'ok' })
  })

  it('preserves per-tool warnings, ignores transient errors and resumes global failures with distinct targets', () => {
    const guard = new ConsecutiveFailureGuard(options)
    guard.recordBatch([read], [failed])
    expect(guard.recordBatch([read], [failed])).toMatchObject({ action: 'warn', streak: 2 })
    const restored = new ConsecutiveFailureGuard(options)
    restored.restore(roundtrip(guard))
    expect(restored.recordBatch([read], [{ ...failed, output: 'network timeout' }])).toEqual({ action: 'ok' })
    expect(restored.recordBatch([read], [failed])).toEqual({ action: 'ok' })
    expect(restored.recordBatch([read], [failed])).toEqual({ action: 'ok' })
    restored.recordBatch([read], [ok])
    for (let index = 0; index < 9; index++) restored.recordBatch([{ ...read, args: { path: `private-${index}` } }], [failed])
    guard.restore(roundtrip(restored))
    expect(guard.recordBatch([read], [failed])).toEqual({ action: 'ok' })
  })

  it('preserves progress hints, counts, partial deduplication, and the legacy id sequence', () => {
    const a = tracker(), b = tracker()
    for (let i = 0; i < 32; i++) a.observe([read], [ok])
    a.markWorkflowReviewDispatched()
    const batch = { runId: 'private-run', batchId: 'private-batch', decisionRoundId: 'private-round', phase: 'partial' as const,
      persistence: 'confirmed' as const, revision: 1, calls: [read], results: [failed] }
    a.observeBatch(batch)
    b.restore(roundtrip(a))
    expect(b.checkpoint()).toEqual(a.checkpoint())
    expect(b.workflowReviewPrompt()).toBeTruthy()
    expect(b.recoveryPrompt()).toBeTruthy()
    expect(b.observeBatch(batch)).toEqual({ kind: 'duplicate' })
    expect(b.observeBatch({ ...batch, phase: 'settled', revision: 2 })).toMatchObject({
      kind: 'accepted', globalConsecutiveFailures: 32, observation: { evidence: [] },
    })
    expect(b.observe([read], [ok])).toBe(33)
    expect(b.observe([read], [{ ...ok, output: 'different' }])).toBe(0)
  })

  it('keeps version oscillation evidence without retaining change details', () => {
    const a = tracker(), b = tracker()
    const batch = { runId: 'private', batchId: 'a', decisionRoundId: 'a', phase: 'settled' as const, revision: 1,
      persistence: 'confirmed' as const, calls: [{ ...read, name: 'edit_file' }] }
    const result = (oldHash: string, newHash: string) => ({ ...ok, change: { oldHash, newHash } })
    a.observeBatch({ ...batch, results: [result('private-a', 'private-b')] })
    b.restore(roundtrip(a))
    expect(b.observeBatch({ ...batch, batchId: 'b', results: [result('private-b', 'private-a')] })).toMatchObject({
      observation: { evidence: [{ kind: 'regression' }] },
    })
  })

  it('rejects malformed or oversized data atomically, including snapshots from other guards', () => {
    const progress = tracker(), reads = new ReadonlyLoopGuard(), failures = new ConsecutiveFailureGuard()
    progress.observe([read], [ok]); reads.recordIteration([read], [ok]); failures.recordBatch([read], [failed])
    for (const guard of [progress, reads, failures]) {
      const valid = roundtrip(guard)
      const own = guard === progress ? 'observed' : guard === reads ? 'targets' : 'tools'
      const other = guard === reads ? failures : reads
      for (const bad of [null, undefined, [], other.checkpoint(), { ...valid, version: 2 }, { ...valid, path: 'private-path' },
        { ...valid, [own]: [['private-path', -1, false]] }, { ...valid, [own]: Array(1025).fill(valid[own][0]) }]) {
        expect(() => guard.restore(bad)).toThrow(TypeError)
        expect(guard.checkpoint()).toEqual(valid)
      }
    }
  })
})
