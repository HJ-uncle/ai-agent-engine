import { createClient } from '@libsql/client'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message } from '../../agent-context/index.js'
import type { LLMAdapter, LLMStreamChunk } from '../../llm-adapter/types.js'
import type { RunOutcome } from '../../subagent/types.js'
import { ExecutionCoordinator } from '../execution-coordinator.js'
import { GovernanceJournal } from '../governance-journal.js'
import { ReActStrategy } from '../react.js'
import { operationIdentity } from '../tool-progress.js'

vi.mock('../../../storage/todo/index.js', () => ({ TodoStore: class { async list() { return [] } } }))

function write(id: string, path: string, data: string) {
  return { id, name: 'write_file', args: { path, data } }
}
const repeated = (n: number) => write(`repeat-${n}`, 'stalled.txt', 'same')
const progress = (n: number) => write(`progress-${n}`, 'active.txt', `version-${n}`)

// As in execution-continuation, inject only the storage client, not the journal implementation.
function setupJournal() {
  const root = resolve('.e2e-tmp/governance-long-run')
  mkdirSync(root, { recursive: true })
  const dir = mkdtempSync(join(root, 'run-'))
  const url = pathToFileURL(join(dir, 'checkpoint.db')).href
  let db = createClient({ url })
  const open = GovernanceJournal.open.bind(GovernanceJournal)
  const spy = vi.spyOn(GovernanceJournal, 'open').mockImplementation((ctx, mode, resume) => open(ctx, mode, resume, db))
  function fixture() {
    const history: Message[] = []
    const dispatched: string[] = []
    const outcomes: RunOutcome[] = []
    const controller = new AbortController()
    const rows = async () => (await db.execute('SELECT payload, intent, protected_state FROM execution_governance')).rows
    const ctx = {
      tenantId: 'tenant', sessionId: 'session', rootRunId: 'root', turnId: 'turn', signal: controller.signal,
      userMessageId: 'user', assistantMessageId: 'assistant', workspaceDir: dir, toolProfile: 'code',
      tokenBudget: 1_000_000, modelCaps: { contextWindow: 1_000_000 },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      history: {
        append: async (message: Message) => { history.push(message); return message.id ?? 'saved' },
        // Bound model input without dropping any receipts from the durable history assertions.
        getHistory: async () => history.length <= 41 ? [...history] : [history[0], ...history.slice(-40)],
        getFullHistory: async () => [...history],
        microCompactToolResults: async () => ({ cleared: 0, freedTokens: 0 }),
        compress: async () => ({ preTokens: 0, postTokens: 0 }),
      },
      tools: {
        list: () => [{ name: 'write_file', description: 'Write file', parameters: { type: 'object' } }],
        has: (name: string) => name === 'write_file', executionMode: () => 'serial', preflight: async () => undefined,
        execute: async (_name: string, args: Record<string, unknown>, invocation: AgentContext) => {
          dispatched.push(invocation.currentToolCallId!)
          return { success: true, output: JSON.stringify(args), metadata: { fileMutationApplied: true, afterVersion: args.data } }
        },
      },
      runObserver: { onOutcome: async (outcome: RunOutcome) => { outcomes.push(outcome) }, onToolStart: vi.fn(), onToolEnd: vi.fn() },
    } as unknown as AgentContext
    async function run(limit: number, next: (request: number) => ReturnType<typeof write>[]) {
      await db.execute('PRAGMA journal_mode=WAL')
      let requests = 0
      let beforeAnswer: Awaited<ReturnType<typeof rows>> | undefined
      const model: LLMAdapter = {
        model: 'fixture', provider: 'mock', complete: vi.fn(), countTokens: () => 0,
        async *stream(): AsyncGenerator<LLMStreamChunk> {
          if (++requests > limit) {
            controller.abort()
            throw new DOMException('Test request guard', 'AbortError')
          }
          const calls = next(requests)
          if (!calls.length) {
            beforeAnswer = await rows()
            yield { done: true, content: 'Completed.', finishReason: 'stop' }
            return
          }
          yield { done: true, finishReason: 'tool_calls', toolCalls: calls.map((call, index) => ({
            ...call, index, args: JSON.stringify(call.args),
          })) }
        },
      }
      for await (const _frame of new ReActStrategy(model, { governanceMode: 'enforce', maxIterations: limit, finalizeOnLimit: false }).run('Update the files.', ctx)) { /* drain */ }
      expect(requests).toBeLessThanOrEqual(limit)
      expect(outcomes).toHaveLength(1)
      const results = history.filter(m => m.role === 'tool')
      expect(results.map(m => m.toolCallId)).toEqual(history.filter(m => m.toolCall).map(m => m.toolCall!.id))
      expect(results.filter(m => m.metadata?.success === true).map(m => m.toolCallId)).toEqual(dispatched)
      return { requests, results, outcome: outcomes[0], beforeAnswer }
    }
    async function reopen() {
      db.close()
      db = createClient({ url })
      return open(ctx, 'observe', true, db)
    }
    return { run, rows, reopen, history, dispatched, ctx }
  }
  async function dispose() {
    spy.mockRestore()
    db.close()
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    } catch (error) {
      // Native libsql can keep Windows file handles until the worker exits.
      const { code } = error as NodeJS.ErrnoException
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY')) throw error
      console.warn('Windows retained the isolated libsql fixture:', dir)
    }
  }
  return { ...fixture(), dispose }
}

