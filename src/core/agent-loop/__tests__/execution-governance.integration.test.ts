import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message } from '../../agent-context/index.js'
import type { LLMAdapter, LLMStreamChunk } from '../../llm-adapter/types.js'
import type { RunOutcome } from '../../subagent/types.js'
import { ReActStrategy } from '../react.js'
import Fastify from 'fastify'
import fs from 'node:fs'
import { resolve } from 'node:path'
import { settingsRoutes } from '../../../api/http/routes/settings.js'
import { systemConfigStore } from '../../../storage/sqlite/system-config.js'

vi.mock('../../../storage/todo/index.js', () => ({ TodoStore: class {
  async list() { return [] }
  async getPlan() { return { plan: [], revision: 0, updatedAt: 0 } }
} }))
afterEach(() => { vi.unstubAllEnvs() })

const requestLimit = 96
const tools = ['plan_update', 'read_file', 'write_file'] as const
type Tool = typeof tools[number]
type Scenario = 'pending' | 'reports' | 'repeat' | 'progress' | 'cancel' | 'unavailable' | 'replan' | 'mixed'
const independentPath = 'independent.txt'
const path = 'module.txt'
const plan = [{ step: 'Verify module', status: 'in_progress' }]

// Same in-memory history and tool transport as react-tool-repetition and task-plan-controls.
async function run(name: Tool, scenario: Scenario, configured?: { profile: 'general' | 'code'; onStart?: () => Promise<void> }) {
  vi.stubEnv('MAX_CONSECUTIVE_FAILURES', undefined)
  const controller = new AbortController()
  const history: Message[] = []
  const outcomes: RunOutcome[] = []
  let compacted = false
  let requests = 0
  let executions = 0
  const execute = vi.fn(async (tool: string, args: Record<string, unknown>, _invocation: AgentContext) => {
    executions++
    if (scenario === 'pending') return { success: false, output: 'receipt lost', metadata: { unknownEffect: true } }
    if (tool === 'plan_update') return { success: true, output: JSON.stringify({ plan, revision: 1 }) }
    const content = tool === 'write_file' ? args.data : scenario === 'progress' ? `version ${executions}` : 'same'
    return { success: true, output: JSON.stringify({ path: args.path, content }),
      ...(tool === 'write_file' ? { metadata: { fileMutationApplied: true, afterVersion: content } } : {}) }
  })
  const ctx = {
    tenantId: 'tenant', sessionId: 'session', rootRunId: 'root', turnId: 'turn',
    userMessageId: 'user', assistantMessageId: 'assistant', workspaceDir: '.', signal: controller.signal,
    toolProfile: configured?.profile ?? 'code', tokenBudget: 100_000, modelCaps: { contextWindow: 100_000 },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    history: {
      append: async (message: Message) => { history.push(message); return message.id ?? 'saved' },
      getHistory: async () => compacted ? [{ role: 'user', content: 'Summary', metadata: { isCompactSummary: true } }] : [...history], getFullHistory: async () => [...history],
      microCompactToolResults: async () => ({ cleared: 0, freedTokens: 0 }),
      compress: async () => {
        if (scenario === 'reports') compacted = true
        return { preTokens: 99000, postTokens: 10 }
      },
    },
    tools: {
      list: () => tools.map(name => ({ name, description: name, parameters: { type: 'object' } })),
      has: (tool: Tool) => tools.includes(tool), executionMode: (tool: Tool) => tool === 'read_file' ? 'readonly' : 'serial',
      preflight: async () => undefined, execute,
    },
    runObserver: { onOutcome: async (outcome: RunOutcome) => { outcomes.push(outcome) }, onToolStart: vi.fn(), onToolEnd: vi.fn() },
  } as unknown as AgentContext
  let alternatives = 0
  const model: LLMAdapter = {
    model: 'model', provider: 'mock', countTokens: () => 0, complete: vi.fn(),
    async *stream(_messages, options): AsyncGenerator<LLMStreamChunk> {
      // Independent of the engine's iteration policy. Hitting this guard must fail the test.
      if (++requests >= requestLimit) {
        controller.abort()
        throw new DOMException('Test request limit reached', 'AbortError')
      }
      if (requests === 4 && scenario === 'cancel') {
        controller.abort()
        throw new DOMException('User cancelled', 'AbortError')
      }
      if (requests === 4 && scenario === 'unavailable') throw new Error('Model unavailable')
      if (requests === 1) await configured?.onStart?.()
      if (scenario === 'reports') {
        if (!options?.tools?.length || requests === 15 || (name === 'read_file' && requests === 5)) {
          yield { content: 'Final ', done: false }
          yield { content: 'answer', done: true, finishReason: 'stop' }
          return
        }
        yield { content: `Phase completed ${requests}.`, promptTokens: requests === 2 ? 99000 : 100, done: false }
      }
      if (scenario === 'pending' && requests === 3) {
        yield { done: true, content: 'Write not confirmed.', finishReason: 'stop' }
        return
      }
      const recovering = scenario === 'replan' || scenario === 'mixed'
      const recovered = recovering && alternatives === (scenario === 'mixed' ? 3 : 1)
      if (recovered || (requests === 33 && (scenario === 'progress' || scenario === 'repeat' || configured))) {
        yield { done: true, content: 'Verified.', finishReason: 'stop' }
        return
      }
      const args = name === 'plan_update' ? { plan } : name === 'read_file' ? { path }
        : { path, data: scenario === 'progress' ? `version ${requests}` : 'same' }
      const repeated = { id: `call-${requests}`, index: 0, name, args: JSON.stringify(args) }
      // Wait for a real refusal, not a fixed threshold or an advisory prompt.
      if (recovering && history.some(m => m.role === 'tool' && m.metadata?.governanceBlocked === true)) {
        if (!options?.tools?.some(tool => tool.name === 'write_file')) throw new Error('No opportunity to replan')
        const independent = { id: `independent-${++alternatives}`, index: scenario === 'mixed' ? 1 : 0, name,
          args: JSON.stringify({ path: independentPath, data: `version ${alternatives}` }) }
        yield { done: true, finishReason: 'tool_calls', toolCalls: scenario === 'mixed' ? [repeated, independent] : [independent] }
        return
      }
      yield { done: true, finishReason: 'tool_calls', toolCalls: [repeated] }
    },
  }
  let visible = ''
  for await (const _frame of new ReActStrategy(model, configured ? {} : { governanceMode: 'enforce' }).run('Implement and verify the module.', ctx)) { if (!_frame.startsWith('\x00')) visible += _frame }
  if (scenario === 'reports') {
    expect(compacted).toBe(true)
    expect(visible.match(/Phase completed/g)).toHaveLength(1)
    expect(visible).toContain('Final answer')
    expect(history.filter(m => m.toolCall && m.content)).toHaveLength(1)
  }
  expect(requests).toBeLessThan(requestLimit)
  expect(outcomes).toHaveLength(1)
  const results = history.filter(message => message.role === 'tool')
  const blocked = results.filter(message => message.metadata?.governanceBlocked === true)
  const actual = results.filter(message => message.metadata?.governanceBlocked !== true)
  const dispatched = execute.mock.calls.map(([tool, args, invocation]) => ({ tool, args, id: invocation.currentToolCallId }))
  expect(results.map(m => m.toolCallId)).toEqual(history.filter(m => m.toolCall).map(m => m.toolCall!.id))
  expect(new Set(results.map(m => m.toolCallId)).size).toBe(results.length)
  expect(actual).toHaveLength(executions)
  expect(actual.map(m => m.toolCallId)).toEqual(dispatched.map(call => call.id))
  if (scenario === 'pending') {
    expect(visible).toBe('Write not confirmed.')
    expect(history.at(-1)?.content).toBe(visible)
    expect(history.at(-1)?.metadata?.partial).not.toBe(true)
    expect(actual[0].metadata?.success).toBe(false)
  } else for (const result of actual) {
    expect(result).toMatchObject({ toolName: name, metadata: { success: true, status: 'succeeded' } })
    expect(result.metadata?.notExecuted).not.toBe(true)
  }
  for (const result of blocked) {
    expect(result).toMatchObject({ toolName: name, metadata: { success: false, status: 'failed', governanceBlocked: true } })
    expect(result.content).toContain('未执行')
  }
  return { outcome: outcomes[0], requests, executions, results, blocked, dispatched }
}

