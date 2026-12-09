import { describe, expect, it, vi } from 'vitest'
import type { ToolCall, ToolResult } from '../../agent-context/types.js'
import { MUTATION_REPETITION_PROMPT, ToolProgressTracker, toolFailureLimit, waitingOnActiveWork } from '../tool-progress.js'

const read: ToolCall = { id: 'read', name: 'read_file', args: { path: 'shared.ts' } }
const succeeded = (output: string): ToolResult => ({ success: true, status: 'succeeded', output })
const failed = (output = 'invalid arguments'): ToolResult => ({ success: false, status: 'failed', output })

describe('builtin command receipt evidence', () => {
  const call: ToolCall = { id: 'command', name: 'execute_cmd', args: { command: 'node', args: ['--version'] } }
  const receipt = (jobId: string, changes: Record<string, unknown> = {}) => ({
    type: 'command_result', version: 1, jobId, status: 'succeeded', exitCode: 0, signal: null,
    entries: [{ seq: 1, stream: 'stdout', text: 'v24.22.3\n' }],
    nextCursor: 1, nextOffset: 0, earliestCursor: 0, truncated: false, hasMore: false, ...changes,
  })
  const observe = (tracker: ToolProgressTracker, jobId: string, changes: Record<string, unknown> = {}) =>
    tracker.observe([call], [succeeded(JSON.stringify(receipt(jobId, changes)))])

  it('recognizes unchanged command evidence with distinct job IDs without rewriting receipts or stopping execution', () => {
    const tracker = new ToolProgressTracker(() => 'serial')
    const results = ['one', 'two', 'three'].map(id => Object.freeze(succeeded(JSON.stringify(receipt(id)))))
    expect(results.map(result => tracker.observe([call], [result]))).toEqual([0, 1, 2])
    expect(tracker.hasCompletedProgress()).toBe(false)
    expect(tracker.recoveryPrompt()).toContain(MUTATION_REPETITION_PROMPT)
    expect(results.map(result => JSON.parse(result.output).jobId)).toEqual(['one', 'two', 'three'])
    expect(toolFailureLimit('')).toBe(Infinity)
  })

  it('recognizes complete identical output despite pipe chunk boundaries without changing receipts', () => {
    const tracker = new ToolProgressTracker(() => 'serial')
    const chunks = [['v24.22.3\n'], ['v24.', '22.3\n'], ['v24', '.22.', '3\n']]
    const results = chunks.map((parts, index) => Object.freeze(succeeded(JSON.stringify(receipt(String(index), {
      entries: parts.map((text, offset) => ({ seq: offset + 1, stream: 'stdout', text })), nextCursor: parts.length,
    })))))
    expect(results.map(result => tracker.observe([call], [result]))).toEqual([0, 1, 2])
    expect(tracker.recoveryPrompt()).toContain(MUTATION_REPETITION_PROMPT)
    expect(results.map(result => JSON.parse(result.output).entries.length)).toEqual([1, 2, 3])
  })

  it.each([
    ['partial page', { hasMore: true }], ['truncated page', { truncated: true }],
    ['byte offset', { nextOffset: 1 }], ['missing prefix', { earliestCursor: 1 }],
    ['tail', { tail: true }],
  ])('preserves chunk and cursor evidence for a %s', (_name, changes) => {
    const tracker = new ToolProgressTracker(() => 'serial')
    expect(observe(tracker, 'one', changes)).toBe(0)
    expect(observe(tracker, 'two', { ...changes, nextCursor: 2,
      entries: [{ seq: 1, stream: 'stdout', text: 'v24.' }, { seq: 2, stream: 'stdout', text: '22.3\n' }],
    })).toBe(0)
  })

  it('retains stream order, unknown entry fields and invalid sequence changes', () => {
    for (const changed of [
      [{ seq: 1, stream: 'stderr', text: 'b' }, { seq: 2, stream: 'stdout', text: 'a' }],
      [{ seq: 1, stream: 'stdout', text: 'a', timing: 5 }, { seq: 2, stream: 'stderr', text: 'b' }],
      [{ seq: 0, stream: 'stdout', text: 'a' }, { seq: 2, stream: 'stderr', text: 'b' }],
    ]) {
      const tracker = new ToolProgressTracker(() => 'serial')
      expect(observe(tracker, 'one', { nextCursor: 2,
        entries: [{ seq: 1, stream: 'stdout', text: 'a' }, { seq: 2, stream: 'stderr', text: 'b' }] })).toBe(0)
      expect(observe(tracker, 'two', { nextCursor: 2, entries: changed })).toBe(0)
    }
  })

  it.each([
    ['stdout', { entries: [{ seq: 1, stream: 'stdout', text: 'v24.22.4\n' }] }],
    ['stderr', { entries: [{ seq: 1, stream: 'stderr', text: 'v24.22.3\n' }] }],
    ['exit code', { exitCode: 1 }], ['signal', { signal: 'SIGTERM' }], ['status', { status: 'failed' }],
    ['error', { error: { code: 'PROGRAM_ERROR', message: 'real error' } }],
    ['pagination', { nextOffset: 1 }], ['truncation', { truncated: true }], ['remaining output', { hasMore: true }],
    ['unknown data', { createdAt: 2, business: { jobId: 'real business identity' } }],
  ])('retains changed %s as new evidence and clears the advisory', (_name, changes) => {
    const tracker = new ToolProgressTracker(() => 'serial')
    for (const id of ['one', 'two', 'three']) observe(tracker, id)
    expect(tracker.recoveryPrompt()).toBeDefined()
    expect(observe(tracker, 'four', changes)).toBe(0)
    expect(tracker.hasCompletedProgress()).toBe(true)
    expect(tracker.recoveryPrompt()).toBeUndefined()
  })

  it('ignores only compact change receipt IDs while retaining file paths, hashes and coverage', () => {
    const tracker = new ToolProgressTracker(() => 'serial')
    const fileChanges = (id: string, newHash = 'sha256:' + 'b'.repeat(64), path = 'output.txt', recordedCount = 1) => ({
      count: 1, omittedCount: 0, changes: [{ id, path, kind: 'edit', oldHash: 'sha256:' + 'a'.repeat(64), newHash, status: 'applied' }],
      coverage: { status: 'complete', recordedCount }, details: 'Review changes before rollback',
    })
    expect(observe(tracker, 'one', { fileChanges: fileChanges('change-one') })).toBe(0)
    expect(observe(tracker, 'two', { fileChanges: fileChanges('change-two') })).toBe(1)
    expect(observe(tracker, 'three', { fileChanges: fileChanges('change-three') })).toBe(2)
    expect(tracker.recoveryPrompt()).toBeDefined()
    expect(observe(tracker, 'four', { fileChanges: fileChanges('change-four', 'sha256:' + 'c'.repeat(64)) })).toBe(0)
    expect(observe(tracker, 'five', { fileChanges: fileChanges('change-five', 'sha256:' + 'c'.repeat(64), 'other.txt') })).toBe(0)
    expect(observe(tracker, 'six', { fileChanges: fileChanges('change-six', 'sha256:' + 'c'.repeat(64), 'other.txt', 2) })).toBe(0)
    expect(tracker.recoveryPrompt()).toBeUndefined()
  })

  it('retains jobId-looking business output and unknown nested fields', () => {
    const tracker = new ToolProgressTracker(() => 'serial')
    for (const id of ['one', 'two']) {
      expect(observe(tracker, id, { entries: [{ seq: 1, stream: 'stdout', text: JSON.stringify({ jobId: id, elapsedMs: 1 }) }] })).toBe(0)
      expect(observe(tracker, id, { business: { jobId: id } })).toBe(0)
    }
    expect(tracker.recoveryPrompt()).toBeUndefined()
  })

  it.each([
    ['future version', { version: 2 }], ['malformed entries', { entries: 'v24.22.3' }],
    ['missing exit state', { exitCode: undefined }], ['active command', { status: 'running', exitCode: null }],
  ])('keeps the exact output of a %s instead of normalizing unknown or unfinished receipts', (_name, changes) => {
    const tracker = new ToolProgressTracker(() => 'serial')
    for (const id of ['one', 'two', 'three']) expect(observe(tracker, id, changes)).toBe(0)
    expect(tracker.recoveryPrompt()).toBeUndefined()
  })

  it('does not normalize another tool merely because it returns command-shaped JSON', () => {
    const tracker = new ToolProgressTracker(() => 'serial')
    for (const id of ['one', 'two', 'three']) {
      expect(tracker.observe([{ ...call, name: 'write_file' }], [succeeded(JSON.stringify(receipt(id)))])).toBe(0)
    }
    expect(tracker.recoveryPrompt()).toBeUndefined()
  })
})

