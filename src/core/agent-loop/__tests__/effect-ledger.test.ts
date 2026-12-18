import { describe, expect, it } from 'vitest'
import { hashFileContent } from '../../../shared/file-version.js'
import type { ToolCall, ToolResult } from '../../agent-context/types.js'
import { ExecutionGovernor, GOVERNANCE_MODES, type GovernanceMode } from '../execution-governor.js'
import { ToolProgressTracker, operationIdentity, interruptedEvidence } from '../tool-progress.js'

const before = hashFileContent('before')
const after = hashFileContent('after')
const file = (path: string) => ({ path: `${path}.txt`, expectedHash: before, data: 'after' })
const write = (path: string) => ({ id: 'w', name: 'write_file', args: file(path) })
const unknown: ToolResult = { success: false, status: 'failed', output: '', metadata: { unknownEffect: true } }
const read = (path: string, expectedHash: string): [ToolCall, ToolResult] => [
  { id: 'r', name: 'read_file', args: { path: `${path}.txt` } },
  { success: true, status: 'succeeded', output: after, metadata: { expectedHash } }
]
function setup(mode: GovernanceMode) {
  let governor = new ExecutionGovernor(mode)
  const tracker = new ToolProgressTracker(call => call.name === 'read_file' ? 'readonly' : 'serial')
  let round = 0
  const observe = (...pairs: [ToolCall, ToolResult][]) => {
    const id = String(++round)
    const result = tracker.observeBatch({ runId: 'r', decisionRoundId: id, batchId: id, revision: 0, phase: 'settled',
      persistence: 'confirmed', calls: pairs.map(([call], i) => ({ ...call, id: `${id}-${i}` })), results: pairs.map(([, result]) => result) })
    if (result.kind !== 'accepted') throw Error('unexpected duplicate')
    return governor.observe(result.observation)
  }
  return { get governor() { return governor }, observe, refusal: (call: ToolCall) => governor.admission(operationIdentity(call)),
    restore() { governor = ExecutionGovernor.restore(JSON.parse(JSON.stringify(governor.checkpoint()))) } }
}

function missing(path: string): [ToolCall, ToolResult] {
  return [read(path, before)[0], { success: false, status: 'failed', error: 'FILE_NOT_FOUND', output: '',
    metadata: { code: 'FILE_NOT_FOUND', requestedPath: `${path}.txt`, verifiedMissing: true } }]
}
const create = (path: string) => ({ ...write(path), args: { ...file(path), expectedHash: 'missing' } })
const remove = (path: string) => ({ id: 'd', name: 'delete_file', args: { path: `${path}.txt`, expectedHash: before } })

describe('missing file reconciliation', () => {
  it('preserves create and delete expectations across recovery and rejects unverified failures', () => {
    const h = setup('advisory')
    h.observe([create('a'), unknown], [remove('b'), unknown])
    h.restore()
    for (const path of ['a', 'b']) {
      const [call, result] = missing(path)
      h.observe([call, { ...result, metadata: undefined }], [call, { ...result, error: 'EACCES' }])
      expect(h.governor.unknownCount).toBe(2)
    }
    h.observe(missing('a'), missing('b'), read('b', before))
    expect(h.governor.unknownCount).toBe(1)
    expect(h.refusal(create('a'))).toBeUndefined()
    h.restore()
    h.observe(missing('b'))
    expect(h.governor.unknownCount).toBe(0)
    expect(h.refusal(remove('b'))).toContain('已核实')
  })

  it('reconciles a mixed interrupted batch without repeating verified creations', () => {
    const h = setup('enforce')
    const batch = { ...write('a'), args: { files: [create('a').args, create('b').args, file('c')] } }
    const record = h.governor.interruptedCheckpoint([interruptedEvidence(batch), interruptedEvidence(remove('d'))])
    h.governor.restoreInterrupted(JSON.parse(JSON.stringify(record)))
    h.observe(read('a', after), missing('b')); h.restore()
    expect(h.governor.unknownCount).toBe(2)
    expect(h.refusal(create('a'))).toContain('已核实')
    expect(h.refusal(create('b'))).toBeUndefined()
    h.observe(read('c', before), read('d', before)); h.restore()
    expect(h.governor.unknownCount).toBe(0)
    expect(h.refusal(batch)).toContain('已核实')
    expect(h.refusal(remove('d'))).toBeUndefined()
  })
})

