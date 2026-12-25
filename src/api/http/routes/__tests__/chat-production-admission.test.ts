/** Actual Fastify inject -> root/child ReAct -> mailbox -> durable result. Scripted adapter only; no listener/model. */
import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message } from '../../../../core/agent-context/types.js'
import * as database from '../../../../storage/sqlite/db.js'
import { ModelsStore } from '../../../../storage/sqlite/models.js'
import { LocalSqliteProcessClient } from '../../../../storage/sqlite/local-process-client.js'
import { rootRunStore } from '../../../../storage/root-runs/index.js'
import { cronDispatchBody, cronDispatchHeaders } from '../../../../scheduler/cron-dispatch.js'
import { CronService } from '../../../../scheduler/cron-service.js'
import { CronStore } from '../../../../storage/cron/index.js'
import { CronRunStore } from '../../../../storage/cron/runs.js'
import { createConversationHistory } from '../../../../storage/conversation/factory.js'
import { prepareUserAdmission, userAdmissionDigest } from '../../../../storage/root-admission/index.js'
import { rootContinuationDigest } from '../../../../storage/root-admission/continuation.js'
import * as requestAuthentication from '../../middleware.js'
import { controllerSubject } from '../../../../core/collaboration/controller-origin.js'
import { getSubagentStore } from '../../../../core/subagent/store.js'
import { readAdmissionSeed } from '../../../../storage/root-admission/projection.js'
import { markPluginRootRequest } from '../../../../storage/root-admission/plugin-owner.js'
import { admitInput } from '../../../../core/agent-loop/steer-queue.js'
import * as modelResolver from '../../../../core/llm-adapter/resolve-model.js'
import { resolveCapabilities } from '../../../../core/model-capabilities/index.js'
import { activeStreams } from '../../../../core/stream-pipeline/stream-bus.js'
import { ReActStrategy } from '../../../../core/agent-loop/index.js'
import { chatRoutes } from '../chat.js'
import { onAgentLifecycleEvent, type AgentLifecycleEvent } from '../../../../core/runtime-events.js'
import { workspaceManager } from '../../../../workspace/index.js'

