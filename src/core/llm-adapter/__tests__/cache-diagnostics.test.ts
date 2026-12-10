/** Exercises opt-in per-request sanitized cache diagnostics across adapters without live models. */
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../security/guarded-http.js', () => ({
  guardedHttp: (
    url: string,
    _ctx: unknown,
    _source: string,
    options: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
  ) => globalThis.fetch(url, {
    method: options.method,
    headers: options.headers,
    body: options.body,
    signal: options.signal,
    redirect: 'error',
  }),
}))

import { AnthropicAdapter } from '../anthropic.js'
import { OpenAIAdapter } from '../openai.js'
import { OpenAIResponsesAdapter } from '../openai-responses.js'
import { OllamaAdapter } from '../ollama.js'
import {
  CACHE_DIAGNOSTICS_ENV,
  resetCacheDiagnosticsStateForTests,
  type CacheDiagnosticsRecord,
} from '../cache-diagnostics.js'
import type { LLMAdapterOptions } from '../types.js'
import type { Message, Tool } from '../../agent-context/types.js'

const tempDirs: string[] = []
const originalEnv = process.env[CACHE_DIAGNOSTICS_ENV]

function makeCapturePath(name = 'cache-diag.jsonl'): string {
  const dir = mkdtempSync(join(tmpdir(), 'aether-cache-diag-'))
  tempDirs.push(dir)
  return join(dir, name)
}

function readRecords(filePath: string): CacheDiagnosticsRecord[] {
  if (!existsSync(filePath)) return []
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line) as CacheDiagnosticsRecord)
}

function makeTool(name: string, description = `Tool ${name}`): Tool {
  return {
    name,
    description,
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    execute: async () => ({ success: true, output: '' }),
  }
}