describe.each(GOVERNANCE_MODES)('effect reconciliation (%s)', mode => {
  it('requires trustworthy later read of the same file, never repeats a verified target', () => {
    const { governor, observe, refusal } = setup(mode)
    observe([write('a'), unknown], read('a', after))
    observe(read('b', after), read('a', 'invalid'))
    expect(governor.unknownCount).toBe(1)
    expect(refusal(write('a'))).toBeTruthy()
    expect(refusal(write('b'))).toBeUndefined()
    expect(refusal(read('a', after)[0])).toBeUndefined()
    observe(read('a', hashFileContent('changed')), read('a', after))
    expect(governor.unknownCount).toBe(1)
    observe(read('a', after))
    expect(governor.unknownCount).toBe(0)
    expect(refusal(write('a'))).toContain('已核实')
  })
  it.each(['edit_file', 'write_file'])('requires a fresh version for replanning interrupted %s', name => {
    const h = setup(mode)
    const edit = (expectedHash: string, text: string) => ({ id: 'x', name, args: {
      path: 'a.txt', expectedHash, ...(name === 'edit_file' ? { edits: [{ oldText: 'old', newText: text }] } : { data: text })
    } })
    const old = edit(before, 'after')
    h.governor.restoreInterrupted(h.governor.interruptedCheckpoint([interruptedEvidence(old)]))
    h.restore()
    const changed = hashFileContent('changed')
    h.observe(read('a', changed))
    h.restore()
    expect(h.governor.unknownCount).toBe(0)
    expect(h.refusal(old)).toContain('本次未执行')
    expect(h.refusal(edit(before, 'new'))).toContain('尚未确认')
    expect(h.refusal(edit(changed, 'new'))).toBeUndefined()
    h.observe(read('a', before))
    expect(h.refusal(old)).toBeTruthy()
    expect(h.refusal(edit(changed, 'new'))).toBeTruthy()
    expect(h.refusal(edit(before, 'new'))).toBeUndefined()
  })
  it('allows a fresh request only after confirming the original version', () => {
    const { observe, refusal } = setup(mode)
    observe([write('a'), unknown])
    observe(read('a', before))
    expect(refusal(write('a'))).toBeUndefined()
  })
  it('allows only the remaining file, not a replay of the entire batch', () => {
    const { governor, observe, refusal } = setup(mode)
    const batch = { ...write('a'), args: { files: [file('a'), file('b')] } }
    observe([batch, unknown])
    expect(refusal(write('b'))).toBeTruthy()
    observe(read('a', after), read('b', before))
    expect(governor.unknownCount).toBe(0)
    expect(refusal(batch)).toBeTruthy()
    expect(refusal(write('b'))).toBeUndefined()
  })
  it('does not clear an external effect using file evidence', () => {
    const { observe, governor, refusal } = setup(mode)
    const external = { id: 'e', name: 'external_action', args: { path: 'a' } }
    observe([external, unknown])
    observe(read('a', after))
    expect(governor.unknownCount).toBe(1)
    expect(refusal(external)).toBeTruthy()
  })
  it('reserves capacity for verification and resumes risk admission after reconciliation', () => {
    const h = setup(mode)
    for (let i = 0; i < 64; i++) {
      const result = h.observe([write(String(i)), unknown])
      expect(result.action).toBe(i === 0 ? 'replan' : 'continue')
    }
    h.restore()
    expect(h.governor.unknownCount).toBe(64)
    expect(h.refusal(write('new'))).toContain('已满')
    expect(h.governor.admission({ operationKey: 'external' }, true)).toContain('已满')
    expect(h.refusal(read('0', after)[0])).toBeUndefined()
    expect(h.refusal(read('other', after)[0])).toBeUndefined()
    h.observe(read('0', after))
    h.restore()
    expect(h.governor.unknownCount).toBe(63)
    expect(h.refusal(write('0'))).toContain('已核实')
    expect(h.refusal(write('1'))).toContain('尚未确认')
    expect(h.refusal(write('new'))).toBeUndefined()
  })
  it('limits only repeated paths of a mixed batch in enforce mode', () => {
    const { observe, refusal } = setup(mode)
    for (let i = 0; i < 14; i++) {
      const changing = read('c', hashFileContent(String(i)))
      changing[1].output = String(i)
      const result = observe(read('a', after), read('b', before), changing)
      expect(result.action).not.toBe('finish')
    }
    for (const p of ['a', 'b']) expect(!!refusal(read(p, after)[0])).toBe(mode === 'enforce')
    expect(refusal(read('c', after)[0])).toBeUndefined()
  })
})
