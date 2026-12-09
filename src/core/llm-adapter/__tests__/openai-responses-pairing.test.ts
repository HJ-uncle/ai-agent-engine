import { describe, expect, it } from 'vitest'
import type { Message } from '../../agent-context/types.js'
import { messagesToResponses } from '../openai-responses.js'

function call(id: string, content = '', name = 'read_file'): Message {
  return { role: 'assistant', content, toolCall: { id, name, args: { call: id } } }
}

function output(id: string, content: string): Message {
  return { role: 'tool', toolCallId: id, content }
}

describe('OpenAI Responses function call pairing', () => {
  it('drops orphan outputs without pairing them to a later call', () => {
    expect(messagesToResponses([
      output('orphan', 'stale result'),
      { role: 'user', content: 'continue' },
      output('call-real', 'result before its invocation'),
      call('call-real', 'assistant explanation'),
    ])).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'continue' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'assistant explanation' }] },
    ])
  })

  it('omits a deferred call without durable tool history but preserves its text and following turns', () => {
    expect(messagesToResponses([
      call('call-deferred', 'I will inspect the file before continuing.'),
      { role: 'user', content: 'next request' },
    ])).toEqual([
      { role: 'assistant', content: [{ type: 'output_text', text: 'I will inspect the file before continuing.' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'next request' }] },
    ])
  })

  it('consumes duplicate call ids in message order and skips an extra output', () => {
    expect(messagesToResponses([
      call('duplicate', '', 'read_file'),
      output('duplicate', 'first result'),
      call('duplicate', 'second invocation', 'read_file'),
      output('duplicate', 'second result'),
      output('duplicate', 'orphan duplicate result'),
    ])).toEqual([
      { type: 'function_call', call_id: 'duplicate', name: 'read_file', arguments: '{"call":"duplicate"}' },
      { type: 'function_call_output', call_id: 'duplicate', output: 'first result' },
      { type: 'function_call', call_id: 'duplicate', name: 'read_file', arguments: '{"call":"duplicate"}' },
      { role: 'assistant', content: [{ type: 'output_text', text: 'second invocation' }] },
      { type: 'function_call_output', call_id: 'duplicate', output: 'second result' },
    ])
  })

  it('does not change a normal paired tool round trip or its ordering', () => {
    expect(messagesToResponses([
      { role: 'user', content: 'read two files' },
      call('call-a'),
      output('call-a', 'a result'),
      call('call-b', '', 'write_file'),
      output('call-b', 'b result'),
    ])).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'read two files' }] },
      { type: 'function_call', call_id: 'call-a', name: 'read_file', arguments: '{"call":"call-a"}' },
      { type: 'function_call_output', call_id: 'call-a', output: 'a result' },
      { type: 'function_call', call_id: 'call-b', name: 'write_file', arguments: '{"call":"call-b"}' },
      { type: 'function_call_output', call_id: 'call-b', output: 'b result' },
    ])
  })
})
