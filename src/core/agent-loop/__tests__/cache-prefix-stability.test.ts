import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message, Tool } from '../../agent-context/types.js'
import type { LLMAdapter, LLMAdapterOptions } from '../../llm-adapter/types.js'
import { ToolRegistry } from '../../tool-registry/registry.js'
import { trustBuiltinTool } from '../../../security/tool-policy.js'
import { compactBuiltinToolDefinition } from '../../../tools/model-tool-definitions.js'
import { loadToolsTool } from '../../../tools/model-tool-loading.js'
import { projectOwnedSubagent } from '../../subagent/projection.js'
import { clearFoldedTurnContextCacheForTests, ReActStrategy } from '../react.js'
import { workspaceManager } from '../../../workspace/index.js'
import { clearSecurityMode, setSecurityMode } from '../../../security/policy-engine.js'

vi.mock('../../../storage/todo/index.js', () => ({ TodoStore: class { async list() { return [] } } }))
vi.mock('../../../storage/results/index.js', () => ({
  finalResults: {
    stalePaths: async () => [],
    prepare: async () => undefined,
    retainToolImages: async () => [],
  },
  TOOL_RESULT_IMAGE_ASSETS: '__aetherResultImageAssets',
}))

afterEach(() => {
  clearFoldedTurnContextCacheForTests()
  clearSecurityMode('prefix-stability', 'session-fold-context')
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('Main Agent cache prefix stability (Plan 1)', () => {
  it('keeps systemPrompt byte-identical when load_tools dynamically loads deferred tools', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    const persisted: Message[] = []
    const requests: Array<{ systemPrompt?: string; toolNames: string[] }> = []
    const registry = new ToolRegistry()
    const readTool: Tool = trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: 'file content' }),
    }, 'readonly')
    const officeTool: Tool = trustBuiltinTool({
      name: 'office_document',
      description: 'Edit Office files.',
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: 'office ok' }),
    }, 'serial')
    registry.register(readTool, compactBuiltinToolDefinition(readTool))
    registry.register(officeTool, compactBuiltinToolDefinition(officeTool))
    registry.register(trustBuiltinTool(loadToolsTool, 'readonly'), compactBuiltinToolDefinition(loadToolsTool))

    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-load-tools',
      rootRunId: 'run-1',
      turnId: 'turn-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/prefix-test',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => { persisted.push(message); return message.id ?? 'saved' }),
        getHistory: async () => [...persisted],
        getFullHistory: async () => [...persisted],
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    let step = 0
    const llm: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* (_history, options?: LLMAdapterOptions) {
        step++
        requests.push({
          systemPrompt: options?.systemPrompt,
          toolNames: (options?.tools ?? []).map(t => t.name),
        })
        if (step === 1) {
          yield { done: true, toolCalls: [{ index: 0, id: 'call-load', name: 'load_tools', args: JSON.stringify({ names: ['office_document'] }) }] }
        } else {
          yield { done: true, content: 'Done.' }
        }
      },
    }

    for await (const _frame of new ReActStrategy(llm, { maxIterations: 4 }).run('Inspect and edit.', ctx)) { /* consume */ }

    expect(requests).toHaveLength(2)
    expect(requests[0].toolNames).not.toContain('office_document')
    expect(requests[1].toolNames.slice(0, requests[0].toolNames.length)).toEqual(requests[0].toolNames)
    expect(requests[1].toolNames.at(-1)).toBe('office_document')
    expect(requests[1].systemPrompt).toBe(requests[0].systemPrompt)
  })

  it('steps microCompactToolResults through [10, 4, 2] until reaching headroom target', async () => {
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    const hugeBlock = 'x'.repeat(32_000)
    const persisted: Message[] = [
      { id: 'u-0', role: 'user', content: 'Run audit' },
      { id: 'a-1', role: 'assistant', content: '', toolCall: { id: 'tc-1', name: 'read_file', args: { path: 'a.ts' } } },
      { id: 't-1', role: 'tool', toolCallId: 'tc-1', toolName: 'read_file', content: hugeBlock },
      { id: 'a-2', role: 'assistant', content: '', toolCall: { id: 'tc-2', name: 'read_file', args: { path: 'b.ts' } } },
      { id: 't-2', role: 'tool', toolCallId: 'tc-2', toolName: 'read_file', content: hugeBlock },
    ]
    const seenKeepRecent: number[] = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object' },
      execute: async () => ({ success: true, output: 'ok' }),
    }, 'readonly'))

    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-micro-compact',
      rootRunId: 'run-2',
      turnId: 'turn-2',
      toolProfile: 'general',
      tokenBudget: 16_000,
      modelCaps: { contextWindow: 16_000 },
      workspaceDir: '/prefix-test',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => { persisted.push(message); return message.id ?? 'saved' }),
        getHistory: async () => [...persisted],
        getFullHistory: async () => [...persisted],
        microCompactToolResults: vi.fn(async (_c: AgentContext, opts?: { keepRecent?: number }) => {
          const keepRecent = opts?.keepRecent ?? 10
          seenKeepRecent.push(keepRecent)
          if (keepRecent === 10) return { cleared: 0, freedTokens: 0 }
          if (keepRecent === 4) {
            persisted[2] = { ...persisted[2], content: '[cleared]' }
            persisted[4] = { ...persisted[4], content: '[cleared]' }
            return { cleared: 2, freedTokens: 14_000 }
          }
          return { cleared: 0, freedTokens: 0 }
        }),
        compress: vi.fn(async () => ({ preTokens: 0, postTokens: 0 })),
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    const llm: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* () {
        yield { done: true, content: 'Summary.' }
      },
    }

    for await (const _frame of new ReActStrategy(llm, { maxIterations: 2 }).run('Continue.', ctx)) { /* consume */ }

    expect(seenKeepRecent).toEqual([10, 4])
    expect(ctx.history.compress).not.toHaveBeenCalled()
  })

  it('stamps subagent result projection with monotonic createdAt instead of older finishedAt', async () => {
    const past = Date.now() - 60_000
    const before = Date.now()
    let appendedMessage: Message | undefined
    const history = {
      appendIfActiveToolCallAnchor: vi.fn(async (msg: Message) => {
        appendedMessage = msg
        return { messageId: msg.id!, disposition: 'appended' as const }
      }),
    }
    const store = {
      ownedParentProjection: vi.fn(async () => ({ acknowledged: false })),
      getRunView: vi.fn(async () => ({
        runId: 'sub-1',
        parentSessionId: 'parent-1',
        parentConversationId: 'conv-1',
        parentMessageId: 'msg-1',
        parentToolCallId: 'tc-1',
        parentToolName: 'subagent_start',
        childSessionId: 'child-1',
        tenantId: 'tenant-1',
        agentName: 'researcher',
        task: 'Inspect module',
        status: 'succeeded',
        summary: 'Done',
        createdAt: past - 10_000,
        updatedAt: past,
        finishedAt: past,
      })),
      ackOwnedProjection: vi.fn(async () => {}),
    }
    const disposition = await projectOwnedSubagent(history as any, store as any, 'tenant-1', 'sub-1', 1)
    expect(disposition).toBe('appended')
    expect(appendedMessage?.createdAt).toBeGreaterThanOrEqual(before)
  })

  it('folds turn-start runtime context into projected user message, omits unchanged trailing requestContext across tool steps and keeps cross-turn prefix byte-identical', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-10T08:00:00Z'))
    vi.stubEnv('ENABLE_LONG_TERM_MEMORY', 'false')
    const roots = vi.spyOn(workspaceManager, 'getPaths').mockReturnValue(['/stable-project'])
    setSecurityMode('prefix-stability', 'session-fold-context', 'standard')

    const persisted: Message[] = []
    const captured: Array<{ messages: Message[]; options: LLMAdapterOptions }> = []
    const registry = new ToolRegistry()
    registry.register(trustBuiltinTool({
      name: 'read_file',
      description: 'Read a file.',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      execute: async () => {
        // Only clock advances by 20s; semantic state is unchanged -> no trailing requestContext needed.
        vi.setSystemTime(new Date('2026-12-10T08:00:20Z'))
        return { success: true, output: 'file content' }
      },
    }, 'readonly'))

    let msgSeq = 0
    const ctx = {
      tenantId: 'prefix-stability',
      sessionId: 'session-fold-context',
      rootRunId: 'run-fold-1',
      turnId: 'turn-fold-1',
      toolProfile: 'general',
      tokenBudget: 200_000,
      workspaceDir: '/stable-project',
      memoryScopes: [],
      tools: registry,
      history: {
        append: vi.fn(async (message: Message) => {
          const id = message.id ?? `msg-${++msgSeq}`
          persisted.push({ ...message, id })
          return id
        }),
        getHistory: async () => persisted.map(m => ({ ...m })),
        getFullHistory: async () => persisted.map(m => ({ ...m })),
        getRawTokenCount: async () => 0,
      },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as AgentContext

    let step = 0
    const llm: LLMAdapter = {
      model: 'scripted',
      provider: 'scripted',
      countTokens: () => 0,
      complete: vi.fn(),
      stream: async function* (messages, options) {
        captured.push({ messages: structuredClone(messages), options: options! })
        step++
        if (step === 1) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-1', name: 'read_file', args: '{"path":"a.ts"}' }] }
        } else if (step === 2) {
          yield { done: true, content: 'Turn 1 done.' }
        } else if (step === 3) {
          yield { done: true, toolCalls: [{ index: 0, id: 'tc-2', name: 'read_file', args: '{"path":"b.ts"}' }] }
        } else {
          yield { done: true, content: 'Turn 2 done.' }
        }
      },
    }

    // Turn 1: two steps (tool call + answer)
    for await (const _frame of new ReActStrategy(llm, { maxIterations: 4, systemPrompt: 'Static system.' }).run('Inspect a.ts', ctx)) { /* consume */ }

    expect(captured).toHaveLength(2)
    expect(captured[0].options.requestContext).toBeUndefined()
    expect(captured[1].options.requestContext).toBeUndefined()
    expect(String(captured[0].messages[0].content)).toContain('[Turn runtime context]')
    expect(String(captured[0].messages[0].content)).toContain('Inspect a.ts')
    expect(captured[1].messages.slice(0, captured[0].messages.length)).toEqual(captured[0].messages)
    // Persisted history stays clean (no folded runtime context)
    expect(JSON.stringify(persisted)).not.toContain('[Turn runtime context]')

    // Turn 2: advance time and trigger a mid-turn workspace change on step 3 -> step 4
    vi.setSystemTime(new Date('2026-12-10T08:05:00Z'))
    const origExecute = registry.execute.bind(registry)
    vi.spyOn(registry, 'execute').mockImplementationOnce(async (...args) => {
      roots.mockReturnValue(['/changed-project'])
      return origExecute(...args)
    })
    for await (const _frame of new ReActStrategy(llm, { maxIterations: 4, systemPrompt: 'Static system.' }).run('Inspect b.ts', ctx)) { /* consume */ }

    expect(captured).toHaveLength(4)
    // Turn 2 replays Turn 1's exact folded user message so Turn 2's prefix matches Turn 1's messages byte-for-byte
    expect(captured[2].messages.slice(0, captured[1].messages.length)).toEqual(captured[1].messages)
    expect(captured[2].options.requestContext).toBeUndefined()
    // Mid-turn workspace change emits trailing requestContext delta without mutating earlier projected user messages
    expect(captured[3].options.requestContext).toContain('/changed-project')
    expect(captured[3].messages.slice(0, captured[2].messages.length)).toEqual(captured[2].messages)
    expect(JSON.stringify(persisted)).not.toContain('[Turn runtime context]')
  })
})
