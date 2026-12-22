import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, initDb } from '../../sqlite/db.js'
import type { LocalSqliteProcessClient } from '../../sqlite/local-process-client.js'
import { createConversationHistory } from '../factory.js'
import { JSONLConversationHistory } from '../jsonl-history.js'
import { ReActStrategy } from '../../../core/agent-loop/react.js'
import type { AgentContext, ConversationHistory, Message } from '../../../core/agent-context/types.js'
import type { LLMAdapter, LLMStreamChunk } from '../../../core/llm-adapter/types.js'
import type { CompactionState } from '../../../core/subagent/types.js'

vi.mock('../../../storage/todo/index.js', () => ({ TodoStore: class { async list() { return [] } } }))

function makeMessages(prefix: string, count: number): Message[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i + 1}`,
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `${prefix.toUpperCase()}_MSG_${i + 1} ` + 'padding detail text '.repeat(40),
    tokens: 200,
  }))
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

describe.each(['jsonl', 'sqlite'] as const)('%s installPrefixCompaction (prefix replace + live suffix retain)', backend => {
  let fixtureDir: string
  let history: ConversationHistory
  let seq = 0

  beforeEach(async () => {
    seq++
    const previous = getDb() as LocalSqliteProcessClient
    closeDb()
    await previous.whenClosed()
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), `aether-prefix-splice-${backend}-`))
    vi.stubEnv('DATA_DIR', path.join(fixtureDir, 'agent.db'))
    vi.stubEnv('HISTORY_BACKEND', backend)
    vi.stubEnv('AETHER_SQLITE_SCHEMA', 'full')
    await initDb()
    history = createConversationHistory()
  })

  afterEach(async () => {
    const current = getDb() as LocalSqliteProcessClient
    closeDb()
    await current.whenClosed()
    vi.unstubAllEnvs()
    fs.rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const makeCtx = (suffix = '') => ({
    tenantId: `tenant-${backend}-${seq}`,
    sessionId: `session-${backend}-${seq}${suffix}`,
  })

  const readHistory = (ctx: { tenantId: string; sessionId: string }) =>
    backend === 'jsonl'
      ? new JSONLConversationHistory().getFullHistory(ctx)
      : history.getFullHistory(ctx)

  it('installs a prepared prefix summary while preserving live suffix messages appended after snapshot', async () => {
    const ctx = makeCtx('-live')
    for (const msg of makeMessages('old', 6)) await history.append(msg, ctx)

    const preview = await history.previewCompression!(ctx, { keepRecentTokens: 450, force: true })
    expect(preview.anchor?.backend).toBe(backend)
    expect(preview.source.length).toBeGreaterThanOrEqual(2)

    // Foreground continues appending live suffix messages while background summarizes the prefix.
    const liveUser: Message = { id: 'live-u1', role: 'user', content: 'LIVE_SUFFIX_USER_1', tokens: 20 }
    const liveAssistant: Message = { id: 'live-a1', role: 'assistant', content: 'LIVE_SUFFIX_ASSISTANT_1', tokens: 20 }
    await history.append(liveUser, ctx)
    await history.append(liveAssistant, ctx)

    const result = await history.installPrefixCompaction!(ctx, {
      preview,
      summary: 'PREFIX_SUMMARY_V1 covering old messages.',
    })
    expect(result.installed).toBe(true)
    if (result.installed) {
      expect(result.suffixCount).toBeGreaterThanOrEqual(3) // original recent + 2 live suffix messages
      expect(result.postTokens).toBeLessThan(result.preTokens)
    }

    const loaded = await readHistory(ctx)
    expect(loaded[0].metadata?.isCompactSummary).toBe(true)
    expect(String(loaded[0].content)).toContain('PREFIX_SUMMARY_V1')
    expect(loaded.map(m => m.id).slice(-2)).toEqual(['live-u1', 'live-a1'])
    expect(loaded.some(m => m.id === 'old-1')).toBe(false)
  })

  it('supports consecutive prefix compactions without duplicating prior summaries', async () => {
    const ctx = makeCtx('-double')
    for (const msg of makeMessages('round1', 6)) await history.append(msg, ctx)

    const preview1 = await history.previewCompression!(ctx, { keepRecentTokens: 450, force: true })
    await history.append({ id: 'live-1', role: 'user', content: 'LIVE_1 ' + 'word '.repeat(50), tokens: 120 }, ctx)
    const res1 = await history.installPrefixCompaction!(ctx, { preview: preview1, summary: 'SUMMARY_ROUND_1' })
    expect(res1.installed).toBe(true)

    for (const msg of makeMessages('round2', 5)) await history.append(msg, ctx)
    const preview2 = await history.previewCompression!(ctx, { keepRecentTokens: 450, force: true })
    await history.append({ id: 'live-2', role: 'assistant', content: 'LIVE_2_FINAL', tokens: 20 }, ctx)
    const res2 = await history.installPrefixCompaction!(ctx, { preview: preview2, summary: 'SUMMARY_ROUND_2' })
    expect(res2.installed).toBe(true)

    const loaded = await readHistory(ctx)
    const summaries = loaded.filter(m => m.metadata?.isCompactSummary)
    expect(summaries).toHaveLength(1)
    expect(String(summaries[0].content)).toContain('SUMMARY_ROUND_2')
    expect(loaded.at(-1)?.id).toBe('live-2')
  })

  it('refuses installation if the captured prefix was mutated, cleared, microcompacted, or already compacted', async () => {
    // 1) Prefix mutated via edit
    const ctxEdit = makeCtx('-edit')
    for (const msg of makeMessages('ed', 6)) await history.append(msg, ctxEdit)
    const previewEdit = await history.previewCompression!(ctxEdit, { keepRecentTokens: 450, force: true })
    await history.updateMessageContent('ed-1', ctxEdit.tenantId, 'EDITED_PREFIX_CONTENT', 50)
    const editRes = await history.installPrefixCompaction!(ctxEdit, { preview: previewEdit, summary: 'STALE_EDIT_SUMMARY' })
    expect(editRes).toEqual({ installed: false, reason: 'prefix_mutated' })
    expect((await readHistory(ctxEdit)).some(m => m.metadata?.isCompactSummary)).toBe(false)

    // 2) Prefix mutated via microCompactToolResults
    const ctxMicro = makeCtx('-micro')
    await history.append({ id: 'm-u1', role: 'user', content: 'run tool ' + 'x '.repeat(80), tokens: 120 }, ctxMicro)
    await history.append({ id: 'm-a1', role: 'assistant', content: '', toolCall: { id: 'tc-old', name: 'read_file', args: { path: 'a.ts' } }, tokens: 60 }, ctxMicro)
    await history.append({ id: 'm-t1', role: 'tool', toolCallId: 'tc-old', content: 'LONG_TOOL_OUTPUT '.repeat(120), tokens: 350 }, ctxMicro)
    for (const msg of makeMessages('tail', 4)) await history.append(msg, ctxMicro)
    const previewMicro = await history.previewCompression!(ctxMicro, { keepRecentTokens: 450, force: true })
    await history.microCompactToolResults!(ctxMicro, { keepRecent: 0, maxChars: 100 })
    const microRes = await history.installPrefixCompaction!(ctxMicro, { preview: previewMicro, summary: 'STALE_MICRO_SUMMARY' })
    expect(microRes).toEqual({ installed: false, reason: 'prefix_mutated' })

    // 3) Session cleared
    const ctxClear = makeCtx('-clear')
    for (const msg of makeMessages('cl', 6)) await history.append(msg, ctxClear)
    const previewClear = await history.previewCompression!(ctxClear, { keepRecentTokens: 450, force: true })
    await history.clear(ctxClear, { tombstone: false })
    await history.append({ id: 'after-clear', role: 'user', content: 'FRESH', tokens: 10 }, ctxClear)
    const clearRes = await history.installPrefixCompaction!(ctxClear, { preview: previewClear, summary: 'STALE_CLEAR_SUMMARY' })
    expect(clearRes.installed).toBe(false)
    expect((await readHistory(ctxClear)).map(m => m.id)).toEqual(['after-clear'])

    // 4) Already compacted by another compaction
    const ctxDup = makeCtx('-dup')
    for (const msg of makeMessages('dp', 6)) await history.append(msg, ctxDup)
    const previewDup = await history.previewCompression!(ctxDup, { keepRecentTokens: 450, force: true })
    await history.compress!(ctxDup, async () => 'WINNING_SUMMARY', { keepRecentTokens: 450, force: true })
    const dupRes = await history.installPrefixCompaction!(ctxDup, { preview: previewDup, summary: 'LOSING_SUMMARY' })
    expect(dupRes).toEqual({ installed: false, reason: 'already_compacted' })
    expect(String((await readHistory(ctxDup))[0].content)).toContain('WINNING_SUMMARY')
  })
})

describe('ReActStrategy background prefix splice integration', () => {
  let fixtureDir: string

  beforeEach(async () => {
    const previous = getDb() as LocalSqliteProcessClient
    closeDb()
    await previous.whenClosed()
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-react-prefix-'))
    vi.stubEnv('DATA_DIR', path.join(fixtureDir, 'agent.db'))
    vi.stubEnv('HISTORY_BACKEND', 'jsonl')
    vi.stubEnv('LLM_SUMMARIZE_MODEL', '')
    vi.stubEnv('COMPRESS_THRESHOLD_RATIO', '0.92')
    vi.stubEnv('AETHER_PRECOMPACT_ENABLED', '1')
    vi.stubEnv('AETHER_PRECOMPACT_RATIO', '0.8')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    const current = getDb() as LocalSqliteProcessClient
    closeDb()
    await current.whenClosed()
    vi.unstubAllEnvs()
    fs.rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('starts pre-compaction at 80% during tool execution and silently splices at next iteration while retaining tool output', async () => {
    const location = { tenantId: 'react-prefix-tenant', sessionId: 'react-prefix-' + randomUUID() }
    const history = new JSONLConversationHistory()
    for (let i = 1; i <= 8; i++) {
      await history.append({
        id: `seed-${i}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `SEED_HISTORY_${i} ` + 'verified detail '.repeat(80),
      }, location)
    }

    const bgFinished = deferred()
    let completeCalls = 0
    let streamTurn = 0
    const states: CompactionState[] = []

    const llm: LLMAdapter = {
      model: 'fixture-main-model',
      provider: 'test',
      countTokens: () => 0,
      complete: vi.fn(async () => {
        completeCalls++
        try {
          return { content: '<summary>BACKGROUND_PREFIX_SUMMARY</summary>', promptTokens: 200, completionTokens: 20, finishReason: 'stop' as const }
        } finally {
          queueMicrotask(() => bgFinished.resolve())
        }
      }),
      stream: vi.fn(async function* (): AsyncGenerator<LLMStreamChunk> {
        streamTurn++
        if (streamTurn === 1) {
          yield {
            done: true,
            toolCalls: [{ id: 'tc-1', name: 'echo_step', args: JSON.stringify({ tag: 'ALPHA' }), index: 0 }],
            promptTokens: 16_800,
            completionTokens: 50,
          }
          return
        }
        yield { done: true, content: 'Finished cleanly after silent prefix splice.', promptTokens: 1_500, completionTokens: 20 }
      }),
    }

    const toolDef = {
      name: 'echo_step',
      description: 'Echoes a step payload',
      parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
      execute: async (args: Record<string, unknown>) => {
        await bgFinished.promise
        await new Promise(resolve => setTimeout(resolve, 15))
        return { status: 'succeeded', output: `TOOL_LIVE_RESULT_${String(args.tag)}` }
      },
    }

    const ctx = {
      ...location,
      rootRunId: 'root-' + location.sessionId,
      turnId: 'turn-' + location.sessionId,
      userMessageId: 'req-1',
      assistantMessageId: 'ans-1',
      workspaceDir: '.',
      toolProfile: 'code',
      modelCaps: { contextWindow: 20_000 },
      history,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      tools: {
        list: () => [toolDef],
        get: (name: string) => (name === 'echo_step' ? toolDef : undefined),
        execute: async (_name: string, args: Record<string, unknown>) => toolDef.execute(args),
      },
      runObserver: { onCompaction: vi.fn(async (state: CompactionState) => { states.push(state) }) },
    } as unknown as AgentContext

    const frames: string[] = []
    for await (const frame of new ReActStrategy(llm, { maxIterations: 4 }).run('Run echo_step once', ctx)) {
      frames.push(frame)
    }

    expect(frames.join('')).toContain('Finished cleanly after silent prefix splice.')
    expect(completeCalls).toBe(1)
    // Silent checkpoint splice must not block with a foreground 'running' notice.
    expect(states.some(s => s.phase === 'running')).toBe(false)

    const finalMessages = await new JSONLConversationHistory().getFullHistory(location)
    expect(finalMessages[0].metadata?.isCompactSummary).toBe(true)
    expect(String(finalMessages[0].content)).toContain('BACKGROUND_PREFIX_SUMMARY')
    expect(finalMessages.some(m => String(m.content).includes('TOOL_LIVE_RESULT_ALPHA'))).toBe(true)
  })

  it('awaits and splices an in-flight background pre-compaction when crossing the foreground threshold instead of cancelling', async () => {
    const location = { tenantId: 'react-inflight-tenant', sessionId: 'react-inflight-' + randomUUID() }
    const history = new JSONLConversationHistory()
    for (let i = 1; i <= 10; i++) {
      await history.append({
        id: `seed-${i}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `INFLIGHT_SEED_${i} ` + 'verified detail '.repeat(280),
      }, location)
    }

    const bgStarted = deferred()
    const releaseBg = deferred()
    let completeCalls = 0
    let streamTurn = 0
    const states: CompactionState[] = []

    const llm: LLMAdapter = {
      model: 'fixture-main-model',
      provider: 'test',
      countTokens: () => 0,
      complete: vi.fn(async () => {
        completeCalls++
        bgStarted.resolve()
        await releaseBg.promise
        return { content: '<summary>INFLIGHT_REUSED_PREFIX_SUMMARY</summary>', promptTokens: 200, completionTokens: 20, finishReason: 'stop' as const }
      }),
      stream: vi.fn(async function* (): AsyncGenerator<LLMStreamChunk> {
        streamTurn++
        if (streamTurn === 1) {
          yield {
            done: true,
            toolCalls: [{ id: 'tc-big', name: 'big_step', args: '{}', index: 0 }],
            promptTokens: 16_800,
            completionTokens: 50,
          }
          return
        }
        yield { done: true, content: 'Continued after awaiting inflight prefix splice.', promptTokens: 1_500, completionTokens: 20 }
      }),
    }

    const toolDef = {
      name: 'big_step',
      description: 'Produces a sizable result so next iteration crosses foreground threshold while background is still running',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        await bgStarted.promise
        // Return a large enough tool output so iteration 2 crosses 92% of 20k while background is still in flight.
        return { status: 'succeeded', output: 'LIVE_BIG_TOOL_RESULT ' + 'payload_token_block '.repeat(1800) }
      },
    }

    const ctx = {
      ...location,
      rootRunId: 'root-' + location.sessionId,
      turnId: 'turn-' + location.sessionId,
      userMessageId: 'req-inflight',
      assistantMessageId: 'ans-inflight',
      workspaceDir: '.',
      toolProfile: 'code',
      modelCaps: { contextWindow: 20_000 },
      history,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      tools: {
        list: () => [toolDef],
        get: (name: string) => (name === 'big_step' ? toolDef : undefined),
        execute: async (_name: string) => toolDef.execute(),
      },
      runObserver: {
        onCompaction: vi.fn(async (state: CompactionState) => {
          states.push(state)
          if (state.phase === 'running') queueMicrotask(() => releaseBg.resolve())
        }),
      },
    } as unknown as AgentContext

    const frames: string[] = []
    for await (const frame of new ReActStrategy(llm, { maxIterations: 4 }).run('Run big_step', ctx)) {
      frames.push(frame)
    }

    expect(frames.join('')).toContain('Continued after awaiting inflight prefix splice.')
    // Must reuse the single in-flight pre-compaction call rather than cancelling and issuing a second one.
    expect(completeCalls).toBe(1)
    expect(states.map(s => s.phase)).toEqual(['running', 'succeeded'])

    const finalMessages = await new JSONLConversationHistory().getFullHistory(location)
    expect(finalMessages[0].metadata?.isCompactSummary).toBe(true)
    expect(String(finalMessages[0].content)).toContain('INFLIGHT_REUSED_PREFIX_SUMMARY')
    expect(finalMessages.some(m => String(m.content).includes('LIVE_BIG_TOOL_RESULT'))).toBe(true)
  })
})
