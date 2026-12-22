import { CompactionScheduler } from '../compaction-scheduler.js'
import { vi, onTestFinished } from 'vitest'
import { ReActStrategy, truncateToolOutput } from '../react.js'
import type { AgentContext, Message } from '../../agent-context/index.js'
import type { LLMAdapter, LLMResponse } from '../../llm-adapter/index.js'
import { largeNativePng } from '../../utils/__tests__/fixtures/native-image.js'
import { imageToolFramePayload } from '../../utils/multimodal-context.js'

it('publishes and persists every command file receipt with its original launch identity even on failure', async () => {
  const changes = [
    { id: 'change-a', path: 'a.txt', kind: 'write', toolCallId: 'original-launch', source: 'command-observation', requiresExplicitRevert: true },
    { id: 'change-b', path: 'b.txt', kind: 'delete', toolCallId: 'original-launch', source: 'command-observation', requiresExplicitRevert: true },
  ]
  const llm = makeLLMAdapter([
    { content: '', toolCalls: [{ id: 'inspect-job', name: 'command_output', args: { jobId: 'job' } }], promptTokens: 1, completionTokens: 1, finishReason: 'tool_calls' },
    { content: 'The failed command left two changes for review.', promptTokens: 1, completionTokens: 1, finishReason: 'stop' },
  ])
  const ctx = makeCtx()
  vi.mocked(ctx.tools.has).mockReturnValue(true)
  vi.mocked(ctx.tools.list).mockReturnValue([{ name: 'command_output', description: 'Read command output', parameters: { type: 'object' } }])
  vi.mocked(ctx.tools.execute).mockResolvedValue({ success: false, output: 'command failed after changes', changes })
  const frames: string[] = []
  for await (const frame of new ReActStrategy(llm).run('Inspect command progress', ctx)) frames.push(frame)
  const receipts = frames.filter(frame => frame.startsWith('\x00__file_change__')).map(frame => JSON.parse(frame.slice('\x00__file_change__'.length)))
  expect(receipts).toEqual(changes)
  const tool = vi.mocked(ctx.history.append).mock.calls.map(([message]) => message).find(message => message.role === 'tool')
  expect(tool?.metadata?.changes).toEqual(changes)
  expect(tool?.toolCallId).toBe('inspect-job')
})

// ─── Helper ───────────────────────────────────────────────────────────────────

async function collectYields(iterable: AsyncIterable<string>): Promise<string[]> {
  const results: string[] = []
  for await (const chunk of iterable) {
    // 过滤所有 \x00__xxx__ 控制帧（含旧版与新版协议别名）
    if (chunk.startsWith('\x00__')) continue
    results.push(chunk)
  }
  return results
}

// ─── Factory helpers ──────────────────────────────────────────────────────────

function makeLLMAdapter(responses: LLMResponse[]): LLMAdapter {
  let callIndex = 0
  return {
    provider: 'mock',
    model: 'mock-model',
    stream: vi.fn().mockImplementation(async function* () {
      const response = responses[callIndex]
      callIndex = Math.min(callIndex + 1, responses.length - 1)
      
      const chunk: any = {
        done: true,
        content: response.content,
        reasoningContent: response.reasoningContent,
        promptTokens: response.promptTokens,
        completionTokens: response.completionTokens,
        finishReason: response.finishReason,
      }
      
      if (response.toolCalls && response.toolCalls.length > 0) {
        chunk.toolCalls = response.toolCalls.map(tc => ({
          id: tc.id,
          name: tc.name,
          args: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args),
          index: 0
        }))
      }
      
      yield chunk
    }),
    complete: vi.fn(),
    countTokens: vi.fn().mockReturnValue(10),
  } as unknown as LLMAdapter
}

