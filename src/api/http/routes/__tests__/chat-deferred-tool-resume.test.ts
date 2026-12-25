/** Fastify inject -> real pending answer/admission -> captured executor context.
 * ReAct is scripted at its route boundary; no model, provider or listener runs. */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, DeferredToolCall } from '../../../../core/agent-context/types.js'
import { ReActStrategy } from '../../../../core/agent-loop/index.js'
import { activeStreams } from '../../../../core/stream-pipeline/stream-bus.js'
import { closeDb, initDb } from '../../../../storage/sqlite/db.js'
import { closeMemoryDb } from '../../../../storage/memory/db.js'
import { rootRunStore } from '../../../../storage/root-runs/index.js'
import { createConversationHistory } from '../../../../storage/conversation/factory.js'
import { chatRoutes, stopAllOwnedExecutions, stopOwnedRoot } from '../chat.js'

const tenantId = 'http-deferred-tools'
const sessionId = 'http-deferred-tools-session'
const headers = { 'x-aether-run-lifetime': 'durable', 'x-aether-subagent-protocol': '2' }
let directory: string
let app: FastifyInstance
let actualStoredRun: () => ReturnType<typeof rootRunStore.get>

beforeEach(async () => {
  await closeDb()
  directory = path.resolve('.e2e-tmp', 'chat-deferred-tools-' + randomUUID())
  fs.mkdirSync(directory, { recursive: true })
  for (const [key, value] of Object.entries({
    DATA_DIR: path.join(directory, 'agent.db'), MEMORY_DB_PATH: path.join(directory, 'memory.db'),
    AETHER_GLOBAL_DIR: path.join(directory, 'global'), SKILLS_ROOT: path.join(directory, 'skills'),
    WORKSPACE_ROOT: directory, HISTORY_BACKEND: 'jsonl', ENABLE_LONG_TERM_MEMORY: 'false',
    QA_LOG_ENABLED: 'false', OSM_MODE: 'balanced', LOG_LEVEL: 'silent', AUTH_ENABLED: 'false',
  })) vi.stubEnv(key, value)
  fs.mkdirSync(path.join(directory, 'skills'))
  await initDb()
  app = Fastify()
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async (request, reply) => {
    Object.assign(request, { authContext: { tenantId, method: 'none' } })
    reply.raw.setTimeout = () => reply.raw
  })
  await app.register(chatRoutes)
})

