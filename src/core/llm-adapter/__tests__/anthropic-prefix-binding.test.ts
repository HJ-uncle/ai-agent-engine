import { describe, it, expect, vi } from 'vitest'
import {
  bindAnthropicThinkingBlocks,
  createAnthropicPrefixChain,
  normalizeAnthropicRouteKey,
  type AnthropicPrefixEntry,
} from '../anthropic-prefix-binding.js'
import { AnthropicAdapter } from '../anthropic.js'
import type { Message, ProviderReasoningReplay } from '../../agent-context/index.js'

const ROUTE = normalizeAnthropicRouteKey('https://api.anthropic.com/', 'claude-sonnet-4-20250514')
const SYSTEM = 'You are a helpful coding assistant.'
const TOOLS = [{ name: 'read_file', description: 'Read file', input_schema: { type: 'object', properties: {} } }]

function computeTurn1Digest(): string {
  const chain = createAnthropicPrefixChain({ route: ROUTE, system: SYSTEM, tools: TOOLS })
  chain.advance({ role: 'user', content: 'Inspect package.json' }, false)
  return chain.currentDigest()
}

describe('anthropic-prefix-binding', () => {
  it('replays signed thinking blocks when route and prefix digest match exactly', () => {
    const digest = computeTurn1Digest()
    const replay: ProviderReasoningReplay = {
      protocol: 'anthropic',
      route: ROUTE,
      prefixDigest: digest,
      blocks: [
        { type: 'thinking', thinking: 'Let me check package.json', signature: 'sig_valid_123' },
        { type: 'redacted_thinking', data: 'opaque_redacted_blob' },
      ],
    }

    const entries: AnthropicPrefixEntry[] = [
      { source: { role: 'user', content: 'Inspect package.json' }, wire: { role: 'user', content: 'Inspect package.json' } },
      {
        source: { role: 'assistant', content: '', toolCall: { id: 'tu_1', name: 'read_file', args: { path: 'package.json' } }, providerReasoning: replay },
        wire: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'package.json' } }] },
      },
      {
        source: { role: 'tool', content: '{"name":"aether"}', toolCallId: 'tu_1', toolName: 'read_file' },
        wire: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"name":"aether"}' }] },
      },
      {
        source: { role: 'user', content: '[Current runtime context]\nclock: 2026-12-24T12:00:00Z' },
        wire: { role: 'user', content: '[Current runtime context]\nclock: 2026-12-24T12:00:00Z' },
      },
    ]

    const bound = bindAnthropicThinkingBlocks(
      entries,
      { route: ROUTE, system: SYSTEM, tools: TOOLS },
      { thinkingEnabled: true },
    )

    expect(bound.omittedCount).toBe(0)
    expect(bound.strippedActiveToolTurnThinking).toBe(false)
    const assistantMsg = bound.messages[1]
    expect(assistantMsg.role).toBe('assistant')
    expect(Array.isArray(assistantMsg.content)).toBe(true)
    const blocks = assistantMsg.content as Array<Record<string, unknown>>
    expect(blocks[0]).toEqual({ type: 'thinking', thinking: 'Let me check package.json', signature: 'sig_valid_123' })
    expect(blocks[1]).toEqual({ type: 'redacted_thinking', data: 'opaque_redacted_blob' })
    expect(blocks[2]).toMatchObject({ type: 'tool_use', id: 'tu_1' })
  })

  it('ignores dynamic trailing runtime context and cache_control when computing prefix digests', () => {
    const chainA = createAnthropicPrefixChain({
      route: ROUTE,
      system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
      tools: [{ ...TOOLS[0], cache_control: { type: 'ephemeral' } }],
    })
    chainA.advance({ role: 'user', content: [{ type: 'text', text: 'Hello', cache_control: { type: 'ephemeral' } }] }, false)
    chainA.advance({ role: 'user', content: '[Current runtime context]\nclock: 2026-12-24T12:00:00Z' }, true)

    const chainB = createAnthropicPrefixChain({
      route: ROUTE,
      system: [{ type: 'text', text: SYSTEM }],
      tools: TOOLS,
    })
    chainB.advance({ role: 'user', content: [{ type: 'text', text: 'Hello' }] }, false)
    chainB.advance({ role: 'user', content: '[Current runtime context]\nclock: 2026-12-24T12:05:30Z' }, true)

    expect(chainA.currentDigest()).toBe(chainB.currentDigest())
  })

  it('strips thinking blocks and flags strippedActiveToolTurnThinking when prefix changes mid-tool-chain', () => {
    const digest = computeTurn1Digest()
    const replay: ProviderReasoningReplay = {
      protocol: 'anthropic',
      route: ROUTE,
      prefixDigest: digest,
      blocks: [{ type: 'thinking', thinking: 'Old reasoning', signature: 'sig_old' }],
    }

    const entries: AnthropicPrefixEntry[] = [
      // Prefix altered (e.g. history rewritten / compacted / edited)
      { source: { role: 'user', content: 'Inspect package.json (compacted)' }, wire: { role: 'user', content: 'Inspect package.json (compacted)' } },
      {
        source: { role: 'assistant', content: '', toolCall: { id: 'tu_1', name: 'read_file', args: { path: 'package.json' } }, providerReasoning: replay },
        wire: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'package.json' } }] },
      },
      {
        source: { role: 'tool', content: '{"name":"aether"}', toolCallId: 'tu_1', toolName: 'read_file' },
        wire: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"name":"aether"}' }] },
      },
    ]

    const bound = bindAnthropicThinkingBlocks(
      entries,
      { route: ROUTE, system: SYSTEM, tools: TOOLS },
      { thinkingEnabled: true },
    )

    expect(bound.omittedCount).toBe(1)
    expect(bound.strippedActiveToolTurnThinking).toBe(true)
    const blocks = bound.messages[1].content as Array<Record<string, unknown>>
    expect(blocks.some(b => b.type === 'thinking')).toBe(false)
    expect(blocks[0]).toMatchObject({ type: 'tool_use', id: 'tu_1' })
  })

  it('strips thinking blocks when route/model changes without flagging closed turns', () => {
    const digest = computeTurn1Digest()
    const replay: ProviderReasoningReplay = {
      protocol: 'anthropic',
      route: ROUTE,
      prefixDigest: digest,
      blocks: [{ type: 'thinking', thinking: 'Old model reasoning', signature: 'sig_model_a' }],
    }

    const entries: AnthropicPrefixEntry[] = [
      { source: { role: 'user', content: 'Inspect package.json' }, wire: { role: 'user', content: 'Inspect package.json' } },
      {
        source: { role: 'assistant', content: 'Done!', providerReasoning: replay },
        wire: { role: 'assistant', content: 'Done!' },
      },
      { source: { role: 'user', content: 'Next question' }, wire: { role: 'user', content: 'Next question' } },
    ]

    const otherRoute = normalizeAnthropicRouteKey('https://api.anthropic.com/', 'claude-opus-4-20250514')
    const bound = bindAnthropicThinkingBlocks(
      entries,
      { route: otherRoute, system: SYSTEM, tools: TOOLS },
      { thinkingEnabled: true },
    )

    expect(bound.omittedCount).toBe(1)
    expect(bound.strippedActiveToolTurnThinking).toBe(false)
  })
})

