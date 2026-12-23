import { describe, expect, it } from 'vitest'
import { hashFileContent } from '../../../shared/file-version.js'
import type { ToolCall, ToolResult } from '../../agent-context/types.js'
import { ToolProgressTracker, operationIdentity, interruptedEvidence } from '../tool-progress.js'

const read: ToolCall = { id: 'r', name: 'read_file', args: { path: 'private-path' } }
const write: ToolCall = { id: 'w', name: 'write_file', args: { path: 'private-path', data: 'private-data' } }
const success: ToolResult = { success: true, status: 'succeeded', output: 'private-output' }
const failure: ToolResult = { success: false, status: 'failed', output: 'private-error' }
const batch = { runId: 'run', decisionRoundId: 'round', batchId: 'b', revision: 1, phase: 'settled' as const,
  persistence: 'confirmed' as const, calls: [read], results: [success] }

function observe(tracker: ToolProgressTracker, overrides: Partial<Parameters<ToolProgressTracker['observeBatch']>[0]> = {}) {
  const result = tracker.observeBatch({ ...batch, ...overrides })
  if (result.kind === 'duplicate') throw new Error('unexpected duplicate')
  return result
}

describe('revisioned progress observations', () => {
  it('emits completed siblings once across snapshots and counts failures only at settlement', () => {
    const tracker = new ToolProgressTracker(() => 'readonly')
    const calls = [read, { ...read, id: 'second' }]
    const partial = { ...batch, phase: 'partial' as const, calls, results: [failure,
      { ...failure, status: 'waiting' as const, metadata: { deferred: true } }] }
    const first = observe(tracker, partial)
    expect(first.globalConsecutiveFailures).toBe(0)
    expect(first.observation.evidence.map(e => e.toolCallId)).toEqual(['r'])
    expect(tracker.observeBatch(partial)).toEqual({ kind: 'duplicate' })
    expect(tracker.observeBatch({ ...partial, revision: 0 })).toEqual({ kind: 'duplicate' })
    const settled = observe(tracker, { calls, revision: 2, results: [failure, failure] })
    expect(settled.globalConsecutiveFailures).toBe(1)
    expect(settled.observation.evidence.map(e => e.toolCallId)).toEqual(['second'])
    expect(tracker.observeBatch({ ...batch, revision: 3 })).toEqual({ kind: 'duplicate' })
    expect(tracker.observe([read], [failure])).toBe(2)
  })

  it('retains hashed identities, shares file scope, and recognizes the latest outcome only', () => {
    const tracker = new ToolProgressTracker(() => 'readonly')
    expect(operationIdentity(write).scopeKey).toBe(operationIdentity(read).scopeKey)
    expect(operationIdentity(write).operationKey).not.toBe(operationIdentity(read).operationKey)
    const receipts = [success, success, { ...success, output: 'new' }, success, failure].map((result, i) =>
      observe(tracker, { batchId: String(i), results: [result] }).observation.evidence[0])
    expect(receipts.map(e => e.kind)).toEqual(['evidence', 'no_progress', 'evidence', 'evidence', 'no_progress'])
    expect(receipts[4].errorFingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify(receipts)).not.toContain('private-')
  })

  it('does not count a governance denial as a failure or reset prior failures', () => {
    const tracker = new ToolProgressTracker(() => 'readonly')
    expect(tracker.observe([read], [failure])).toBe(1)
    const blocked = observe(tracker, { results: [{ ...failure, metadata: { governanceBlocked: true } }] })
    expect(blocked.globalConsecutiveFailures).toBe(1)
    expect(blocked.observation.evidence[0]).toMatchObject({ blocked: true, kind: 'unknown' })
    expect(blocked.observation.evidence[0].errorFingerprint).toBeUndefined()
  })

  it.each(['wait_command', 'wait_commands', 'subagent_wait'])('distinguishes %s from zero-duration polling', name => {
    const tracker = new ToolProgressTracker(() => 'readonly')
    const results = [{ ...success, metadata: { commandJob: { status: 'running' }, commandJobs: [{ status: 'running' }],
      subagentObservation: { state: 'pending' } } }]
    const sample = (batchId: string, ms: number) => observe(tracker, { batchId, results, calls: [{ ...read, name,
      args: { [name === 'subagent_wait' ? 'timeoutMs' : 'waitMs']: ms } }] }).observation.evidence[0]
    expect(sample('a', 500).kind).toBe('verified_wait')
    expect(sample('b', 0).kind).not.toBe('verified_wait')
    expect(sample('c', 0)).toMatchObject({ kind: 'no_progress', idlePoll: true })
  })

  it('detects version reversals, verified no-ops, unconfirmed writes and opaque side effects', () => {
    const tracker = new ToolProgressTracker(() => 'serial')
    const transition = (batchId: string, oldHash: string, newHash: string, persistence: 'confirmed' | 'failed' | 'unknown' = 'confirmed') =>
      observe(tracker, { batchId, persistence, calls: [write], results: [{ ...success, change: { oldHash, newHash } }] }).observation.evidence[0]
    expect(transition('a', 'A', 'B')).toMatchObject({ kind: 'progress', beforeVersion: 'A', afterVersion: 'B' })
    expect(transition('b', 'B', 'A').kind).toBe('regression')
    expect(transition('c', 'A', 'A').kind).toBe('no_progress')
    expect(transition('d', 'A', 'B', 'unknown')).toMatchObject({ kind: 'unknown', unknownEffect: true })
    expect(transition('e', 'A', 'B', 'failed')).toMatchObject({ kind: 'unknown', unknownEffect: true })
    expect(transition('f', 'B', 'A').kind).toBe('no_progress')
    for (const name of ['plugin', 'execute_cmd', 'write_file']) {
      for (const result of [success, failure]) {
        const item = observe(tracker, { batchId: name + result.status, calls: [{ ...write, name }], results: [result] }).observation.evidence[0]
        expect(item.unknownEffect).toBeUndefined()
        expect(item.kind).toBe(result.success ? 'unknown' : 'no_progress')
      }
    }
    const results = [{ ...success, metadata: { fileMutationApplied: true } }]
    expect(observe(tracker, { batchId: 'g', calls: [write], results }).observation.evidence[0].kind).toBe('progress')
    expect(observe(tracker, { batchId: 'h', calls: [write], results }).observation.evidence[0].kind).toBe('no_progress')
  })

  it('uses only a successful single read receipt to expose the whole file version, even for repeated reads', () => {
    const tracker = new ToolProgressTracker(() => 'readonly')
    const expectedHash = hashFileContent('real')
    const receipt = { ...success, output: JSON.stringify({ expectedHash: hashFileContent('fake') }), metadata: { expectedHash } }
    for (const batchId of ['1', '2']) {
      const item = observe(tracker, { batchId, results: [receipt] }).observation.evidence[0]
      expect(item.afterVersion).toBe(expectedHash)
      expect(item.mutationScopes).toBeUndefined()
    }
    const invalid = [{ ...receipt, metadata: undefined }, { ...receipt, metadata: { expectedHash: 'missing' } },
      { ...receipt, metadata: { expectedHash: 'sha256:short' } }, { ...failure, metadata: receipt.metadata },
      { ...receipt, metadata: { ...receipt.metadata, batch: true } }]
    for (const [i, result] of invalid.entries()) {
      expect(observe(tracker, { batchId: `bad-${i}`, results: [result] }).observation.evidence[0].afterVersion).toBeUndefined()
    }
  })

  it.each([['LF', '\n'], ['CRLF', '\r\n'], ['none', ''], ['preserve', '\n\r\n']])(
    'derives only the intended UTF-8 target when a %s text write has no receipt', (trailingNewline, tail) => {
      const text = '\uFEFF字😀\r\n \t'
      const args = { path: 'x.md', content: text + '\n\r\n', createOnly: true, trailingNewline }
      const item = observe(new ToolProgressTracker(), { calls: [{ ...write, args }], persistence: 'unknown' }).observation.evidence[0]
      expect(item).toMatchObject({ unknownEffect: true, beforeVersion: 'missing', afterVersion: hashFileContent(text + tail),
        mutationScopes: [operationIdentity({ ...read, args: { path: args.path } }).scopeKey] })
    })

  it('prefers actual bytes after a failed partial publication, never assumes structured or invalid data was serialized as text', () => {
    const tracker = new ToolProgressTracker()
    const oldHash = hashFileContent('old'), newHash = hashFileContent('partial')
    const calls = [{ ...write, args: { path: 'a.txt', data: 'complete' } }]
    const item = observe(tracker, { calls, results: [{ ...failure, change: { oldHash, newHash } }] }).observation.evidence[0]
    expect(item).toMatchObject({ kind: 'unknown', unknownEffect: true, beforeVersion: oldHash, afterVersion: newHash })
    const invalid = [{ path: 'a.json', data: '{}' }, { path: 'x.docx', data: 'x' }, { path: 'a.txt', data: 'x\0' },
      { path: 'a.txt', data: ['x'] }, { path: 'a.txt', copyFrom: { path: 'b.txt', expectedHash: newHash } }]
    for (const [i, args] of invalid.entries()) {
      const entry = observe(tracker, { batchId: String(i), calls: [{ ...write, args }], persistence: 'failed' }).observation.evidence[0]
      expect(entry.afterVersion).toBeUndefined()
    }
  })

  it('keeps submitted write scopes aligned despite sorted batch identity and sparse change receipts', () => {
    const files = [{ path: 'z.txt', data: 'z', expectedHash: 'missing' }, { path: 'a.json', data: {} }, { path: 'b.docx', data: {} }]
    const call = { ...write, args: { files } }
    const scopes = files.map(({ path }) => operationIdentity({ ...read, args: { path } }).scopeKey)
    expect(operationIdentity(call).mutationScopes).toEqual(scopes)
    expect(operationIdentity({ ...call, name: 'read_file' }).mutationScopes).toBeUndefined()
    expect(operationIdentity({ ...call, name: 'office_document', args: { path: 'x', operation: 'inspect' } }).mutationScopes).toBeUndefined()
    const oldHash = hashFileContent('old'), newHash = hashFileContent('{}')
    const results = [{ ...failure, metadata: { batch: true, files: [{ path: 'z.txt', success: true },
      { path: '/root/a.json', success: true, expectedHash: newHash }, { path: 'b.docx', success: false }] },
      changes: [{ path: '/root/a.json', oldHash, newHash }] }]
    const item = observe(new ToolProgressTracker(), { calls: [call], results }).observation.evidence[0]
    expect(item.afterVersion).toBeUndefined()
    expect(item).toMatchObject({ unknownEffect: true, mutationScopes: scopes })
    expect(item.reconciliation).toEqual([{ scopeKey: scopes[0], beforeVersion: 'missing', afterVersion: hashFileContent('z') },
      { scopeKey: scopes[1], beforeVersion: oldHash, afterVersion: newHash }, { scopeKey: scopes[2] }])
  })

  it('does not mistake a rejected batch edit conflict hash for applied bytes', () => {
    const expectedHash = hashFileContent('old'), after = hashFileContent('new')
    const files = ['a', 'b'].map(path => ({ path, expectedHash, edits: [{ oldText: 'old', newText: 'new' }] }))
    const calls = [{ ...write, name: 'edit_file', args: { files } }]
    const results = [{ ...failure, metadata: { batch: true, fileMutationApplied: true, files: files.map(({ path }, i) =>
      ({ path, success: i === 0, output: { fileMutationApplied: i === 0, expectedHash: after } })) } }]
    const item = observe(new ToolProgressTracker(), { calls, results }).observation.evidence[0]
    expect(item.reconciliation).toEqual([{ scopeKey: item.mutationScopes![0], beforeVersion: expectedHash, afterVersion: after },
      { scopeKey: item.mutationScopes![1], beforeVersion: expectedHash }])
  })

  it('rejects text-only missing claims, old not-found errors and mismatched or batch receipts', () => {
    const metadata = { requestedPath: read.args.path, code: 'FILE_NOT_FOUND', verifiedMissing: true }
    for (const details of [undefined, { ...metadata, verifiedMissing: undefined }, { ...metadata, batch: true },
      { ...metadata, requestedPath: 'other' }, { ...metadata, expectedHash: hashFileContent('exists') }]) {
      const result = { ...failure, error: 'FILE_NOT_FOUND', output: JSON.stringify(metadata), metadata: details }
      const item = observe(new ToolProgressTracker(), { results: [result] }).observation.evidence[0]
      expect(item.verifiedMissing).toBeUndefined()
      expect(item.afterVersion).toBeUndefined()
    }
  })

  it('distinguishes deletion intent from verified absence and preserves its target on interruption', () => {
    const call = { ...write, name: 'delete_file', args: { path: 'private-path' } }
    const pending = interruptedEvidence(call)
    const uncertain = observe(new ToolProgressTracker(), { calls: [call], persistence: 'unknown' }).observation.evidence[0]
    for (const item of [pending, uncertain]) {
      expect(item).toMatchObject({ ...operationIdentity(call), toolCallId: 'w', effect: 'mutation', kind: 'unknown',
        unknownEffect: true, afterVersion: 'missing' })
      expect(item.verifiedMissing).toBeUndefined()
    }
    expect(pending.outcomeHash).toBeUndefined()
  })

  it('recovers only hashed comparison targets for unfinished writes and external actions', () => {
    const files = [{ path: 'private-a.txt', data: 'private-data', createOnly: true, trailingNewline: 'LF' },
      { path: 'private-b.json', data: { key: 'private-value' } }]
    const call = { ...write, args: { files } }
    const interrupted = interruptedEvidence(call)
    expect(interrupted).toMatchObject({ ...operationIdentity(call), unknownEffect: true, reconciliation: [
      { beforeVersion: 'missing', afterVersion: hashFileContent('private-data\n') }, { scopeKey: interrupted.mutationScopes![1] },
    ] })
    expect(interrupted.reconciliation![1].afterVersion).toBeUndefined()
    expect(JSON.stringify(interrupted)).not.toContain('private-')
    expect(interruptedEvidence({ ...write, name: 'execute_cmd' })).toMatchObject({ effect: 'external', unknownEffect: true })
  })

  it('does not lock files in EffectLedger when a confirmed batch partial_success has deterministic per-file outcomes', () => {
    const expectedHash = hashFileContent('old'), after = hashFileContent('new')
    const files = ['good-1.txt', 'bad-nomatch.txt', 'good-2.txt'].map(path => ({
      path, expectedHash, edits: [{ oldText: 'old', newText: 'new' }],
    }))
    const editCall = { ...write, name: 'edit_file', args: { files } }
    const editResult: ToolResult = {
      ...failure,
      metadata: {
        batch: true,
        batchStatus: 'partial_success',
        succeededCount: 2,
        failedCount: 1,
        fileMutationApplied: true,
        files: [
          { path: 'good-1.txt', success: true, output: { expectedHash: after, fileMutationApplied: true } },
          { path: 'bad-nomatch.txt', success: false, error: 'EDIT_NO_MATCH', output: { expectedHash: null, fileMutationApplied: false } },
          { path: 'good-2.txt', success: true, output: { expectedHash: after, fileMutationApplied: true } },
        ],
      },
    }
    const editEvidence = observe(new ToolProgressTracker(), { calls: [editCall], results: [editResult] }).observation.evidence[0]
    expect(editEvidence.unknownEffect).toBeUndefined()
    expect(editEvidence.kind).toBe('progress')

    const deleteCall = { ...write, name: 'delete_file', args: { paths: ['d1.txt', 'missing.txt', 'd2.txt'] } }
    const confirmedDelete: ToolResult = {
      ...failure,
      changes: [
        { id: 'c1', path: 'd1.txt', oldHash: expectedHash, newHash: 'missing' } as never,
        { id: 'c2', path: 'd2.txt', oldHash: expectedHash, newHash: 'missing' } as never,
      ],
      metadata: {
        batch: true,
        batchStatus: 'partial_success',
        succeededCount: 2,
        failedCount: 1,
        files: [
          { path: 'd1.txt', success: true, fileMutationApplied: true },
          { path: 'missing.txt', success: false, error: 'ENOENT', fileMutationApplied: false },
          { path: 'd2.txt', success: true, fileMutationApplied: true },
        ],
      },
    }
    const deleteEvidence = observe(new ToolProgressTracker(), { batchId: 'del-ok', calls: [deleteCall], results: [confirmedDelete] }).observation.evidence[0]
    expect(deleteEvidence.unknownEffect).toBeUndefined()
    expect(deleteEvidence.kind).toBe('progress')

    // A failed row that actually mutated disk (e.g. ChangeRecordingError) MUST still be marked unknownEffect.
    const unrecordedDelete: ToolResult = {
      ...confirmedDelete,
      metadata: {
        ...confirmedDelete.metadata,
        files: [
          { path: 'd1.txt', success: true, fileMutationApplied: true },
          { path: 'missing.txt', success: false, error: 'ChangeRecordingError', fileMutationApplied: true },
          { path: 'd2.txt', success: true, fileMutationApplied: true },
        ],
      },
    }
    const uncertainEvidence = observe(new ToolProgressTracker(), { batchId: 'del-uncertain', calls: [deleteCall], results: [unrecordedDelete] }).observation.evidence[0]
    expect(uncertainEvidence.unknownEffect).toBe(true)
    expect(uncertainEvidence.reconciliation).toHaveLength(3)
  })

  it('reconciles every path when a batch delete_file(paths) call is interrupted', () => {
    const paths = ['p1.txt', 'p2.txt', 'p3.txt']
    const call = { ...write, name: 'delete_file', args: { paths } }
    const interrupted = interruptedEvidence(call)
    const expectedScopes = paths.map(p => operationIdentity({ ...read, args: { path: p } }).scopeKey)
    expect(interrupted.unknownEffect).toBe(true)
    expect(interrupted.mutationScopes).toEqual(expectedScopes)
    expect(interrupted.reconciliation).toEqual(expectedScopes.map(scopeKey => ({ scopeKey, afterVersion: 'missing' })))
  })

  it('bounds revision and outcome retention', () => {
    const tracker = new ToolProgressTracker(() => 'readonly')
    for (let i = 0; i < 320; i++) observe(tracker, { batchId: String(i), calls: [{ ...read, args: { path: `private-${i}` } }] })
    expect(Reflect.get(tracker, 'batches').size).toBeLessThanOrEqual(256)
    expect(Reflect.get(tracker, 'observed').size).toBeLessThanOrEqual(64)
  })
})