function makeCtx(overrides: Partial<AgentContext> = {}): AgentContext {
  const historyMessages: Message[] = []

  return {
    tenantId: 'tenant-1',
    sessionId: 'session-1',
    workspaceDir: '/tmp',
    tokenBudget: 100_000,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as AgentContext['logger'],
    history: {
      append: vi.fn().mockImplementation(async (msg: Message) => {
        historyMessages.push(msg)
      }),
      getHistory: vi.fn().mockImplementation(async () => [...historyMessages]),
      clear: vi.fn().mockResolvedValue(undefined),
      summarize: vi.fn().mockResolvedValue(undefined),
      getTokenCount: vi.fn().mockResolvedValue(0),
      getRawTokenCount: vi.fn().mockResolvedValue(0),
    },
    tools: {
      register: vi.fn(),
      unregister: vi.fn(),
      list: vi.fn().mockReturnValue([]),
      execute: vi.fn().mockResolvedValue({ success: true, output: 'tool result' }),
      has: vi.fn().mockReturnValue(false),
    },
    memory: {
      remember: vi.fn(),
      recall: vi.fn(),
      list: vi.fn(),
      forget: vi.fn(),
    },
    ...overrides,
  } as unknown as AgentContext
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ReActStrategy', () => {
  // ── 1. Direct answer (no tool calls) ────────────────────────────────────────
  it('yields final answer directly when LLM returns stop with no tool calls', async () => {
    const llm = makeLLMAdapter([
      {
        content: 'The answer is 42.',
        promptTokens: 10,
        completionTokens: 5,
        finishReason: 'stop',
      },
    ])

    const strategy = new ReActStrategy(llm, { maxIterations: 5 })
    const ctx = makeCtx()

    const results = await collectYields(strategy.run('What is the answer?', ctx))

    expect(results.join('')).toBe('The answer is 42.')
    expect(llm.stream).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ unboundedOutput: true }))
    const options = vi.mocked(llm.stream).mock.calls[0][1]!
    expect(options.maxTokens).toBeGreaterThan(16_384)
    expect(options.maxTokens! + options.requestInputTokenEstimate!).toBe(100_000)
    expect(llm.stream).toHaveBeenCalledTimes(1)
  })

  it('appends user message and final assistant message to history on direct answer', async () => {
    const llm = makeLLMAdapter([
      {
        content: 'Hello!',
        promptTokens: 5,
        completionTokens: 2,
        finishReason: 'stop',
      },
    ])

    const strategy = new ReActStrategy(llm, { maxIterations: 5 })
    const ctx = makeCtx()

    await collectYields(strategy.run('Hi', ctx))

    expect(ctx.history.append).toHaveBeenCalledTimes(2)
    const calls = (ctx.history.append as ReturnType<typeof vi.fn>).mock.calls
    expect(calls[0][0]).toMatchObject({ role: 'user', content: 'Hi' })
    expect(calls[1][0]).toMatchObject({ role: 'assistant', content: 'Hello!' })
  })

  // ── 2. Tool call followed by final answer ────────────────────────────────────
  it('executes tool call and then yields final answer', async () => {
    const toolCallResponse: LLMResponse = {
      content: '',
      toolCalls: [{ id: 'call-1', name: 'calculator', args: { expression: '2+2' } }],
      promptTokens: 20,
      completionTokens: 10,
      finishReason: 'tool_calls',
    }
    const finalResponse: LLMResponse = {
      content: 'The result is 4.',
      promptTokens: 30,
      completionTokens: 8,
      finishReason: 'stop',
    }

    const llm = makeLLMAdapter([toolCallResponse, finalResponse])
    const ctx = makeCtx({
      tools: {
        register: vi.fn(),
        unregister: vi.fn(),
        list: vi.fn().mockReturnValue([
          {
            name: 'calculator',
            description: 'Evaluates math expressions',
            parameters: { type: 'object', properties: {} },
          },
        ]),
        execute: vi.fn().mockResolvedValue({ success: true, output: '4' }),
        has: vi.fn().mockReturnValue(true),
      } as unknown as AgentContext['tools'],
    })

    const strategy = new ReActStrategy(llm, { maxIterations: 5 })
    const results = await collectYields(strategy.run('What is 2+2?', ctx))

    expect(results.join('')).toBe('The result is 4.')
    expect(llm.stream).toHaveBeenCalledTimes(2)
    expect(ctx.tools.execute).toHaveBeenCalledWith(
      'calculator',
      { expression: '2+2' },
      expect.objectContaining({ tenantId: ctx.tenantId, sessionId: ctx.sessionId, currentToolCallId: 'call-1' }),
    )
  })

  it('appends assistant + tool + final messages to history on tool call flow', async () => {
    const llm = makeLLMAdapter([
      {
        content: '',
        toolCalls: [{ id: 'tc-1', name: 'search', args: { query: 'test' } }],
        promptTokens: 10,
        completionTokens: 5,
        finishReason: 'tool_calls',
      },
      {
        content: 'Search done.',
        promptTokens: 15,
        completionTokens: 3,
        finishReason: 'stop',
      },
    ])

    const ctx = makeCtx({
      tools: {
        register: vi.fn(),
        unregister: vi.fn(),
        list: vi.fn().mockReturnValue([
          { name: 'search', description: 'Search', parameters: { type: 'object' } },
        ]),
        execute: vi.fn().mockResolvedValue({ success: true, output: 'results' }),
        has: vi.fn().mockReturnValue(true),
      } as unknown as AgentContext['tools'],
    })

    const strategy = new ReActStrategy(llm, { maxIterations: 5 })
    await collectYields(strategy.run('Search for test', ctx))

    const appendCalls = (ctx.history.append as ReturnType<typeof vi.fn>).mock.calls
    // user, assistant (with toolCall), tool result, final assistant
    expect(appendCalls).toHaveLength(4)
    expect(appendCalls[0][0]).toMatchObject({ role: 'user' })
    expect(appendCalls[1][0]).toMatchObject({ role: 'assistant' })
    expect(appendCalls[1][0].toolCall).toBeDefined()
    expect(appendCalls[2][0]).toMatchObject({ role: 'tool', toolCallId: 'tc-1', toolName: 'search' })
    expect(appendCalls[3][0]).toMatchObject({ role: 'assistant', content: 'Search done.' })
  })

  // ── 3. Max iterations exceeded ───────────────────────────────────────────────
  it('yields max-iterations error message when tool calls loop forever', async () => {
    // LLM always returns tool call → never reaches final answer
    const alwaysToolCall: LLMResponse = {
      content: '',
      toolCalls: [{ id: 'tc-loop', name: 'looper', args: {} }],
      promptTokens: 5,
      completionTokens: 5,
      finishReason: 'tool_calls',
    }

    const llm = makeLLMAdapter(Array(5).fill(alwaysToolCall))
    const ctx = makeCtx({
      tools: {
        register: vi.fn(),
        unregister: vi.fn(),
        list: vi.fn().mockReturnValue([
          { name: 'looper', description: 'Loops', parameters: { type: 'object' } },
        ]),
        execute: vi.fn().mockResolvedValue({ success: true, output: 'looping' }),
        has: vi.fn().mockReturnValue(true),
      } as unknown as AgentContext['tools'],
    })

    const strategy = new ReActStrategy(llm, { maxIterations: 3, finalizeOnLimit: false })
    const results = await collectYields(strategy.run('Loop forever', ctx))

    expect(results).toHaveLength(1)
    expect(results[0]).toContain('达到步数上限')
    expect(llm.stream).toHaveBeenCalledTimes(3)
  })

  // ── 3b. Explicit maxIterations must not be amplified by Superpower mode ────
  // Regression guard (openspec change: superpower-methodology-and-tiers, 任务 11.2)：
  // subagent 等调用方会显式传 maxSteps→maxIterations，一旦被 max 模式 ×4 放大，
  // 子代理会跑出预期边界。显式值必须原样使用。
  it('respects explicit maxIterations even under SUPERPOWER_MODE=max', async () => {
    const prev = process.env.SUPERPOWER_MODE
    process.env.SUPERPOWER_MODE = 'max'
    try {
      const alwaysToolCall: LLMResponse = {
        content: '',
        toolCalls: [{ id: 'tc-loop', name: 'looper', args: {} }],
        promptTokens: 5,
        completionTokens: 5,
        finishReason: 'tool_calls',
      }
      const llm = makeLLMAdapter(Array(20).fill(alwaysToolCall))
      const ctx = makeCtx({
        tools: {
          register: vi.fn(),
          unregister: vi.fn(),
          list: vi.fn().mockReturnValue([
            { name: 'looper', description: 'Loops', parameters: { type: 'object' } },
          ]),
          execute: vi.fn().mockResolvedValue({ success: true, output: 'looping' }),
          has: vi.fn().mockReturnValue(true),
        } as unknown as AgentContext['tools'],
      })

      const strategy = new ReActStrategy(llm, { maxIterations: 3 })
      const results = await collectYields(strategy.run('Loop', ctx))

      // 若 Superpower 放大了显式 cap，llm.complete 会被调用 12 次（3×4）；
      // 现在必须维持 3 次，且默认在最后一步进入软收尾。
      expect(llm.stream).toHaveBeenCalledTimes(3)
      expect(results.join('')).toContain('达到步数上限')
    } finally {
      if (prev === undefined) delete process.env.SUPERPOWER_MODE
      else process.env.SUPERPOWER_MODE = prev
    }
  })

  // ── 4. Token budget exhausted ────────────────────────────────────────────────
  it('yields truncation message when token budget is exhausted before LLM call', async () => {
    const llm = makeLLMAdapter([
      {
        content: 'Should not be reached.',
        promptTokens: 0,
        completionTokens: 0,
        finishReason: 'stop',
      },
    ])

    // getTokenCount returns a value >= tokenBudget
    const ctx = makeCtx({ tokenBudget: 100 })
    ;(ctx.history.getHistory as ReturnType<typeof vi.fn>).mockResolvedValue([
      { role: 'user', content: 'huge input', tokens: 200 }
    ])

    const strategy = new ReActStrategy(llm, { maxIterations: 5 })
    const results = await collectYields(strategy.run('Any input', ctx))

    expect(results).toHaveLength(1)
    expect(results[0]).toContain('[Response truncated: token budget exceeded]')
    expect(llm.stream).not.toHaveBeenCalled()
  })

  // ── 5. LLM error is caught and yielded ──────────────────────────────────────
  it('yields error message when LLM complete() throws', async () => {
    const llm: LLMAdapter = {
      provider: 'mock',
      model: 'mock-model',
      stream: vi.fn().mockImplementation(async function* () {
        throw new Error('Network timeout')
      }),
      complete: vi.fn(),
      countTokens: vi.fn().mockReturnValue(0),
    } as unknown as LLMAdapter

    const strategy = new ReActStrategy(llm, { maxIterations: 5 })
    const ctx = makeCtx()

    const results = await collectYields(strategy.run('What time is it?', ctx))

    expect(results).toHaveLength(1)
    expect(results[0]).toContain('[Error: LLM call failed - Network timeout]')
  })

  it('reports the gateway inspection rejection without replaying a failed model call', async () => {
    const raw = '400 event:error\ndata:{"request_id":"abc00123-0000-4000-8000-000000000001","code":"DataInspectionFailed","message":"Input data may contain inappropriate content."}\n'
    const llm = makeLLMAdapter([])
    vi.mocked(llm.stream).mockImplementation(async function* () { throw Object.assign(new Error(raw), { status: 400 }) })
    const ctx = makeCtx()
    const onOutcome = vi.fn(); ctx.runObserver = { onOutcome }
    const text = (await collectYields(new ReActStrategy(llm, { maxIterations: 5 }).run('继续', ctx))).join('')
    expect(onOutcome).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', stopReason: 'provider_error', error: {
      code: 'DATA_INSPECTION_FAILED', retryable: false, message: expect.stringContaining('abc00123-0000-4000-8000-000000000001') } }))
    expect(text).toContain('内容审核'); expect(text).not.toContain('event:error')
    expect(llm.stream).toHaveBeenCalledTimes(1)
  })

  // ── 6. Tool execution error is captured gracefully ───────────────────────────
  it('captures tool execution errors and adds them to history as tool messages', async () => {
    const llm = makeLLMAdapter([
      {
        content: '',
        toolCalls: [{ id: 'fail-1', name: 'broken_tool', args: {} }],
        promptTokens: 10,
        completionTokens: 5,
        finishReason: 'tool_calls',
      },
      {
        content: 'I encountered an error.',
        promptTokens: 15,
        completionTokens: 5,
        finishReason: 'stop',
      },
    ])

    const ctx = makeCtx({
      tools: {
        register: vi.fn(),
        unregister: vi.fn(),
        list: vi.fn().mockReturnValue([
          { name: 'broken_tool', description: 'Broken', parameters: { type: 'object' } },
        ]),
        execute: vi.fn().mockRejectedValue(new Error('Tool crashed')),
        has: vi.fn().mockReturnValue(true),
      } as unknown as AgentContext['tools'],
    })

    const strategy = new ReActStrategy(llm, { maxIterations: 5 })
    const results = await collectYields(strategy.run('Use broken tool', ctx))

    // Should still complete (second LLM call returns final answer)
    expect(results.join('')).toContain('I encountered an error.')

    // Tool message should contain the error text
    const appendCalls = (ctx.history.append as ReturnType<typeof vi.fn>).mock.calls
    const toolMsg = appendCalls.find((c: unknown[]) => (c[0] as Message).role === 'tool')
    expect(toolMsg).toBeDefined()
    expect(toolMsg![0].content).toContain('Tool error: Tool crashed')
  })

  it('bounds oversized Code tool results before they re-enter the model context', async () => {
    const llm = makeLLMAdapter([
      {
        content: '',
        toolCalls: [{ id: 'huge-1', name: 'execute_cmd', args: { command: 'build' } }],
        promptTokens: 10,
        completionTokens: 5,
        finishReason: 'tool_calls',
      },
      { content: '继续处理。', promptTokens: 20, completionTokens: 4, finishReason: 'stop' },
    ])
    const ctx = makeCtx({
      toolProfile: 'code',
      tools: {
        register: vi.fn(),
        unregister: vi.fn(),
        list: vi.fn().mockReturnValue([{ name: 'execute_cmd', description: 'run', parameters: { type: 'object' } }]),
        execute: vi.fn().mockResolvedValue({ success: true, output: 'x'.repeat(200_000) }),
        has: vi.fn().mockReturnValue(true),
      } as unknown as AgentContext['tools'],
    })

    await collectYields(new ReActStrategy(llm, { maxIterations: 3 }).run('执行构建', ctx))

    const toolMessage = (ctx.history.append as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => call[0] as Message)
      .find((message) => message.role === 'tool')
    expect(toolMessage).toBeDefined()
    expect(typeof toolMessage?.content).toBe('string')
    expect((toolMessage?.content as string).length).toBeLessThanOrEqual(64 * 1024)
    expect(toolMessage?.content).toContain('[truncated')
  })

  it('keeps a valid image data URL for the multimodal adapter', () => {
    const raw = JSON.stringify({
      filename: 'diagram.png', mimeType: 'image/png', size: 2_000_000,
      dataUrl: `data:image/png;base64,${'A'.repeat(200_000)}`, hasDataUrl: true,
    })
    const compact = truncateToolOutput(raw, 1_024)
    expect(JSON.parse(compact)).toMatchObject({ filename: 'diagram.png', mimeType: 'image/png', size: 2_000_000,
      hasDataUrl: true, dataUrl: expect.stringMatching(/^data:image\/png;base64,/) })
  })

  it('does not let a fake hasDataUrl marker bypass the transcript cap', () => {
    const raw = JSON.stringify({ hasDataUrl: true, dataUrl: `not-an-image-${'x'.repeat(200_000)}` })
    const compact = truncateToolOutput(raw, 1_024)
    expect(compact.length).toBeLessThanOrEqual(1_024)
    expect(JSON.parse(compact)).toMatchObject({ hasDataUrl: false, dataUrlStripped: true })
    expect(JSON.parse(compact).dataUrl).toBeUndefined()
  })

  it('retains verified document page identity in large-image history and bounded stream receipts', () => {
    const dataUrl = largeNativePng().url, sha256 = 'a'.repeat(64)
    const identity = { sessionId: 'work-render-session', path: 'D:/work/review.pptx', sha256,
      page: 2, pageCount: 8, renderer: 'aether-pptx-to-html-1.1.2' }
    const fileVersion = { path: identity.path, expectedHash: `sha256:${sha256}`, encoding: 'binary-or-non-utf8', lineEnding: 'none', utf8Bom: false }
    const raw = JSON.stringify({ ...identity, filename: 'review.pptx · 第 2/8 页', fileVersion,
      expectedHash: fileVersion.expectedHash, mimeType: 'image/png', dataUrl, hasDataUrl: true, unrelatedLog: 'x'.repeat(200_000) })
    const compact = JSON.parse(truncateToolOutput(raw, 4_000))
    expect(compact).toMatchObject({ ...identity, fileVersion, dataUrl })
    expect(compact.unrelatedLog).toBeUndefined()
    const frame = JSON.parse(imageToolFramePayload({ toolCallId: 'render-2', output: JSON.stringify(compact) }, 4_000)!)
    expect(JSON.parse(frame.output)).toMatchObject({ ...identity, fileVersion, retainedInHistory: true, omittedFromStream: true })
    expect(JSON.parse(frame.output).dataUrl).toBeUndefined()
    for (const override of [{ page: 9 }, { sessionId: '' }, { path: 'D:/work/../review.pptx' },
      { sha256: 'b'.repeat(64) }, { expectedHash: `sha256:${'b'.repeat(64)}` }, { renderer: 'x'.repeat(129) }]) {
      const invalid = JSON.parse(truncateToolOutput(JSON.stringify({ ...JSON.parse(raw), ...override }), 4_000))
      expect(invalid.page).toBeUndefined()
      expect(invalid.sessionId).toBeUndefined()
      expect(invalid.dataUrl).toBe(dataUrl)
    }
  })

  // ── 7. systemPrompt and temperature are forwarded to LLM ────────────────────
  it('preserves caller system instructions and temperature in the composed stream request', async () => {
    const llm = makeLLMAdapter([
      {
        content: 'Done.',
        promptTokens: 5,
        completionTokens: 2,
        finishReason: 'stop',
      },
    ])

    const strategy = new ReActStrategy(llm, {
      maxIterations: 5,
      systemPrompt: 'You are a helpful assistant.',
      temperature: 0.7,
    })
    const ctx = makeCtx()

    await collectYields(strategy.run('Hello', ctx))

    expect(llm.stream).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        systemPrompt: expect.stringMatching(/^You are a helpful assistant\.\n/),
        temperature: 0.7,
      }),
    )
    const prompt = vi.mocked(llm.stream).mock.calls[0][1]!.systemPrompt!
    const sentMessages = vi.mocked(llm.stream).mock.calls[0][0]
    expect(prompt.split('You are a helpful assistant.')).toHaveLength(2)
    expect(prompt).not.toContain('## 本次模型请求环境')
    expect(String(sentMessages.find(m => m.role === 'user')?.content ?? '')).toContain('## 本次模型请求环境')
    expect(vi.mocked(llm.stream).mock.calls[0][1]!.requestContext).toBeUndefined()
  })
})