const tenant = 'default', transport = { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 as const }
const headers = { 'x-aether-tool-profile': 'general', 'x-aether-run-lifetime': 'durable', 'x-aether-subagent-protocol': '2' }
let directory: string, app: FastifyInstance, db: LocalSqliteProcessClient, contexts: AgentContext[], calls: Message[][]
let lifecycle: AgentLifecycleEvent[], offLifecycle: (() => void) | undefined
let discoveryCalls: number
beforeEach(async () => {
  lifecycle = []; offLifecycle = onAgentLifecycleEvent(event => lifecycle.push(event))
  await database.closeDb()
  fs.mkdirSync('.e2e-tmp', { recursive: true }); directory = fs.mkdtempSync(path.resolve('.e2e-tmp/chat-production-admission-'))
  for (const [key, value] of Object.entries({ DATA_DIR: path.join(directory, 'fixture.db'), WORKSPACE_ROOT: directory,
    AETHER_ASSOCIATED_DB: path.join(directory, 'fixture.db'), AETHER_HISTORY_DATA_DIR: path.join(directory, 'fixture.db'), AETHER_SQLITE_SCHEMA: 'full',
    MEMORY_DB_PATH: path.join(directory, 'memory.db'), AETHER_GLOBAL_DIR: path.join(directory, 'global'), SKILLS_ROOT: path.join(directory, 'skills'),
    ENABLE_LONG_TERM_MEMORY: 'false', OSM_MODE: 'off', LOG_LEVEL: 'silent', QA_LOG_ENABLED: 'false', AUTH_ENABLED: 'false', AETHER_DESKTOP_OWNED: '1' })) vi.stubEnv(key, value)
  fs.writeFileSync(path.join(directory, 'fixture.txt'), 'Exact child disk evidence')
  db = new LocalSqliteProcessClient({ url: 'file:' + path.join(directory, 'fixture.db').replaceAll('\\', '/') })
  vi.spyOn(database, 'getDb').mockImplementation(() => db); await database.initDb()
  contexts = []; calls = []; discoveryCalls = 0
  // Observe actual execution contexts without substituting the root or child loop.
  const run = ReActStrategy.prototype.run
  vi.spyOn(ReActStrategy.prototype, 'run').mockImplementation(function (this: ReActStrategy, input, ctx) {
    contexts.push(ctx)
    return run.call(this, input, ctx)
  })
  vi.spyOn(modelResolver, 'resolveModelConfig').mockImplementation(async ({ model }) => ({ model: model ?? 'scripted-only', provider: 'fixture',
    capabilities: resolveCapabilities({ model: 'gpt-4o', provider: 'openai' }), thinkingEnabled: false }))
  vi.spyOn(modelResolver, 'createAdapterFromResolved').mockImplementation(config => ({ provider: 'fixture', model: config.model,
    countTokens: text => Math.ceil(text.length / 4), complete: async () => { throw new Error('UNEXPECTED_COMPLETION') },
    async *stream(messages, options) {
      // The fixture predates on-demand tool loading. Exercise the real loader
      // before the four business requests rather than invoking an unoffered tool.
      const required = calls.length === 0 ? 'subagent' : calls.length === 1 ? 'read_file' : undefined
      if (required && !options?.tools?.some(tool => tool.name === required)) {
        expect(options?.tools?.some(tool => tool.name === 'load_tools')).toBe(true)
        expect(++discoveryCalls).toBeLessThanOrEqual(4)
        yield { done: true, finishReason: 'tool_calls', toolCalls: [{ id: `discover-${discoveryCalls}`, index: 0, name: 'load_tools', args: JSON.stringify({ names: [required] }) }] }
        return
      }
      calls.push(messages)
      const root = contexts.find(ctx => !ctx.runId), child = contexts.find(ctx => ctx.runId)
      if (!root) throw new Error('PRODUCTION_ROOT_BOUNDARY_MISSING')
      const participant = (ctx: AgentContext) => ctx.runId ? 'child:' + ctx.sessionId : 'root:' + ctx.rootRunId
      const send = async (from: AgentContext, to: AgentContext, message: string) => {
        const runId = to.runId ?? to.rootRunId
        const sent = await admitInput(to.sessionId, { clientMessageId: participant(to), message, enqueuedAt: Date.now(),
          source: 'subagent_send', senderParticipantId: participant(from), recipientParticipantId: participant(to) }, runId)
        expect(sent).toEqual({ ok: true, runId })
      }
      if (calls.length === 1) {
        expect(messages.some(message => String(message.content).includes('Exact admitted parent input'))).toBe(true)
        await send(root, root, 'Parent canonical mailbox evidence')
        yield { done: true, finishReason: 'tool_calls', toolCalls: [{ id: 'actual-child', index: 0, name: 'subagent', args: JSON.stringify({ task: 'Exact actual child task', description: 'Admission child', model: 'scripted-only' }) }] }
      } else if (calls.length === 2) {
        if (!child) throw new Error('PRODUCTION_CHILD_BOUNDARY_MISSING')
        expect(messages.some(message => String(message.content).includes('Exact actual child task'))).toBe(true)
        await send(child, child, 'Child canonical mailbox evidence')
        await send(child, root, 'Child to parent canonical evidence')
        yield { done: true, finishReason: 'tool_calls', toolCalls: [{ id: 'actual-read', index: 0, name: 'read_file', args: JSON.stringify({ path: path.join(directory, 'fixture.txt') }) }] }
      } else if (calls.length === 3) {
        expect(messages.some(message => String(message.content).includes('Child canonical mailbox evidence'))).toBe(true)
        expect(messages.some(message => message.role === 'tool' && String(message.content).includes('Exact child disk evidence')), JSON.stringify(messages.filter(message => message.role === 'tool'))).toBe(true)
        yield { done: true, finishReason: 'stop', content: 'Exact actual child final' }
      } else {
        expect(calls).toHaveLength(4)
        for (const evidence of ['Parent canonical mailbox evidence', 'Child to parent canonical evidence', 'Exact actual child final']) expect(messages.some(message => String(message.content).includes(evidence))).toBe(true)
        yield { done: true, finishReason: 'stop', content: 'Exact actual parent final' }
      }
    },
  }))
  app = Fastify(); app.decorateRequest('authContext', null)
  app.addHook('onRequest', async (request, reply) => { Object.assign(request, { authContext: { tenantId: tenant } }); reply.raw.setTimeout = () => reply.raw })
})
afterEach(async () => {
  offLifecycle?.(); offLifecycle = undefined
  for (const [key, bus] of activeStreams) { if (bus.disconnectTimeout) clearTimeout(bus.disconnectTimeout); await bus.endOrdered(); activeStreams.delete(key) }
  await app.close(); database.closeDb(); expect((await db.closeWithReceipt()).healthy).toBe(true)
  await (await import('../../../../storage/memory/db.js')).closeMemoryDb()
  vi.restoreAllMocks(); vi.unstubAllEnvs(); requestAuthentication.configureRequestAuthentication()
  if (path.dirname(directory) !== path.resolve('.e2e-tmp') || !path.basename(directory).startsWith('chat-production-admission-')) throw new Error('Unsafe fixture cleanup')
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
})