afterEach(async () => {
  await stopAllOwnedExecutions('HTTP deferred fixture cleanup')
  await app.close()
  for (const [key, bus] of activeStreams) if (key.startsWith(tenantId + ':')) {
    if (bus.disconnectTimeout) clearTimeout(bus.disconnectTimeout)
    activeStreams.delete(key)
  }
  for (const receipt of await Promise.all([closeDb(), closeMemoryDb()])) {
    if (receipt) expect(receipt.healthy, JSON.stringify(receipt)).toBe(true)
  }
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

function deferred(id: string, parkedAttemptId: string, name = 'run_command'): DeferredToolCall {
  return { toolCall: { id, name, args: { original: id } }, messageId: id + '-message', batchIndex: 7, parkedAttemptId }
}

async function waitingRoot(deferredForAttempt: (parkedAttemptId: string) => DeferredToolCall[] = () => [], toolProfile: 'general' | 'code' = 'general') {
  const run = await rootRunStore.create(tenantId, sessionId, 'synthetic-no-provider', [directory], {
    message: 'Original task', toolProfile, memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [],
  })
  const stored = await rootRunStore.get(tenantId, run.runId)
  const parkedAttemptId = stored!.attemptId
  const pending = {
    requestId: 'approval', toolCallId: 'approval', toolName: 'ask_user', kind: 'ask' as const,
    args: { question: 'Continue?', mustNotReplaceDeferredArgs: true }, messageId: 'approval-message',
  }
  await rootRunStore.pending(tenantId, run.runId, pending, undefined, deferredForAttempt(parkedAttemptId))
  const actualGet = rootRunStore.get.bind(rootRunStore)
  actualStoredRun = () => actualGet(tenantId, run.runId)
  return { run, parkedAttemptId }
}

async function answer(runId: string, requestHeaders = headers) {
  return app.inject({ method: 'POST', url: '/chat', headers: requestHeaders, payload: {
    sessionId, message: '', toolResponse: { runId, requestId: 'approval', toolCallId: 'approval', name: 'ask_user', output: 'continue' },
  } })
}

describe('HTTP host deferred tool restoration', () => {
  it('resumes the sealed build choice as an approval only for the original command', async () => {
    const run = await rootRunStore.create(tenantId, sessionId, 'synthetic-no-provider', [directory], {
      message: 'Build', toolProfile: 'general', memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [],
    })
    const args = { command: 'npm', args: ['run', 'build'], unsandboxed: true, escalationReason: 'read paired source' }
    const pendingAction = { type: 'confirm_command', policyCategory: 'sandbox_escalation' as const,
      guardianEligible: false, npmBuildScope: 'b'.repeat(64) }
    await rootRunStore.pending(tenantId, run.runId, { requestId: 'build', toolCallId: 'build', toolName: 'execute_cmd',
      messageId: 'build-message', kind: 'permission', args, pendingAction, options: ['approved', 'rejected', 'approved_npm_build'] })
    const execute = vi.spyOn(ReActStrategy.prototype, 'run').mockImplementation(async function* (_prompt, ctx: AgentContext) {
      expect(ctx.managementPrincipal?.method).toBe('none')
      expect(ctx.rootSessionId).toBe(sessionId)
      expect(ctx.resumeToolCalls).toMatchObject([{ decision: 'approved', output: 'approved_npm_build', pendingAction,
        toolCall: { id: 'build', name: 'execute_cmd', args } }])
      yield 'BUILD_CHOICE_RESTORED'
      await ctx.runObserver?.onOutcome?.({ status: 'succeeded', stopReason: 'completed' })
    })
    const result = await app.inject({ method: 'POST', url: '/chat', headers, payload: { sessionId, message: '',
      toolResponse: { runId: run.runId, requestId: 'build', toolCallId: 'build', name: 'execute_cmd', output: 'approved_npm_build' } } })
    expect(result.statusCode, result.body).toBe(200)
    expect(result.body).toContain('BUILD_CHOICE_RESTORED')
    expect(result.body).not.toContain(pendingAction.npmBuildScope)
    expect(execute).toHaveBeenCalledOnce()
  })

  it('does not upgrade an old code approval even when the client repeats its legacy header', async () => {
    const { run } = await waitingRoot(undefined, 'code')
    const execute = vi.spyOn(ReActStrategy.prototype, 'run')
    const legacyHeaders = { ...headers, 'x-aether-tool-profile': 'code' }
    const response = await answer(run.runId, legacyHeaders)
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ code: 40900, message: 'Resume must use the original tool profile' })
    expect(await actualStoredRun()).toMatchObject({ status: 'waiting', pending: [{ requestId: 'approval' }] })
    expect(execute).not.toHaveBeenCalled()
  })

  it('restores only the selected parked batch with original invocations and canonical names', async () => {
    const { run, parkedAttemptId } = await waitingRoot(attempt => [
      deferred('first', attempt), deferred('older', 'older-attempt'), deferred('last', attempt),
    ])
    const execute = vi.spyOn(ReActStrategy.prototype, 'run').mockImplementation(async function* (_prompt, ctx: AgentContext) {
      expect(ctx.resumeToolCalls).toMatchObject([{
        toolCall: { id: 'approval', name: 'ask_user', args: { question: 'Continue?', mustNotReplaceDeferredArgs: true } },
        decision: 'answered', output: 'continue',
      }])
      expect(ctx.resumeDeferredToolCalls).toEqual([
        { toolCall: { id: 'first', name: 'execute_cmd', args: { original: 'first' } }, messageId: 'first-message', batchIndex: 7, parkedAttemptId },
        { toolCall: { id: 'last', name: 'execute_cmd', args: { original: 'last' } }, messageId: 'last-message', batchIndex: 7, parkedAttemptId },
      ])
      expect(ctx.resumeDeferredToolCalls?.[0].toolCall.args).not.toHaveProperty('question')
      yield 'DEFERRED_RESTORED'
      await ctx.runObserver?.onOutcome?.({ status: 'succeeded', stopReason: 'completed' })
    })
    const accepted = await answer(run.runId)
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(accepted.body).toContain('DEFERRED_RESTORED')
    expect(execute).toHaveBeenCalledOnce()
  })

  it.each([
    { label: 'a missing anchor', calls: (attempt: string) => [deferred('legacy', attempt)], legacy: true, expected: 'DEFERRED_TOOL_BATCH_AMBIGUOUS' },
    { label: 'a duplicate deferred id', calls: (attempt: string) => [deferred('same', attempt), deferred('same', attempt)], expected: 'DEFERRED_TOOL_CALL_DUPLICATE' },
    { label: 'a pending collision', calls: (attempt: string) => [deferred('approval', attempt)], expected: 'DEFERRED_TOOL_CALL_DUPLICATE' },
    { label: 'an unavailable canonical tool', calls: (attempt: string) => [deferred('missing-tool', attempt, 'missing_tool')], expected: 'DEFERRED_TOOL_UNAVAILABLE' },
  ])('fails closed on $label before invoking the executor', async ({ calls, legacy, expected }) => {
    const { run, parkedAttemptId } = await waitingRoot(calls)
    if (legacy) {
      vi.spyOn(rootRunStore, 'get').mockImplementation(async () => {
        const stored = await actualStoredRun()
        if (!stored) return stored
        // Simulate the durable representation written before parked anchors.
        return { ...stored, deferredToolCalls: calls(parkedAttemptId), pending: stored.pending.map(item => ({ ...item, parkedAttemptId: undefined })) }
      })
    }
    const execute = vi.spyOn(ReActStrategy.prototype, 'run')
    const rejected = await answer(run.runId)
    expect(rejected.statusCode, rejected.body).toBe(500)
    expect(rejected.body).toContain(expected)
    expect(execute).not.toHaveBeenCalled()
    expect(await actualStoredRun()).toMatchObject({ status: 'failed', error: { code: 'ROOT_ADMISSION_FAILED', message: expect.stringContaining(expected) } })
  }, 20_000)

  it('rejects duplicate answered tool identities before invoking the executor', async () => {
    const { run } = await waitingRoot()
    const actualAnswer = rootRunStore.answer.bind(rootRunStore)
    vi.spyOn(rootRunStore, 'answer').mockImplementation(async (...args) => {
      const accepted = await actualAnswer(...args)
      return { ...accepted, batchAnswers: [...accepted.batchAnswers, ...accepted.batchAnswers] }
    })
    const execute = vi.spyOn(ReActStrategy.prototype, 'run')
    const rejected = await answer(run.runId)
    expect(rejected.statusCode, rejected.body).toBe(500)
    expect(rejected.body).toContain('PENDING_RESUME_DUPLICATE_TOOL_CALL')
    expect(execute).not.toHaveBeenCalled()
    expect(await actualStoredRun()).toMatchObject({ status: 'failed', error: { code: 'ROOT_ADMISSION_FAILED', message: expect.stringContaining('PENDING_RESUME_DUPLICATE_TOOL_CALL') } })
  })

  it('rejects mixed answered attempts rather than choosing a deferred queue', async () => {
    const { run } = await waitingRoot(attempt => [deferred('mixed', attempt)])
    const actualAnswer = rootRunStore.answer.bind(rootRunStore)
    vi.spyOn(rootRunStore, 'answer').mockImplementation(async (...args) => {
      const accepted = await actualAnswer(...args)
      return { ...accepted, batchAnswers: [
        ...accepted.batchAnswers,
        { ...accepted.pending, requestId: 'other', toolCallId: 'other', parkedAttemptId: 'other-attempt' },
      ] }
    })
    const execute = vi.spyOn(ReActStrategy.prototype, 'run')
    const rejected = await answer(run.runId)
    expect(rejected.statusCode, rejected.body).toBe(500)
    expect(rejected.body).toContain('DEFERRED_TOOL_BATCH_AMBIGUOUS')
    expect(execute).not.toHaveBeenCalled()
    expect(await actualStoredRun()).toMatchObject({ status: 'failed', error: { code: 'ROOT_ADMISSION_FAILED', message: expect.stringContaining('DEFERRED_TOOL_BATCH_AMBIGUOUS') } })
  })
})

