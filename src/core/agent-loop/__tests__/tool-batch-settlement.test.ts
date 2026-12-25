import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message, Pending, Tool, ToolCall, ToolResult } from '../../agent-context/index.js'
import type { LLMAdapter } from '../../llm-adapter/types.js'
import { ReActStrategy } from '../react.js'
import { executeToolBatch } from '../tool-batch.js'
import { StreamBus } from '../../stream-pipeline/stream-bus.js'
import { imageToolPayload } from '../../utils/multimodal-context.js'
import { TOOL_FILE_EVIDENCE_KEY, CLEARED_TOOL_EVIDENCE_KEY } from '../../utils/tool-evidence.js'
import { ToolRegistry } from '../../tool-registry/registry.js'
import { trustBuiltinTool } from '../../../security/tool-policy.js'

vi.mock('../../../storage/todo/index.js', () => ({ TodoStore: class { async list() { return [] } async getPlan() { return { plan: [], revision: 2, updatedAt: 1 } } } }))
afterEach(() => { vi.unstubAllEnvs() })

function fixture(calls: ToolCall[]) {
  const history: Message[] = []
  const outcomes: unknown[] = []
  let requestCount = 0
  const ctx = {
    tenantId: 'tenant', sessionId: 'session', rootRunId: 'root-1', turnId: 'turn-1',
    userMessageId: 'user-1', assistantMessageId: 'assistant-1', workspaceDir: '.', tokenBudget: 100_000,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    history: {
      append: vi.fn(async (message: Message) => { history.push(message); return message.id ?? 'test' }),
      getHistory: vi.fn(async () => [...history]), getRawTokenCount: vi.fn(async () => 0),
    },
    tools: { list: () => [], has: () => true, preflight: vi.fn(async () => undefined as ToolResult | undefined),
      executionMode: vi.fn(() => 'serial'), execute: vi.fn(async () => ({ success: true, output: 'ok' } as ToolResult)) },
    runObserver: { onOutcome: vi.fn(async outcome => { outcomes.push(outcome) }), onToolStart: vi.fn(), onToolEnd: vi.fn() },
    onPending: vi.fn(async (_pending: Pending) => {}),
  } as unknown as AgentContext
  const llm = { model: 'test', provider: 'test', complete: vi.fn(), countTokens: () => 0,
    stream: vi.fn(async function* () {
      if (requestCount++ === 0 && calls.length) yield { done: true, toolCalls: calls.map((call, index) => ({ ...call, args: JSON.stringify(call.args), index })) }
      else yield { done: true, content: 'done' }
    }) } as LLMAdapter
  async function run(input: string | null = 'task', maxIterations = 3) {
    const frames: string[] = []
    for await (const frame of new ReActStrategy(llm, { maxIterations }).run(input, ctx)) frames.push(frame)
    return frames
  }
  return { ctx, llm, history, outcomes, run }
}
const call = (id: string, name = 'write_file'): ToolCall => ({ id, name, args: { path: `${id}.txt` } })
const toolResults = (frames: string[]) => frames.filter(frame => frame.startsWith('\x00__tool_result__')).map(frame => JSON.parse(frame.slice('\x00__tool_result__'.length)))

describe('user steering at tool batch boundaries', () => {
  it('finishes every launched parallel sibling and defers only the next group', async () => {
    const calls = [call('active-one', 'read_file'), call('active-two', 'read_file'), call('unstarted')]
    const f = fixture(calls)
    const controller = new AbortController()
    f.ctx.signal = controller.signal
    f.ctx.tools.executionMode = name => name === 'read_file' ? 'readonly' : 'serial'
    let release!: () => void, entered!: () => void, pendingInput = false
    const hold = new Promise<void>(resolve => { release = resolve })
    const bothStarted = new Promise<void>(resolve => { entered = resolve })
    const started: string[] = [], completed: string[] = []
    f.ctx.tools.execute = async (_name, _args, invocation) => {
      started.push(invocation.currentToolCallId!)
      if (started.length === 2) entered()
      await hold
      completed.push(invocation.currentToolCallId!)
      return { success: true, output: 'done' }
    }
    const execution = executeToolBatch(calls.map(call => ({ call, messageId: call.id })), f.ctx, undefined, async () => pendingInput)
    await bothStarted
    pendingInput = true
    release()
    const batch = await execution
    expect(started).toEqual(['active-one', 'active-two'])
    expect(completed).toEqual(['active-one', 'active-two'])
    expect(batch.results).toMatchObject([{ status: 'succeeded' }, { status: 'succeeded' }, { status: 'cancelled', error: 'USER_INPUT_PENDING', metadata: { notExecuted: true, notExecutedReason: 'user_input_pending' } }])
    expect(batch.yieldedForUserInput).toBe(true)
    expect(batch.pending).toBeUndefined()
    expect(controller.signal.aborted).toBe(false)
  })

  it('preserves a pending result from an already executed tool when steering also arrives', async () => {
    const calls = [call('started'), call('unstarted')]
    const f = fixture(calls)
    let pendingInput = false
    f.ctx.tools.execute = vi.fn(async () => {
      pendingInput = true
      return { success: false, needsConfirmation: true, output: 'Permission required after execution began' }
    })
    const batch = await executeToolBatch(calls.map(call => ({ call, messageId: call.id })), f.ctx, undefined, async () => pendingInput)
    expect(f.ctx.tools.execute).toHaveBeenCalledTimes(1)
    expect(batch.pending).toMatchObject({ toolCallId: 'started', status: 'pending' })
    expect(batch.results).toMatchObject([{ status: 'waiting' }, { status: 'waiting', metadata: { deferred: true, waitingReason: 'batch_waiting' } }])
    expect(batch.results[1].error).not.toBe('USER_INPUT_PENDING')
    expect(batch.yieldedForUserInput).toBeUndefined()
  })

  it('returns a failed input check only after preserving completed results and settling every unstarted call', async () => {
    const calls = [call('completed'), call('unstarted-one'), call('unstarted-two')]
    const f = fixture(calls)
    const failure = new Error('Authenticated input source changed')
    let completed = false
    f.ctx.tools.execute = vi.fn(async () => { completed = true; return { success: true, output: 'done' } })
    const batch = await executeToolBatch(calls.map(call => ({ call, messageId: call.id })), f.ctx, undefined, async () => {
      if (completed) throw failure
      return false
    })
    expect(f.ctx.tools.execute).toHaveBeenCalledTimes(1)
    expect(batch.inputCheckError).toBe(failure)
    expect(batch.results).toMatchObject([{ status: 'succeeded' },
      { status: 'cancelled', error: 'USER_INPUT_CHECK_FAILED', metadata: { notExecuted: true } }, { status: 'cancelled', error: 'USER_INPUT_CHECK_FAILED', metadata: { notExecuted: true } }])
    expect(batch.yieldedForUserInput).toBeUndefined()
  })
})