describe.each(['jsonl', 'sqlite'])('%s actual production creator admission', backend => {
  it('switches a cancelled task once after retryable model rejection', async () => {
    vi.stubEnv('HISTORY_BACKEND', backend)
    vi.mocked(modelResolver.resolveModelConfig).mockRestore()
    const actor = controllerSubject({ kind: 'account', tenantId: tenant, userId: 'continuation-user' }, 'jwt')
    vi.spyOn(requestAuthentication, 'controllerSubjectFromRequest').mockReturnValue(actor)
    const store = new ModelsStore()
    const config = { tenantId: tenant, provider: 'openai-compatible', modelId: 'alternative', apiKey: 'fixture-only',
      baseUrl: 'https://example.invalid/v1', apiFormat: 'openai' as const, displayName: 'Alternative', isEnabled: true, version: '1', capabilities: { toolCalling: true } }
    const model = await store.createModel(config)
    await store.createModel({ ...config, modelId: 'disabled', isEnabled: false })
    await store.createModel({ ...config, modelId: 'no-tools', capabilities: { toolCalling: false } })
    const sessionId = 'switch-model'
    const before = await rootRunStore.create(tenant, sessionId, 'old', [directory], { message: 'Continue this task', modelRef: 'stale',
      modelProvider: 'stale', modelBaseUrl: 'https://stale.invalid', capabilities: { toolCalling: false }, toolProfile: transport.toolProfile, memoryScope: 'off' }, undefined, undefined, undefined, actor)
    await rootRunStore.update(tenant, before.runId, { status: 'cancelled', actualModelId: 'old' })
    await app.register(chatRoutes, { liveChildRecovery: true, newStreamPublication: true, durableChildRecovery: true })
    const context = await rootRunStore.userAdmissionContext(tenant, sessionId)
    const send = (model: string) => {
      const selector = { protocolVersion: 1 as const, namespace: context.namespace, owner: 'work' as const, predecessor: context.predecessor!, turnId: before.turnId, model }
      const continuation = { ...selector, requestKey: 'switch-once', bodyDigest: rootContinuationDigest({ sessionId }, transport, selector) }
      return app.inject({ method: 'POST', url: '/chat', headers, payload: { sessionId, continuation } })
    }
    for (const id of ['missing', 'disabled', 'no-tools']) {
      const rejected = await send(id)
      expect(rejected.statusCode, rejected.body).toBe(422)
      expect(rejected.json()).toMatchObject({ code: 42201, message: expect.stringContaining('模型') })
    }
    expect(await rootRunStore.latest(tenant, sessionId)).toMatchObject({ status: 'cancelled', version: context.predecessor!.version, actualModelId: 'old' })
    vi.mocked(modelResolver.createAdapterFromResolved).mockImplementation(config => ({ provider: 'fixture', model: config.model,
      countTokens: () => 0, complete: async () => { throw new Error('UNEXPECTED_COMPLETION') },
      async *stream(messages) { calls.push(messages); yield { done: true, content: 'Switched.' } },
    }))
    const reference = backend === 'sqlite' ? model.id : model.modelId
    const result = await send(reference)
    expect(result.statusCode, result.body).toBe(200); expect(result.body).toContain('Switched.')
    expect(modelResolver.createAdapterFromResolved).toHaveBeenCalledWith(expect.objectContaining({ model: model.modelId, connectionId: model.id, baseUrl: config.baseUrl }))
    const after = await rootRunStore.get(tenant, before.runId)
    expect(after).toMatchObject({ modelId: reference, turnId: before.turnId, request: { model: reference }, continuationReceipt: { model: reference } })
    expect(after?.actualModelId).not.toBe('old')
    for (const key of ['modelRef', 'modelProvider', 'modelBaseUrl', 'capabilities']) expect(after?.request).not.toHaveProperty(key)
    expect((await send(reference)).statusCode).toBe(200)
    expect((await send('missing')).statusCode).toBe(409)
    expect(calls).toHaveLength(1)
  })

  it('continues an admitted unstarted task without requiring a nonexistent old stream bootstrap', async () => {
    vi.stubEnv('HISTORY_BACKEND', backend)
    const actor = controllerSubject({ kind: 'account', tenantId: tenant, userId: 'continuation-user' }, 'jwt')
    vi.spyOn(requestAuthentication, 'controllerSubjectFromRequest').mockReturnValue(actor)
    vi.mocked(modelResolver.createAdapterFromResolved).mockImplementation(config => ({ provider: 'fixture', model: config.model,
      countTokens: () => 0, complete: async () => { throw new Error('UNEXPECTED_COMPLETION') },
      async *stream(messages) { calls.push(messages); yield { done: true, content: 'Recovered unstarted task.' } },
    }))
    const sessionId = 'unstarted-continuation'
    const before = await rootRunStore.create(tenant, sessionId, 'scripted-only', [directory], { message: 'Task accepted before engine restart',
      toolProfile: transport.toolProfile, memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [] }, undefined, undefined, undefined, actor)
    await app.register(chatRoutes, { liveChildRecovery: true, newStreamPublication: true, durableChildRecovery: true })
    expect((await rootRunStore.latest(tenant, sessionId))?.status).toBe('interrupted')
    const context = await rootRunStore.userAdmissionContext(tenant, sessionId)
    const selector = { protocolVersion: 1 as const, namespace: context.namespace, owner: 'work' as const, predecessor: context.predecessor!, turnId: before.turnId }
    const continuation = { ...selector, requestKey: 'unstarted-http', bodyDigest: rootContinuationDigest({ sessionId }, transport, selector) }
    const result = await app.inject({ method: 'POST', url: '/chat', headers, payload: { sessionId, continuation } })
    expect(result.statusCode, result.body).toBe(200); expect(result.body).toContain('Recovered unstarted task.')
    expect(calls).toHaveLength(1)
    expect(calls[0].some(row => row.role === 'user' && String(row.content).includes('Task accepted before engine restart'))).toBe(true)
    expect((await createConversationHistory().getFullHistory({ tenantId: tenant, sessionId })).filter(row => row.role === 'user')).toHaveLength(1)
    expect((await rootRunStore.latest(tenant, sessionId))?.runId).toBe(before.runId)
  })

  it('explicitly continues one selected child through the same parent turn without another child user task', async () => {
    vi.stubEnv('OSM_MODE', 'balanced')
    vi.stubEnv('HISTORY_BACKEND', backend)
    const actor = controllerSubject({ kind: 'account', tenantId: tenant, userId: 'continuation-user' }, 'jwt')
    vi.spyOn(requestAuthentication, 'controllerSubjectFromRequest').mockReturnValue(actor)
    let childRequests = 0, dispatched = false, waited = false
    vi.mocked(modelResolver.createAdapterFromResolved).mockImplementation(config => ({ provider: 'fixture', model: config.model,
      countTokens: text => Math.ceil(text.length / 4), complete: async () => { throw new Error('UNEXPECTED_COMPLETION') },
      async *stream(messages, options) {
        calls.push(messages)
        const lastUser = messages.filter(row => row.role === 'user').at(-1)
        if (String(lastUser?.content).includes('Child continuation task')) {
          if (++childRequests === 1) { yield { done: false, content: 'Child partial evidence.' }; throw new Error('Synthetic child interruption') }
          yield { done: true, content: 'Child continued result.' }; return
        }
        const continuing = contexts.filter(ctx => !ctx.runId).at(-1)?.executionContinuation
        const needed = continuing && !waited ? 'subagent_wait' : !dispatched ? 'subagent' : undefined
        if (needed && !options?.tools?.some(tool => tool.name === needed)) {
          yield { done: true, toolCalls: [{ id: 'load-' + needed, name: 'load_tools', args: JSON.stringify({ names: [needed] }), index: 0 }] }; return
        }
        if (!dispatched) {
          dispatched = true
          yield { done: true, toolCalls: [{ id: 'child-original-dispatch', name: 'subagent', args: JSON.stringify({ task: 'Child continuation task', description: 'Child task', model: 'scripted-only' }), index: 0 }] }; return
        }
        if (continuing && !waited) {
          waited = true
          const latest = (await getSubagentStore().listRunViewsForParent(tenant, 'child-continuation-parent')).at(-1)!
          yield { done: true, toolCalls: [{ id: 'wait-continued-child', name: 'subagent_wait', args: JSON.stringify({ runIds: [latest.runId] }), index: 0 }] }; return
        }
        yield { done: true, content: continuing ? 'Parent continued with child result.' : 'Parent original result.' }
      },
    }))
    await app.register(chatRoutes, { liveChildRecovery: true, newStreamPublication: true, durableChildRecovery: true })
    const sessionId = 'child-continuation-parent'
    workspaceManager.bind({ tenantId: tenant, sessionId }, directory)
    const first = await app.inject({ method: 'POST', url: '/chat', headers, payload: { sessionId, message: 'Create one delegated investigation',
      model: 'scripted-only', workspacePaths: [directory], memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [] } })
    expect(first.statusCode, first.body).toBe(200)
    const originalChild = (await getSubagentStore().listRunViewsForParent(tenant, sessionId))[0]
    expect(originalChild?.status).toBe('failed')
    const before = (await rootRunStore.latest(tenant, sessionId))!, context = await rootRunStore.userAdmissionContext(tenant, sessionId)
    expect(before.status).toBe('succeeded')
    const selector = { protocolVersion: 1 as const, namespace: context.namespace, owner: 'work' as const,
      predecessor: context.predecessor!, turnId: before.turnId, childRunId: originalChild.runId }
    const continuation = { ...selector, requestKey: 'child-http', bodyDigest: rootContinuationDigest({ sessionId }, transport, selector) }
    const result = await app.inject({ method: 'POST', url: '/chat', headers, payload: { sessionId, continuation } })
    expect(result.statusCode, result.body).toBe(200); expect(result.body).toContain('Parent continued with child result.')
    const childRuns = await getSubagentStore().listRunViewsForParent(tenant, sessionId)
    expect(childRuns).toHaveLength(2); expect(new Set(childRuns.map(run => run.childSessionId)).size).toBe(1)
    expect(childRuns.find(run => run.runId !== originalChild.runId)?.status).toBe('succeeded')
    expect((await rootRunStore.latest(tenant, sessionId))!).toMatchObject({ runId: before.runId, turnId: before.turnId, userMessageId: before.userMessageId })
    const childRows = await createConversationHistory().getFullHistory({ tenantId: tenant, sessionId: originalChild.childSessionId })
    expect(childRows.filter(row => row.role === 'user')).toHaveLength(1)
    expect(childRows.filter(row => row.role === 'assistant').map(row => row.content).join(' ')).toContain('Child partial evidence.')
    expect(childRows.filter(row => row.role === 'assistant').map(row => row.content).join(' ')).toContain('Child continued result.')
  })

  it.each([false, true])('continues an interrupted logical turn with an exact receipt and no new user row (durable publication %s)', async durable => {
    vi.stubEnv('HISTORY_BACKEND', backend)
    vi.spyOn(requestAuthentication, 'controllerSubjectFromRequest').mockReturnValue(controllerSubject({ kind: 'account', tenantId: tenant, userId: 'continuation-user' }, 'jwt'))
    vi.mocked(modelResolver.createAdapterFromResolved).mockImplementation(config => ({ provider: 'fixture', model: config.model,
      countTokens: text => Math.ceil(text.length / 4), complete: async () => { throw new Error('UNEXPECTED_COMPLETION') },
      async *stream(messages) {
        calls.push(messages)
        if (calls.length === 1) { yield { done: false, content: 'First attempt partial.', promptTokens: 10, completionTokens: 3 }; throw new Error('Synthetic provider interruption') }
        yield { done: true, finishReason: 'stop', content: 'Continued final output.', promptTokens: 12, completionTokens: 4 }
      },
    }))
    await app.register(chatRoutes, durable ? { liveChildRecovery: true, newStreamPublication: true, durableChildRecovery: true } : {})
    const sessionId = 'actual-continuation', scope = { tenantId: tenant, sessionId }
    await createConversationHistory().append({ id: 'older-unrelated-user', role: 'user', content: 'Unrelated earlier private task' }, scope)
    const first = await app.inject({ method: 'POST', url: '/chat', headers, payload: { sessionId, message: 'Original user task',
      model: 'scripted-only', workspacePaths: [directory], inheritContext: false, memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [] } })
    expect(first.statusCode, first.body).toBe(200)
    const before = (await rootRunStore.latest(tenant, sessionId))!
    expect(before.status).toBe('failed')
    const context = await rootRunStore.userAdmissionContext(tenant, sessionId)
    const selector = { protocolVersion: 1 as const, namespace: context.namespace, owner: 'work' as const,
      predecessor: context.predecessor!, turnId: before.turnId }
    const continuation = { ...selector, requestKey: 'continue-through-http', bodyDigest: rootContinuationDigest({ sessionId }, transport, selector) }
    const second = await app.inject({ method: 'POST', url: '/chat', headers, payload: { sessionId, continuation } })
    expect(second.statusCode, second.body).toBe(200)
    expect(second.body).toContain('Continued final output.')
    const after = (await rootRunStore.latest(tenant, sessionId))!
    expect(after).toMatchObject({ runId: before.runId, turnId: before.turnId, userMessageId: before.userMessageId, status: 'succeeded' })
    expect(after.attemptId).not.toBe(before.attemptId)
    expect(after.assistantMessageId).not.toBe(before.assistantMessageId)
    expect(calls).toHaveLength(2)
    expect(calls[1].some(row => row.role === 'user' && String(row.content).includes('Original user task'))).toBe(true)
    expect(calls[1].some(row => row.role === 'assistant' && String(row.content).includes('First attempt partial.'))).toBe(true)
    expect(calls[1].some(row => String(row.content).includes('Unrelated earlier private task'))).toBe(false)
    const rows = await createConversationHistory().getFullHistory(scope)
    expect(rows.filter(row => row.role === 'user').map(row => row.id)).toEqual(['older-unrelated-user', before.userMessageId])
    expect(rows.filter(row => row.role === 'assistant').map(row => row.content).join(' ')).toContain('First attempt partial.')
    expect(rows.filter(row => row.role === 'assistant').map(row => row.content).join(' ')).toContain('Continued final output.')
    expect(await rootRunStore.list(tenant, sessionId)).toHaveLength(1)
    const receiptBody = { sessionId, namespace: context.namespace, requestKey: continuation.requestKey, bodyDigest: continuation.bodyDigest }
    const receipt = await app.inject({ method: 'POST', url: '/chat/continuation/receipt', headers, payload: receiptBody })
    expect(receipt.statusCode, receipt.body).toBe(200)
    expect(receipt.json().data).toMatchObject({ status: 'accepted', receipt: { rootRunId: before.runId, previousAttemptId: before.attemptId, attemptId: after.attemptId }, run: { status: 'succeeded' } })
    const replay = await app.inject({ method: 'POST', url: '/chat', headers, payload: { sessionId, continuation } })
    expect(replay.statusCode, replay.body).toBe(200); expect(calls).toHaveLength(2)
    const forged = await app.inject({ method: 'POST', url: '/chat', headers, payload: { sessionId, continuation, message: 'Override original task' } })
    expect(forged.statusCode).toBe(400); expect(calls).toHaveLength(2)
  })

  it('rejects ordinary chat approval of plugin-owned roots before claiming or running them', async () => {
    vi.stubEnv('HISTORY_BACKEND', backend)
    await app.register(chatRoutes)
    const sessionId = 'plugin-owned-session', request = markPluginRootRequest({ message: 'Plugin-only task', model: 'scripted-only', toolProfile: 'code' },
      { pluginId: 'guarded-plugin', revision: 1, boundSessionId: 'host-session' })
    const root = await rootRunStore.create(tenant, sessionId, 'scripted-only', [directory], request)
    const pending = { requestId: 'plugin-request', toolCallId: 'plugin-tool', kind: 'permission' as const, toolName: 'write_file', args: { path: 'should-not-exist.txt' } }
    await rootRunStore.pending(tenant, root.runId, pending)
    const response = await app.inject({ method: 'POST', url: '/chat', headers, payload: { message: '', sessionId,
      toolResponse: { runId: root.runId, requestId: pending.requestId, toolCallId: pending.toolCallId, name: pending.toolName, output: 'approved' } } })
    expect(response.statusCode, response.body).toBe(403)
    expect(calls).toHaveLength(0)
    expect(await rootRunStore.get(tenant, root.runId)).toMatchObject({ status: 'waiting', pending: [{ status: 'pending' }] })
    expect(fs.existsSync(path.join(directory, 'should-not-exist.txt'))).toBe(false)
  })
  it('preserves an explicit empty attachment-only legacy input through actual ReAct projection', async () => {
    vi.stubEnv('HISTORY_BACKEND', backend)
    vi.mocked(modelResolver.createAdapterFromResolved).mockImplementation(config => ({ provider: 'fixture', model: config.model,
      countTokens: text => Math.ceil(text.length / 4), complete: async () => { throw new Error('UNEXPECTED_COMPLETION') },
      async *stream(messages) { calls.push(messages); yield { done: true, finishReason: 'stop', content: 'Attachment final' } },
    }))
    await app.register(chatRoutes)
    const response = await app.inject({ method: 'POST', url: '/chat', headers, payload: { sessionId: 'attachment-only', message: '',
      model: 'scripted-only', workspacePaths: [directory], memoryScope: 'off', skills: [], mcpServers: [], knowledgeBases: [], attachments: [{ name: path.join(directory, 'fixture.txt'), type: 'text/plain' }] } })
    expect(response.statusCode, response.body).toBe(200); expect(response.body).toContain('Attachment final'); expect(calls).toHaveLength(1)
    expect(contexts).toHaveLength(1)
    const root = (await rootRunStore.list(tenant, 'attachment-only'))[0], scope = { tenantId: tenant, sessionId: 'attachment-only' }
    expect(lifecycle.filter(event => event.payload.kind === 'main' && event.payload.runId === root.runId).map(event => event.type)).toEqual(['agent.started', 'agent.completed'])
    const seed = await readAdmissionSeed(db, scope, root.runId)
    expect(seed.message.content).toBe(''); expect(seed.projected).toBe(true); expect(seed.seedJson).not.toContain('Exact child disk evidence')
    expect(calls[0].some(message => String(message.content).includes('Exact child disk evidence'))).toBe(true)
    const rows = await createConversationHistory().getFullHistory(scope)
    expect(rows.filter(row => row.id === root.userMessageId)).toHaveLength(1)
    expect(rows.find(row => row.id === root.userMessageId)?.content).toBe('')
  })
  it('dispatches a scheduled Aether Code turn through /chat and records the resolved Agent', async () => {
    vi.stubEnv('HISTORY_BACKEND', backend)
    await app.register(chatRoutes, { liveChildRecovery: true, newStreamPublication: true, durableChildRecovery: true })
    vi.mocked(modelResolver.createAdapterFromResolved).mockImplementation(config => ({
      provider: 'fixture', model: config.model, countTokens: text => Math.ceil(text.length / 4),
      complete: async () => { throw new Error('UNEXPECTED_COMPLETION') },
      async *stream(messages) {
        calls.push(messages)
        yield { done: true, finishReason: 'stop', content: 'Code automation completed' }
      },
    }))
    const jobs = new CronStore(), runs = new CronRunStore(db), now = Date.now()
    requestAuthentication.configureRequestAuthentication()
    const job = await new CronService(jobs).create(tenant, { name: 'Code check', message: 'Review the checkout', agentId: 'builtin:developer',
      configuration: { version: 2, schedule: { kind: 'interval', everyMinutes: 1, anchorAt: now }, target: { kind: 'standalone' }, notificationPolicy: 'silent', toolProfile: 'general' } })
    await db.execute({ sql: 'UPDATE cron_jobs SET next_run_at=? WHERE id=?', args: [now, job.id] })
    const occurrence = (await runs.claimDue((await jobs.getById(job.id, tenant))!, now, now + 60000, now + 1))!
    const dispatch = { method: 'POST' as const, url: '/chat', headers: cronDispatchHeaders('http://127.0.0.1', occurrence), payload: await cronDispatchBody(occurrence) }
    const rejected = await app.inject({ ...dispatch, payload: { ...dispatch.payload, agentId: 'builtin:other' } })
    expect(rejected.statusCode).toBe(409)
    expect(calls).toHaveLength(0)
    const response = await app.inject(dispatch)
    expect(response.statusCode, response.body).toBe(200)
    expect(response.body).toContain('Code automation completed')
    expect(calls).toHaveLength(1)
    expect((await app.inject(dispatch)).statusCode).toBe(409)
    expect(calls).toHaveLength(1)
    expect(await runs.get(tenant, occurrence.id)).toMatchObject({ status: 'succeeded', snapshot: { effectiveAgentId: 'builtin:developer', effectiveAgentName: 'Aether Code' } })
  })

  it.each(['modern', 'legacy', 'cron'])('%s installs exact root and child boundaries through real /chat', async mode => {
    vi.stubEnv('HISTORY_BACKEND', backend)
    await app.register(chatRoutes, { liveChildRecovery: true, newStreamPublication: true, durableChildRecovery: true })
    // This case explicitly exercises child execution; the minimal OSM set excludes subagent.
    vi.stubEnv('OSM_MODE', 'balanced')
    let sessionId = 'actual-' + mode
    let body: Record<string, unknown> = { sessionId, message: 'Exact admitted parent input', model: 'scripted-only', workspacePaths: [directory], memoryScope: 'off', thinkingMode: false, skills: [], mcpServers: [], knowledgeBases: [] }
    let occurrenceId: string | undefined
    if (mode === 'cron') {
      const jobs = new CronStore(), runs = new CronRunStore(db), now = Math.floor(Date.now() / 60000) * 60000
      const job = await jobs.create(tenant, { name: 'Actual route occurrence', message: String(body.message), thinkingMode: false, agentId: 'builtin:developer',
        configuration: { version: 2, schedule: { kind: 'interval', everyMinutes: 1, anchorAt: now }, target: { kind: 'standalone' }, notificationPolicy: 'silent', toolProfile: 'general' } })
      await db.execute({ sql: 'UPDATE cron_jobs SET next_run_at=? WHERE id=?', args: [now, job.id] })
      const occurrence = (await runs.claimDue((await jobs.getById(job.id, tenant))!, now, now + 60000, now + 1))!
      occurrenceId = occurrence.id; sessionId = occurrence.sessionId
      body = await cronDispatchBody(occurrence)
    } else if (mode === 'modern') {
      const context = await rootRunStore.userAdmissionContext(tenant, sessionId)
      const selector = { protocolVersion: 1 as const, namespace: context.namespace, owner: 'work' as const, predecessor: context.predecessor }
      body.admission = { ...selector, requestKey: 'exact-route', bodyDigest: userAdmissionDigest(body, transport, selector) }
    }
    // A child inherits the persisted host selection, not arbitrary request workspacePaths.
    workspaceManager.bind({ tenantId: tenant, sessionId }, directory)
    const response = await app.inject({ method: 'POST', url: '/chat', headers, payload: body })
    expect(response.statusCode, response.body).toBe(200); expect(response.body).toContain('Exact actual parent final'); expect(calls).toHaveLength(4)
    const root = (await rootRunStore.list(tenant, sessionId))[0], scope = { tenantId: tenant, sessionId }
    expect(lifecycle.filter(event => event.payload.kind === 'main' && event.payload.runId === root.runId).map(event => event.type)).toEqual(['agent.started', 'agent.completed'])
    expect(lifecycle.filter(event => event.payload.kind === 'subagent' && event.sessionId === sessionId).map(event => event.type)).toEqual(['agent.started', 'agent.completed'])
    expect(root.status).toBe('succeeded'); expect(contexts).toHaveLength(2)
    const seed = await readAdmissionSeed(db, scope, root.runId)
    expect(seed.message.content).toBe('Exact admitted parent input'); expect(seed.projected).toBe(true)
    const rows = await createConversationHistory().getFullHistory(scope)
    expect(rows.filter(row => row.id === root.userMessageId)).toHaveLength(1)
    expect(rows.find(row => row.id === root.assistantMessageId)?.content).toBe('Exact actual parent final')
    const child = (await db.execute('SELECT run_id FROM subagent_runs')).rows
    expect(child).toHaveLength(1)
    if (mode === 'modern') {
      expect((await rootRunStore.findUserAdmission(tenant, sessionId, prepareUserAdmission(body, transport)!))!.run.runId).toBe(root.runId)
      const replay = await app.inject({ method: 'POST', url: '/chat', headers, payload: body })
      expect(replay.statusCode).toBe(200); expect(calls).toHaveLength(4)
    } else expect(JSON.parse(seed.receiptJson).provenance).toMatchObject(mode === 'cron' ? { kind: 'cron', runId: occurrenceId } : { kind: 'legacy-chat' })
  })

  it('parks multiple waiting calls in one /chat batch, receipts partial answers, and resumes once all are answered', async () => {
    vi.stubEnv('OSM_MODE', 'balanced')
    vi.stubEnv('HISTORY_BACKEND', backend)
    vi.stubEnv('DEFAULT_SECURITY_MODE', 'safe')
    const parseSseRuns = (raw: string) => raw
      .split('\n')
      .filter(line => line.startsWith('data: ') && line !== 'data: [DONE]')
      .map(line => JSON.parse(line.slice(6)))
      .filter(payload => payload && typeof payload === 'object' && 'run' in payload)
      .map(payload => payload.run)
    const markerFile = path.join(directory, 'approved-cmd-marker.txt')
    let turnCall = 0
    vi.mocked(modelResolver.createAdapterFromResolved).mockImplementation(config => ({
      provider: 'fixture',
      model: config.model,
      countTokens: text => Math.ceil(text.length / 4),
      complete: async () => { throw new Error('UNEXPECTED_COMPLETION') },
      async *stream(messages, options) {
        if (!options?.tools?.some(tool => tool.name === 'execute_cmd')) {
          yield { done: true, finishReason: 'tool_calls', toolCalls: [{ id: 'load-exec', index: 0, name: 'load_tools', args: JSON.stringify({ names: ['execute_cmd'] }) }] }
          return
        }
        calls.push(messages)
        turnCall += 1
        if (turnCall === 1) {
          yield {
            done: true,
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'batch-cmd-1',
                index: 0,
                name: 'execute_cmd',
                args: JSON.stringify({
                  command: 'node',
                  args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran-after-all-answers')`],
                }),
              },
              {
                id: 'batch-ask-1',
                index: 1,
                name: 'ask_user',
                args: JSON.stringify({
                  question: '选择环境？',
                  options: [{ label: '测试' }, { label: '生产' }],
                }),
              },
              {
                id: 'batch-ask-2',
                index: 2,
                name: 'ask_user',
                args: JSON.stringify({
                  question: '需要哪些检查？',
                  options: [{ label: '单测' }, { label: '构建' }],
                  multiSelect: true,
                }),
              },
            ],
          }
          return
        }
        const toolMessages = messages.filter(message => message.role === 'tool')
        expect(toolMessages.map(message => message.toolCallId)).toEqual(['batch-cmd-1', 'batch-ask-1', 'batch-ask-2'])
        expect(toolMessages.find(message => message.toolCallId === 'batch-ask-1')?.content).toBe('测试')
        expect(toolMessages.find(message => message.toolCallId === 'batch-ask-2')?.content).toBe('单测,构建')
        yield { done: true, finishReason: 'stop', content: 'MULTI_PENDING_RESUMED_OK' }
      },
    }))

    await app.register(chatRoutes, { liveChildRecovery: true, newStreamPublication: true, durableChildRecovery: true })
    const sessionId = `multi-pending-${backend}`
    workspaceManager.bind({ tenantId: tenant, sessionId }, directory)

    const initialResponse = await app.inject({
      method: 'POST',
      url: '/chat',
      headers,
      payload: {
        sessionId,
        message: '执行命令并确认两项配置',
        model: 'scripted-only',
        workspacePaths: [directory],
        memoryScope: 'off',
        thinkingMode: false,
        skills: [],
        mcpServers: [],
        knowledgeBases: [],
      },
    })
    expect(initialResponse.statusCode, initialResponse.body).toBe(200)
    expect(fs.existsSync(markerFile)).toBe(false)
    expect(calls).toHaveLength(1)

    const parked = (await rootRunStore.list(tenant, sessionId))[0]
    expect(parked.status).toBe('waiting')
    expect(parked.pending.map(item => [item.requestId, item.kind, item.status])).toEqual([
      ['batch-cmd-1', 'permission', 'pending'],
      ['batch-ask-1', 'ask', 'pending'],
      ['batch-ask-2', 'ask', 'pending'],
    ])
    const parkedAttemptId = parked.attemptId

    const answer1 = await app.inject({
      method: 'POST',
      url: '/chat',
      headers,
      payload: {
        sessionId,
        message: '',
        toolResponse: { runId: parked.runId, requestId: 'batch-ask-1', toolCallId: 'batch-ask-1', name: 'ask_user', output: '测试' },
      },
    })
    expect(answer1.statusCode, answer1.body).toBe(200)
    expect(fs.existsSync(markerFile)).toBe(false)
    expect(calls).toHaveLength(1)
    const runAfter1 = parseSseRuns(answer1.body).at(-1)
    expect(runAfter1).toMatchObject({ runId: parked.runId, status: 'waiting', attemptId: parkedAttemptId })
    expect(runAfter1.pending.map((item: { requestId: string; status: string }) => [item.requestId, item.status])).toEqual([
      ['batch-cmd-1', 'pending'],
      ['batch-ask-1', 'answered'],
      ['batch-ask-2', 'pending'],
    ])

    const answer2 = await app.inject({
      method: 'POST',
      url: '/chat',
      headers,
      payload: {
        sessionId,
        message: '',
        toolResponse: { runId: parked.runId, requestId: 'batch-cmd-1', toolCallId: 'batch-cmd-1', name: 'execute_cmd', output: 'approved' },
      },
    })
    expect(answer2.statusCode, answer2.body).toBe(200)
    expect(fs.existsSync(markerFile)).toBe(false)
    expect(calls).toHaveLength(1)
    const runAfter2 = parseSseRuns(answer2.body).at(-1)
    expect(runAfter2).toMatchObject({ runId: parked.runId, status: 'waiting', attemptId: parkedAttemptId })

    const answer3 = await app.inject({
      method: 'POST',
      url: '/chat',
      headers,
      payload: {
        sessionId,
        message: '',
        toolResponse: { runId: parked.runId, requestId: 'batch-ask-2', toolCallId: 'batch-ask-2', name: 'ask_user', output: '单测,构建' },
      },
    })
    expect(answer3.statusCode, answer3.body).toBe(200)
    expect(answer3.body).toContain('MULTI_PENDING_RESUMED_OK')
    expect(calls).toHaveLength(2)
    expect(fs.existsSync(markerFile)).toBe(true)
    expect(fs.readFileSync(markerFile, 'utf8')).toBe('ran-after-all-answers')
    const finished = (await rootRunStore.list(tenant, sessionId))[0]
    expect(finished.status).toBe('succeeded')
    expect(finished.attemptId).not.toBe(parkedAttemptId)
  })
})
