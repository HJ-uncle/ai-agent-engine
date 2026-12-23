import { describe, expect, it } from 'vitest'
import { compactReadFileOutputForModel, createTurnCodexGuards } from '../codex-guards.js'

describe('codex-guards', () => {
  it('strips default redundant metadata from read_file receipts while keeping essentials', () => {
    const raw = JSON.stringify({
      path: 'D:\\dev\\aether-code\\src\\useChat.ts',
      expectedHash: 'sha256:abc',
      encoding: 'utf-8',
      lineEnding: 'LF',
      utf8Bom: false,
      byteLength: 100,
      totalLines: 10,
      requestedEndLine: 10,
      startLine: 1,
      startColumn: 1,
      endLine: 10,
      endColumn: 0,
      columnUnit: 'utf16',
      partialLine: false,
      hasMore: false,
      nextStartLine: null,
      nextStartColumn: null,
      rangeIsComplete: true,
      contentIsComplete: true,
      numberedContent: '1 | hello',
    })
    const compacted = JSON.parse(compactReadFileOutputForModel('read_file', raw))
    expect(compacted).toEqual({
      path: 'D:\\dev\\aether-code\\src\\useChat.ts',
      expectedHash: 'sha256:abc',
      lineEnding: 'LF',
      byteLength: 100,
      totalLines: 10,
      startLine: 1,
      startColumn: 1,
      endLine: 10,
      endColumn: 0,
      numberedContent: '1 | hello',
    })
  })

  it('reminds the model when reading the same unchanged file 3+ times and resets on hash change', () => {
    const guards = createTurnCodexGuards()
    const makeOutput = (hash: string) => JSON.stringify({ path: 'D:\\dev\\useChat.ts', expectedHash: hash, numberedContent: '1 | a' })
    expect(guards.observeResult('read_file', {}, { success: true, output: makeOutput('sha256:1') })).toBeUndefined()
    expect(guards.observeResult('read_file', {}, { success: true, output: makeOutput('sha256:1') })).toBeUndefined()
    const third = guards.observeResult('read_file', {}, { success: true, output: makeOutput('sha256:1') })
    expect(third).toContain('useChat.ts (3x)')
    // File changed -> hash changed -> counter resets
    expect(guards.observeResult('read_file', {}, { success: true, output: makeOutput('sha256:2') })).toBeUndefined()
  })

  it('blocks repeated read_file vision calls after a deterministic vision=false failure', () => {
    const guards = createTurnCodexGuards()
    expect(guards.checkDeterministicBlock('read_file', { mode: 'vision' })).toBeUndefined()
    guards.observeResult('read_file', { mode: 'vision' }, {
      success: false,
      output: 'Read error: 视觉读取不可用：模型不具备视觉能力（vision=false）',
    })
    const blocked = guards.checkDeterministicBlock('read_file', { mode: 'vision' })
    expect(blocked).toContain('Vision mode is unavailable')
    expect(guards.checkDeterministicBlock('read_file', { mode: 'auto' })).toBeUndefined()
  })

  it('drops cleared or compacted reads on syncActiveHistory so legitimate re-reads are not warned', () => {
    const guards = createTurnCodexGuards()
    const makeOutput = (hash: string) => JSON.stringify({ path: 'D:\\dev\\CanvasMediaWorkflow.tsx', expectedHash: hash, numberedContent: '1 | a' })
    expect(guards.observeResult('read_file', {}, { success: true, output: makeOutput('sha256:1') }, { toolCallId: 'tc-1' })).toBeUndefined()
    expect(guards.observeResult('read_file', {}, { success: true, output: makeOutput('sha256:1') }, { toolCallId: 'tc-2' })).toBeUndefined()

    // tc-1 was micro-compacted (projected placeholder), tc-2 was removed during compaction
    guards.syncActiveHistory([
      { role: 'tool', toolCallId: 'tc-1', content: '[tool result cleared]\nEvidence index only; original output/pixels are not in context. {}' },
    ])

    // Re-reading twice after clearing should not trigger the 3x repeated-read warning
    expect(guards.observeResult('read_file', {}, { success: true, output: makeOutput('sha256:1') }, { toolCallId: 'tc-3' })).toBeUndefined()
    expect(guards.observeResult('read_file', {}, { success: true, output: makeOutput('sha256:1') }, { toolCallId: 'tc-4' })).toBeUndefined()

    // Only a 3rd live read (while tc-3 and tc-4 remain uncleared) triggers the reminder
    guards.syncActiveHistory([
      { role: 'tool', toolCallId: 'tc-3', content: makeOutput('sha256:1') },
      { role: 'tool', toolCallId: 'tc-4', content: makeOutput('sha256:1') },
    ])
    const fifth = guards.observeResult('read_file', {}, { success: true, output: makeOutput('sha256:1') }, { toolCallId: 'tc-5' })
    expect(fifth).toContain('CanvasMediaWorkflow.tsx (3x)')
  })
})