async function withJournal(test: (fixture: ReturnType<typeof setupJournal>) => Promise<void>) {
  const fixture = setupJournal()
  try { await test(fixture) } finally { await fixture.dispose() }
}

describe('file-backed ReAct governance in enforce mode', () => {
  it('settles 500 productive tool rounds and clears the packed root checkpoint on success', async () => {
    await withJournal(async ({ run, rows, dispatched }) => {
      const { requests, results, outcome, beforeAnswer } = await run(501, n => n <= 500 ? [progress(n)] : [])
      expect(outcome).toMatchObject({ status: 'succeeded', stopReason: 'completed' })
      expect(requests).toBe(501)
      expect(dispatched).toEqual(Array.from({ length: 500 }, (_, i) => progress(i + 1).id))
      expect(results).toHaveLength(500)
      expect(beforeAnswer).toMatchObject([{ payload: expect.stringMatching(/^z1:/), intent: null, protected_state: 0 }])
      expect(await rows()).toEqual([])
    })
  }, 180_000)

  it('keeps productive siblings running, persists only the local pause and resumes after a confirmed change', async () => {
    await withJournal(async ({ run, history, dispatched, reopen, rows, ctx }) => {
      let mixed = 0
      const limit = 24
      const { outcome, results, requests } = await run(limit, n => {
        if (mixed < 4 && history.some(m => m.role === 'tool' && m.metadata?.governanceBlocked)) {
          return [repeated(n), progress(++mixed)]
        }
        return [repeated(n)]
      })
      expect(outcome).toMatchObject({ status: 'failed', stopReason: 'max_steps' })
      expect(requests).toBe(limit)
      expect(mixed).toBe(4)
      const first = results.findIndex(m => m.metadata?.governanceBlocked)
      expect(first).toBeGreaterThan(1)
      const expected = Array.from({ length: first }, (_, i) => repeated(i + 1).id)
      expect(dispatched).toEqual([...expected, ...[1, 2, 3, 4].map(n => progress(n).id)])
      const blocked = (n: number) => ({ toolCallId: repeated(n).id, metadata: { success: false, governanceBlocked: true } })
      expect(results.slice(first)).toMatchObject([blocked(first + 1), ...[1, 2, 3, 4].flatMap(n => [
        blocked(first + 1 + n), { toolCallId: progress(n).id, metadata: { success: true } },
      ]), ...Array.from({ length: limit - first - 5 }, (_, i) => blocked(first + 6 + i))])
      const saved = await rows()
      expect(saved).toMatchObject([{ intent: null, protected_state: 0 }])
      const restored = await reopen()
      expect(restored.round).toBe(limit)
      expect(restored.tracker.failureBudgetReached()).toBe(false)
      expect(restored.governor.checkpoint().mode).toBe('enforce')
      expect(restored.governor.admission(operationIdentity(repeated(99)))).toBeTruthy()
      expect(await rows()).toEqual(saved)
      const coordinator = await ExecutionCoordinator.restore(ctx, 'enforce', true)
      const dispatch = async (call: ReturnType<typeof write>) => {
        const items = [{ call, messageId: call.id }]
        const batch = await coordinator.dispatch(ctx, { kind: 'ordinary', items, block: () => undefined })
        await coordinator.settle(items, batch)
        return batch.results[0]
      }
      expect((await dispatch(repeated(100))).metadata?.governanceBlocked).toBe(true)
      expect((await dispatch(progress(5))).success).toBe(true)
      expect((await dispatch(repeated(101))).metadata?.governanceBlocked).toBe(true)
      expect((await dispatch(write('changed', 'stalled.txt', 'new'))).success).toBe(true)
      const resumed = await reopen()
      expect(resumed.round).toBe(limit + 4)
      expect(resumed.governor.admission(operationIdentity(repeated(102)))).toBeUndefined()
      await resumed.clear()
      expect(await rows()).toEqual([])
    })
  }, 30_000)
})
