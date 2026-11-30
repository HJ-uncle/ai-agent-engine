import { describe, expect, it } from 'vitest'
import { parseEnvelope, parseSseBlock, SseDecoder } from '../sse.js'

describe('CLI SSE decoder', () => {
  it('handles split events, CRLF, comments and multi-line data', () => {
    const decoder = new SseDecoder()
    expect(decoder.push(': ping 1\r\n\r\nid: 7\r\nevent: message\r\ndata: {"content":"a"}\r')).toEqual([])
    const events = decoder.push('\ndata: {"tail":"b"}\r\n\r\n')
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ id: '7', event: 'message', data: '{"content":"a"}' })
    expect(events[1].data).toBe('{"tail":"b"}')
  })

  it('parses the done sentinel and JSON envelopes', () => {
    expect(parseEnvelope({ data: '[DONE]' })).toBe('[DONE]')
    expect(parseEnvelope({ data: '{"content":"ok"}' })).toEqual({ content: 'ok' })
    expect(parseSseBlock('event: done\ndata: [DONE]')).toEqual({ event: 'done', data: '[DONE]' })
  })
})