describe('structured run lifecycle', () => {
  it('rejects Message[] before history or provider writes', async () => {
    const llm = makeLLMAdapter([{ content: 'unused', promptTokens: 0, completionTokens: 0, finishReason: 'stop' }])
    const onOutcome = vi.fn()
    const ctx = makeCtx({ runObserver: { onOutcome } })
    await collectYields(new ReActStrategy(llm).run([{ role: 'user', content: 'invalid' }], ctx))
    expect(llm.stream).not.toHaveBeenCalled()
    expect(ctx.history.append).not.toHaveBeenCalled()
    expect(onOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', error: expect.objectContaining({ message: expect.stringContaining('Message[]') }) }))
  })

  it('reports a provider failure and preserves partial output', async () => {
    const llm = makeLLMAdapter([])
    llm.stream = async function* () { yield { done: false, content: 'partial evidence' }; throw new Error('400 invalid request') }
    const onOutcome = vi.fn()
    await collectYields(new ReActStrategy(llm).run('research', makeCtx({ runObserver: { onOutcome } })))
    expect(onOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', stopReason: 'provider_error', partialOutput: 'partial evidence' }))
    expect(onOutcome.mock.calls.some(([value]) => value.status === 'succeeded')).toBe(false)
  })

  it('reports max_steps as a failure even when the loop emits explanatory text', async () => {
    const onOutcome = vi.fn()
    const output = await collectYields(new ReActStrategy(makeLLMAdapter([]), { maxIterations: 0 }).run('research', makeCtx({ runObserver: { onOutcome } })))
    expect(output.join('')).toContain('达到步数上限')
    expect(onOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', stopReason: 'max_steps' }))
  })

  it('durably saves both launches and isolates invocation contexts across awaits', async () => {
    const llm = makeLLMAdapter([])
    let count = 0
    let nextRequest: Message[] = []
    llm.stream = async function* (messages) {
      if (count++ === 0) yield { done: true, toolCalls: [
        { id: 'child-a', name: 'subagent', args: '{"task":"a"}', index: 0 },
        { id: 'child-b', name: 'subagent', args: '{"task":"b"}', index: 1 },
      ] }
      else { nextRequest = messages; yield { done: true, content: 'complete', promptTokens: 2, completionTokens: 1 } }
    }
    const onOutcome = vi.fn()
    const ctx = makeCtx({ runObserver: { onOutcome } })
    const seen: string[] = []
    ctx.tools.execute = async (_name, _args, invocation) => {
      const launched = await ctx.history.getHistory(ctx)
      expect(launched.filter(message => message.toolCall).map(message => message.toolCall?.id)).toEqual(['child-a', 'child-b'])
      await Promise.resolve()
      seen.push(invocation.currentToolCallId ?? '')
      expect(invocation.currentMessageId).toBeTruthy()
      return { success: true, output: invocation.currentToolCallId ?? '' }
    }
    await collectYields(new ReActStrategy(llm).run('research', ctx))
    expect(seen.sort()).toEqual(['child-a', 'child-b'])
    expect(ctx.currentToolCallId).toBeUndefined()
    const roles = nextRequest.filter(message => message.role !== 'user').map(message => `${message.role}:${message.toolCall?.id ?? message.toolCallId ?? ''}`)
    expect(roles).toEqual(['assistant:child-a', 'tool:child-a', 'assistant:child-b', 'tool:child-b'])
    expect(onOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'succeeded' }))
  })

  it('persists every sibling result before finishing cancellation', async () => {
    const abort = new AbortController()
    const llm = makeLLMAdapter([])
    llm.stream = async function* () { yield { done: true, toolCalls: [
      { id: 'a', name: 'read_file', args: '{}', index: 0 },
      { id: 'b', name: 'read_file', args: '{}', index: 1 },
    ] } }
    const onOutcome = vi.fn()
    const ctx = makeCtx({ signal: abort.signal, runObserver: { onOutcome } })
    ctx.tools.execute = async () => { abort.abort(); throw new DOMException('cancel', 'AbortError') }
    await collectYields(new ReActStrategy(llm).run('research', ctx))
    const history = await ctx.history.getHistory(ctx)
    expect(history.filter(message => message.role === 'tool').map(message => message.toolCallId).sort()).toEqual(['a', 'b'])
    expect(onOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'cancelled' }))
  })
})