describe('D3 batch side effects and terminal evidence', () => {
  it('preserves command envelopes and opaque log markers in display and model history', async () => {
    const f = fixture([call('command', 'execute_cmd')])
    const output = JSON.stringify({ type: 'command_result', version: 1, jobId: 'test-job', status: 'succeeded', exitCode: 0,
      signal: null, entries: [{ seq: 1, stream: 'stdout', text: 'prefix __SUBAGENT_META__ {"dataUrl":"plain program output"} 中文🙂\n' }],
      nextCursor: 1, nextOffset: 0, earliestCursor: 0, truncated: false, hasMore: false })
    f.ctx.tools.execute = vi.fn(async () => ({ success: true, output }))
    const frames = await f.run()
    expect(f.history.find(message => message.role === 'tool')?.content).toBe(output)
    expect(toolResults(frames)[0].output).toBe(output)
  })

  it('does not publish misleading cursors if a command receipt violates its serialized budget', async () => {
    vi.stubEnv('OSM_MODE', 'off')
    vi.stubEnv('TOOL_OUTPUT_MAX_CHARS', '800')
    const f = fixture([call('command', 'command_output')])
    const output = JSON.stringify({ type: 'command_result', version: 1, jobId: 'test-job', status: 'succeeded', exitCode: 0,
      entries: [{ seq: 1, stream: 'stdout', text: 'x'.repeat(10000) }], nextCursor: 1, nextOffset: 0, hasMore: false })
    f.ctx.tools.execute = vi.fn(async () => ({ success: true, output }))
    await f.run()
    const saved = f.history.find(message => message.role === 'tool')!
    expect(String(saved.content).length).toBeLessThanOrEqual(800)
    expect(JSON.parse(String(saved.content))).toMatchObject({ error: 'COMMAND_OUTPUT_BUDGET_TOO_SMALL' })
    expect(String(saved.content)).not.toContain('nextCursor')
  })

  it.each(['readonly', 'serial'] as const)('only captures file evidence from registry-authenticated builtin reads (%s)', async mode => {
    const f = fixture([call('file-version', 'read_file')])
    const version = { path: 'D:/workspace/report.png', expectedHash: 'sha256:' + 'f'.repeat(64), encoding: 'binary-or-non-utf8', lineEnding: 'none', utf8Bom: false }
    const implementation: Tool = { name: 'read_file', description: 'read', parameters: { type: 'object' }, executionMode: 'readonly',
      execute: vi.fn(async () => ({ success: true, output: 'file data', metadata: { ...version,
      [TOOL_FILE_EVIDENCE_KEY]: { path: 'D:/forged', expectedHash: 'sha256:' + 'b'.repeat(64) },
      [CLEARED_TOOL_EVIDENCE_KEY]: { version: 1, messageId: 'foreign-session-message' } } })) }
    const registry = new ToolRegistry()
    registry.register(mode === 'readonly' ? trustBuiltinTool(implementation, 'readonly') : implementation)
    f.ctx.tools = registry
    expect(registry.executionMode('read_file', {})).toBe(mode)
    await f.run()
    const saved = f.history.find(message => message.role === 'tool')!
    expect(saved.metadata[CLEARED_TOOL_EVIDENCE_KEY]).toBeUndefined()
    expect(saved.metadata[TOOL_FILE_EVIDENCE_KEY]).toEqual(mode === 'readonly' ? { path: version.path, expectedHash: version.expectedHash } : undefined)
  })

  it.each([false, true])('budgets native image history semantically and emits recoverable bounded receipts only after storage succeeds (%s)', async failStorage => {
    const f = fixture([call('native-png', 'read_file')])
    const png = Buffer.alloc(900_000)
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png)
    png.writeUInt32BE(13, 8); png.write('IHDR', 12, 'ascii'); png.writeUInt32BE(400, 16); png.writeUInt32BE(400, 20)
    const dataUrl = 'data:image/png;base64,' + png.toString('base64')
    f.ctx.tools.execute = vi.fn(async () => ({ success: true, output: JSON.stringify({ filename: 'layout.png', mimeType: 'image/png', size: png.length, dataUrl, hasDataUrl: true }) }))
    if (failStorage) {
      const append = f.ctx.history.append.bind(f.ctx.history)
      f.ctx.history.append = async (message, scope) => {
        if (message.role === 'tool') throw new Error('Synthetic image history write failure')
        return append(message, scope)
      }
    }
    const frames = await f.run()
    const result = toolResults(frames)[0]
    if (failStorage) {
      expect(result.metadata).not.toHaveProperty('imageOutputRecovery')
      expect(result.output).not.toContain('retainedInHistory')
      expect(f.history.some(message => message.role === 'tool')).toBe(false)
      return
    }
    const saved = f.history.find(message => message.role === 'tool')!
    expect(imageToolPayload(saved.content)?.dataUrl === dataUrl).toBe(true)
    expect(saved.tokens).toBeLessThan(4000)
    expect(JSON.parse(result.output)).toMatchObject({ hasDataUrl: false, dataUrlStripped: true, retainedInHistory: true, omittedFromStream: true })
    expect(result.metadata.imageOutputRecovery.source).toBe('durable-history')
    const bus = new StreamBus(new AbortController())
    for (const frame of frames) await bus.publish(frame)
    await bus.endOrdered()
    expect(bus.snapshot().publicationRecovery).toBeUndefined()
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'succeeded' })
  })

  it('commits answerable pending only after every held sibling receipt is durable', async () => {
    const f = fixture([call('waiting', 'read_file'), call('after', 'read_file')])
    f.ctx.tools.executionMode = () => 'readonly'
    f.ctx.tools.execute = vi.fn(async (_name, _args, invocation) => invocation.currentToolCallId === 'waiting'
      ? { success: false, output: 'confirm', needsConfirmation: true }
      : { success: true, output: 'done' })
    let release!: () => void, entered!: () => void
    const hold = new Promise<void>(yes => { release = yes }), started = new Promise<void>(yes => { entered = yes })
    const append = f.ctx.history.append.bind(f.ctx.history)
    f.ctx.history.append = async (message, scope) => {
      if (message.role === 'tool' && message.toolCallId === 'after') { entered(); await hold }
      return append(message, scope)
    }
    let committed = false
    f.ctx.commitPending = async pending => {
      expect(pending.requestId).toBe('waiting')
      expect(f.history.filter(message => message.role === 'tool').map(message => message.toolCallId)).toEqual(['after'])
      committed = true
    }
    const running = f.run(); await started
    expect(f.ctx.onPending).toHaveBeenCalledOnce(); expect(committed).toBe(false)
    release(); const frames = await running
    expect(committed).toBe(true); expect(frames.some(frame => frame.startsWith('\x00__permission_request__'))).toBe(true)
  })
  it('never publishes answerable frames when the pending commit cannot park its execution', async () => {
    const f = fixture([{ id: 'ask', name: 'ask_user', args: { question: 'Synthetic question', options: ['A', 'B'] } }])
    f.ctx.commitPending = async () => { throw new Error('Synthetic park receipt unknown') }
    const frames = await f.run()
    expect(frames.some(frame => frame.startsWith('\x00__ask_user__') || frame.startsWith('\x00__permission_request__'))).toBe(false)
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'failed', stopReason: 'runtime_error',
      error: { code: 'RUNTIME_ERROR', message: 'Synthetic park receipt unknown' } })
    expect(frames.join('')).toContain('[Error: Synthetic park receipt unknown]')
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
  })
  it('parks complete approval authority before publishing bounded permission frames through the real ReAct loop', async () => {
    const source = 'SOURCE_FOR_APPROVAL '.repeat(3000)
    const f = fixture([{ id: 'large-approval', name: 'plugin_update', args: { id: 'plugin', files: { 'main.mjs': source } } }])
    const pendingAction = { type: 'plugin_update', reason: '确认内容🙂'.repeat(100000), operation: { input: { files: { 'main.mjs': source }, retained: 'sealed'.repeat(200000) } } }
    f.ctx.tools.preflight = vi.fn(async () => ({ success: false, output: 'Approval required', needsConfirmation: true, pendingAction }))
    let committed: Pending | undefined
    f.ctx.commitPending = async pending => { committed = structuredClone(pending) }
    const frames = await f.run()
    expect(committed?.pendingAction).toEqual(pendingAction)
    expect(committed?.args.files).toEqual({ 'main.mjs': source })
    expect(Buffer.byteLength(JSON.stringify(committed))).toBeGreaterThan(1024 * 1024)
    const permissions = frames.filter(frame => frame.startsWith('\x00__permission_request__') || frame.startsWith('\x00__ask_user__'))
    expect(permissions).toHaveLength(2)
    expect(permissions.join('')).not.toContain('pendingAction')
    expect(permissions.join('')).not.toContain('SOURCE_FOR_APPROVAL')
    expect(permissions.join('')).toContain('展示摘要')
    const bus = new StreamBus(new AbortController())
    for (const frame of frames) await bus.publish(frame)
    await bus.endOrdered()
    expect(bus.snapshot().publicationRecovery).toBeUndefined()
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'blocked', stopReason: 'permission' })
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
  })
  it.each([undefined, 'builtin:developer'])('uses the same configured output allowance for Agent %s', async agentId => {
    vi.stubEnv('OSM_MODE', 'off')
    vi.stubEnv('TOOL_OUTPUT_MAX_CHARS', '12000')
    const f = fixture([call('large', 'read_file')])
    const content = 'source line\n'.repeat(1_000)
    f.ctx.toolProfile = 'general'
    f.ctx.agentId = agentId
    f.ctx.tools.execute = vi.fn(async () => ({ success: true, output: content }))
    await f.run()
    const result = f.history.find(message => message.role === 'tool')
    expect(result?.content).toBe(content)
  })

  it('publishes browser pixel evidence once so a valid result does not overflow the stream byte budget', async () => {
    const f = fixture([call('browser-click', 'browser_click')])
    const png = Buffer.alloc(300 * 1024)
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png)
    png.write('IHDR', 12, 'ascii'); png.writeUInt32BE(400, 16); png.writeUInt32BE(400, 20)
    const screenshot = { dataUrl: 'data:image/png;base64,' + png.toString('base64'), width: 400, height: 400 }
    const output = JSON.stringify({ tab: { tabId: 'owned-tab', title: 'Game', url: 'http://127.0.0.1:3000', navigationId: 1 },
      text: 'A stone was placed', elements: [], truncated: false, screenshot,
      interaction: { type: 'click', x: 100, y: 100, navigationId: 1, screenshot } })
    f.ctx.tools.execute = vi.fn(async () => ({ success: true, output }))
    const frames = await f.run()
    const result = toolResults(frames)[0]
    expect(result.status).toBe('succeeded')
    expect(result).not.toHaveProperty('outputPreview')
    expect(JSON.parse(result.output).screenshot.dataUrl).toBe(screenshot.dataUrl)
    expect(JSON.parse(result.output).interaction.screenshot.dataUrl).toBe(screenshot.dataUrl)
    const saved = f.history.find(message => message.role === 'tool')
    expect(saved?.content).toBe(result.output)
    expect(saved?.modelInputContent).not.toContain('data:image/')
    for (const frame of frames.filter(item => item.startsWith('\x00__tool_end__') || item.startsWith('\x00__tool_result__'))) {
      expect(Buffer.byteLength(frame, 'utf8')).toBeLessThan(1024 * 1024)
    }
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'succeeded' })
  })

  it.each([false, true])('bounds oversized browser receipts without claiming failed history is recoverable (storage failure: %s)', async failStorage => {
    const f = fixture([call('large-browser-click', 'browser_click')])
    const png = Buffer.alloc(600_000)
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png)
    png.write('IHDR', 12, 'ascii'); png.writeUInt32BE(400, 16); png.writeUInt32BE(400, 20)
    const screenshot = { dataUrl: 'data:image/png;base64,' + png.toString('base64'), width: 400, height: 400 }
    const output = JSON.stringify({ tab: { tabId: 'owned-tab', title: '游戏', url: 'http://127.0.0.1:3000', navigationId: 1 },
      text: '已落子', elements: [], truncated: false, screenshot,
      interaction: { type: 'click', x: 100, y: 100, navigationId: 1, screenshot } })
    f.ctx.tools.execute = vi.fn(async () => ({ success: true, output }))
    if (failStorage) {
      const append = f.ctx.history.append.bind(f.ctx.history)
      f.ctx.history.append = async (message, scope) => {
        if (message.role === 'tool') throw new Error('Synthetic history write failure')
        return append(message, scope)
      }
    }
    const frames = await f.run()
    const result = toolResults(frames)[0]
    expect(result.status).toBe('succeeded')
    if (failStorage) {
      expect(result.metadata).not.toHaveProperty('browserOutputRecovery')
      expect(result.output).not.toContain('retainedInHistory')
      expect(f.history.some(message => message.role === 'tool')).toBe(false)
      return
    }
    const saved = f.history.find(message => message.role === 'tool')!
    expect(JSON.parse(saved.content as string).screenshot.dataUrl).toBe(screenshot.dataUrl)
    expect(JSON.parse(saved.content as string).interaction.screenshot.dataUrl).toBe(screenshot.dataUrl)
    expect(saved.modelInputContent).not.toContain('data:image/')
    expect(JSON.parse(result.output).screenshot).toMatchObject({ retainedInHistory: true, omittedFromStream: true })
    expect(JSON.parse(result.output).interaction.screenshot.dataUrl).toBe(screenshot.dataUrl)
    const observed = vi.mocked(f.ctx.runObserver!.onToolEnd!).mock.calls[0][0]
    expect(JSON.parse(observed.output!).screenshot.dataUrl).toBe(screenshot.dataUrl)
    const bus = new StreamBus(new AbortController())
    for (const frame of frames) await bus.publish(frame)
    await bus.endOrdered()
    expect(bus.snapshot().finished).toBe(true)
    expect(bus.snapshot().publicationRecovery).toBeUndefined()
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'succeeded' })
  })

  it('preflights the entire batch before writing, persists pending before its event, and pairs every skipped sibling', async () => {
    const f = fixture([call('write-first'), call('approve', 'execute_cmd'), call('read-last', 'read_file')])
    let persisted = false
    f.ctx.tools.preflight = vi.fn(async name => name === 'execute_cmd' ? { success: false, output: 'approval required', needsConfirmation: true, pendingAction: { type: 'exec_policy' } } : undefined)
    f.ctx.onPending = vi.fn(async pending => { expect(pending).toMatchObject({ requestId: 'approve', toolCallId: 'approve', kind: 'permission' }); persisted = true })
    const frames = await f.run()
    expect(persisted).toBe(true)
    expect(f.ctx.tools.preflight).toHaveBeenCalledTimes(3)
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    expect(toolResults(frames).map(frame => frame.status)).toEqual(['waiting', 'waiting', 'waiting'])
    expect(f.history.filter(message => message.role === 'tool')).toHaveLength(0)
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'blocked', stopReason: 'permission' })
  })

  it('an ask between siblings leaves no preceding orphan and performs no side effects', async () => {
    const f = fixture([call('before'), { id: 'ask', name: 'ask_user', args: { question: 'Choose a path' } }, call('after')])
    let deferred: unknown
    f.ctx.commitPendingBatch = vi.fn(async (_pending, calls) => { deferred = calls })
    const frames = await f.run()
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    expect(f.ctx.onPending).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ask', requestId: 'ask', question: 'Choose a path' }))
    expect(toolResults(frames)).toHaveLength(3)
    expect(f.history.filter(message => message.role === 'tool')).toHaveLength(0)
    expect(deferred).toMatchObject([
      { toolCall: { id: 'before' }, batchIndex: 0 },
      { toolCall: { id: 'after' }, batchIndex: 2 },
    ])
  })

  it('derives a non-empty summary question and preserves questions[] for multi-question ask_user calls', async () => {
    const questions = [
      { id: 'q1', header: '格式', question: '希望使用哪种导出格式？', options: [{ label: 'HTML' }, { label: 'PDF' }] },
      { id: 'q2', header: '范围', question: '包含哪些章节？', options: [{ label: '摘要' }, { label: '明细' }], multiSelect: true },
    ]
    const f = fixture([{ id: 'ask-batch', name: 'ask_user', args: { questions } }])
    const frames = await f.run()
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    expect(f.ctx.onPending).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'ask',
      requestId: 'ask-batch',
      question: '希望使用哪种导出格式？（共 2 个问题）',
      args: { questions },
    }))
    const permissionFrame = frames.find(frame => frame.startsWith('\x00__permission_request__'))
    expect(permissionFrame).toBeDefined()
    expect(JSON.parse(permissionFrame!.slice('\x00__permission_request__'.length))).toMatchObject({
      kind: 'ask',
      toolName: 'ask_user',
      question: '希望使用哪种导出格式？（共 2 个问题）',
      args: { questions },
    })
    expect(f.outcomes.at(-1)).toMatchObject({
      status: 'blocked',
      stopReason: 'needs_user',
      error: { code: 'NEEDS_USER', message: '希望使用哪种导出格式？（共 2 个问题）' },
    })
  })

  it('parks every waiting permission and ask_user call in one batch without dropping waiting siblings', async () => {
    const f = fixture([
      call('approve-cmd', 'execute_cmd'),
      { id: 'ask-single', name: 'ask_user', args: { question: '选择构建模式？', options: [{ label: '开发' }, { label: '生产' }] } },
      { id: 'ask-multi', name: 'ask_user', args: { question: '选择目标平台？', options: [{ label: 'macOS' }, { label: 'Windows' }], multiSelect: true } },
      call('unstarted-read', 'read_file'),
    ])
    const stagedBatches: Pending[][] = []
    const committedBatches: Pending[][] = []
    f.ctx.tools.preflight = vi.fn(async name => name === 'execute_cmd'
      ? { success: false, output: 'approval required', needsConfirmation: true, pendingAction: { type: 'exec_policy' } }
      : undefined)
    f.ctx.onPendingBatch = vi.fn(async list => { stagedBatches.push(list) })
    f.ctx.commitPendingBatch = vi.fn(async list => { committedBatches.push(list) })

    const frames = await f.run()
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    expect(stagedBatches).toHaveLength(1)
    expect(stagedBatches[0].map(item => [item.requestId, item.kind])).toEqual([
      ['approve-cmd', 'permission'],
      ['ask-single', 'ask'],
      ['ask-multi', 'ask'],
    ])
    expect(committedBatches).toHaveLength(1)
    expect(committedBatches[0].map(item => item.requestId)).toEqual(['approve-cmd', 'ask-single', 'ask-multi'])
    expect(toolResults(frames).map(frame => frame.status)).toEqual(['waiting', 'waiting', 'waiting', 'waiting'])
    expect(f.history.filter(message => message.role === 'tool')).toHaveLength(0)
    const permissionFrames = frames
      .filter(frame => frame.startsWith('\x00__permission_request__'))
      .map(frame => JSON.parse(frame.slice('\x00__permission_request__'.length)))
    expect(permissionFrames.map(frame => frame.requestId)).toEqual(['approve-cmd', 'ask-single', 'ask-multi'])
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'blocked', stopReason: 'permission' })
  })

  it('resumes every answered call in resumeToolCalls in order with per-item approval context', async () => {
    const f = fixture([])
    const observedApprovals: Array<{ currentToolCallId?: string; approvedToolCallId?: string; resumeId?: string }> = []
    f.ctx.tools.execute = vi.fn(async (_name, _args, invocation) => {
      observedApprovals.push({
        currentToolCallId: invocation.currentToolCallId,
        approvedToolCallId: invocation.approvedToolCallId,
        resumeId: invocation.resumeToolCall?.toolCall.id,
      })
      return { success: true, output: `ran:${invocation.currentToolCallId}` }
    })
    f.ctx.resumeToolCalls = [
      { toolCall: { id: 'cmd-1', name: 'execute_cmd', args: { command: 'echo 1' } }, messageId: 'm-1', decision: 'approved', output: 'approved' },
      { toolCall: { id: 'ask-1', name: 'ask_user', args: { question: 'Q1' } }, messageId: 'm-2', decision: 'answered', output: '开发' },
      { toolCall: { id: 'cmd-2', name: 'execute_cmd', args: { command: 'rm -rf .' } }, messageId: 'm-3', decision: 'rejected', output: 'rejected' },
      { toolCall: { id: 'cmd-3', name: 'execute_cmd', args: { command: 'echo 3' } }, messageId: 'm-4', decision: 'approved', output: 'approved' },
    ]
    f.ctx.resumeToolCall = f.ctx.resumeToolCalls[0]

    const frames = await f.run(null)
    expect(observedApprovals).toEqual([
      { currentToolCallId: 'cmd-1', approvedToolCallId: 'cmd-1', resumeId: 'cmd-1' },
      { currentToolCallId: 'cmd-3', approvedToolCallId: 'cmd-3', resumeId: 'cmd-3' },
    ])
    expect(toolResults(frames).map(frame => [frame.toolCallId, frame.status, frame.output])).toEqual([
      ['cmd-1', 'succeeded', 'ran:cmd-1'],
      ['ask-1', 'succeeded', '开发'],
      ['cmd-2', 'interrupted', '用户拒绝此操作，未执行'],
      ['cmd-3', 'succeeded', 'ran:cmd-3'],
    ])
    expect(f.history.filter(message => message.role === 'tool').map(message => message.toolCallId)).toEqual([
      'cmd-1', 'ask-1', 'cmd-2', 'cmd-3',
    ])
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'succeeded' })
  })

  it.each(['success', 'failed', 'waiting', 'cancelled', 'explicit'] as const)('checks actual approval outcome before completing a parked plan: %s', async scenario => {
    const update = (id: string, status: string): ToolCall => ({ id, name: 'plan_update', args: {
      plan: [{ step: 'apply change', status }], ...(id === 'end' && scenario === 'explicit' ? { expectedRevision: 2 } : {}),
    } })
    const cmd = call('authorized', 'execute_cmd')
    const f = fixture([update('start', 'in_progress'), cmd, update('end', 'completed')])
    f.ctx.tools.list = () => [{ name: 'plan_update', description: 'Plan', parameters: { type: 'object', properties: {} } }]
    f.ctx.tools.preflight = vi.fn(async name => name === 'execute_cmd'
      ? { success: false, output: 'approve', needsConfirmation: true } : undefined)
    f.ctx.onPendingBatch = vi.fn(async (pending, deferred) => {
      f.ctx.resumeDeferredToolCalls = JSON.parse(JSON.stringify(deferred))
      f.ctx.resumeToolCalls = [{ toolCall: cmd, messageId: pending[0].messageId, decision: 'approved' }]
    })
    f.ctx.commitPendingBatch = vi.fn(async () => {})
    await f.run()
    expect(f.ctx.resumeDeferredToolCalls).toHaveLength(2)
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    const executed: string[] = []
    const versions: unknown[] = []
    const approvals: Array<string | undefined> = []
    const controller = new AbortController()
    f.ctx.signal = controller.signal
    f.ctx.tools.execute = vi.fn(async (name, args, invocation) => {
      executed.push(invocation.currentToolCallId!)
      approvals.push(invocation.approvedToolCallId)
      if (name === 'execute_cmd') {
        if (scenario === 'cancelled') controller.abort()
        return { success: scenario === 'success' || scenario === 'explicit', output: scenario, needsConfirmation: scenario === 'waiting' }
      }
      versions.push(args.expectedRevision)
      return { success: true, output: '{"revision":3}' }
    })
    await f.run(null)
    expect(executed).toEqual(scenario === 'cancelled' ? ['authorized'] : ['authorized', 'start', ...(['success', 'explicit'].includes(scenario) ? ['end'] : [])])
    expect(approvals).toEqual(executed.map(id => id === cmd.id ? cmd.id : undefined))
    expect(versions).toEqual(scenario === 'cancelled' ? [] : scenario === 'success' ? [2, 3] : scenario === 'explicit' ? [2, 2] : [2])
    if (scenario === 'failed' || scenario === 'waiting') expect(f.history.filter(m => m.toolCallId === 'end').at(-1)?.metadata?.success).toBe(false)
  })

  it('resumes deferred calls by original id after an answer and reruns live preflight without inherited approval', async () => {
    const calls = [call('cmd-before', 'execute_cmd'), { id: 'ask', name: 'ask_user', args: { question: 'Continue?' } }, call('cmd-after', 'execute_cmd')]
    const f = fixture(calls)
    const parked = f.ctx.history.append.bind(f.ctx.history)
    f.ctx.history.append = async (message, scope) => {
      if (message.role === 'tool') return message.id ?? 'parked'
      return parked(message, scope)
    }
    f.ctx.onPendingBatch = vi.fn(async (_pending, deferred) => {
      f.ctx.resumeDeferredToolCalls = deferred
    })
    f.ctx.commitPendingBatch = vi.fn(async () => {})
    await f.run()
    expect(f.ctx.resumeDeferredToolCalls).toHaveLength(2)
    expect(f.ctx.tools.preflight).toHaveBeenCalledTimes(3)
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    f.ctx.history.append = async (message, scope) => {
      if (message.role === 'assistant' && message.toolCall && ['cmd-before', 'cmd-after'].includes(message.toolCall.id)) {
        throw new Error('Deferred resume must not register the original assistant call again')
      }
      return parked(message, scope)
    }
    f.ctx.resumeToolCalls = [{ toolCall: calls[1], messageId: 'ask-message', decision: 'answered', output: 'Continue' }]
    f.ctx.approvedToolCallId = 'approved-command'
    f.ctx.resumeToolCall = { toolCall: call('approved-command', 'execute_cmd'), decision: 'approved' }
    const invocations: Array<{ id?: string; approved?: string; resume?: string }> = []
    f.ctx.tools.execute = vi.fn(async (_name, _args, invocation) => {
      invocations.push({ id: invocation.currentToolCallId, approved: invocation.approvedToolCallId, resume: invocation.resumeToolCall?.toolCall.id })
      return { success: true, output: `ran:${invocation.currentToolCallId}` }
    })
    const frames = await f.run(null)
    expect(invocations).toEqual([
      { id: 'cmd-before', approved: undefined, resume: undefined },
      { id: 'cmd-after', approved: undefined, resume: undefined },
    ])
    expect(f.ctx.tools.preflight).toHaveBeenCalledTimes(5)
    expect(toolResults(frames).map(frame => [frame.toolCallId, frame.status])).toEqual([
      ['ask', 'succeeded'], ['cmd-before', 'succeeded'], ['cmd-after', 'succeeded'],
    ])
    expect(f.history.filter(message => message.role === 'tool').map(message => message.toolCallId)).toEqual(['ask', 'cmd-before', 'cmd-after'])
    expect(frames.filter(frame => frame.startsWith('\x00__tool_start__')).map(frame => JSON.parse(frame.slice('\x00__tool_start__'.length)).toolCallId)).toEqual(['cmd-before', 'cmd-after'])
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'succeeded' })
  })

  it('parks again when a deferred call still needs permission after resume', async () => {
    const f = fixture([])
    f.ctx.resumeToolCalls = [{ toolCall: { id: 'ask', name: 'ask_user', args: { question: 'Continue?' } }, messageId: 'ask-message', decision: 'answered', output: 'yes' }]
    f.ctx.resumeDeferredToolCalls = [
      { toolCall: call('confirm', 'execute_cmd'), messageId: 'confirm-message', batchIndex: 1 },
      { toolCall: call('queued', 'execute_cmd'), messageId: 'queued-message', batchIndex: 2 },
    ]
    f.ctx.tools.preflight = vi.fn(async (_name, _args, invocation) => invocation.currentToolCallId === 'confirm'
      ? { success: false, output: 'Approval still required', needsConfirmation: true, pendingAction: { type: 'exec_policy' } } : undefined)
    let committed: unknown
    f.ctx.onPendingBatch = vi.fn(async () => {})
    f.ctx.commitPendingBatch = vi.fn(async (_pending, deferred) => { committed = deferred })
    const frames = await f.run(null)
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    expect(committed).toMatchObject([{ toolCall: { id: 'queued' }, batchIndex: 1 }])
    expect(toolResults(frames).map(frame => [frame.toolCallId, frame.status])).toEqual([
      ['ask', 'succeeded'], ['confirm', 'waiting'], ['queued', 'waiting'],
    ])
    expect(f.history.filter(message => message.role === 'tool').map(message => message.toolCallId)).toEqual(['ask'])
    expect(f.llm.stream).not.toHaveBeenCalled()
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'blocked', stopReason: 'permission' })
  })

  it.each([{ source: false }, { source: true }])('does not resume deferred side effects after a rejected or paused sibling (%s)', async ({ source }) => {
    const f = fixture([])
    f.ctx.resumeToolCalls = [{ toolCall: call('rejected', 'execute_cmd'), messageId: 'rejected-message', decision: 'rejected',
      ...(source ? { pendingAction: { type: 'source_change', phase: 'build', choices: ['pause', 'recheck', 'rebuild', 'skip'] }, output: 'pause' } : {}) }]
    f.ctx.resumeDeferredToolCalls = [{ toolCall: call('not-run', 'execute_cmd'), messageId: 'not-run-message', batchIndex: 1 }]
    const frames = await f.run(null)
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    expect(toolResults(frames).map(frame => [frame.toolCallId, frame.status])).toEqual([
      ['rejected', 'interrupted'], ['not-run', 'cancelled'],
    ])
    expect(toolResults(frames)[1].metadata).toMatchObject({ notExecuted: true, notExecutedReason: 'sibling_rejected' })
    expect(f.history.filter(message => message.role === 'tool')).toHaveLength(2)
    expect(f.ctx.commitPendingBatch).toBeUndefined()
  })

  it('only proven read-only calls overlap and unknown tools execute one by one', async () => {
    const f = fixture([call('r1', 'read_file'), call('r2', 'read_file'), call('w1'), call('w2')])
    f.ctx.tools.executionMode = name => name === 'read_file' ? 'readonly' : 'serial'
    const running = new Set<string>()
    let readOverlap = false
    f.ctx.tools.execute = vi.fn(async (_name, _args, invocation) => {
      const id = invocation.currentToolCallId!
      running.add(id)
      if (id === 'r2') readOverlap = running.has('r1')
      if (id.startsWith('w')) expect([...running]).toEqual([id])
      await new Promise(resolve => setTimeout(resolve, 5))
      running.delete(id)
      return { success: true, output: id }
    })
    await f.run()
    expect(readOverlap).toBe(true)
    expect(f.history.filter(message => message.role === 'tool')).toHaveLength(4)
  })

  it('settles every started sibling after a dynamic confirmation and a failure limit', async () => {
    vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '1')
    const f = fixture([call('waiting', 'read_file'), call('failed', 'read_file'), call('finished', 'read_file')])
    f.ctx.tools.executionMode = () => 'readonly'
    f.ctx.tools.execute = vi.fn(async (_name, _args, invocation) => invocation.currentToolCallId === 'waiting'
      ? { success: false, output: 'confirm', needsConfirmation: true }
      : { success: invocation.currentToolCallId === 'finished', output: invocation.currentToolCallId! })
    const frames = await f.run()
    expect(f.ctx.tools.execute).toHaveBeenCalledTimes(3)
    expect(toolResults(frames).map(frame => frame.status)).toEqual(['waiting', 'failed', 'succeeded'])
    expect(f.history.filter(message => message.role === 'tool').map(message => message.toolCallId)).toEqual(['failed', 'finished'])
  })

  it('does not trip the repeated-failure circuit for retryable transient outages', async () => {
    vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '1')
    const retry = call('retry', 'read_file')
    const f = fixture([retry])
    f.llm.stream = vi.fn(async function* () {
      yield { done: true, toolCalls: [{ ...retry, args: JSON.stringify(retry.args) }] }
    })
    f.ctx.tools.execute = vi.fn(async () => ({ success: false, status: 'failed', output: 'temporary network timeout',
      error: 'ETIMEDOUT', metadata: { retryable: true } } as ToolResult))
    await f.run()
    expect(f.outcomes.at(-1)).not.toMatchObject({ stopReason: 'repeated_failure' })
    expect(f.outcomes.at(-1)).toMatchObject({ stopReason: 'max_steps' })
  })

  it('continues identical reads when another developer changes the returned file each round', async () => {
    const f = fixture([])
    let request = 0, version = 0
    f.llm.stream = vi.fn(async function* () {
      if (request++ < 12) yield { done: true, toolCalls: [{ id: 'read-' + request, name: 'read_file', args: '{"path":"shared.ts"}' }] }
      else yield { done: true, content: 'All shared versions verified.' }
    })
    f.ctx.tools.execute = vi.fn(async () => ({ success: true, output: 'Shared file version ' + ++version }))
    await f.run('Verify shared development.', 20)
    expect(f.ctx.tools.execute).toHaveBeenCalledTimes(12)
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'succeeded' })
  })

  it('allows a configured zero to continue permanent failures until the model changes approach', async () => {
    vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '0')
    const f = fixture([])
    let request = 0
    f.llm.stream = vi.fn(async function* () {
      if (request++ < 12) yield { done: true, toolCalls: [{ id: 'read-' + request, name: 'read_file', args: '{"path":"missing.ts"}' }] }
      else yield { done: true, content: 'The file is missing; report the unresolved evidence.' }
    })
    f.ctx.tools.execute = vi.fn(async () => ({ success: false, output: 'File does not exist.', error: 'ENOENT' }))
    await f.run('Inspect missing file.', 20)
    expect(f.ctx.tools.execute).toHaveBeenCalledTimes(12)
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'succeeded' })
  })

  it('still stops genuinely unchanged successful calls when the optional limit is enabled', async () => {
    vi.stubEnv('MAX_CONSECUTIVE_FAILURES', '2')
    const f = fixture([])
    let request = 0
    f.llm.stream = vi.fn(async function* () {
      yield { done: true, toolCalls: [{ id: 'read-' + ++request, name: 'read_file', args: '{"path":"unchanged.ts"}' }] }
    })
    await f.run('Inspect unchanged file.', 20)
    expect(f.ctx.tools.execute).toHaveBeenCalledTimes(3)
    expect(f.outcomes.at(-1)).toMatchObject({ stopReason: 'repeated_failure' })
  })

  it('continues settling siblings if one history append fails', async () => {
    const f = fixture([call('first'), call('second')])
    const append = f.ctx.history.append
    f.ctx.history.append = vi.fn(async (message, context) => {
      if (message.role === 'tool' && message.toolCallId === 'first') throw new Error('storage unavailable')
      return append(message, context)
    })
    const frames = await f.run()
    expect(f.ctx.tools.execute).toHaveBeenCalledTimes(2)
    expect(toolResults(frames)).toHaveLength(2)
    expect(f.history.some(message => message.role === 'tool' && message.toolCallId === 'second')).toBe(true)
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'failed' })
  })

  it('parks duplicate command prompts once without deferring a duplicate execution', async () => {
    const cmd = { id: 'one', name: 'execute_cmd', args: { command: 'echo', args: ['a'] } }
    const f = fixture([cmd, { ...cmd, id: 'two' }, { ...cmd, id: 'three', args: { command: 'echo', args: ['b'] } }])
    f.ctx.tools.preflight = vi.fn(async () => ({ success: false, output: 'confirm', needsConfirmation: true, pendingAction: { type: 'confirm_command' } }))
    f.ctx.commitPendingBatch = vi.fn(async () => {})
    const frames = await f.run()
    expect(f.ctx.commitPendingBatch).toHaveBeenCalledTimes(1)
    expect(f.ctx.commitPendingBatch).toHaveBeenCalledWith([
      expect.objectContaining({ requestId: 'one' }), expect.objectContaining({ requestId: 'three' }),
    ], [])
    expect(f.llm.stream).toHaveBeenCalledTimes(1)
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    expect(toolResults(frames).map(frame => frame.status)).toEqual(['waiting', 'interrupted', 'waiting'])
  })

  it('executes an approved replay once and rejects a conflicting replay before execution', async () => {
    const answer = { toolCall: call('same', 'execute_cmd'), decision: 'approved' as const }
    const f = fixture([])
    f.ctx.resumeToolCalls = [answer, structuredClone(answer)]
    await f.run(null)
    expect(f.ctx.tools.execute).toHaveBeenCalledTimes(1)
    const conflict = fixture([])
    conflict.ctx.resumeToolCalls = [answer, { ...answer, decision: 'rejected' }]
    expect((await conflict.run(null)).join('')).toContain('[Error: Conflicting approval decisions]')
    expect(conflict.llm.stream).not.toHaveBeenCalled()
    expect(conflict.outcomes.at(-1)).toMatchObject({ status: 'failed' })
    expect(conflict.ctx.tools.execute).not.toHaveBeenCalled()
  })

  it('resumes the exact approved call once before the model and emits its original terminal card', async () => {
    const f = fixture([])
    f.ctx.resumeToolCall = { toolCall: call('approved', 'execute_cmd'), messageId: 'original-tool-message', decision: 'approved' }
    f.ctx.tools.execute = vi.fn(async (_name, _args, invocation) => {
      expect(invocation).toMatchObject({ currentToolCallId: 'approved', approvedToolCallId: 'approved' })
      expect(f.llm.stream).not.toHaveBeenCalled()
      return { success: true, output: 'executed original command', metadata: { test: 1 } }
    })
    const frames = await f.run(null)
    expect(f.ctx.tools.execute).toHaveBeenCalledTimes(1)
    expect(toolResults(frames)[0]).toMatchObject({ toolCallId: 'approved', messageId: 'original-tool-message', status: 'succeeded', metadata: { test: 1 }, outputPreview: 'executed original command' })
    expect(toolResults(frames)[0].durationMs).toBeTypeOf('number')
    expect(f.history.find(message => message.role === 'assistant')?.id).toBe('assistant-1')
    expect(frames).toContain('\x00__assistant_msg_id__assistant-1')
  })

  it('rejecting an approval performs no tool side effect and pairs the original call', async () => {
    const f = fixture([])
    f.ctx.resumeToolCall = { toolCall: call('rejected', 'execute_cmd'), decision: 'rejected' }
    const frames = await f.run(null)
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    expect(toolResults(frames)[0]).toMatchObject({ toolCallId: 'rejected', status: 'interrupted', success: false })
    expect(f.history[0]).toMatchObject({ role: 'tool', toolCallId: 'rejected' })
  })

  it('publishes actual recorded file changes even when the writer reports partial failure', async () => {
    const f = fixture([call('partial')])
    f.ctx.tools.execute = async () => ({ success: false, output: 'partial write', change: { id: 'actual-change', path: 'partial.txt' }, metadata: { fileMutationApplied: true } })
    const frames = await f.run()
    expect(frames.some(frame => frame.startsWith('\x00__file_change__') && frame.includes('actual-change'))).toBe(true)
    expect(f.history.find(message => message.role === 'user')).toMatchObject({ id: 'user-1', metadata: { rootRunId: 'root-1', turnId: 'turn-1' } })
  })

  it('cancels every announced tool when its provider aborts before completing the batch', async () => {
    const f = fixture([])
    const controller = new AbortController()
    f.ctx.signal = controller.signal
    f.llm.stream = async function* () {
      yield { done: false, toolCalls: [{ id: 'announced', name: 'write_file', args: '{"path":', index: 0 }] }
      controller.abort()
      throw new DOMException('cancelled', 'AbortError')
    }
    const frames = await f.run()
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    expect(toolResults(frames)).toMatchObject([{ toolCallId: 'announced', status: 'cancelled' }])
    expect(f.history.filter(message => message.role === 'tool').map(message => message.toolCallId)).toEqual(['announced'])
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'cancelled' })
  })

  it('marks announced tools interrupted at a final request output limit without executing them', async () => {
    const f = fixture([])
    f.llm.stream = async function* () { yield { done: true, finishReason: 'length', toolCalls: [{ id: 'limited', name: 'write_file', args: '{}', index: 0 }] } }
    const frames = await f.run('task', 1)
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    expect(toolResults(frames)).toMatchObject([{ toolCallId: 'limited', status: 'interrupted' }])
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'failed', stopReason: 'output_limit' })
  })

  it('reports a pending persistence failure without emitting an answerable card or retrying tools', async () => {
    const f = fixture([{ id: 'ask', name: 'ask_user', args: { question: 'A?' } }, call('skipped')])
    f.ctx.onPending = async () => { throw new Error('database failed') }
    const frames = await f.run()
    expect(f.ctx.tools.execute).not.toHaveBeenCalled()
    expect(f.llm.stream).toHaveBeenCalledTimes(1)
    expect(frames.some(frame => frame.startsWith('\x00__permission_request__'))).toBe(false)
    expect(toolResults(frames).map(frame => frame.status)).toEqual(['failed', 'cancelled'])
    expect(f.history.filter(message => message.role === 'tool')).toHaveLength(2)
    expect(f.outcomes.at(-1)).toMatchObject({ status: 'failed' })
  })

  it('waits for active siblings to cancel and gives a terminal result to queued serial work', async () => {
    const f = fixture([call('active', 'read_file'), call('abort', 'read_file'), call('unstarted')])
    const controller = new AbortController()
    f.ctx.signal = controller.signal
    f.ctx.tools.executionMode = name => name === 'read_file' ? 'readonly' : 'serial'
    let cleanedUp = false
    f.ctx.tools.execute = vi.fn(async (_name, _args, invocation) => {
      if (invocation.currentToolCallId === 'active') await new Promise<void>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => { cleanedUp = true; reject(controller.signal.reason) }, { once: true })
      })
      else { controller.abort(); throw controller.signal.reason }
      return { success: true, output: 'unreachable' }
    })
    const frames = await f.run()
    expect(cleanedUp).toBe(true)
    expect(f.ctx.tools.execute).toHaveBeenCalledTimes(2)
    expect(toolResults(frames).map(frame => frame.status)).toEqual(['cancelled', 'cancelled', 'cancelled'])
    expect(f.history.filter(message => message.role === 'tool')).toHaveLength(3)
  })

  it('persists all sibling results before a stream consumer can return at the first terminal frame', async () => {
    const f = fixture([call('one'), call('two'), call('three')])
    f.ctx.tools.executionMode = () => 'readonly'
    const iterator = new ReActStrategy(f.llm, { maxIterations: 3 }).run('task', f.ctx)[Symbol.asyncIterator]()
    try {
      for (;;) {
        const step = await iterator.next()
        if (step.done) throw new Error('No tool end was emitted')
        if (step.value.startsWith('\x00__tool_end__')) break
      }
      expect(f.history.filter(message => message.role === 'tool').map(message => message.toolCallId)).toEqual(['one', 'two', 'three'])
      expect(f.ctx.runObserver?.onToolEnd).toHaveBeenCalledTimes(3)
    } finally { await iterator.return?.() }
  })

  it('streams completed stage tool results immediately before later serial stages finish', async () => {
    const f = fixture([call('r1', 'read_file'), call('w1', 'write_file'), call('w2', 'write_file')])
    f.ctx.tools.executionMode = name => name === 'read_file' ? 'readonly' : 'serial'
    let releaseW1!: () => void
    let releaseW2!: () => void
    const w1Started = new Promise<void>(resolve => {
      f.ctx.tools.execute = vi.fn(async (_name, _args, invocation) => {
        const id = invocation.currentToolCallId!
        if (id === 'r1') return { success: true, output: 'read-ok' }
        if (id === 'w1') {
          resolve()
          await new Promise<void>(done => { releaseW1 = done })
          return { success: true, output: 'w1-ok' }
        }
        await new Promise<void>(done => { releaseW2 = done })
        return { success: true, output: 'w2-ok' }
      })
    })
    const iterator = new ReActStrategy(f.llm, { maxIterations: 3 }).run('task', f.ctx)[Symbol.asyncIterator]()
    const seenResults: string[] = []
    try {
      for (;;) {
        const step = await iterator.next()
        if (step.done) throw new Error('Stream ended before r1 result')
        if (step.value.startsWith('\x00__tool_result__')) {
          seenResults.push((JSON.parse(step.value.slice('\x00__tool_result__'.length)) as { toolCallId: string }).toolCallId)
          if (seenResults.includes('r1')) break
        }
      }
      // r1 finished and streamed its result while w1 has not completed yet.
      expect(seenResults).toEqual(['r1'])
      expect(f.history.filter(message => message.role === 'tool').map(message => message.toolCallId)).toEqual(['r1'])
      // Continue pulling next frame so w1 starts, then release w1 and confirm w1 streams before w2 completes.
      const nextAfterR1 = iterator.next()
      await w1Started
      releaseW1()
      let step = await nextAfterR1
      while (!step.done) {
        if (step.value.startsWith('\x00__tool_result__')) {
          seenResults.push((JSON.parse(step.value.slice('\x00__tool_result__'.length)) as { toolCallId: string }).toolCallId)
          if (seenResults.includes('w1')) break
        }
        step = await iterator.next()
      }
      expect(seenResults).toEqual(['r1', 'w1'])
      expect(f.history.filter(message => message.role === 'tool').map(message => message.toolCallId)).toEqual(['r1', 'w1'])
      // Drain remaining frames once w2 is released.
      const rest = (async () => {
        for (;;) {
          const item = await iterator.next()
          if (item.done) break
          if (item.value.startsWith('\x00__tool_result__')) {
            seenResults.push((JSON.parse(item.value.slice('\x00__tool_result__'.length)) as { toolCallId: string }).toolCallId)
          }
        }
      })()
      await new Promise(resolve => setTimeout(resolve, 10))
      releaseW2()
      await rest
      expect(seenResults).toEqual(['r1', 'w1', 'w2'])
    } finally {
      releaseW1?.()
      releaseW2?.()
      await iterator.return?.()
    }
  })

  it('stops unstarted serial stages when a stream consumer returns after an earlier streamed terminal frame', async () => {
    const f = fixture([call('one'), call('two'), call('three')])
    const iterator = new ReActStrategy(f.llm, { maxIterations: 3 }).run('task', f.ctx)[Symbol.asyncIterator]()
    try {
      for (;;) {
        const step = await iterator.next()
        if (step.done) throw new Error('No tool end was emitted')
        if (step.value.startsWith('\x00__tool_end__')) break
      }
      expect(f.history.filter(message => message.role === 'tool').map(message => message.toolCallId)).toEqual(['one'])
      expect(f.ctx.runObserver?.onToolEnd).toHaveBeenCalledTimes(1)
    } finally { await iterator.return?.() }
    expect(f.ctx.tools.execute).toHaveBeenCalledTimes(1)
  })
})