describe('HTTP host deferred tool parking', () => {
  it('commits exact staged deferred candidates through finishRoot', async () => {
    const calls = [deferred('next', 'current-attempt')]
    const finish = vi.spyOn(rootRunStore, 'finishOwned')
    const execute = vi.spyOn(ReActStrategy.prototype, 'run').mockImplementation(async function* (_prompt, ctx: AgentContext) {
      ctx.onPendingBatch!([{
        requestId: 'next-approval', toolCallId: 'next-approval', toolName: 'ask_user', kind: 'ask', args: { question: 'Again?' }, status: 'pending',
      }], calls)
      await ctx.commitPendingBatch!([{
        requestId: 'next-approval', toolCallId: 'next-approval', toolName: 'ask_user', kind: 'ask', args: { question: 'Again?' }, status: 'pending',
      }], calls)
    })
    const accepted = await app.inject({ method: 'POST', url: '/chat', headers, payload: {
      sessionId, message: 'Park the unstarted sibling', memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [],
    } })
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(execute).toHaveBeenCalledOnce()
    expect(finish).toHaveBeenCalledWith(expect.anything(), { status: 'waiting' },
      [expect.objectContaining({ requestId: 'next-approval', toolCallId: 'next-approval' })], calls)
    const stored = await rootRunStore.get(tenantId, (await rootRunStore.latest(tenantId, sessionId))!.runId)
    expect(stored?.status).toBe('waiting')
  })

  it('settles unstarted siblings as not executed when the parked root is stopped', async () => {
    const execute = vi.spyOn(ReActStrategy.prototype, 'run').mockImplementation(async function* (_prompt, ctx: AgentContext) {
      const pending = { requestId: 'next-approval', toolCallId: 'next-approval', toolName: 'ask_user', kind: 'ask' as const, args: { question: 'Again?' }, status: 'pending' as const }
      ctx.onPendingBatch!([pending], [deferred('unstarted', 'current-attempt')])
      await ctx.commitPendingBatch!([pending], [deferred('unstarted', 'current-attempt')])
    })
    const accepted = await app.inject({ method: 'POST', url: '/chat', headers, payload: {
      sessionId, message: 'Stop a waiting batch', memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [],
    } })
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(execute).toHaveBeenCalledOnce()
    const run = (await rootRunStore.latest(tenantId, sessionId))!
    expect(run.status).toBe('waiting')
    await expect(stopOwnedRoot(tenantId, sessionId, run.runId, 'User stopped', run.attemptId)).resolves.toBe(true)
    expect((await rootRunStore.get(tenantId, run.runId))?.deferredToolCalls).toBeUndefined()
    expect(await createConversationHistory().getFullHistory({ tenantId, sessionId })).toMatchObject([{
      id: `tool-result:${run.runId}:unstarted`, role: 'tool', toolCallId: 'unstarted',
      metadata: { status: 'cancelled', notExecuted: true, notExecutedReason: 'run_cancelled' },
    }])
  })

  it.each([
    { label: 'a substituted invocation', staged: [deferred('staged', 'current-attempt')], committed: [deferred('substituted', 'current-attempt')], expected: 'DEFERRED_TOOL_CANDIDATE_MISMATCH' },
    { label: 'a duplicate id', staged: [deferred('same', 'current-attempt'), deferred('same', 'current-attempt')], committed: [deferred('same', 'current-attempt'), deferred('same', 'current-attempt')], expected: 'DEFERRED_TOOL_CALL_DUPLICATE' },
    { label: 'an unavailable tool', staged: [deferred('removed', 'current-attempt', 'missing_tool')], committed: [deferred('removed', 'current-attempt', 'missing_tool')], expected: 'DEFERRED_TOOL_UNAVAILABLE' },
  ])('rejects $label without committing a different queue', async ({ staged, committed, expected }) => {
    const finish = vi.spyOn(rootRunStore, 'finishOwned')
    const execute = vi.spyOn(ReActStrategy.prototype, 'run').mockImplementation(async function* (_prompt, ctx: AgentContext) {
      const pending = { requestId: 'next-approval', toolCallId: 'next-approval', toolName: 'ask_user', kind: 'ask' as const, args: {}, status: 'pending' as const }
      ctx.onPendingBatch!([pending], staged)
      await expect(ctx.commitPendingBatch!([pending], committed)).rejects.toThrow(expected)
      yield 'CANDIDATE_REJECTED'
      await ctx.runObserver?.onOutcome?.({ status: 'succeeded', stopReason: 'completed' })
    })
    const accepted = await app.inject({ method: 'POST', url: '/chat', headers, payload: {
      sessionId, message: 'Reject a changed queue', memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [],
    } })
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(accepted.body).toContain('CANDIDATE_REJECTED')
    expect(execute).toHaveBeenCalledOnce()
    expect(finish).not.toHaveBeenCalledWith(expect.anything(), { status: 'waiting' }, expect.anything(), expect.anything())
  })
})