describe('run resource and permission boundaries', () => {
  it('an unchanged length continuation stops as partial without claiming success', async () => {
    const llm = makeLLMAdapter([])
    llm.stream = vi.fn(async function* () { yield { done: true, content: 'unfinished evidence', finishReason: 'length' as const } })
    const onOutcome = vi.fn()
    const ctx = makeCtx({ runId: 'bounded', runObserver: { onOutcome } })
    const output = (await collectYields(new ReActStrategy(llm).run('task', ctx))).join('')
    expect(llm.stream).toHaveBeenCalledTimes(2)
    expect(output).toBe('unfinished evidenceunfinished evidence')
    expect(onOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', stopReason: 'output_limit', partialOutput: output }))
    expect(onOutcome.mock.calls.some(([value]) => value.status === 'succeeded')).toBe(false)
    const history = await ctx.history.getHistory(ctx)
    expect(history.find(message => message.metadata?.outputContinuation)?.content).toBe('unfinished evidence')
    expect(history.find(message => message.id === 'subagent-outcome:bounded')?.content).toBe(output)
  })

  it('budget rejection keeps its own error code and does not shrink the context capacity', async () => {
    const llm = makeLLMAdapter([])
    llm.stream = async function* () { throw Object.assign(new Error('quota reached'), { code: 'TOKEN_BUDGET_EXCEEDED' }); yield { done: true } }
    const onOutcome = vi.fn()
    const ctx = makeCtx({ runObserver: { onOutcome } })
    await collectYields(new ReActStrategy(llm).run('task', ctx))
    expect(onOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', stopReason: 'budget', error: expect.objectContaining({ code: 'TOKEN_BUDGET_EXCEEDED' }) }))
    expect(ctx.tokenBudget).toBe(100_000)
  })

  it('returns a denied preflight to the next model request without executing it', async () => {
    const llm = makeLLMAdapter([
      { content: '', toolCalls: [{ id: 'deny', name: 'execute_cmd', args: {} }], promptTokens: 5, completionTokens: 1, finishReason: 'tool_calls' },
      { content: '已停止被拒操作', promptTokens: 10, completionTokens: 4, finishReason: 'stop' },
    ])
    const onOutcome = vi.fn(), onToolEnd = vi.fn()
    const ctx = makeCtx({ runId: 'denied', runObserver: { onOutcome, onToolEnd } })
    ctx.tools.preflight = async () => ({ success: false, output: '命令被策略拒绝: 禁止删除', metadata: { blocked: true } })
    await collectYields(new ReActStrategy(llm).run('task', ctx))
    expect(ctx.tools.execute).not.toHaveBeenCalled()
    expect(onToolEnd).toHaveBeenCalledWith(expect.objectContaining({ error: expect.objectContaining({ code: 'TOOL_NOT_ALLOWED', message: 'execute_cmd：命令被策略拒绝: 禁止删除' }) }))
    expect(vi.mocked(llm.stream).mock.calls[1][0]).toContainEqual(expect.objectContaining({ role: 'tool', content: '命令被策略拒绝: 禁止删除' }))
    expect(onOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'succeeded' }))
  })

  it('a disabled subagent ends as blocked with the actual reason', async () => {
    const llm = makeLLMAdapter([{ content: '', toolCalls: [{ id: 'forbidden', name: 'subagent_start', args: {} }], promptTokens: 5, completionTokens: 1, finishReason: 'tool_calls' }])
    const onOutcome = vi.fn()
    const ctx = makeCtx({ runId: 'blocked', runObserver: { onOutcome } })
    ctx.tools.execute = async () => ({ success: false, output: '已停用新子代理', metadata: { blocked: true, code: 'SUBAGENT_DISABLED' } })
    await collectYields(new ReActStrategy(llm).run('task', ctx))
    expect(onOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'blocked', stopReason: 'permission', error: expect.objectContaining({ code: 'TOOL_NOT_ALLOWED', message: 'subagent_start：已停用新子代理' }) }))
    expect(llm.stream).toHaveBeenCalledTimes(1)
  })
})