describe('ReAct execution governance', () => {
  it('blocks replay without overriding the final response or failing the turn', async () => {
    const result = await run('write_file', 'pending')
    expect(result.executions).toBe(1)
    expect(result.blocked).toHaveLength(1)
    expect(result.outcome).toMatchObject({ status: 'succeeded', output: 'Write not confirmed.' })
  })
  it.each(['general', 'code'] as const)('snapshots persisted settings for each %s run', async profile => {
    const root = resolve('.e2e-tmp/governance')
    fs.mkdirSync(root, { recursive: true })
    const dir = fs.mkdtempSync(resolve(root, 'settings-'))
    vi.stubEnv('AETHER_CONFIG_STORE', 'file')
    vi.stubEnv('AETHER_GLOBAL_DIR', dir)
    vi.stubEnv('DATA_DIR', resolve(dir, 'agent.db'))
    vi.stubEnv('AUTH_ENABLED', 'false')
    vi.stubEnv('GOVERNANCE_MODE', undefined)
    const app = Fastify()
    const get = async () => (await app.inject({ method: 'GET', url: '/settings' })).json().data.GOVERNANCE_MODE
    const put = (value: unknown) => app.inject({ method: 'PUT', url: '/settings', payload: { GOVERNANCE_MODE: value } })
    const save = async (value: string) => {
      const response = await put(value)
      expect(response.statusCode).toBe(200)
      expect(response.json().data.updated).toBe(true)
      expect(await systemConfigStore.get('GOVERNANCE_MODE')).toBe(value)
      expect(await get()).toBe(value)
    }
    try {
      await app.register(settingsRoutes)
      expect(await get()).toBe('advisory')
      await systemConfigStore.set('GOVERNANCE_MODE', 'obsolete', false)
      expect(await get()).toBe('advisory')
      await save('advisory')
      await save('enforce')
      for (const invalid of [null, '', ' observe ', 'ENFORCE', false, 1, ['observe'], {}]) {
        expect((await put(invalid)).statusCode).toBe(400)
      }
      expect(await get()).toBe('enforce')
      // Changing the setting mid-turn must not release the current local pause.
      const current = await run('write_file', 'repeat', { profile, onStart: () => save('observe') })
      expect(current.outcome.stopReason).toBe('completed')
      expect(current.blocked.length).toBeGreaterThan(2)
      const next = await run('write_file', 'repeat', { profile })
      expect(next.outcome.stopReason).toBe('completed')
      expect(next.executions).toBe(32)
    } finally {
      await app.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(tools)('pauses repeated %s calls locally but lets the model finish', async name => {
    const { outcome, executions, results, blocked } = await run(name, 'repeat')
    expect(executions).toBeGreaterThan(1)
    expect(results).toHaveLength(32)
    if (name === 'plan_update') expect(executions).toBe(32)
    else expect(blocked.length).toBeGreaterThan(2)
    expect(results.slice(executions)).toEqual(blocked)
    expect(outcome).toMatchObject({ status: 'succeeded', stopReason: 'completed' })
  })

  it('can switch paths after a paused write without finalizing the run', async () => {
    const { outcome, results, blocked, dispatched } = await run('write_file', 'replan')
    expect(blocked).toHaveLength(1)
    expect(dispatched.length).toBeGreaterThan(2)
    expect(results.slice(-2).map(m => m.toolCallId)).toEqual([blocked[0].toolCallId, 'independent-1'])
    expect(dispatched.at(-1)).toEqual({ tool: 'write_file', id: 'independent-1', args: { path: independentPath, data: 'version 1' } })
    expect(outcome).toMatchObject({ status: 'succeeded', stopReason: 'completed' })
  })

  it('blocks only the paused file in consecutive mixed batches with changing sibling writes', async () => {
    const { outcome, results, blocked, dispatched } = await run('write_file', 'mixed')
    expect(blocked).toHaveLength(4) // one refusal, then three mixed batches
    expect(dispatched.length).toBeGreaterThan(4)
    const siblings = dispatched.slice(-3)
    const first = results.length - 6
    expect(results[first - 1]).toBe(blocked[0])
    for (let i = 0; i < 3; i++) {
      expect(results[first + 2 * i]).toBe(blocked[i + 1])
      expect(results[first + 2 * i + 1].toolCallId).toBe(`independent-${i + 1}`)
      expect(siblings[i]).toEqual({ tool: 'write_file', id: `independent-${i + 1}`,
        args: { path: independentPath, data: `version ${i + 1}` } })
    }
    expect(outcome).toMatchObject({ status: 'succeeded', stopReason: 'completed' })
  })

  it.each(['read_file', 'write_file'] as const)('allows changing %s evidence on the same path', async name => {
    const { outcome, requests, executions } = await run(name, 'progress')
    expect(executions).toBe(32)
    expect(requests).toBe(33)
    expect(outcome).toMatchObject({ status: 'succeeded', stopReason: 'completed' })
  })

  it('suppresses reworded reports without forcing early finalization', async () => {
    vi.stubEnv('GOVERNANCE_MODE', 'advisory')
    const result = await run('plan_update', 'reports', { profile: 'code' })
    expect(result.requests).toBe(15)
    expect(result.executions).toBe(14)
    expect(result.outcome.stopReason).toBe('completed')
  })

  it('keeps a normal multi-chunk answer after compressed read-only reports', async () => {
    vi.stubEnv('GOVERNANCE_MODE', 'advisory')
    const result = await run('read_file', 'reports', { profile: 'code' })
    expect(result.executions).toBe(4)
    expect(result.outcome.stopReason).toBe('completed')
  })

  it('preserves cancellation after repeated writes', async () => {
    const { outcome, requests, executions } = await run('write_file', 'cancel')
    expect(executions).toBe(3)
    expect(requests).toBe(4)
    expect(outcome).toMatchObject({ status: 'cancelled', stopReason: 'cancelled' })
  })

  it('preserves the provider error when the model becomes unavailable after repeated writes', async () => {
    const { outcome, requests, executions } = await run('write_file', 'unavailable')
    expect(executions).toBe(3)
    expect(requests).toBe(4)
    expect(outcome).toMatchObject({ status: 'failed', stopReason: 'provider_error',
      error: { code: 'PROVIDER_ERROR', message: expect.stringContaining('Model unavailable') } })
  })
})
