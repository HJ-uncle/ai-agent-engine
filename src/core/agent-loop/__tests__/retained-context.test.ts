import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '../../agent-context/index.js'
import { JSONLConversationHistory } from '../../../storage/conversation/jsonl-history.js'
import {
  collectRetainedContext,
  expandRetainedContextMessages,
  storedRetainedContext,
} from '../retained-context.js'
import { ReActStrategy } from '../react.js'
import type { AgentContext } from '../../agent-context/types.js'
import type { LLMAdapter } from '../../llm-adapter/types.js'

const tempDirs: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('compaction retained context (Codex-aligned verbatim user + verified ask_user retention)', () => {
  it('retains user messages verbatim newest-first within budget, strips transient turn wrappers, and preserves chronological order', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'HARD_CONSTRAINT: never delete production tables.' },
      { id: 'a1', role: 'assistant', content: 'Understood.' },
      {
        id: 'u2',
        role: 'user',
        content: [
          'Keep API response backward-compatible.',
          '<!--aether-delivery:v1-->\ninternal delivery notice\n<!--/aether-delivery-->',
          '[Turn runtime context]\n{"profile":"general"}',
        ].join('\n\n'),
      },
      {
        id: 'u-ctrl',
        role: 'user',
        content: 'Synthetic controller wake',
        metadata: { collaborationDelivery: { source: 'user-controller' } },
      },
      {
        id: 'u3',
        role: 'user',
        content: [
          { type: 'text', text: 'Match the screenshot spacing.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(5000) } },
        ],
      },
    ]

    const retained = collectRetainedContext(messages, { maxUserTokens: 20_000 })
    expect(retained).toBeDefined()
    expect(retained!.userMessages.map(m => m.id)).toEqual(['u1', 'u2', 'u3'])
    expect(retained!.userMessages[0].content).toBe('HARD_CONSTRAINT: never delete production tables.')
    expect(retained!.userMessages[1].content).toBe('Keep API response backward-compatible.')
    expect(retained!.userMessages[2].content).toContain('Match the screenshot spacing.')
    expect(retained!.userMessages[2].content).not.toContain('data:image/png;base64')
  })

  it('truncates an oversized user message head+tail instead of overflowing the budget and prioritizes newest messages', () => {
    const messages: Message[] = [
      { id: 'u-old', role: 'user', content: 'Very old prompt ' + 'x'.repeat(2000) },
      {
        id: 'u-huge',
        role: 'user',
        content: 'HEAD_REQUIREMENT=strict-mode\n' + 'middle log line\n'.repeat(800) + '\nTAIL_CORRECTION=keep-utf8',
      },
      { id: 'u-new', role: 'user', content: 'Final confirmation: ship v2.' },
    ]

    const retained = collectRetainedContext(messages, { maxUserTokens: 320 })
    expect(retained).toBeDefined()
    // Newest message fits verbatim; u-huge gets head+tail middle truncation; u-old is dropped by budget.
    expect(retained!.userMessages.map(m => m.id)).toEqual(['u-huge', 'u-new'])
    expect(retained!.userMessages[0].truncated).toBe(true)
    expect(retained!.userMessages[0].content).toContain('HEAD_REQUIREMENT=strict-mode')
    expect(retained!.userMessages[0].content).toContain('TAIL_CORRECTION=keep-utf8')
    expect(retained!.userMessages[0].content).toContain('search_history')
    expect(retained!.userMessages[1]).toEqual({ id: 'u-new', content: 'Final confirmation: ship v2.' })
  })

  it('extracts verified ask_user confirmations (with matched option descriptions) and skips pending/failed ones', () => {
    const messages: Message[] = [
      {
        id: 'a-ask-1',
        role: 'assistant',
        content: '',
        toolCall: {
          id: 'call-ask-1',
          name: 'ask_user',
          args: {
            question: '选择数据库迁移策略',
            options: [
              { label: '方案 A', description: '双写平滑迁移，零停机' },
              { label: '方案 B', description: '停机一次性切换' },
            ],
          },
        },
      },
      {
        id: 't-ask-1',
        role: 'tool',
        toolCallId: 'call-ask-1',
        toolName: 'ask_user',
        content: '方案 A',
        metadata: { status: 'succeeded', success: true },
      },
      {
        id: 'a-ask-pending',
        role: 'assistant',
        content: '',
        toolCall: { id: 'call-ask-pending', name: 'ask_user', args: { question: '待定问题' } },
      },
      {
        id: 't-ask-pending',
        role: 'tool',
        toolCallId: 'call-ask-pending',
        toolName: 'ask_user',
        content: '提问请求已发出，等待用户选择。',
      },
      {
        id: 'a-ask-batch',
        role: 'assistant',
        content: '',
        toolCall: {
          id: 'call-ask-batch',
          name: 'ask_user',
          args: {
            questions: [
              { header: '认证', question: '是否开启 SSO？', options: [{ label: '开启', description: '接入企业 OIDC' }] },
              { header: '日志', question: '保留天数？' },
            ],
          },
        },
      },
      {
        id: 't-ask-batch',
        role: 'tool',
        toolCallId: 'call-ask-batch',
        toolName: 'ask_user',
        content: '开启；保留 30 天',
      },
    ]

    const retained = collectRetainedContext(messages)
    expect(retained).toBeDefined()
    expect(retained!.confirmations).toHaveLength(2)
    expect(retained!.confirmations[0]).toEqual({
      toolCallId: 'call-ask-1',
      question: '选择数据库迁移策略 (方案 A: 双写平滑迁移，零停机)',
      answer: '方案 A',
    })
    expect(retained!.confirmations[1].toolCallId).toBe('call-ask-batch')
    expect(retained!.confirmations[1].question).toContain('[认证] 是否开启 SSO？ (开启: 接入企业 OIDC)')
    expect(retained!.confirmations[1].answer).toBe('开启；保留 30 天')
  })

  it('carries forward retained user messages and confirmations across multiple consecutive compactions without drift', () => {
    const round1 = collectRetainedContext([
      { id: 'u1', role: 'user', content: 'Rule 1: never touch billing.ts' },
      { id: 'a1', role: 'assistant', content: '', toolCall: { id: 'ask-1', name: 'ask_user', args: { question: '部署环境？' } } },
      { id: 't1', role: 'tool', toolCallId: 'ask-1', toolName: 'ask_user', content: 'staging' },
    ])
    expect(round1).toBeDefined()

    // Second compaction only sees prior summary + new messages.
    const round2 = collectRetainedContext([
      {
        id: 'sum-1',
        role: 'system',
        content: '【历史上下文摘要】v1 summary',
        metadata: { isCompactSummary: true, retainedContext: round1 },
      },
      { id: 'u2', role: 'user', content: 'Rule 2: preserve SQLite backwards compatibility.' },
    ])
    expect(round2).toBeDefined()
    expect(round2!.userMessages.map(m => m.id)).toEqual(['u1', 'u2'])
    expect(round2!.userMessages[0].content).toBe('Rule 1: never touch billing.ts')
    expect(round2!.confirmations).toEqual([
      { toolCallId: 'ask-1', question: '部署环境？', answer: 'staging' },
    ])
  })

  it('persists retained context in JSONL compaction, respects archive edits/deletes, and projects verbatim role=user messages to ReActStrategy', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'retained-ctx-'))
    tempDirs.push(dir)
    vi.stubEnv('AETHER_CONVERSATIONS_DIR', dir)
    const store = new JSONLConversationHistory()
    const baseCtx = { tenantId: 't1', sessionId: 's1' }

    await store.append({ id: 'u1', role: 'user', content: 'Original rule: no telemetry.' }, baseCtx)
    await store.append({ id: 'u-del', role: 'user', content: 'SECRET_TO_DELETE=999' }, baseCtx)
    await store.append({
      id: 'a-ask',
      role: 'assistant',
      content: '',
      toolCall: {
        id: 'ask-deploy',
        name: 'ask_user',
        args: {
          question: '确认发布渠道？',
          options: [{ label: 'Canary', description: '灰度 5% 流量' }],
        },
      },
    }, baseCtx)
    await store.append({
      id: 't-ask',
      role: 'tool',
      toolCallId: 'ask-deploy',
      toolName: 'ask_user',
      content: 'Canary',
      metadata: { status: 'succeeded', success: true },
    }, baseCtx)
    await store.append({ id: 'a-big', role: 'assistant', content: 'Detailed analysis ' + 'w'.repeat(4000) }, baseCtx)
    await store.append({ id: 'u-live', role: 'user', content: 'Proceed with implementation.' }, baseCtx)

    // Edit u1 and delete u-del before compaction.
    await store.updateMessageContent('u1', 't1', 'Edited rule: strict offline mode only.', 12)
    await store.deleteMessage('u-del', 't1')

    await store.compress(baseCtx, async () => 'Short summary without repeating every rule.', 1)

    // 1. Storage-layer full history stays clean: [summaryMsg, u-live] only.
    const stored = await store.getFullHistory(baseCtx)
    expect(stored.map(m => m.role)).toEqual(['system', 'user'])
    expect(stored[1].id).toBe('u-live')
    const retained = storedRetainedContext(stored[0].metadata?.retainedContext)
    expect(retained).toBeDefined()
    expect(retained!.userMessages).toEqual([{ id: 'u1', content: 'Edited rule: strict offline mode only.' }])
    expect(retained!.confirmations).toEqual([
      { toolCallId: 'ask-deploy', question: '确认发布渠道？ (Canary: 灰度 5% 流量)', answer: 'Canary' },
    ])

    // 2. Direct expansion deduplicates live suffix messages and keeps user role boundary intact.
    const expanded = expandRetainedContextMessages(stored)
    expect(expanded.map(m => m.role)).toEqual(['system', 'user', 'user', 'user'])
    expect(String(expanded[1].content)).toContain('Edited rule: strict offline mode only.')
    expect(String(expanded[1].content)).not.toContain('SECRET_TO_DELETE')
    expect(String(expanded[2].content)).toContain('Canary')
    expect(expanded[3].id).toBe('u-live')

    // 3. ReActStrategy outbound LLM request receives expanded verbatim user messages + verified confirmations.
    let outbound: Message[] = []
    const llm: LLMAdapter = {
      provider: 'openai',
      model: 'mock-model',
      countTokens: vi.fn((text: string) => Math.ceil(text.length / 4)),
      complete: vi.fn(async () => ({ content: 'ok', promptTokens: 10, completionTokens: 5, finishReason: 'stop' as const })),
      stream: vi.fn(async function* (messages) {
        outbound = messages
        yield { done: true, content: 'Implemented offline Canary build.' }
      }),
    }
    const loop = new ReActStrategy(llm, { maxIterations: 2 })
    const reactCtx = {
      tenantId: 't1',
      sessionId: 's1',
      runId: 'run-1',
      systemPrompt: 'You are a coding assistant.',
      modelCaps: { contextWindow: 128_000 },
      tokenBudget: 128_000,
      history: store,
      tools: {
        has: () => false,
        list: () => [],
        execute: vi.fn(async () => ({ success: true, output: '' })),
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    } as unknown as AgentContext

    for await (const _chunk of loop.run(null, reactCtx)) {
      // consume stream
    }

    const userTexts = outbound.filter(m => m.role === 'user').map(m => String(m.content))
    expect(userTexts.some(t => t.includes('Edited rule: strict offline mode only.'))).toBe(true)
    expect(userTexts.some(t => t.includes('确认发布渠道？') && t.includes('Canary'))).toBe(true)
    expect(userTexts.some(t => t.includes('Proceed with implementation.'))).toBe(true)
    expect(userTexts.some(t => t.includes('SECRET_TO_DELETE'))).toBe(false)
    // Verify user text was NOT elevated into the system summary message.
    const systemTexts = outbound.filter(m => m.role === 'system').map(m => String(m.content))
    expect(systemTexts.some(t => t.includes('Edited rule: strict offline mode only.'))).toBe(false)
  })

  it('also retains verbatim user messages and verified confirmations via installPrefixCompaction', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'retained-prefix-'))
    tempDirs.push(dir)
    vi.stubEnv('AETHER_CONVERSATIONS_DIR', dir)
    const store = new JSONLConversationHistory()
    const baseCtx = { tenantId: 't1', sessionId: 's-prefix' }

    await store.append({ id: 'u1', role: 'user', content: 'Prefix constraint: keep zero external deps.' }, baseCtx)
    await store.append({
      id: 'a-ask',
      role: 'assistant',
      content: '',
      toolCall: { id: 'ask-fmt', name: 'ask_user', args: { question: '输出格式？' } },
    }, baseCtx)
    await store.append({
      id: 't-ask',
      role: 'tool',
      toolCallId: 'ask-fmt',
      toolName: 'ask_user',
      content: 'Markdown',
      metadata: { status: 'succeeded', success: true },
    }, baseCtx)
    await store.append({ id: 'a1', role: 'assistant', content: 'Long analysis ' + 'z'.repeat(3000) }, baseCtx)
    await store.append({ id: 'u2', role: 'user', content: 'Continue next step.' }, baseCtx)

    const preview = await store.previewCompression(baseCtx, { keepRecentTokens: 50 })
    expect(preview.anchor).toBeDefined()
    const installed = await store.installPrefixCompaction(baseCtx, { preview, summary: 'Prefix summary.' })
    expect(installed.installed).toBe(true)

    const stored = await store.getFullHistory(baseCtx)
    const retained = storedRetainedContext(stored[0].metadata?.retainedContext)
    expect(retained?.userMessages).toEqual([{ id: 'u1', content: 'Prefix constraint: keep zero external deps.' }])
    expect(retained?.confirmations).toEqual([{ toolCallId: 'ask-fmt', question: '输出格式？', answer: 'Markdown' }])
  })
})