function openAIStreamResponse(chunks: Array<Record<string, unknown>>): Response {
  const body = chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function anthropicStreamResponse(events: Array<Record<string, unknown>>): Response {
  const body = events
    .map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`)
    .join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function responsesStreamResponse(events: Array<Record<string, unknown>>): Response {
  const body = events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetCacheDiagnosticsStateForTests()
  if (originalEnv === undefined) delete process.env[CACHE_DIAGNOSTICS_ENV]
  else process.env[CACHE_DIAGNOSTICS_ENV] = originalEnv
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('opt-in per-request sanitized cache diagnostics', () => {
  it('stays completely off by default and writes nothing when env var is unset', async () => {
    delete process.env[CACHE_DIAGNOSTICS_ENV]
    const unusedPath = makeCapturePath('should-not-exist.jsonl')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      id: 'chatcmpl-off',
      model: 'gpt-test',
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 80 } },
    }), { headers: { 'content-type': 'application/json' } })))

    const adapter = new OpenAIAdapter('gpt-test', 'secret-api-key', 'http://fixture.invalid/v1')
    await adapter.complete([{ role: 'user', content: 'TOP_SECRET_PROMPT' }], {
      model: 'gpt-test',
      systemPrompt: 'SECRET_SYSTEM_PROMPT',
      telemetryContext: { actor: 'main', rootRunId: 'root-raw-1', sessionId: 'sess-raw-1', logicalRequestId: 'lr-1', logicalStep: 0 },
    })

    expect(existsSync(unusedPath)).toBe(false)
  })

  it('distinguishes clean append + dynamic tail change, tool expansion, history rewrite, and explicit-zero vs absent usage on OpenAI Chat', async () => {
    const filePath = makeCapturePath('openai-ab.jsonl')
    process.env[CACHE_DIAGNOSTICS_ENV] = filePath

    const wireBodies: Array<Record<string, unknown>> = []
    const queuedUsage: Array<Record<string, unknown> | undefined> = [
      // #1 initial
      { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } },
      // #2 clean append + changing dynamic tail -> high cache hit
      { prompt_tokens: 1500, completion_tokens: 25, prompt_tokens_details: { cached_tokens: 1200 } },
      // #3 load_tools adds a tool -> toolsChanged=true, explicit 0 cache read
      { prompt_tokens: 1800, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } },
      // #4 old tool result rewritten (micro-compact) -> historyPrefixStatus='rewritten', firstHistoryDiffIndex=2, cache field absent
      { prompt_tokens: 1400, completion_tokens: 15 },
    ]
    let callIdx = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      wireBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      const usage = queuedUsage[callIdx++]
      return openAIStreamResponse([
        { id: `req-${callIdx}`, model: 'gpt-6.2-sol', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] },
        { id: `req-${callIdx}`, model: 'gpt-6.2-sol', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...(usage ? { usage } : {}) },
      ])
    }))

    const adapter = new OpenAIAdapter('gpt-6.2-sol', 'sk-super-secret-value', 'http://fixture.invalid/v1')
    const baseTool = makeTool('read_file', 'SECRET_TOOL_DESCRIPTION_READ')
    const extraTool = makeTool('search_code', 'SECRET_TOOL_DESCRIPTION_SEARCH')

    const baseHistory: Message[] = [
      { role: 'user', content: 'PRIVATE_USER_QUESTION_1' },
      { role: 'assistant', content: '', toolCall: { id: 'tc-1', name: 'read_file', args: { q: 'SECRET_ARG_1' } } },
      { role: 'tool', toolCallId: 'tc-1', toolName: 'read_file', content: 'SECRET_TOOL_OUTPUT_ORIGINAL' },
    ]

    const runStep = async (step: number, messages: Message[], tools: Tool[], requestContext: string) => {
      const opts: LLMAdapterOptions = {
        model: 'gpt-6.2-sol',
        systemPrompt: 'SECRET_SYSTEM_POLICY',
        requestContext,
        tools,
        requestStage: 'normal',
        telemetryContext: {
          actor: 'main',
          rootRunId: 'raw-root-run-id-123',
          turnId: 'raw-turn-id-456',
          sessionId: 'raw-session-id-789',
          logicalRequestId: `raw-logical-req-${step}`,
          logicalStep: step,
        },
      }
      for await (const _chunk of adapter.stream(messages, opts)) { /* drain */ }
    }

    // Step 0: initial
    await runStep(0, baseHistory.slice(0, 1), [baseTool], 'Current time: 2026-12-09 10:00:00')
    // Step 1: clean append + changed clock in dynamic tail
    await runStep(1, baseHistory, [baseTool], 'Current time: 2026-12-09 10:00:05')
    // Step 2: tool added via load_tools + another append
    const historyStep2: Message[] = [
      ...baseHistory,
      { role: 'assistant', content: 'PRIVATE_ASSISTANT_STEP_2' },
      { role: 'user', content: 'PRIVATE_USER_FOLLOWUP_2' },
    ]
    await runStep(2, historyStep2, [baseTool, extraTool], 'Current time: 2026-12-09 10:00:10')
    // Step 3: older tool result (index 2) rewritten by micro-compact
    const historyStep3: Message[] = [
      baseHistory[0],
      baseHistory[1],
      { role: 'tool', toolCallId: 'tc-1', toolName: 'read_file', content: '[Earlier tool result omitted]' },
      historyStep2[3],
      historyStep2[4],
    ]
    await runStep(3, historyStep3, [baseTool, extraTool], 'Current time: 2026-12-09 10:00:15')

    // Never leak non-wire telemetryContext into HTTP wire bodies
    for (const body of wireBodies) {
      expect(body).not.toHaveProperty('telemetryContext')
      expect(body).not.toHaveProperty('requestStage')
    }

    const records = readRecords(filePath)
    expect(records).toHaveLength(4)

    // #1 initial
    expect(records[0].diff.historyPrefixStatus).toBe('initial')
    expect(records[0].wire.historyBlockCount).toBe(1)
    expect(records[0].wire.dynamicTailPresent).toBe(true)
    expect(records[0].usage.raw?.cacheRead).toEqual({
      state: 'reported_zero',
      value: 0,
      field: 'prompt_tokens_details.cached_tokens',
    })

    // #2 pure append + changing dynamic tail: prefix stays clean
    expect(records[1].diff.systemChanged).toBe(false)
    expect(records[1].diff.toolsChanged).toBe(false)
    expect(records[1].diff.historyPrefixStatus).toBe('appended')
    expect(records[1].diff.commonHistoryPrefixBlocks).toBe(1)
    expect(records[1].diff.dynamicTailChanged).toBe(true)
    expect(records[1].diff.prefixInvalidatedBy).toEqual([])
    expect(records[1].usage.raw?.cacheRead).toEqual({
      state: 'reported_nonzero',
      value: 1200,
      field: 'prompt_tokens_details.cached_tokens',
    })

    // #3 tools mutated while system and history prefix stay clean
    expect(records[2].wire.toolsCount).toBe(2)
    expect(records[2].diff.systemChanged).toBe(false)
    expect(records[2].diff.toolsChanged).toBe(true)
    expect(records[2].diff.toolSetOrOrderChanged).toBe(true)
    expect(records[2].diff.historyPrefixStatus).toBe('appended')
    expect(records[2].diff.prefixInvalidatedBy).toEqual(['tools_changed'])
    expect(records[2].usage.raw?.cacheRead.state).toBe('reported_zero')

    // #4 older tool result rewritten -> historyPrefixStatus='rewritten' at index 2, absent cache counter
    expect(records[3].diff.systemChanged).toBe(false)
    expect(records[3].diff.toolsChanged).toBe(false)
    expect(records[3].diff.historyPrefixStatus).toBe('rewritten')
    expect(records[3].diff.commonHistoryPrefixBlocks).toBe(2)
    expect(records[3].diff.firstHistoryDiffIndex).toBe(2)
    expect(records[3].diff.prefixInvalidatedBy).toEqual(['history_rewritten'])
    expect(records[3].usage.raw?.cacheRead).toEqual({ state: 'absent', value: null, field: null })

    // Strict redaction check: zero sensitive content, raw IDs, URLs, or secrets in JSONL
    const rawFile = readFileSync(filePath, 'utf8')
    for (const forbidden of [
      'sk-super-secret-value',
      'SECRET_SYSTEM_POLICY',
      'SECRET_TOOL_DESCRIPTION_READ',
      'SECRET_TOOL_DESCRIPTION_SEARCH',
      'PRIVATE_USER_QUESTION_1',
      'SECRET_ARG_1',
      'SECRET_TOOL_OUTPUT_ORIGINAL',
      'PRIVATE_ASSISTANT_STEP_2',
      'raw-root-run-id-123',
      'raw-turn-id-456',
      'raw-session-id-789',
      'raw-logical-req-0',
      'fixture.invalid',
      'Current time: 2026-12-09',
    ]) {
      expect(rawFile).not.toContain(forbidden)
    }
  })

  it('splits Anthropic merged dynamic tail out of the last user message and captures raw cache read/write + cache_control', async () => {
    const filePath = makeCapturePath('anthropic.jsonl')
    process.env[CACHE_DIAGNOSTICS_ENV] = filePath

    vi.stubGlobal('fetch', vi.fn(async () => anthropicStreamResponse([
      {
        type: 'message_start',
        message: {
          id: 'msg_01raw',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-test',
          content: [],
          stop_reason: null,
          usage: {
            input_tokens: 120,
            output_tokens: 0,
            cache_read_input_tokens: 1800,
            cache_creation_input_tokens: 80,
          },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 45 } },
      { type: 'message_stop' },
    ])))

    const adapter = new AnthropicAdapter('claude-sonnet-test', 'anthropic-secret-key', 'http://fixture.invalid')
    const baseMsgs: Message[] = [
      { role: 'user', content: 'USER_PROMPT_A' },
      { role: 'assistant', content: '', toolCall: { id: 'toolu_1', name: 'read_file', args: { q: 'a' } } },
      { role: 'tool', toolCallId: 'toolu_1', toolName: 'read_file', content: 'TOOL_RESULT_A' },
    ]
    const commonOpts = {
      model: 'claude-sonnet-test',
      systemPrompt: 'ANTHROPIC_SYSTEM_PROMPT',
      tools: [makeTool('read_file')],
      thinkingEnabled: false,
      telemetryContext: { actor: 'main' as const, rootRunId: 'root-anth', logicalStep: 1 },
    }

    for await (const _chunk of adapter.stream(baseMsgs, { ...commonOpts, requestContext: 'clock=10:00:01' })) { /* drain */ }
    // Second call: identical history, only dynamic tail clock changes (Anthropic merges it into the same last user message with tool_result)
    for await (const _chunk of adapter.stream(baseMsgs, { ...commonOpts, requestContext: 'clock=10:00:02' })) { /* drain */ }

    const records = readRecords(filePath)
    expect(records).toHaveLength(2)
    expect(records[0].protocol).toBe('anthropic')
    expect(records[0].wire.dynamicTailPresent).toBe(true)
    expect(records[0].usage.inputIncludesCacheRead).toBe(false)
    expect(records[0].usage.raw?.input).toEqual({ state: 'reported_nonzero', value: 120, field: 'input_tokens' })
    expect(records[0].usage.raw?.cacheRead).toEqual({ state: 'reported_nonzero', value: 1800, field: 'cache_read_input_tokens' })
    expect(records[0].usage.raw?.cacheWrite).toEqual({ state: 'reported_nonzero', value: 80, field: 'cache_creation_input_tokens' })
    expect(records[0].usage.normalized.promptTokens).toBe(2000)

    // Dynamic tail was cleanly split out of the merged user+tool_result message, so history is identical (not rewritten!)
    expect(records[1].diff.historyPrefixStatus).toBe('identical')
    expect(records[1].diff.dynamicTailChanged).toBe(true)
    expect(records[1].diff.prefixInvalidatedBy).toEqual([])
  })

  it('does not falsely report history_rewritten when Anthropic slides cache_control across growing multi-step history', async () => {
    const filePath = makeCapturePath('anthropic-sliding-cc.jsonl')
    process.env[CACHE_DIAGNOSTICS_ENV] = filePath

    vi.stubGlobal('fetch', vi.fn(async () => anthropicStreamResponse([
      {
        type: 'message_start',
        message: {
          id: 'msg_sliding',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-test',
          content: [],
          stop_reason: null,
          usage: {
            input_tokens: 50,
            output_tokens: 0,
            cache_read_input_tokens: 2400,
            cache_creation_input_tokens: 120,
          },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } },
      { type: 'message_stop' },
    ])))

    const adapter = new AnthropicAdapter('claude-sonnet-test', 'anthropic-secret-key', 'http://fixture.invalid')
    const commonOpts = {
      model: 'claude-sonnet-test',
      systemPrompt: 'ANTHROPIC_STATIC_SYSTEM',
      tools: [makeTool('read_file')],
      thinkingEnabled: false,
      telemetryContext: { actor: 'main' as const, rootRunId: 'root-anth-slide', logicalStep: 0 },
    }

    // Step 1: single user message (cache_control wraps the single text block into an array)
    const step1: Message[] = [{ role: 'user', content: 'USER_TURN_1' }]
    for await (const _chunk of adapter.stream(step1, commonOpts)) { /* drain */ }

    // Step 2: assistant tool_use + user tool_result appended; cache_control slides from step1 user msg to step2 tool_result,
    // so step1 user msg changes from [{ type: 'text', text: 'USER_TURN_1', cache_control: ... }] back to 'USER_TURN_1'
    const step2: Message[] = [
      ...step1,
      { role: 'assistant', content: '', toolCall: { id: 'toolu_slide_1', name: 'read_file', args: { q: 'a' } } },
      { role: 'tool', toolCallId: 'toolu_slide_1', toolName: 'read_file', content: 'RESULT_1' },
    ]
    for await (const _chunk of adapter.stream(step2, {
      ...commonOpts,
      telemetryContext: { actor: 'main' as const, rootRunId: 'root-anth-slide', logicalStep: 1 },
    })) { /* drain */ }

    const records = readRecords(filePath)
    expect(records).toHaveLength(2)
    expect(records[1].diff.historyPrefixStatus).toBe('appended')
    expect(records[1].diff.prefixInvalidatedBy).toEqual([])
  })

  it('captures OpenAI Responses protocol fields, param-fallback retries, and isolates main vs subagent buckets', async () => {
    const filePath = makeCapturePath('responses-and-retry.jsonl')
    process.env[CACHE_DIAGNOSTICS_ENV] = filePath

    // 1) OpenAI Responses stream (main vs subagent buckets)
    vi.stubGlobal('fetch', vi.fn(async () => responsesStreamResponse([
      {
        type: 'response.completed',
        response: {
          id: 'resp_raw_1',
          model: 'gpt-6.2-sol',
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
          usage: {
            input_tokens: 2000,
            output_tokens: 30,
            input_tokens_details: { cached_tokens: 1500 },
            output_tokens_details: { reasoning_tokens: 10 },
          },
        },
      },
    ])))

    const responsesAdapter = new OpenAIResponsesAdapter('gpt-6.2-sol', 'resp-secret-key', 'https://fixture.invalid/v1')
    for await (const _chunk of responsesAdapter.stream([{ role: 'user', content: 'MAIN_Q' }], {
      model: 'gpt-6.2-sol',
      systemPrompt: 'MAIN_SYS',
      extraParams: { prompt_cache_key: 'tenant-secret-key', prompt_cache_retention: '24h' },
      telemetryContext: { actor: 'main', rootRunId: 'root-shared', logicalRequestId: 'lr-main-1', logicalStep: 0 },
    })) { /* drain */ }

    for await (const _chunk of responsesAdapter.stream([{ role: 'user', content: 'SUB_Q' }], {
      model: 'gpt-6.2-sol',
      systemPrompt: 'SUB_SYS',
      telemetryContext: { actor: 'subagent', rootRunId: 'root-shared', subagentRunId: 'sub-1', logicalRequestId: 'lr-sub-1', logicalStep: 0 },
    })) { /* drain */ }

    // 2) OpenAI Chat param-fallback retry produces 2 physical attempts with retryIndex 0 -> 1
    let chatCalls = 0
    vi.stubGlobal('fetch', vi.fn(async () => {
      chatCalls += 1
      if (chatCalls === 1) {
        return new Response(JSON.stringify({
          error: { message: 'Unsupported parameter: temperature is not supported' },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        id: 'chatcmpl-retry-ok',
        model: 'gpt-test',
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 500, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } },
      }), { headers: { 'content-type': 'application/json' } })
    }))

    const chatAdapter = new OpenAIAdapter('gpt-test', 'chat-secret', 'http://fixture.invalid/v1')
    await chatAdapter.complete([{ role: 'user', content: 'RETRY_Q' }], {
      model: 'gpt-test',
      temperature: 0.7,
      telemetryContext: { actor: 'main', rootRunId: 'root-retry', logicalRequestId: 'lr-retry-same', logicalStep: 0 },
    })

    // 3) Ollama complete records raw prompt_eval_count / absent cacheRead
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      model: 'llama3.2',
      message: { role: 'assistant', content: 'ok' },
      done: true,
      prompt_eval_count: 320,
      eval_count: 12,
    }), { headers: { 'content-type': 'application/json' } })))
    const ollama = new OllamaAdapter('llama3.2', 'http://fixture.invalid')
    await ollama.complete([{ role: 'user', content: 'OLLAMA_Q' }], {
      model: 'llama3.2',
      telemetryContext: { actor: 'compaction', rootRunId: 'root-ollama', logicalRequestId: 'lr-ollama' },
    })

    const records = readRecords(filePath)
    expect(records).toHaveLength(5)

    // Responses main + subagent are isolated (both initial, no cross-contamination)
    expect(records[0].protocol).toBe('openai-responses')
    expect(records[0].actor).toBe('main')
    expect(records[0].diff.historyPrefixStatus).toBe('initial')
    expect(records[0].wire.promptCacheKeyPresent).toBe(true)
    expect(records[0].wire.promptCacheKeyAlias).toBeTruthy()
    expect(records[0].wire.promptCacheRetention).toBe('24h')
    expect(records[0].usage.raw?.cacheRead).toEqual({
      state: 'reported_nonzero',
      value: 1500,
      field: 'input_tokens_details.cached_tokens',
    })

    expect(records[1].actor).toBe('subagent')
    expect(records[1].diff.historyPrefixStatus).toBe('initial')
    expect(records[1].subagentRunAlias).toBeTruthy()

    // Param-fallback retry attempts share logicalRequestAlias and increment retryIndex
    expect(records[2].outcome).toBe('failed')
    expect(records[2].retryIndex).toBe(0)
    expect(records[2].isRetry).toBe(false)
    expect(records[2].usage.rawSource).toBe('missing')

    expect(records[3].outcome).toBe('succeeded')
    expect(records[3].retryIndex).toBe(1)
    expect(records[3].isRetry).toBe(true)
    expect(records[3].logicalRequestAlias).toBe(records[2].logicalRequestAlias)
    expect(records[3].diff.wireOptionsChanged).toBe(true)

    // Ollama compaction record
    expect(records[4].protocol).toBe('ollama')
    expect(records[4].actor).toBe('compaction')
    expect(records[4].usage.raw?.input).toEqual({ state: 'reported_nonzero', value: 320, field: 'prompt_eval_count' })
    expect(records[4].usage.raw?.cacheRead.state).toBe('absent')

    const rawFile = readFileSync(filePath, 'utf8')
    expect(rawFile).not.toContain('tenant-secret-key')
    expect(rawFile).not.toContain('resp-secret-key')
    expect(rawFile).not.toContain('MAIN_SYS')
  })
})