describe('output-aware progress for long-running tools', () => {
  it('does not count user steering interruptions as failures, completed work or repeated reads', () => {
    const tracker = new ToolProgressTracker(() => 'readonly')
    expect(tracker.observe([read], [failed()])).toBe(1)
    const deferred: ToolResult = { success: false, status: 'interrupted', output: 'Handle the latest user input first', error: 'USER_INPUT_PENDING' }
    for (let index = 0; index < 40; index++) {
      expect(tracker.observe([read], [deferred])).toBe(1)
      expect(tracker.hasCompletedProgress()).toBe(false)
      expect(tracker.recoveryPrompt()).toBeUndefined()
      expect(tracker.workflowReviewPrompt()).toBeUndefined()
    }
  })

  it('treats genuine pending batch waits as active work without accepting failed, completed or zero-timeout busy-poll waits', () => {
    const call = { ...read, name: 'subagent_wait', args: { runIds: ['one', 'two'] } }
    const pending = { ...succeeded('pending'), metadata: { subagentObservation: { state: 'pending', runs: [
      { state: 'completed', runId: 'one' }, { state: 'pending', runId: 'two' },
    ] } } }
    const tracker = new ToolProgressTracker(() => 'readonly')
    for (let i = 0; i < 4; i++) expect(tracker.observe([call], [pending])).toBe(0)
    expect(tracker.recoveryPrompt()).toBeUndefined()
    expect(waitingOnActiveWork(call, { ...pending, success: false, status: 'failed' })).toBe(false)
    expect(waitingOnActiveWork(call, { ...succeeded('done'), metadata: { subagentObservation: { state: 'completed' } } })).toBe(false)
    expect(waitingOnActiveWork(read, pending)).toBe(false)

    const zeroPoll = { ...read, name: 'subagent_wait', args: { runId: 'one', timeoutMs: 0 } }
    const singlePending = { ...succeeded('{"state":"pending","runId":"one"}'), metadata: { subagentObservation: { state: 'pending', runId: 'one' } } }
    expect(waitingOnActiveWork(zeroPoll, singlePending)).toBe(false)
    const pollTracker = new ToolProgressTracker(() => 'readonly')
    expect(pollTracker.observe([zeroPoll], [singlePending])).toBe(0)
    expect(pollTracker.observe([zeroPoll], [singlePending])).toBe(1)
    expect(pollTracker.observe([zeroPoll], [singlePending])).toBe(2)
    expect(pollTracker.recoveryPrompt()).toBeDefined()
  })
  it('keeps changed reads progressing across hundreds of identical calls', () => {
    const tracker = new ToolProgressTracker()
    for (let index = 0; index < 500; index++) expect(tracker.observe([read], [succeeded(`shared version ${index}`)])).toBe(0)
  })

  it('recognizes complete argument changes beyond the former 200-character prefix', () => {
    const tracker = new ToolProgressTracker()
    const call = (suffix: string): ToolCall => ({ id: suffix, name: 'write_file', args: { path: 'file.ts', content: 'same prefix '.repeat(100) + suffix } })
    expect(tracker.observe([call('one')], [succeeded('written')])).toBe(0)
    expect(tracker.observe([call('two')], [succeeded('written')])).toBe(0)
    expect(tracker.observe([call('two')], [succeeded('written')])).toBe(1)
  })

  it('counts unchanged successful observations and permanent failures once per batch', () => {
    const tracker = new ToolProgressTracker()
    expect(tracker.observe([read], [succeeded('same')])).toBe(0)
    expect(tracker.observe([read], [succeeded('same')])).toBe(1)
    expect(tracker.observe([read, read], [failed(), failed()])).toBe(2)
    expect(tracker.observe([read], [succeeded('new evidence')])).toBe(0)
  })

  it('ignores argument key order while retaining full output identity', () => {
    const tracker = new ToolProgressTracker()
    const first = { ...read, args: { path: 'a', options: { start: 1, end: 2 } } }
    const reordered = { ...read, args: { options: { end: 2, start: 1 }, path: 'a' } }
    expect(tracker.observe([first], [succeeded('same')])).toBe(0)
    expect(tracker.observe([reordered], [succeeded('same')])).toBe(1)
  })

  it('allows repeated empty polls while a command or queued task is actually active', () => {
    const tracker = new ToolProgressTracker()
    const command = { ...read, name: 'command_output' }
    const result = { ...succeeded('no new output'), metadata: { commandJob: { status: 'running', jobId: 'build' } } }
    for (let index = 0; index < 500; index++) expect(tracker.observe([command], [result])).toBe(0)
    const task = { ...read, name: 'task_status' }
    for (let index = 0; index < 500; index++) expect(tracker.observe([task], [succeeded('{"status":"pending"}')])).toBe(0)
    expect(tracker.observe([command], [{ ...result, metadata: { commandJob: { status: 'succeeded' } } }])).toBe(0)
    expect(tracker.observe([command], [{ ...result, metadata: { commandJob: { status: 'succeeded' } } }])).toBe(1)
  })

  it.each(['wait_command', 'wait_commands'])('treats %s as active observation only while a command is running or cancelling', name => {
    const tracker = new ToolProgressTracker(() => 'readonly')
    const call = { ...read, name }
    const metadata = (status: string) => name === 'wait_command' ? { commandJob: { status } }
      : { commandJobs: [{ status: 'succeeded' }, { status }] }
    for (const status of ['running', 'cancelling']) {
      const result = { ...succeeded('no new output'), metadata: metadata(status) }
      for (let index = 0; index < 4; index++) expect(tracker.observe([call], [result])).toBe(0)
      expect(tracker.recoveryPrompt()).toBeUndefined()
    }
    const completed = { ...succeeded('complete'), metadata: metadata('succeeded') }
    expect(waitingOnActiveWork(call, completed)).toBe(false)
    expect(tracker.observe([call], [completed])).toBe(0)
    expect(tracker.observe([call], [completed])).toBe(1)
    expect(waitingOnActiveWork(call, succeeded('no metadata'))).toBe(false)
  })

  it('does not count temporary network failures even beside an unchanged successful read', () => {
    const tracker = new ToolProgressTracker()
    tracker.observe([read], [succeeded('same')])
    const transient = { ...failed('temporary network timeout'), metadata: { retryable: true } }
    for (let index = 0; index < 500; index++) expect(tracker.observe([read, read], [succeeded('same'), transient])).toBe(0)
  })

  it('defaults to unlimited no-progress accounting and does not manufacture a stop from invalid legacy values', () => {
    vi.stubEnv('MAX_CONSECUTIVE_FAILURES', undefined)
    try {
      expect(toolFailureLimit(undefined)).toBe(Infinity)
      for (const value of ['', 'invalid', '0', '-8', 'Infinity', 'NaN']) expect(toolFailureLimit(value)).toBe(Infinity)
    } finally { vi.unstubAllEnvs() }
  })

  it('retains explicit positive limits for internal probes and focused tests', () => {
    expect(toolFailureLimit('12')).toBe(12)
    expect(toolFailureLimit('2.9')).toBe(2)
    vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '5')
    try { expect(toolFailureLimit()).toBe(5) } finally { vi.unstubAllEnvs() }
  })
})

