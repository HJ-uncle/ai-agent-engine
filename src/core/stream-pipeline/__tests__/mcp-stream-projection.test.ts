import { describe, expect, it } from 'vitest'
import { CurrentTurnProjection, decodeStreamChunk } from '../stream-projection.js'
import { StreamBus } from '../stream-bus.js'
import type { McpElicitationWireEvent, McpServerWireEvent } from '../../../tools/mcp/types.js'

describe('MCP control frames in stream-projection & StreamBus', () => {
  it('decodes \\x00__mcp_elicitation__ and \\x00__mcp_event__ wire frames strictly', () => {
    const elicit: McpElicitationWireEvent = {
      phase: 'request',
      requestId: 'req-1',
      sessionId: 'sess-1',
      toolCallId: 'tc-1',
      serverId: 'srv-1',
      serverName: 'Server One',
      message: 'Confirm?',
      requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      expiresAt: 1234567890,
    }
    expect(decodeStreamChunk(`\x00__mcp_elicitation__${JSON.stringify(elicit)}`)).toEqual({
      mcpElicitation: elicit,
    })

    const event: McpServerWireEvent = {
      kind: 'progress',
      serverId: 'srv-1',
      serverName: 'Server One',
      toolCallId: 'tc-1',
      progressToken: 'tok-1',
      progress: 40,
      total: 100,
      message: 'working',
    }
    expect(decodeStreamChunk(`\x00__mcp_event__${JSON.stringify(event)}`)).toEqual({
      mcpEvent: event,
    })
  })

  it('mounts mcpElicitation onto ToolProjection and clears on resolved, cancelled, or toolResult', () => {
    const projection = new CurrentTurnProjection()
    projection.apply({ toolCall: { toolCallId: 'tc-1', name: 'mcp_srv_run' } })
    projection.apply({
      mcpElicitation: {
        phase: 'request',
        requestId: 'req-1',
        sessionId: 'sess-1',
        toolCallId: 'tc-1',
        serverId: 'srv-1',
        serverName: 'Server One',
        message: 'Need input',
        requestedSchema: { type: 'object', properties: { x: { type: 'string' } } },
      },
    })

    let snap = projection.snapshot()
    expect(snap.some(item => (item.mcpElicitation as Record<string, unknown> | undefined)?.requestId === 'req-1')).toBe(true)

    // Resolved clears mcpElicitation
    projection.apply({
      mcpElicitation: {
        phase: 'resolved',
        requestId: 'req-1',
        sessionId: 'sess-1',
        toolCallId: 'tc-1',
        serverId: 'srv-1',
        serverName: 'Server One',
        message: 'Need input',
        action: 'accept',
      },
    })
    snap = projection.snapshot()
    expect(snap.some(item => item.mcpElicitation !== undefined)).toBe(false)

    // Cancelled clears mcpElicitation
    projection.apply({
      mcpElicitation: {
        phase: 'request',
        requestId: 'req-2',
        sessionId: 'sess-1',
        toolCallId: 'tc-1',
        serverId: 'srv-1',
        serverName: 'Server One',
        message: 'Need input 2',
      },
    })
    expect(projection.snapshot().some(item => (item.mcpElicitation as Record<string, unknown> | undefined)?.requestId === 'req-2')).toBe(true)
    projection.apply({
      mcpElicitation: {
        phase: 'cancelled',
        requestId: 'req-2',
        sessionId: 'sess-1',
        toolCallId: 'tc-1',
        serverId: 'srv-1',
        serverName: 'Server One',
        message: 'Need input 2',
        action: 'cancel',
      },
    })
    expect(projection.snapshot().some(item => item.mcpElicitation !== undefined)).toBe(false)

    // toolResult also clears any remaining mcpElicitation & tool progress events
    projection.apply({
      mcpElicitation: {
        phase: 'request',
        requestId: 'req-3',
        sessionId: 'sess-1',
        toolCallId: 'tc-1',
        serverId: 'srv-1',
        serverName: 'Server One',
        message: 'Need input 3',
      },
    })
    projection.apply({
      mcpEvent: {
        kind: 'progress',
        serverId: 'srv-1',
        toolCallId: 'tc-1',
        progressToken: 'p1',
        progress: 50,
        total: 100,
      },
    })
    projection.apply({ toolResult: { toolCallId: 'tc-1', success: true, output: 'done' } })
    snap = projection.snapshot()
    expect(snap.some(item => item.mcpElicitation !== undefined)).toBe(false)
    expect(snap.some(item => (item.mcpEvent as Record<string, unknown> | undefined)?.kind === 'progress')).toBe(false)
  })

  it('keeps mcpEvent bounded in transient projection and broadcasts via StreamBus.publishTransient', () => {
    const bus = new StreamBus(new AbortController())
    const received: string[] = []
    bus.emitter.on('data', (payload: { chunk: string }) => {
      received.push(payload.chunk)
    })

    // Coalesce repeated progress for the same token
    for (let i = 1; i <= 5; i++) {
      bus.publishTransient(`\x00__mcp_event__${JSON.stringify({
        kind: 'progress',
        serverId: 'srv-1',
        progressToken: 'tok-1',
        progress: i * 20,
        total: 100,
      })}`)
    }
    // Emit 50 log events -> bounded to <= 32 total mcpEvent slots
    for (let i = 1; i <= 50; i++) {
      bus.publishTransient(`\x00__mcp_event__${JSON.stringify({
        kind: 'log',
        serverId: 'srv-1',
        level: 'warning',
        message: `warn-${i}`,
      })}`)
    }

    expect(received).toHaveLength(55)
    const snap = bus.snapshot()
    const mcpEvents = snap.projection.filter(item => item.mcpEvent !== undefined)
    expect(mcpEvents.length).toBeLessThanOrEqual(32)
    // Transient publications do not advance durable sequence
    expect(snap.eventId).toBe(`${bus.streamId}:0`)
  })
})