it('does not execute partial tool dispatches at the last admitted request output limit', async () => {
  const llm = makeLLMAdapter([])
  llm.stream = async function* () { yield { done: true, finishReason: 'length', toolCalls: [
    { id: 'complete-first', name: 'write_file', args: '{"path":"first.ts"}', index: 0 },
    { id: 'truncated-second', name: 'write_file', args: '{"path":', index: 1 },
  ] } }
  const onOutcome = vi.fn()
  const ctx = makeCtx({ runObserver: { onOutcome } })
  await collectYields(new ReActStrategy(llm, { maxIterations: 1 }).run('task', ctx))
  expect(ctx.tools.execute).not.toHaveBeenCalled()
  expect(onOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', stopReason: 'output_limit' }))
})


describe('ReAct bounded finalization with opt-in cumulative budgets', () => {
  it('stops exploration on the last child iteration, returns evidence, and preserves incomplete status', async () => {
    const outcome = vi.fn()
    const llm = makeLLMAdapter([
      { content: '', toolCalls: [{ id: 'read-probe', name: 'read_file', args: { path: 'probe.ts' } }], promptTokens: 10, completionTokens: 3, finishReason: 'tool_calls' },
      { content: 'probe.ts contains the entry point; other modules were not checked.', promptTokens: 20, completionTokens: 8, finishReason: 'stop' },
    ])
    const ctx = makeCtx({ runObserver: { onOutcome: outcome } })
    ctx.tools.list = vi.fn().mockReturnValue([{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }])
    const output = await collectYields(new ReActStrategy(llm, { maxIterations: 2, finalizeOnLimit: true }).run('Inspect project', ctx))
    expect(ctx.tools.execute).toHaveBeenCalledTimes(1)
    expect(llm.stream).toHaveBeenLastCalledWith(expect.any(Array), expect.objectContaining({ tools: [], maxTokens: 4096 }))
    expect(output.join('')).not.toMatch(/步数上限|停止探索/)
    expect(output.join('')).toContain('probe.ts contains')
    expect(outcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', stopReason: 'max_steps', partialOutput: expect.stringContaining('probe.ts') }))
  })

  it('never executes a tool returned against the reserved no-tools finalization request', async () => {
    const llm = makeLLMAdapter([
      { content: '', toolCalls: [{ id: 'first', name: 'read_file', args: { path: 'a' } }], promptTokens: 10, completionTokens: 3, finishReason: 'tool_calls' },
      { content: '', toolCalls: [{ id: 'illegal-write', name: 'write_file', args: { path: 'b', data: 'bad' } }], promptTokens: 10, completionTokens: 3, finishReason: 'tool_calls' },
    ])
    const ctx = makeCtx()
    const output = await collectYields(new ReActStrategy(llm, { maxIterations: 2, finalizeOnLimit: true }).run('Inspect', ctx))
    expect(ctx.tools.execute).toHaveBeenCalledTimes(1)
    expect(output.join('')).not.toContain('tool result')
    expect(output.join('')).toContain('达到步数上限')
  })

  it('uses one no-tools summary only when an explicit budget cannot fund exploration plus a final answer', async () => {
    const { RequestBudget } = await import('../../subagent/budget.js')
    const budget = new RequestBudget(12_000)
    const outcome = vi.fn()
    const llm = makeLLMAdapter([{ content: 'Only the recorded evidence is available.', promptTokens: 20, completionTokens: 8, finishReason: 'stop' }])
    const ctx = makeCtx({ requestBudget: budget, runObserver: { onOutcome: outcome } })
    await collectYields(new ReActStrategy(llm, { maxIterations: 4 }).run('Inspect', ctx))
    expect(llm.stream).toHaveBeenCalledTimes(1)
    expect(llm.stream).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ tools: [], maxTokens: 4096 }))
    expect(ctx.tools.execute).not.toHaveBeenCalled()
    expect(outcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', stopReason: 'budget', partialOutput: expect.stringContaining('recorded evidence') }))
  })

  it('returns saved evidence without another model call when even a summary cannot fit', async () => {
    const { RequestBudget } = await import('../../subagent/budget.js')
    const budget = new RequestBudget(10)
    const llm = makeLLMAdapter([{ content: 'must not run', promptTokens: 1, completionTokens: 1, finishReason: 'stop' }])
    const ctx = makeCtx({ requestBudget: budget })
    await ctx.history.append({ role: 'assistant', content: '', toolCall: { id: 'r', name: 'read_file', args: { path: 'entry.ts' } }, createdAt: 1 }, ctx)
    await ctx.history.append({ role: 'tool', content: 'export function realEntry() {}', toolCallId: 'r', toolName: 'read_file', createdAt: 2 }, ctx)
    const output = await collectYields(new ReActStrategy(llm).run('Inspect', ctx))
    expect(llm.stream).not.toHaveBeenCalled()
    expect(output.join('')).not.toContain('realEntry')
    expect(output.join('')).toContain('用量预算不足')
    expect(output.join('')).not.toContain('LLM call failed')
  })
})

describe('ReAct in-loop compaction and transient mid-stream recovery', () => {
  it('compacts history and retries when upstream returns HTTP 400 context_length_exceeded', async () => {
    let calls = 0
    const llm: LLMAdapter = {
      provider: 'openai',
      model: 'gpt-test',
      complete: vi.fn(),
      countTokens: vi.fn().mockReturnValue(10),
      stream: vi.fn().mockImplementation(async function* () {
        calls++
        if (calls === 1) {
          throw Object.assign(new Error("This model's maximum context length is 128000 tokens."), {
            status: 400,
            code: 'context_length_exceeded',
          })
        }
        yield { content: 'Recovered after compaction.', done: true, usage: { promptTokens: 10, completionTokens: 5 } }
      }),
    }
    const ctx = makeCtx()
    ctx.history.microCompactToolResults = vi.fn().mockResolvedValue({ cleared: 2, freedTokens: 5000 })
    const output = await collectYields(new ReActStrategy(llm, { maxIterations: 3 }).run('Summarize', ctx))
    expect(ctx.history.microCompactToolResults).toHaveBeenCalledTimes(1)
    expect(calls).toBe(2)
    expect(output.join('')).toContain('Recovered after compaction.')
  })

  it('compacts before failing when local tokenBudget is exceeded', async () => {
    const llm = makeLLMAdapter([
      { content: 'Recovered under local token budget.', promptTokens: 10, completionTokens: 5, finishReason: 'stop' },
    ])
    const ctx = makeCtx({ tokenBudget: 20_000 })
    let compacted = false
    const origGetHistory = ctx.history.getHistory.bind(ctx.history)
    ctx.history.getHistory = vi.fn().mockImplementation(async (c) => {
      const msgs = await origGetHistory(c)
      return compacted ? msgs.map(m => ({ ...m, content: 'short', tokens: 5 })) : msgs
    })
    await ctx.history.append({ role: 'user', content: 'x'.repeat(120_000), createdAt: 1 }, ctx)
    ctx.history.microCompactToolResults = vi.fn().mockImplementation(async () => {
      compacted = true
      return { cleared: 1, freedTokens: 30_000 }
    })
    const output = await collectYields(new ReActStrategy(llm, { maxIterations: 3 }).run('Continue', ctx))
    expect(ctx.history.microCompactToolResults).toHaveBeenCalled()
    expect(output.join('')).toContain('Recovered under local token budget.')
  })

  it('persists partial text and transparently continues on transient mid-stream ECONNRESET', async () => {
    let calls = 0
    let secondCallOptions: any
    const llm: LLMAdapter = {
      provider: 'openai',
      model: 'gpt-test',
      complete: vi.fn(),
      countTokens: vi.fn().mockReturnValue(10),
      stream: vi.fn().mockImplementation(async function* (_messages: any[], options: any) {
        calls++
        if (calls === 1) {
          yield { content: 'Part one before drop. ', done: false }
          throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
        }
        secondCallOptions = options
        yield { content: 'Part two after recovery.', done: true, usage: { promptTokens: 15, completionTokens: 6 } }
      }),
    }
    const outcome = vi.fn()
    const ctx = makeCtx({ runObserver: { onOutcome: outcome } })
    const output = await collectYields(new ReActStrategy(llm, { maxIterations: 2 }).run('Write answer', ctx))
    expect(calls).toBe(2)
    expect(output.join('')).toContain('Part one before drop. ')
    expect(output.join('')).toContain('Part two after recovery.')
    expect(String(secondCallOptions?.requestContext ?? '')).toContain('interrupted by a transient network error')
    expect(outcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'succeeded', stopReason: 'completed' }))
  })

  it('does not auto-continue mid-stream when a partial tool call was already emitted', async () => {
    let calls = 0
    const llm: LLMAdapter = {
      provider: 'openai',
      model: 'gpt-test',
      complete: vi.fn(),
      countTokens: vi.fn().mockReturnValue(10),
      stream: vi.fn().mockImplementation(async function* () {
        calls++
        yield { toolCalls: [{ id: 'tc-partial', name: 'write_file', args: '{"path":"a.txt"', index: 0 }], done: false }
        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
      }),
    }
    const outcome = vi.fn()
    const ctx = makeCtx({ runObserver: { onOutcome: outcome } })
    await collectYields(new ReActStrategy(llm, { maxIterations: 3 }).run('Write file', ctx))
    expect(calls).toBe(1)
    expect(ctx.tools.execute).not.toHaveBeenCalled()
    expect(outcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed', stopReason: 'provider_error' }))
  })

  it('stops with PROVIDER_ERROR after exceeding 2 consecutive mid-stream recovery attempts', async () => {
    let calls = 0
    const llm: LLMAdapter = {
      provider: 'openai',
      model: 'gpt-test',
      complete: vi.fn(),
      countTokens: vi.fn().mockReturnValue(10),
      stream: vi.fn().mockImplementation(async function* () {
        calls++
        yield { content: `Chunk ${calls}. `, done: false }
        throw Object.assign(new Error('terminated: other side closed'), { code: 'UND_ERR_SOCKET' })
      }),
    }
    const outcome = vi.fn()
    const ctx = makeCtx({ runObserver: { onOutcome: outcome } })
    await collectYields(new ReActStrategy(llm, { maxIterations: 3 }).run('Stream repeatedly failing', ctx))
    expect(calls).toBe(3)
    expect(outcome).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'failed',
      stopReason: 'provider_error',
      error: expect.objectContaining({ code: 'PROVIDER_ERROR' }),
    }))
  }, 15000)
})