describe('non-terminating read-only cycle recovery', () => {
  const readonlyTracker = () => new ToolProgressTracker(call =>
    ['read_file', 'grep', 'command_output', 'task_status'].includes(call.name) ? 'readonly' : 'serial')
  const query = (pattern: string): ToolCall => ({ id: pattern, name: 'grep', args: { pattern, path: 'src' } })

  it('recognizes alternating exhausted queries only after two repeated batches', () => {
    const tracker = readonlyTracker()
    const counts = ['A', 'B', 'A', 'B'].map(pattern => {
      const count = tracker.observe([query(pattern)], [succeeded('matches ' + pattern)])
      if (pattern === 'A' || count < 2) expect(tracker.recoveryPrompt()).toBeUndefined()
      return count
    })
    expect(counts).toEqual([0, 0, 1, 2])
    expect(tracker.recoveryPrompt()).toContain('continuing the original task')
    for (let index = 0; index < 500; index++) tracker.observe([query(index % 2 ? 'B' : 'A')], [succeeded('matches ' + (index % 2 ? 'B' : 'A'))])
    expect(tracker.recoveryPrompt()).toBeDefined()
    expect(toolFailureLimit('0')).toBe(Infinity)
  })

  it('keeps changed query arguments progressing even when they return identical output', () => {
    const tracker = readonlyTracker()
    for (let index = 0; index < 500; index++) {
      const call = query('same prefix '.repeat(100) + index)
      expect(tracker.observe([call], [succeeded('no matches')])).toBe(0)
      expect(tracker.recoveryPrompt()).toBeUndefined()
    }
  })

  it('treats changing contents, including a return to an older version, as progress', () => {
    const tracker = readonlyTracker()
    for (let index = 0; index < 500; index++) {
      expect(tracker.observe([read], [succeeded('same prefix '.repeat(100) + (index % 2))])).toBe(0)
      expect(tracker.recoveryPrompt()).toBeUndefined()
    }
  })

  it('uses canonical nested arguments and clears its guidance when a new result arrives', () => {
    const tracker = readonlyTracker()
    const first = { ...read, args: { path: 'shared.ts', options: { start: 1, end: 2 } } }
    const reordered = { ...read, args: { options: { end: 2, start: 1 }, path: 'shared.ts' } }
    expect(tracker.observe([first], [succeeded('same')])).toBe(0)
    expect(tracker.observe([reordered], [succeeded('same')])).toBe(1)
    expect(tracker.observe([first], [succeeded('same')])).toBe(2)
    expect(tracker.recoveryPrompt()).toBeDefined()
    expect(tracker.observe([first], [succeeded('changed')])).toBe(0)
    expect(tracker.recoveryPrompt()).toBeUndefined()
  })

  it('bounds retained query hashes at 64 and evicts the least recently observed query', () => {
    const tracker = readonlyTracker()
    for (let index = 0; index < 64; index++) tracker.observe([query(String(index))], [succeeded('same')])
    expect(tracker.observe([query('0')], [succeeded('same')])).toBe(1)
    expect(tracker.observe([query('64')], [succeeded('same')])).toBe(0)
    expect(tracker.observe([query('0')], [succeeded('same')])).toBe(1)
    expect(tracker.observe([query('1')], [succeeded('same')])).toBe(0)
    expect(tracker.recoveryPrompt()).toBeUndefined()
    // The bounded storage holds only hashes, never the raw query or output.
    const retained = Reflect.get(tracker, 'readonlyRecent') as Map<string, string>
    expect(retained.size).toBe(64)
    expect([...retained].every(([key, value]) => /^[a-f0-9]{64}$/.test(key) && /^[a-f0-9]{64}$/.test(value))).toBe(true)
  })

  it.each(['write_file', 'execute_cmd', 'subagent'])('starts a new read epoch after a successful %s even with unchanged results', name => {
    const tracker = readonlyTracker()
    for (let index = 0; index < 3; index++) tracker.observe([read], [succeeded('same')])
    expect(tracker.recoveryPrompt()).toBeDefined()
    tracker.observe([{ ...read, name }], [succeeded('done')])
    expect(tracker.recoveryPrompt()).toBeUndefined()
    expect(tracker.observe([read], [succeeded('same')])).toBe(0)
    expect(tracker.observe([read], [succeeded('same')])).toBe(1)
  })

  it('resets before comparing reads in a mixed mutation batch', () => {
    const tracker = readonlyTracker()
    for (let index = 0; index < 3; index++) tracker.observe([read], [succeeded('same')])
    expect(tracker.observe([read, { ...read, name: 'write_file' }], [succeeded('same'), succeeded('done')])).toBe(0)
    expect(tracker.recoveryPrompt()).toBeUndefined()
  })

  it('does not classify tool names or untrusted execution modes as read-only', () => {
    const tracker = new ToolProgressTracker(() => 'serial')
    for (let index = 0; index < 500; index++) tracker.observe([query('A')], [succeeded('same')])
    expect(tracker.recoveryPrompt()).toBeUndefined()
  })

  it('excludes active polls and counts the first finished observation as new evidence', () => {
    const tracker = readonlyTracker()
    const command = { ...read, name: 'command_output' }
    const active = { ...succeeded('no new output'), metadata: { commandJob: { status: 'running' } } }
    for (let index = 0; index < 500; index++) {
      expect(tracker.observe([command], [active])).toBe(0)
      expect(tracker.recoveryPrompt()).toBeUndefined()
    }
    const done = { ...active, metadata: { commandJob: { status: 'succeeded' } } }
    expect(tracker.observe([command], [done])).toBe(0)
    expect(tracker.observe([command], [done])).toBe(1)
    expect(tracker.observe([command], [done])).toBe(2)
    expect(tracker.recoveryPrompt()).toBeDefined()
    const task = { ...read, name: 'task_status' }
    expect(tracker.observe([task], [succeeded('{"status":"queued"}')])).toBe(0)
    expect(tracker.recoveryPrompt()).toBeUndefined()
  })

  it('does not promote failed, cancelled, waiting or interrupted reads into cycle advice', () => {
    for (const status of ['failed', 'cancelled', 'waiting', 'interrupted'] as const) {
      const tracker = readonlyTracker()
      for (let index = 0; index < 4; index++) tracker.observe([read], [{ success: false, status, output: 'same' }])
      expect(tracker.recoveryPrompt()).toBeUndefined()
    }
  })

  it('respects transient infrastructure failures beside an unchanged successful read', () => {
    const tracker = readonlyTracker()
    tracker.observe([read], [succeeded('same')])
    const transient = { ...failed('temporary network timeout'), metadata: { retryable: true } }
    for (let index = 0; index < 500; index++) {
      expect(tracker.observe([read, read], [succeeded('same'), transient])).toBe(0)
      expect(tracker.recoveryPrompt()).toBeUndefined()
    }
  })
})
