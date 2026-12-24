import { describe, expect, it } from 'vitest'
import type { Message } from '../../../core/agent-context/types.js'
import { InvalidProcessPage, windowProcessMessages } from '../process-window.js'

function fixture(count = 51): Message[] {
  const metadata = { assistantSegmentId: 'reply', turnId: 'turn', attemptId: 'first' }
  const messages: Message[] = [{ id: 'question', role: 'user', content: 'question' }]
  for (let i = 1; i <= count; i++) {
    messages.push({ id: `step-${i}`, role: 'assistant', content: '', metadata,
      toolCall: { id: `call-${i}`, name: 'read_file', args: {} },
      usage: { promptTokens: i, completionTokens: 1, contextWindow: 8192 } })
    messages.push({ id: `out-${i}`, role: 'tool', toolCallId: `call-${i}`, content: 'result' })
  }
  messages.push({ id: 'reply', role: 'assistant', content: 'answer', metadata, usage: { promptTokens: 2 } })
  return messages
}

describe('completed process display projection', () => {
  it('keeps physical storage untouched and aggregate billing stable across page boundaries', () => {
    const rows = fixture()
    const original = structuredClone(rows)
    for (const [page, visible] of [['summary', 0], [0, 50], [1, 1]] as const) {
      const selected = windowProcessMessages(rows, ['question'], page)
      expect(selected).toHaveLength(visible * 2 + 2)
      expect(selected.filter(m => m.usage)).toHaveLength(1)
      expect(selected.at(-1)).toMatchObject({ id: 'reply', content: 'answer', processWindow: { total: 51, assistantId: 'reply' } })
      expect(selected.at(-1)?.usage).toEqual({ promptTokens: 1328, completionTokens: 51, currentPromptTokens: 2 })
      expect(rows).toEqual(original)
    }
    expect(() => windowProcessMessages(rows, ['question'], 2)).toThrow(InvalidProcessPage)
    const small = fixture(50)
    expect(windowProcessMessages(small, ['question'], 'summary')).toEqual(small)
  })

  it.each<[string, (rows: Message[]) => void]>([
    ['follow-up', rows => { rows.splice(3, 0, { id: 'extra', role: 'user', content: 'follow-up' }) }],
    ['retry', rows => { rows[1].metadata = { ...rows[1].metadata, attemptId: 'second' } }],
    ['intermediate prose', rows => { rows[3].content = 'keep me' }],
    ['media', rows => { rows[1].toolCall!.name = 'generate_image' }],
    ['approval', rows => { rows[1].toolCall!.name = 'ask_user' }],
    ['child', rows => { rows[1].toolCall!.name = 'subagent' }],
    ['duplicate call', rows => { rows[3].toolCall!.id = 'call-1' }],
    ['duplicate row', rows => { rows[3].id = rows[1].id }],
    ['duplicate result', rows => { rows[4].toolCallId = 'call-1' }],
    ['missing result', rows => { rows.splice(2, 1) }],
    ['foreign result', rows => { rows[2].metadata = { turnId: 'other' } }],
    ['missing answer', rows => { rows.at(-1)!.content = '' }]
  ])('does not hide records with %s', (_, change) => {
    const rows = fixture(53)
    change(rows)
    expect(windowProcessMessages(rows, ['question'], 'summary')).toEqual(rows)
  })
})