describe('AnthropicAdapter thinking capture and prefix-bound replay', () => {
  it('captures signed thinking blocks in complete() and replays them on next matching turn', async () => {
    const adapter = new AnthropicAdapter('claude-sonnet-4-20250514', 'test-key', 'https://api.anthropic.com')
    const capturedParams: Array<Record<string, unknown>> = []
    const createMock = vi.fn(async (params: Record<string, unknown>) => {
      capturedParams.push(structuredClone(params))
      if (capturedParams.length === 1) {
        return {
          id: 'msg_1',
          model: 'claude-sonnet-4-20250514',
          content: [
            { type: 'thinking', thinking: 'Step 1 thought', signature: 'sig_turn_1' },
            { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'a.txt' } },
          ],
          usage: { input_tokens: 100, output_tokens: 50 },
          stop_reason: 'tool_use',
        }
      }
      return {
        id: 'msg_2',
        model: 'claude-sonnet-4-20250514',
        content: [{ type: 'text', text: 'All done.' }],
        usage: { input_tokens: 150, output_tokens: 20 },
        stop_reason: 'end_turn',
      }
    })
    ;(adapter as unknown as { client: { messages: { create: typeof createMock } } }).client.messages.create = createMock

    const tools = [{
      name: 'read_file',
      description: 'Read file',
      parameters: { type: 'object' as const, properties: { path: { type: 'string' } } },
      execute: async () => ({ success: true, output: '' }),
    }]
    const opts = {
      model: 'claude-sonnet-4-20250514',
      systemPrompt: SYSTEM,
      tools,
      thinkingConfig: { thinking: { type: 'enabled', budget_tokens: 2048 } },
      maxTokens: 4096,
      requestContext: '[Current runtime context]\nclock: 2026-12-24T12:00:00Z',
    }

    const turn1 = await adapter.complete([{ role: 'user', content: 'Read a.txt' }], opts)
    expect(turn1.providerReasoning).toBeDefined()
    expect(turn1.providerReasoning?.protocol).toBe('anthropic')
    if (turn1.providerReasoning?.protocol === 'anthropic') {
      expect(turn1.providerReasoning.blocks).toEqual([
        { type: 'thinking', thinking: 'Step 1 thought', signature: 'sig_turn_1' },
      ])
    }

    const history: Message[] = [
      { role: 'user', content: 'Read a.txt' },
      {
        role: 'assistant',
        content: '',
        reasoningContent: turn1.reasoningContent,
        providerReasoning: turn1.providerReasoning,
        toolCall: { id: 'tu_1', name: 'read_file', args: { path: 'a.txt' } },
      },
      { role: 'tool', content: 'hello', toolCallId: 'tu_1', toolName: 'read_file' },
    ]

    await adapter.complete(history, {
      ...opts,
      // Even with a newer dynamic clock, the prefix digest matches!
      requestContext: '[Current runtime context]\nclock: 2026-12-24T12:01:00Z',
    })

    const sentMessages = capturedParams[1].messages as Array<{ role: string; content: unknown }>
    expect(sentMessages[1].role).toBe('assistant')
    expect(sentMessages[1].content).toEqual([
      { type: 'thinking', thinking: 'Step 1 thought', signature: 'sig_turn_1' },
      { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'a.txt' } },
    ])
    expect(capturedParams[1].thinking).toEqual({ type: 'enabled', budget_tokens: 2048 })

    // Now tamper with history prefix -> thinking must be omitted and thinking param downgraded to avoid 400
    const tamperedHistory: Message[] = [
      { role: 'user', content: 'Read a.txt (tampered)' },
      history[1],
      history[2],
    ]
    await adapter.complete(tamperedHistory, opts)
    const sentTampered = capturedParams[2].messages as Array<{ role: string; content: unknown }>
    expect(sentTampered[1].content).toEqual([
      { type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'a.txt' } },
    ])
    expect(capturedParams[2].thinking).toBeUndefined()
  })

  it('captures signature_delta and redacted_thinking during stream()', async () => {
    const adapter = new AnthropicAdapter('claude-sonnet-4-20250514', 'test-key', 'https://api.anthropic.com')
    const events = [
      { type: 'message_start', message: { id: 'msg_s1', model: 'claude-sonnet-4-20250514', usage: { input_tokens: 50, output_tokens: 0 }, content: [] } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Deep ' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'thought' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_part1_' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'part2' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'redacted_xyz' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Answer' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', usage: { output_tokens: 25 } },
      { type: 'message_stop' },
    ]
    const fakeStream = {
      async *[Symbol.asyncIterator]() {
        for (const ev of events) yield ev
      },
      abort: vi.fn(),
      finalMessage: async () => ({
        model: 'claude-sonnet-4-20250514',
        stop_reason: 'end_turn',
        usage: { input_tokens: 50, output_tokens: 25 },
        content: [
          { type: 'thinking', thinking: 'Deep thought', signature: 'sig_part1_part2' },
          { type: 'redacted_thinking', data: 'redacted_xyz' },
          { type: 'text', text: 'Answer' },
        ],
      }),
    }
    ;(adapter as unknown as { client: { messages: { stream: () => typeof fakeStream } } }).client.messages.stream = () => fakeStream

    const chunks = []
    for await (const chunk of adapter.stream([{ role: 'user', content: 'Explain' }], {
      model: 'claude-sonnet-4-20250514',
      systemPrompt: SYSTEM,
      thinkingConfig: { thinking: { type: 'enabled', budget_tokens: 2048 } },
      maxTokens: 4096,
    })) {
      chunks.push(chunk)
    }

    const doneChunk = chunks.find(c => c.done)
    expect(doneChunk?.providerReasoning).toBeDefined()
    expect(doneChunk?.providerReasoning?.protocol).toBe('anthropic')
    if (doneChunk?.providerReasoning?.protocol === 'anthropic') {
      expect(doneChunk.providerReasoning.blocks).toEqual([
        { type: 'thinking', thinking: 'Deep thought', signature: 'sig_part1_part2' },
        { type: 'redacted_thinking', data: 'redacted_xyz' },
      ])
    }
  })
})