describe('ReAct tiered budget reminders and duration/failure soft-landing', () => {
  it('injects one-shot tiered budget reminders into requestContext at 50% and 80%', async () => {
    const seenContexts: string[] = []
    let step = 0
    const llm: LLMAdapter = {
      provider: 'openai',
      model: 'gpt-test',
      complete: vi.fn(),
      countTokens: vi.fn().mockReturnValue(10),
      stream: vi.fn().mockImplementation(async function* (_messages: any[], options: any) {
        seenContexts.push(String(options?.requestContext ?? ''))
        step++
        if (step <= 9) {
          yield {
            toolCalls: [{ id: `tc-${step}`, name: 'read_file', args: JSON.stringify({ path: `f-${step}.ts` }), index: 0 }],
            done: true,
            usage: { promptTokens: 10, completionTokens: 5 },
          }
          return
        }
        yield { content: 'All done.', done: true, usage: { promptTokens: 10, completionTokens: 5 } }
      }),
    }
    const ctx = makeCtx()
    ctx.tools.execute = vi.fn().mockResolvedValue({ status: 'succeeded', output: 'ok' })
    await collectYields(new ReActStrategy(llm, { maxIterations: 10, finalizeOnLimit: false }).run('Work steadily', ctx))
    expect(step).toBe(10)
    const fiftyMatches = seenContexts.filter(c => c.includes('Budget reminder (50% used'))
    const eightyMatches = seenContexts.filter(c => c.includes('Budget reminder (80% used'))
    expect(fiftyMatches).toHaveLength(1)
    expect(eightyMatches).toHaveLength(1)
  })

  it('soft-lands with summary when maxDurationMs is reached', async () => {
    const origNow = Date.now
    let fakeNow = 1_000_000
    Date.now = () => fakeNow
    try {
      let calls = 0
      const llm: LLMAdapter = {
        provider: 'openai',
        model: 'gpt-test',
        complete: vi.fn(),
        countTokens: vi.fn().mockReturnValue(10),
        stream: vi.fn().mockImplementation(async function* (_messages: any[], options: any) {
          calls++
          if (calls === 1) {
            fakeNow += 120_000
            yield {
              toolCalls: [{ id: 'tc-1', name: 'read_file', args: '{"path":"a.ts"}', index: 0 }],
              done: true,
              usage: { promptTokens: 10, completionTokens: 5 },
            }
            return
          }
          expect(options?.tools).toEqual([])
          yield { content: 'Duration soft-landing summary.', done: true, usage: { promptTokens: 10, completionTokens: 5 } }
        }),
      }
      const outcome = vi.fn()
      const ctx = makeCtx({ runObserver: { onOutcome: outcome } })
      ctx.tools.execute = vi.fn().mockResolvedValue({ status: 'succeeded', output: 'ok' })
      const output = await collectYields(new ReActStrategy(llm, { maxIterations: 5, maxDurationMs: 60_000 }).run('Long task', ctx))
      expect(calls).toBe(2)
      expect(output.join('')).toContain('Duration soft-landing summary.')
      expect(outcome).toHaveBeenLastCalledWith(expect.objectContaining({
        status: 'failed',
        stopReason: 'timeout',
        error: expect.objectContaining({ code: 'TURN_DURATION_EXCEEDED' }),
      }))
    } finally {
      Date.now = origNow
    }
  })

  it('soft-lands with diagnostic summary when consecutive tool failure breaker trips', async ({ onTestFinished }) => {
    vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '8')
    onTestFinished(() => { vi.unstubAllEnvs() })
    let calls = 0
    const llm: LLMAdapter = {
      provider: 'openai',
      model: 'gpt-test',
      complete: vi.fn(),
      countTokens: vi.fn().mockReturnValue(10),
      stream: vi.fn().mockImplementation(async function* (_messages: any[], options: any) {
        calls++
        if (Array.isArray(options?.tools) && options.tools.length === 0 && calls > 8) {
          yield { content: 'Failure soft-landing summary with root cause.', done: true, usage: { promptTokens: 10, completionTokens: 5 } }
          return
        }
        yield {
          toolCalls: [{ id: `tc-${calls}`, name: 'edit_file', args: JSON.stringify({ path: 'a.ts', n: calls }), index: 0 }],
          done: true,
          usage: { promptTokens: 10, completionTokens: 5 },
        }
      }),
    }
    const outcome = vi.fn()
    const ctx = makeCtx({ runObserver: { onOutcome: outcome } })
    ctx.tools.execute = vi.fn().mockResolvedValue({ status: 'failed', output: 'OLD_TEXT_NOT_FOUND' })
    const output = await collectYields(new ReActStrategy(llm, { maxIterations: 15 }).run('Fix file', ctx))
    expect(output.join('')).toContain('Failure soft-landing summary with root cause.')
    expect(outcome).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'failed',
      stopReason: 'repeated_failure',
      error: expect.objectContaining({ code: 'REPEATED_FAILURE' }),
    }))
  })

  it('proactively compacts before next request when server-observed promptTokens crosses threshold and resets baseline', async () => {
    let calls = 0
    const llm: LLMAdapter = {
      provider: 'openai',
      model: 'gpt-test',
      complete: vi.fn(),
      countTokens: vi.fn().mockReturnValue(10),
      stream: vi.fn().mockImplementation(async function* () {
        calls++
        if (calls === 1) {
          yield {
            toolCalls: [{ id: 'tc-1', name: 'read_file', args: '{"path":"a.ts"}', index: 0 }],
            done: true,
            promptTokens: 185_000,
            completionTokens: 20,
          }
          return
        }
        yield { content: 'Finished after proactive compaction.', done: true, promptTokens: 5_000, completionTokens: 10 }
      }),
    }
    const ctx = makeCtx({ tokenBudget: 100_000 })
    await ctx.history.append({ role: 'user', content: 'earlier question 1', createdAt: 1 }, ctx)
    await ctx.history.append({ role: 'assistant', content: 'earlier answer 1', createdAt: 2 }, ctx)
    await ctx.history.append({ role: 'user', content: 'earlier question 2', createdAt: 3 }, ctx)
    await ctx.history.append({ role: 'assistant', content: 'earlier answer 2', createdAt: 4 }, ctx)
    ctx.tools.execute = vi.fn().mockResolvedValue({ status: 'succeeded', output: 'ok' })
    ctx.history.microCompactToolResults = vi.fn().mockResolvedValue({ cleared: 1, freedTokens: 40_000 })
    const output = await collectYields(new ReActStrategy(llm, { maxIterations: 4 }).run('Check file', ctx))
    expect(ctx.history.microCompactToolResults).toHaveBeenCalled()
    expect(calls).toBe(2)
    expect(output.join('')).toContain('Finished after proactive compaction.')
  })

  it('auto-continues into next execution window after max_steps soft-landing when enabled', async () => {
    let calls = 0
    const seenContexts: string[] = []
    const llm: LLMAdapter = {
      provider: 'openai',
      model: 'gpt-test',
      complete: vi.fn(),
      countTokens: vi.fn().mockReturnValue(10),
      stream: vi.fn().mockImplementation(async function* (_messages: any[], options: any) {
        calls++
        seenContexts.push(String(options?.requestContext ?? ''))
        if (calls === 1) {
          yield {
            toolCalls: [{ id: 'tc-1', name: 'read_file', args: '{"path":"a.ts"}', index: 0 }],
            done: true,
            promptTokens: 10,
            completionTokens: 5,
          }
          return
        }
        if (calls === 2) {
          // Window 1 final iteration (max_steps soft-landing)
          expect(options?.tools).toEqual([])
          yield { content: 'Window 1 handoff summary.', done: true, promptTokens: 10, completionTokens: 5 }
          return
        }
        // Window 2 normal completion
        yield { content: 'Window 2 completed the task.', done: true, promptTokens: 10, completionTokens: 5 }
      }),
    }
    const outcome = vi.fn()
    const ctx = makeCtx({ runObserver: { onOutcome: outcome } })
    ctx.tools.execute = vi.fn().mockResolvedValue({ status: 'succeeded', output: 'ok' })
    const output = await collectYields(new ReActStrategy(llm, { maxIterations: 2, finalizeOnLimit: true, autoContinueWindows: 1 }).run('Long task', ctx))
    expect(calls).toBe(3)
    expect(seenContexts[2]).toContain('已自动进入第 2 个执行窗口')
    expect(output.join('')).toContain('Window 2 completed the task.')
    expect(outcome).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'succeeded' }))
  })

  it('stops auto-continuing when maxTotalDurationMs global cap is reached', async () => {
    const origNow = Date.now
    let fakeNow = 2_000_000
    Date.now = () => fakeNow
    try {
      let calls = 0
      const llm: LLMAdapter = {
        provider: 'openai',
        model: 'gpt-test',
        complete: vi.fn(),
        countTokens: vi.fn().mockReturnValue(10),
        stream: vi.fn().mockImplementation(async function* (_messages: any[], options: any) {
          calls++
          if (calls === 1) {
            fakeNow += 120_000
            yield {
              toolCalls: [{ id: 'tc-1', name: 'read_file', args: '{"path":"a.ts"}', index: 0 }],
              done: true,
              promptTokens: 10,
              completionTokens: 5,
            }
            return
          }
          expect(options?.tools).toEqual([])
          yield { content: 'Global cap reached summary.', done: true, promptTokens: 10, completionTokens: 5 }
        }),
      }
      const outcome = vi.fn()
      const ctx = makeCtx({ runObserver: { onOutcome: outcome } })
      ctx.tools.execute = vi.fn().mockResolvedValue({ status: 'succeeded', output: 'ok' })
      await collectYields(new ReActStrategy(llm, {
        maxIterations: 4,
        maxDurationMs: 60_000,
        autoContinueWindows: 3,
        maxTotalDurationMs: 100_000,
      }).run('Long task', ctx))
      expect(calls).toBe(2)
      expect(outcome).toHaveBeenLastCalledWith(expect.objectContaining({
        status: 'failed',
        stopReason: 'timeout',
        error: expect.objectContaining({ code: 'TURN_DURATION_EXCEEDED' }),
      }))
    } finally {
      Date.now = origNow
    }
  })

  it('never auto-continues after repeated_failure soft-landing even when autoContinueWindows is set', async ({ onTestFinished }) => {
    vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '8')
    onTestFinished(() => { vi.unstubAllEnvs() })
    let calls = 0
    const llm: LLMAdapter = {
      provider: 'openai',
      model: 'gpt-test',
      complete: vi.fn(),
      countTokens: vi.fn().mockReturnValue(10),
      stream: vi.fn().mockImplementation(async function* (_messages: any[], options: any) {
        calls++
        if (Array.isArray(options?.tools) && options.tools.length === 0 && calls > 8) {
          yield { content: 'Repeated failure summary.', done: true, promptTokens: 10, completionTokens: 5 }
          return
        }
        yield {
          toolCalls: [{ id: `tc-${calls}`, name: 'edit_file', args: '{"path":"a.ts"}', index: 0 }],
          done: true,
          promptTokens: 10,
          completionTokens: 5,
        }
      }),
    }
    const outcome = vi.fn()
    const ctx = makeCtx({ runObserver: { onOutcome: outcome } })
    ctx.tools.execute = vi.fn().mockResolvedValue({ status: 'failed', error: 'permission denied' })
    await collectYields(new ReActStrategy(llm, { maxIterations: 15, autoContinueWindows: 2 }).run('Fix files', ctx))
    expect(calls).toBe(9)
    expect(outcome).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'failed',
      stopReason: 'repeated_failure',
      error: expect.objectContaining({ code: 'REPEATED_FAILURE' }),
    }))
  })

  it.each(['stable', 'shorter', 'longer', 'edited', 'archive'])('validates pre-compaction: %s', async mode => {
    onTestFinished(() => { vi.unstubAllEnvs() })
    vi.stubEnv('AETHER_PRECOMPACT_ENABLED', '1')
    vi.stubEnv('AETHER_PRECOMPACT_RATIO', '0.68')
    vi.stubEnv('AETHER_SESSION_COMPACTION', '0')
    let streamCalls = 0
    const completeMock = vi.fn().mockResolvedValue({
      content: 'Precomputed structured handoff summary.',
      usage: { promptTokens: 50, completionTokens: 20 },
    })
    const llm: LLMAdapter = {
      provider: 'openai',
      model: 'gpt-test',
      complete: completeMock,
      countTokens: vi.fn().mockReturnValue(10),
      stream: vi.fn().mockImplementation(async function* () {
        streamCalls++
        if (streamCalls === 1) {
          // Exceeds 68% pre-compact threshold (150k / 200k) -> triggers background pre-compaction during tool execution
          yield {
            toolCalls: [{ id: 'tc-1', name: 'read_file', args: '{"path":"a.ts"}', index: 0 }],
            done: true,
            promptTokens: 150_000,
            completionTokens: 20,
          }
          return
        }
        if (streamCalls === 2) {
          // Exceeds 92% sync compress threshold (190k / 200k) -> next iteration triggers compress and reuses precomputedSummary
          yield {
            toolCalls: [{ id: 'tc-2', name: 'read_file', args: '{"path":"b.ts"}', index: 0 }],
            done: true,
            promptTokens: 190_000,
            completionTokens: 20,
          }
          return
        }
        yield { content: 'Done with precomputed compaction.', done: true, promptTokens: 5_000, completionTokens: 10 }
      }),
    }
    const ctx = makeCtx({ tokenBudget: 200_000 })
    for (let i = 1; i <= 4; i++) {
      await ctx.history.append({ id: `u-${i}`, role: 'user', content: `question ${i}`, createdAt: i * 2 - 1 }, ctx)
      await ctx.history.append({ id: `a-${i}`, role: 'assistant', content: `answer ${i}`, createdAt: i * 2 }, ctx)
    }
    ctx.tools.execute = vi.fn().mockResolvedValue({ status: 'succeeded', output: 'ok' })
    const source = (await ctx.history.getHistory(ctx)).slice(0, 4)
    ctx.history.previewCompression = async () => ({ source, coverage: 'stable' })
    const consume = vi.fn()
    ctx.history.compress = async (_, summarize) => {
      const current = mode === 'edited' ? [{ ...source[0], content: 'changed' }, ...source.slice(1)] : source
      consume(await summarize(current, mode === 'archive' ? { systemMessages: [] } : undefined,
        mode === 'shorter' || mode === 'longer' ? mode : 'stable'))
      return { preTokens: 96_000, postTokens: 8_000 }
    }
    const output = await collectYields(new ReActStrategy(llm, { maxIterations: 5 }).run('Continue work', ctx))
    expect(consume).toHaveBeenCalledWith(expect.stringContaining('Precomputed structured handoff summary.'))
    expect(completeMock).toHaveBeenCalledTimes(mode === 'stable' ? 1 : 2)
    expect(vi.mocked(ctx.logger.info).mock.calls).toContainEqual([expect.objectContaining({ compactionEvent: 'commit', candidateId: mode === 'stable' ? '1' : undefined }), 'Compaction metrics'])
    expect(output.join('')).toContain('Done with precomputed compaction.')
  })
})

// Opt in to a longer deterministic replay without slowing down the default suite.
describe('compaction baseline', () => {
  it.each([true, false])('runs tool turns with pre-generation enabled=%s', async enabled => {
    vi.stubEnv('AETHER_PRECOMPACT_ENABLED', enabled ? '1' : undefined)
    try {
      vi.stubEnv('AETHER_PRECOMPACT_RATIO', '0.68')
      vi.stubEnv('AETHER_SESSION_COMPACTION', '0')
      const rounds = process.env.COMPACTION_BASELINE === '1' ? 100 : 2
      const elapsed: number[] = []
      let requests = 0, commits = 0, background = 0, input = 0, output = 0
      for (let i = 0; i < rounds; i++) {
        const crosses = i % 2 === 1
        const ctx = makeCtx({ tokenBudget: 100_000 })
        for (let k = 0; k < 8; k++) await ctx.history.append({ id: 'm' + k, role: k % 2 ? 'assistant' : 'user', content: 'fixture-' + k, createdAt: k }, ctx)
        ctx.tools.execute = vi.fn().mockResolvedValue({ status: 'succeeded', output: 'ok' })
        ctx.history.previewCompression = async () => ({ source: (await ctx.history.getHistory(ctx)).slice(0, 4), coverage: 'stable' })
        ctx.history.compress = async (scope, summarize) => {
          const source = (await ctx.history.getHistory(ctx)).slice(0, 4)
          if (scope.compressionReceipt) scope.compressionReceipt.covered = source.length
          await summarize(source, undefined, 'stable')
          return { preTokens: 96_000, postTokens: 8000 }
        }
        let step = 0
        const llm: LLMAdapter = {
          provider: 'openai', model: 'gpt-test', countTokens: vi.fn().mockReturnValue(10),
          complete: vi.fn(async (_messages, options) => {
            const id = { requestAttemptId: String(++requests), provider: 'openai', model: 'gpt-test' }
            const usage = { promptTokens: 50, completionTokens: 20 }
            await options.onRequestAttempt({ type: 'start', ...id })
            await options.onRequestAttempt({ type: 'finish', ...id, outcome: 'succeeded', usage })
            return { content: 'test summary', ...usage, finishReason: 'stop' as const }
          }),
          stream: vi.fn().mockImplementation(async function* () {
            step++
            if (step === 1 || (crosses && step === 2)) {
              yield { toolCalls: [{ id: 't' + step, name: 'read_file', args: JSON.stringify({ path: step + '.ts' }), index: 0 }],
                done: true, promptTokens: step === 1 ? 75_000 : 96_000, completionTokens: 20 }
            } else yield { content: 'done', done: true, promptTokens: 5000, completionTokens: 10 }
          }),
        }
        const start = performance.now()
        await collectYields(new ReActStrategy(llm, { maxIterations: 5 }).run('Continue work', ctx))
        elapsed.push(performance.now() - start)
        const events = vi.mocked(ctx.logger.info).mock.calls.map(([fields]) => fields as any).filter(x => x?.compactionEvent)
        const finishes = events.filter(x => x.compactionEvent === 'request_finish')
        const writes = events.filter(x => x.compactionEvent === 'commit' && x.outcome === 'committed')
        expect(writes).toHaveLength(crosses ? 1 : 0)
        expect(finishes.map(x => x.source)).toEqual(enabled ? ['background'] : crosses ? ['foreground'] : [])
        expect(JSON.stringify(events)).not.toContain('fixture-')
        for (const x of finishes) { input += x.inputTokens; output += x.outputTokens; if (x.source === 'background') background++ }
        commits += writes.length
      }
      expect(requests).toBe(enabled ? rounds : rounds / 2)
      if (rounds === 100) console.log('PR1 baseline', JSON.stringify({ enabled, rounds, requests, commits, background, input, output,
        turnP95ms: elapsed.sort((a,b) => a-b)[94] }))
    } finally { vi.unstubAllEnvs() }
  })
})

describe('session precompaction', () => {
  it('reuses one completed candidate across ten strategies and consumes it once', async () => {
    vi.stubEnv('AETHER_SESSION_COMPACTION', '1')
    vi.stubEnv('AETHER_PRECOMPACT_ENABLED', '1')
    try {
      const compactionScheduler = new CompactionScheduler()
      const complete = vi.fn().mockResolvedValue({ content: 'summary' })
      const consumed = vi.fn()
      for (let i = 0; i < 11; i++) {
        const ctx = makeCtx({ managementPrincipal: { tenantId: 'tenant-1', method: 'none' } })
        for (let n = 0; n < 8; n++) await ctx.history.append({ id: String(n), role: 'user', content: 'row' + n, createdAt: n }, ctx)
        const source = (await ctx.history.getHistory(ctx)).slice(0, 4)
        ctx.history.previewCompression = async () => ({ source, coverage: 'prefix' })
        ctx.history.compress = async (_, summarize) => {
          consumed(await summarize(source, undefined, 'prefix'))
          return { preTokens: 96000, postTokens: 8000 }
        }
        ctx.tools.execute = vi.fn(async () => {
          // Hold the first tool open until the background summary has actually settled.
          if (i === 0) await vi.waitFor(() => expect(vi.mocked(ctx.logger.info).mock.calls).toContainEqual([
            expect.objectContaining({ compactionEvent: 'pre_finish', outcome: 'ready' }), 'Compaction metrics']))
          return { success: true, status: 'succeeded' as const, output: 'ok' }
        })
        let step = 0
        const llm: LLMAdapter = { provider: 'openai', model: 'gpt-test', complete, countTokens: vi.fn().mockReturnValue(10),
          stream: vi.fn().mockImplementation(async function* () {
            if (!step++) yield { toolCalls: [{ id: 't', name: 'read_file', args: JSON.stringify({ path: 'example.ts' }), index: 0 }], done: true,
              promptTokens: i === 10 ? 96000 : 82000, completionTokens: 20 }
            else yield { content: 'done', done: true, promptTokens: 5000, completionTokens: 10 }
          }) }
        await collectYields(new ReActStrategy(llm, { compactionScheduler }).run('Continue work', ctx))
        expect(complete).toHaveBeenCalledTimes(1)
        if (i === 10) expect(vi.mocked(ctx.logger.info).mock.calls).toContainEqual([expect.objectContaining({ compactionEvent: 'session_hit' }), 'Compaction metrics'])
      }
      expect(consumed).toHaveBeenCalledTimes(1)
    } finally { vi.unstubAllEnvs() }
  })

  it('cancels unfinished work, holds the slot until settlement and rejects stale completions', async () => {
    const scheduler = new CompactionScheduler()
    const ctx = makeCtx({ managementPrincipal: { tenantId: 'tenant-1', method: 'none' } })
    const first = scheduler.open(ctx, 'model', true)!
    let resolve!: (value: string) => void
    const deferred = new Promise<string>(r => { resolve = r })
    const report = vi.fn()
    const prepare = async () => ({ key: 'a', generate: () => deferred })
    first.start(75, 100, '1', prepare, report)
    await Promise.resolve()
    first.release()
    const second = scheduler.open(ctx, 'model', true)!
    second.start(75, 100, '2', prepare, report)
    expect(report).toHaveBeenCalledWith('busy')
    resolve('late')
    await deferred
    expect(report).toHaveBeenCalledWith('cancelled')
    expect(second.take('a')).toBeUndefined()
  })

  it('bounds failures and isolates ready results by model, identity, TTL and history', async () => {
    let now = 0
    const scheduler = new CompactionScheduler(() => now)
    const ctx = makeCtx({ managementPrincipal: { tenantId: 'tenant-1', method: 'jwt', userId: 'u' } })
    const open = () => scheduler.open(ctx, 'model', true)!
    const start = (lease: ReturnType<typeof open>, fail = false) => new Promise<string>(resolve =>
      lease.start(75, 100, 'id', async () => ({ key: 'a', generate: async () => fail ? '' : 'summary' }), resolve))
    const first = open()
    expect(await start(first, true)).toBe('failed')
    expect(await start(first)).toBe('cooldown')
    now += 60001
    expect(await start(first, true)).toBe('failed')
    now += 60001
    expect(await start(first)).toBe('duplicate')
    first.clear()
    expect(await start(first)).toBe('ready')
    first.release()
    expect(scheduler.open(ctx, 'other', true)!.take('a')).toBeUndefined()
    for (const mode of ['identity', 'ttl', 'coverage', 'delete', 'disabled']) {
      const lease = open()
      expect(await start(lease)).toBe('ready')
      lease.release()
      if (mode === 'identity') ctx.managementPrincipal = { tenantId: 'tenant-1', method: 'jwt', userId: 'v' }
      if (mode === 'ttl') now += 600001
      if (mode === 'delete') scheduler.invalidate(ctx.tenantId, ctx.sessionId)
      if (mode === 'disabled') scheduler.open(ctx, 'model', false)
      const reader = open()
      expect(reader.take(mode === 'coverage' ? 'b' : 'a')).toBeUndefined()
      reader.release()
    }
  })
})
