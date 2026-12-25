import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as database from '../../../../storage/sqlite/db.js'
import { LocalSqliteProcessClient } from '../../../../storage/sqlite/local-process-client.js'
import { up as createTodoTables } from '../../../../storage/sqlite/migrations/006_add_todos_cron.js'
import { JSONLConversationHistory } from '../../../../storage/conversation/jsonl-history.js'
import { createConversationHistory } from '../../../../storage/conversation/factory.js'
import { rootRunStore, type RootRun } from '../../../../storage/root-runs/index.js'
import { StreamBus, activeStreams } from '../../../../core/stream-pipeline/stream-bus.js'
import { SubagentStore } from '../../../../core/subagent/store.js'
import type { Message } from '../../../../core/agent-context/types.js'
import { ChangeStore } from '../../../../storage/changes/index.js'
import { conversationRoutes } from '../conversation.js'
import { boundDisplayPageBytes } from '../../initial-display.js'
import { chatRoutes } from '../chat.js'
import { changeRoutes } from '../changes.js'

vi.hoisted(() => { process.env.ENCRYPTION_KEY = 'c3'.repeat(32) })
type StoredMessage = Message & { conversationId?: string }
const ctx = { tenantId: 'display-tenant', sessionId: 'display-session' }
const toolText = '大工具输出'.repeat(16000), answer = '完整回答'.repeat(1500), reasoning = '长思考过程'.repeat(3000)
let fixture: string, db: LocalSqliteProcessClient, app: FastifyInstance, changeId: string
const snapshot = `/chat/snapshot?sessionId=${ctx.sessionId}`
const display = `/conversation/display?sessionId=${ctx.sessionId}&limit=10&groupRootFollowups=1&groupSteers=1`
const optIn = '&initialDisplay=1'

beforeEach(async () => {
  fs.mkdirSync('.e2e-tmp/initial-display', { recursive: true })
  fixture = fs.mkdtempSync(path.resolve('.e2e-tmp/initial-display/profile-'))
  const file = path.join(fixture, 'agent.db')
  vi.stubEnv('DATA_DIR', file)
  vi.stubEnv('HISTORY_BACKEND', 'jsonl')
  vi.stubEnv('WORKSPACE_ROOT', path.join(fixture, 'workspaces'))
  db = new LocalSqliteProcessClient({ url: `file:${file}` })
  vi.spyOn(database, 'getDb').mockReturnValue(db)
  await createTodoTables(db)
  const history = createConversationHistory()
  const oldRun = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  await rootRunStore.update(ctx.tenantId, oldRun.runId, { status: 'succeeded' })
  const run = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  for (let i = 0; i < 11; i++) {
    const turn = { conversationId: i === 0 ? oldRun.turnId : i === 10 ? run.turnId : `turn-${i}` }
    await history.append({ ...turn, id: `user-${i}`, role: 'user', content: `Question ${i}` }, ctx)
    await history.append({ ...turn, id: `tool-${i}`, role: 'tool', toolCallId: `call-${i}`, toolName: 'read_file',
      content: i === 0 || i === 10 ? toolText : 'short', modelInputContent: 'private-provider-input' }, ctx)
    await history.append({ ...turn, id: `answer-${i}`, role: 'assistant', content: i === 10 ? answer : 'ok', ...(i === 10 ? { reasoningContent: reasoning } : {}) }, ctx)
  }
  await rootRunStore.update(ctx.tenantId, run.runId, { status: 'succeeded' })
  changeId = (await new ChangeStore().record(ctx.tenantId, { sessionId: ctx.sessionId, path: path.join(fixture, 'doc.txt'),
    kind: 'write', oldContent: 'before', newContent: toolText })).id
  app = Fastify({ ajv: { customOptions: { allowUnionTypes: true } } })
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async request => { Object.assign(request, { authContext: { tenantId: request.headers['x-tenant'] ?? ctx.tenantId } }) })
  await app.register(conversationRoutes)
  await app.register(chatRoutes)
  await app.register(changeRoutes)
  await app.ready()
})

afterEach(async () => {
  activeStreams.delete(`${ctx.tenantId}:${ctx.sessionId}`)
  await app?.close()
  db?.close()
  if (db) await db.whenClosed()
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  if (fixture && path.dirname(fixture) === path.resolve('.e2e-tmp/initial-display') && path.basename(fixture).startsWith('profile-'))
    fs.rmSync(fixture, { recursive: true, force: true })
})

it('keeps the newest suffix for an initial byte-bounded page and preserves an anchored body', () => {
  const turns = ['u1', 'u2', 'u3'].map((userMessageId, index) => ({ userMessageId, conversationId: 't' + (index + 1) }))
  const messages = turns.flatMap((turn, index) => [
    { id: turn.userMessageId, role: 'user', content: 'prompt-' + index + '-'.repeat(80), conversationId: turn.conversationId },
    { id: 'a' + (index + 1), role: 'assistant', content: 'answer-' + index + '-'.repeat(80), conversationId: turn.conversationId },
  ])
  const page = { turns, messages, loadedTurnIds: turns.map(turn => turn.userMessageId) }
  const bounded = boundDisplayPageBytes(page, 300)
  expect(bounded.loadedTurnIds).toEqual(['u3'])
  expect(bounded.messages.map(message => message.id)).toEqual(['u3', 'a3'])
  expect((bounded as { pageTruncated?: boolean }).pageTruncated).toBe(true)

  const anchored = boundDisplayPageBytes(page, 300, 'u2')
  expect(anchored.loadedTurnIds).toEqual(['u2'])
  expect(anchored.messages.map(message => message.id)).toEqual(['u2', 'a2'])
})

it('combines one grouped page, reuses content, pages older tool bodies and preserves legacy responses', async () => {
  const response = await app.inject(snapshot + optIn)
  const lite = response.json().data
  expect(lite.displayHistory.loadedTurnIds).toHaveLength(10)
  expect(lite.history).toHaveLength(30)
  expect(lite.runs.length).toBeLessThanOrEqual(12)
  expect(lite.executionRecovery).toMatchObject({ schemaVersion: 1 })
  expect(lite.executionRecovery.runs).toHaveLength(2)
  expect(lite.executionRecovery.runs.at(-1).runId).toBe(lite.runs.at(-1).runId)
  expect(lite.executionRecovery.runs[0]).not.toHaveProperty('workspacePaths')
  expect(lite.executionRecovery.runs[0]).not.toHaveProperty('admissionReceipt')
  expect(lite.displayHistory.rootRuns).toHaveLength(1)
  expect(lite.displayHistory.rootRuns[0]).toMatchObject({ runId: lite.runs.at(-1).runId, turnId: lite.runs.at(-1).turnId })
  expect(lite.displayHistory.grouping).toBe('root')
  expect(lite.displayHistory.messages.at(-1)).toMatchObject({ content: '', deferredContent: { sessionId: ctx.sessionId, messageIds: ['answer-10'], bytes: Buffer.byteLength(answer) } })
  expect(lite.displayHistory.messages.find((message: Message) => message.id === 'answer-10')).toMatchObject({ content: '', deferredContent: { sessionId: ctx.sessionId, messageIds: ['answer-10'], bytes: Buffer.byteLength(answer) }, deferredReasoning: { sessionId: ctx.sessionId, messageId: 'answer-10', bytes: Buffer.byteLength(reasoning) } })
  expect(lite.history.at(-1)).toMatchObject({ content: '', deferredContent: { sessionId: ctx.sessionId, messageIds: ['answer-10'], bytes: Buffer.byteLength(answer) } })
  expect(lite.changes[0]).toMatchObject({ id: changeId, oldContent: null, newContent: null, deferredContent: true })
  for (const messages of [lite.history, lite.displayHistory.messages]) {
    expect(messages.at(-2)).toMatchObject({ content: '', deferredBody: { sessionId: ctx.sessionId, messageId: 'tool-10', bytes: Buffer.byteLength(toolText) } })
    expect(messages.at(-5)).toMatchObject({ content: '', deferredBody: { sessionId: ctx.sessionId, messageId: 'tool-9', bytes: Buffer.byteLength('short') } })
  }
  const page = (await app.inject(display + optIn + '&anchorMessageId=user-0')).json().data
  expect(page.messages[1].deferredBody.messageId).toBe('tool-0')
  const legacy = await app.inject(snapshot), fullPage = await app.inject(display.replace('Followups=1&groupSteers=1', 'Followups=true&groupSteers=true'))
  expect(legacy.json().data).not.toHaveProperty('displayHistory')
  expect(legacy.json().data.history.at(-2).content).toBe(toolText)
  expect(legacy.json().data.changes[0].newContent).toBe(toolText)
  const list = snapshot.replace('/chat/snapshot', '/changes')
  expect((await app.inject(list)).json().data[0].newContent).toBe(toolText)
  expect((await app.inject(list + optIn)).json().data[0]).toMatchObject({ id: changeId, newContent: null, deferredContent: true })
  expect(fullPage.json().data.messages.at(-2).content).toBe(toolText)
  expect(fullPage.json().data.messages.find((message: Message) => message.id === 'answer-10')?.reasoningContent).toBe(reasoning)
  expect(response.body).not.toContain('private-provider-input')
  const before = legacy.rawPayload.length + fullPage.rawPayload.length, after = response.rawPayload.length
  console.info('Initial display payload bytes', { before, after })
  expect(after).toBeLessThan(before / 4)
})

const tail = display.replace('limit=10', 'limit=3') + optIn + '&displayMode=window&tailOnly=1'

it('serves only the completed tail for background readers without loading or exporting the full transcript', async () => {
  const full = vi.spyOn(JSONLConversationHistory.prototype, 'getFullHistory')
  const response = await app.inject(tail)
  const page = response.json().data
  expect(response.statusCode).toBe(200)
  expect(page.turns.map((turn: { userMessageId: string }) => turn.userMessageId)).toEqual(['user-8', 'user-9', 'user-10'])
  expect(page.loadedTurnIds).toEqual(['user-8', 'user-9', 'user-10'])
  expect(page.rootRuns).toMatchObject([{ status: 'succeeded', sessionId: ctx.sessionId }])
  expect(page.messages).toEqual((await app.inject(snapshot + optIn + '&displayMode=window')).json().data.history)
  expect(response.body).not.toContain('private-provider-input')
  expect(response.body).not.toContain(toolText)
  expect(response.body).not.toContain(reasoning)
  expect(full).not.toHaveBeenCalled()
  expect((await app.inject(tail.replace('&tailOnly=1', ''))).json().data.turns).toHaveLength(11)
  for (const query of [tail + '&anchorMessageId=user-0', tail.replace('limit=3', 'limit=10'), display + '&tailOnly=1'])
    expect((await app.inject(query)).statusCode).toBe(400)
})

it('declines an oversized background turn without truncating the foreground answer', async () => {
  const history = createConversationHistory()
  const content = 'a'.repeat(400 * 1024)
  const run = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  const finalResult = { schemaVersion: 1, sessionId: ctx.sessionId, runId: run.runId, turnId: run.turnId,
    assistantMessageId: run.assistantMessageId, text: content, items: [], publishedAt: Date.now() }
  const turn = { conversationId: run.turnId }
  await history.append({ ...turn, id: run.userMessageId, role: 'user', content: 'question' }, ctx)
  // Large text is normally deferred; the final-result manifest must remain intact.
  await history.append({ ...turn, id: run.assistantMessageId, role: 'assistant', content,
    metadata: { runId: run.runId, finalResult } }, ctx)
  await rootRunStore.update(ctx.tenantId, run.runId, { status: 'succeeded' })
  const response = await app.inject(tail)
  expect(response.statusCode).toBe(413)
  expect(response.body).not.toContain(content)
  expect((await app.inject(snapshot + optIn + '&displayMode=window')).json().data.history.at(-1).metadata.finalResult.text).toBe(content)

  const compact = await app.inject(tail + '&recommendationTail=1')
  expect(compact.statusCode).toBe(200)
  const compactPage = compact.json().data
  const compactText = compactPage.messages.at(-1).metadata.finalResult.text
  expect(compactText).toHaveLength(12000)
  expect(compactText).toContain('\n\n[中间内容已省略]\n\n')
  expect((await app.inject(display + '&recommendationTail=1')).statusCode).toBe(400)
  expect((await app.inject(snapshot + optIn + '&displayMode=window')).json().data.history.at(-1).metadata.finalResult.text).toBe(content)
})

it('trims oldest loaded turns instead of returning 413 when tailOnly envelope/runs push past the budget', async () => {
  const history = createConversationHistory()
  const runs = []
  for (let i = 0; i < 3; i++) {
    const run = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
    // Two turns of finalResult text stay just below 384 KiB on their own so
    // boundDisplayPageBytes keeps both, while turns/rootRuns/envelope push the
    // serialized tailOnly response over INITIAL_WINDOW_BYTES.
    const text = `turn-${i}-` + 'x'.repeat(191 * 1024)
    const finalResult = { schemaVersion: 1, sessionId: ctx.sessionId, runId: run.runId, turnId: run.turnId,
      assistantMessageId: run.assistantMessageId, text, items: [], publishedAt: Date.now() + i }
    const turn = { conversationId: run.turnId }
    await history.append({ ...turn, id: run.userMessageId, role: 'user', content: `q-${i}` }, ctx)
    await history.append({ ...turn, id: run.assistantMessageId, role: 'assistant', content: text,
      metadata: { runId: run.runId, finalResult } }, ctx)
    await rootRunStore.update(ctx.tenantId, run.runId, { status: 'succeeded' })
    runs.push(run)
  }
  const response = await app.inject(tail)
  expect(response.statusCode).toBe(200)
  expect(Buffer.byteLength(response.rawPayload)).toBeLessThanOrEqual(384 * 1024)
  const page = response.json().data
  expect(page.pageTruncated).toBe(true)
  expect(page.loadedTurnIds).toEqual([runs[2].userMessageId])
  expect(page.rootRuns).toHaveLength(1)
  expect(page.rootRuns[0]).not.toHaveProperty('workspacePaths')
  expect(page.rootRuns[0]).not.toHaveProperty('admissionReceipt')
  expect(page.rootRuns[0]).not.toHaveProperty('serverAdmissionReceipt')
})

it('opens a large completed turn once and pages paired parallel tools without dropping its answer or usage', async () => {
  const history = createConversationHistory()
  const run = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  const metadata = { runId: run.runId, assistantSegmentId: run.assistantMessageId }
  const turn = { conversationId: run.turnId }
  await history.append({ ...turn, role: 'user', id: run.userMessageId, content: 'heavy work' }, ctx)
  for (let i = 0; i < 52; i++) {
    await history.append({ ...turn, role: 'assistant', id: 'step-' + i, metadata, content: '', usage: { totalTokens: 2 },
      toolCall: { id: 'op-' + i, name: 'read_file', args: { path: 'step-' + i } } }, ctx)
  }
  for (let i = 51; i >= 0; i--) {
    await history.append({ ...turn, role: 'tool', id: 'result-' + i, content: 'step output', toolCallId: 'op-' + i }, ctx)
  }
  await history.append({ ...turn, role: 'assistant', id: run.assistantMessageId, content: 'final reply', metadata,
    usage: { totalTokens: 3 }, modelInputContent: 'private-provider-input' }, ctx)
  retainStream((await rootRunStore.update(ctx.tenantId, run.runId, { status: 'succeeded' }))!).end()
  const compact = optIn + '&displayMode=window'
  const result = await app.inject(snapshot + compact)
  const data = result.json().data
  expect(data.displayHistory.messagesFromHistory).toBe(true)
  expect(data.displayHistory).not.toHaveProperty('messages')
  expect(data.history.slice(-2).map((m: Message) => m.id)).toEqual([run.userMessageId, run.assistantMessageId])
  expect(data.history.at(-1)).toMatchObject({ content: 'final reply', usage: { totalTokens: 107 },
    processWindow: { total: 52, start: 52, end: 52 } })
  expect(result.body).not.toContain('private-provider-input')
  expect(result.body).not.toContain('step output')
  const url = '/conversation/display?sessionId=' + ctx.sessionId + '&limit=1&anchorMessageId=' + run.userMessageId + '&groupRootFollowups=true'
  for (const [page, start, end] of [[0, 2, 52], [1, 0, 2]]) {
    const out = (await app.inject(url + compact + '&processPage=' + page)).json().data
    expect(out.messages.at(-1)).toMatchObject({ content: 'final reply', usage: { totalTokens: 107 }, processWindow: { total: 52, start, end } })
    const pairs = Array.from({ length: end - start }, (_, index) => 'op-' + (start + index))
    expect(out.messages.filter((m: Message) => m.toolCall).map((m: Message) => m.toolCall!.id)).toEqual(pairs)
    expect(out.messages.filter((m: Message) => m.role === 'tool').map((m: Message) => m.toolCallId)).toEqual(pairs.reverse())
    expect(out.messages.find((m: Message) => m.role === 'tool').deferredBody).toBeDefined()
  }
  expect((await app.inject(url + compact + '&processPage=-1')).statusCode).toBe(400)
  expect((await app.inject(url + compact + '&processPage=2')).statusCode).toBe(400)
  expect((await app.inject(url + optIn)).json().data.messages).toHaveLength(106)
  expect((await app.inject(url)).json().data.messages.at(-2).content).toBe('step output')
}, 20_000)

it('resolves a single action row without materializing the whole transcript', async () => {
  const user = (await app.inject(`/conversation/message?sessionId=${ctx.sessionId}&messageId=user-0`)).json().data
  expect(user).toMatchObject({ id: 'user-0', role: 'user', content: 'Question 0' })
  const tool = (await app.inject(`/conversation/message?sessionId=${ctx.sessionId}&messageId=tool-0`)).json().data
  expect(tool).toMatchObject({ id: 'tool-0', role: 'tool', content: toolText })
  expect((await app.inject(`/conversation/message?sessionId=${ctx.sessionId}&messageId=missing`)).statusCode).toBe(404)
})

it('retrieves only the requested tenant/session tool or change and filters provider fields', async () => {
  const body = `/conversation/message-body?sessionId=${ctx.sessionId}&messageId=tool-0`
  const change = `/changes/${changeId}?sessionId=${ctx.sessionId}`
  const message = (await app.inject(body)).json().data
  expect(message.content).toBe(toolText)
  expect(message).not.toHaveProperty('modelInputContent')
  expect((await app.inject(change)).json().data.newContent).toBe(toolText)
  for (const url of [body, change]) {
    expect((await app.inject({ url, headers: { 'x-tenant': 'foreign' } })).statusCode).toBe(404)
    expect((await app.inject(url.replace(ctx.sessionId, 'other-session'))).statusCode).toBe(404)
  }
  const userBody = await app.inject(body.replace('tool-0', 'user-0'))
  expect(userBody.statusCode).toBe(200)
  expect(userBody.json().data.content).toBe('Question 0')
  expect((await app.inject('/conversation/message-body?messageId=tool-0')).statusCode).toBe(400)
  expect((await app.inject(`/changes/${changeId}`)).statusCode).toBe(400)
})

it('bounds recovery runs while an anchored old page restores its own run', async () => {
  const history = createConversationHistory()
  const created: RootRun[] = []
  for (let i = 0; i < 40; i++) {
    const run = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
    created.push(run)
    await history.append({ conversationId: run.turnId, id: run.userMessageId, role: 'user', content: `Scale question ${i}` } as StoredMessage, ctx)
    await history.append({ conversationId: run.turnId, id: run.assistantMessageId, role: 'assistant', content: `Scale answer ${i}` } as StoredMessage, ctx)
    await rootRunStore.update(ctx.tenantId, run.runId, { status: 'succeeded' })
  }

  const initial = (await app.inject(snapshot + optIn)).json().data
  expect(initial.displayHistory.turns).toHaveLength(51)
  expect(initial.displayHistory.loadedTurnIds).toHaveLength(10)
  expect(initial.runs).toHaveLength(12)
  expect(initial.executionRecovery.runs).toHaveLength(12)
  expect(initial.executionRecovery.runs.some((run: { runId: string }) => run.runId === created[0].runId)).toBe(false)

  const oldResponse = await app.inject(`/conversation/display?sessionId=${ctx.sessionId}&limit=1&groupRootFollowups=1&groupSteers=1&initialDisplay=1&anchorMessageId=${encodeURIComponent(created[0].userMessageId)}`)
  const oldPage = oldResponse.json().data
  expect(oldPage.loadedTurnIds).toEqual([created[0].userMessageId])
  expect(oldPage.rootRuns).toEqual(expect.arrayContaining([
    expect.objectContaining({ runId: created[0].runId, turnId: created[0].turnId }),
  ]))
})

it('does not change running snapshots or display pages even when opted in', async () => {
  await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  expect((await app.inject(tail)).statusCode).toBe(409)
  const running = (await app.inject(snapshot + optIn)).json().data
  const run = (await rootRunStore.latest(ctx.tenantId, ctx.sessionId))!
  const streaming = retainStream(run)
  streaming.push('partial answer')
  const live = (await app.inject(snapshot + optIn + '&displayMode=window')).json().data
  expect(live).toMatchObject({ source: 'live', finished: false, eventId: streaming.lastEventId, run: { status: 'running' } })
  expect(live.projection).toEqual(streaming.snapshot().projection)
  expect(live.history.at(-2).content).toBe(toolText)
  expect(live.displayHistory).toBeUndefined()
  expect(running).not.toHaveProperty('displayHistory')
  expect(running.history.at(-2).content).toBe(toolText)
  expect(running.changes[0].newContent).toBe(toolText)
  expect((await app.inject(display + optIn)).json().data.messages.at(-2).content).toBe(toolText)
})

function retainStream(run: RootRun) {
  const bus = new StreamBus(new AbortController())
  bus.push('\x00__run__' + JSON.stringify(run))
  activeStreams.set(`${ctx.tenantId}:${ctx.sessionId}`, bus)
  return bus
}

const liveWindow = snapshot + optIn + '&displayMode=window&liveDisplay=1'

async function appendActiveTurn() {
  const run = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  const history = createConversationHistory()
  const turn = { conversationId: run.turnId }
  await history.append({ ...turn, id: run.userMessageId, role: 'user', content: 'active request' }, ctx)
  await history.append({ ...turn, id: 'live-step', role: 'assistant', content: '', reasoningContent: reasoning,
    toolCall: { id: 'first-tool', name: 'read_file', args: {} } }, ctx)
  await history.append({ ...turn, id: 'live-tool', role: 'tool', toolCallId: 'first-tool', toolName: 'read_file',
    content: toolText, modelInputContent: 'private-provider-input' }, ctx)
  return (await rootRunStore.latest(ctx.tenantId, ctx.sessionId))!
}

it('only defers older turns, never current tools, streamed bytes or the exact resume cursor', async () => {
  const run = await appendActiveTurn()
  const bus = retainStream(run)
  bus.push('some output')
  const legacy = await app.inject(snapshot + optIn + '&displayMode=window')
  const full = legacy.json().data
  expect(full.displayHistory).toBeUndefined()
  const readAll = vi.spyOn(JSONLConversationHistory.prototype, 'getFullHistory')
  const response = await app.inject(liveWindow)
  const data = response.json().data
  expect(readAll).not.toHaveBeenCalled()
  expect(data.displayHistory.turns).toHaveLength(12)
  expect(data.displayHistory).toMatchObject({ loadedTurnIds: [run.userMessageId], messagesFromHistory: true, pageTruncated: true })
  expect(data.displayHistory).not.toHaveProperty('messages')
  expect(data.history).toEqual(full.history.slice(-3))
  expect(data.history.at(-1).content).toBe(toolText)
  expect(data.history.at(-2).reasoningContent).toBe(reasoning)
  for (const field of ['run', 'executionRun', 'finished', 'projection', 'eventId', 'sessionUsage', 'todos', 'changes'])
    expect(data[field]).toEqual(full[field])
  expect(data.source).toBe('live')
  expect(response.body).not.toContain('private-provider-input')
  expect(response.rawPayload.length).toBeLessThan(legacy.rawPayload.length)
  console.info('Live display payload bytes', { before: legacy.rawPayload.length, after: response.rawPayload.length })
  bus.push(' + next')
  const next = (await app.inject(liveWindow)).json().data
  expect(next.eventId).not.toBe(data.eventId)
  expect(next.eventId).toBe(bus.lastEventId)
  expect(next.projection).toEqual(bus.snapshot().projection)
  const previous = await app.inject(display + optIn + '&anchorMessageId=user-0')
  expect(previous.statusCode).toBe(200)
  expect(previous.json().data.messages[1].content).toBe(toolText)
})

it('keeps the waiting decision with its actual tool and execution owner, even after the replay bus expires', async () => {
  const run = await appendActiveTurn()
  const waiting = await rootRunStore.pending(ctx.tenantId, run.runId, {
    requestId: 'fixture-approval', kind: 'permission', toolCallId: 'pending-tool', toolName: 'execute_cmd',
    args: { command: 'node', args: ['--version'] }, description: 'Confirm command'
  })
  if (!waiting) throw new Error('Failed to persist fixture approval')
  const parked = retainStream(waiting)
  parked.end()
  const full = (await app.inject(snapshot)).json().data
  const data = (await app.inject(liveWindow)).json().data
  expect(data.source).toBe('live')
  expect(data.displayHistory.loadedTurnIds).toEqual([run.userMessageId])
  expect(data.history).toEqual(full.history.slice(-3))
  expect(data.eventId).toBe(parked.lastEventId)
  expect(data.projection).toEqual(full.projection)
  expect(data.run.pending).toMatchObject([{ requestId: 'fixture-approval', status: 'pending', toolCallId: 'pending-tool' }])
  expect(data.executionRun).toEqual(full.executionRun)
  activeStreams.delete(`${ctx.tenantId}:${ctx.sessionId}`)
  const persisted = (await app.inject(liveWindow)).json().data
  expect(persisted.source).toBe('persisted')
  expect(persisted.eventId).toBeNull()
  expect(persisted.displayHistory.loadedTurnIds).toEqual([run.userMessageId])
  expect(persisted.run).toEqual(full.executionRun)
  expect(persisted.history).toEqual(data.history)
})

it('does not use a partial projection, compacted archive or an unavailable display index as live authority', async () => {
  const run = await appendActiveTurn()
  const bus = retainStream(run)
  const full = (await app.inject(snapshot)).json().data
  const read = JSONLConversationHistory.prototype.getDisplayHistory
  const spy = vi.spyOn(JSONLConversationHistory.prototype, 'getDisplayHistory')
  spy.mockRejectedValueOnce(new Error('index unavailable'))
  spy.mockImplementationOnce(async function (this: JSONLConversationHistory, ...args) {
    return { ...await read.apply(this, args), completeness: 'sqlite_compacted' as const }
  })
  const capture = vi.spyOn(bus, 'snapshot')
  for (const failure of ['unavailable', 'compacted', 'truncated']) {
    if (failure === 'truncated') capture.mockReturnValueOnce({ ...bus.snapshot(), projectionTruncated: true })
    const data = (await app.inject(liveWindow)).json().data
    expect(data.displayHistory, failure).toBeUndefined()
    expect(data.history, failure).toEqual(full.history)
    expect(data.eventId, failure).toBe(bus.lastEventId)
  }
})

it('falls back to complete history when a live turn is missing, replaced, errored or behind the durable version', async () => {
  const run = await appendActiveTurn()
  const full = (await app.inject(snapshot)).json().data
  const fallback = async () => {
    const result = (await app.inject(liveWindow)).json().data
    expect(result.displayHistory).toBeUndefined()
    expect(result.history).toEqual(full.history)
    return result
  }
  await fallback() // No live owner of a running execution.
  retainStream({ ...run, version: run.version - 1 })
  await fallback()
  retainStream({ ...run, attemptId: 'different-attempt' })
  await fallback()
  const failed = retainStream(run)
  failed.error(new Error('publication failed'))
  expect((await fallback()).error).toBe('publication failed')
  retainStream(run)
  const read = JSONLConversationHistory.prototype.getDisplayHistory
  vi.spyOn(JSONLConversationHistory.prototype, 'getDisplayHistory').mockImplementationOnce(async function (this: JSONLConversationHistory, ...args) {
    const page = await read.apply(this, args)
    retainStream({ ...run, version: run.version + 1 }).push('replacement output')
    return page
  })
  const replaced = await fallback()
  expect(replaced.eventId).toBe(activeStreams.get(`${ctx.tenantId}:${ctx.sessionId}`)?.lastEventId)
  const unpersisted = await rootRunStore.update(ctx.tenantId, run.runId, { status: 'succeeded' })
  expect(unpersisted).toBeDefined()
  const newRun = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  retainStream(newRun)
  await fallback()
})

async function appendCompletedTurn() {
  const run = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  const history = createConversationHistory()
  const turn = { conversationId: run.turnId }
  await history.append({ ...turn, id: run.userMessageId, role: 'user', content: 'latest' }, ctx)
  await history.append({ ...turn, id: run.assistantMessageId, role: 'assistant', content: answer }, ctx)
  return (await rootRunStore.update(ctx.tenantId, run.runId, { status: 'succeeded' }))!
}

it('pages immediately after a successful run without disposing its replay cursor', async () => {
  const latest = await appendCompletedTurn()
  const bus = retainStream(latest)
  const live = (await app.inject(snapshot + optIn)).json().data
  expect(live.source).toBe('live')
  expect(live.displayHistory).toBeUndefined()
  bus.end()
  const lite = (await app.inject(snapshot + optIn)).json().data
  expect(lite.source).toBe('persisted')
  expect(lite.eventId).toBeNull()
  expect(lite.run.runId).toBe(latest.runId)
  expect(lite.displayHistory.loadedTurnIds).toHaveLength(10)
  expect(lite.history.at(-1).deferredContent.messageIds).toEqual([latest.assistantMessageId])
  expect(lite.changes[0]).toMatchObject({ deferredContent: true, newContent: null })
  const old = (await app.inject(display + optIn + '&anchorMessageId=user-0')).json().data
  expect(old.messages[1].deferredBody.messageId).toBe('tool-0')
  const replay = (await app.inject(snapshot)).json().data
  expect(replay.source).toBe('live')
  expect(replay.eventId).toBe(bus.lastEventId)
  expect(replay.changes[0].newContent).toBe(toolText)
  expect(replay.history.at(-1).content).toBe(answer)
})

it('keeps the replayed answer if the latest durable assistant row is missing', async () => {
  const next = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  const done = (await rootRunStore.update(ctx.tenantId, next.runId, { status: 'succeeded' }))!
  const bus = retainStream(done)
  bus.push('answer not present in the history file')
  bus.end()
  const response = (await app.inject(snapshot + optIn)).json().data
  expect(response.source).toBe('live')
  expect(response.eventId).toBe(bus.lastEventId)
  expect(response.projection).toEqual(bus.snapshot().projection)
})

it('keeps the live recovery path when the stream failed, is waiting, or has a different terminal version', async () => {
  const latest = (await rootRunStore.latest(ctx.tenantId, ctx.sessionId))!
  const failed = retainStream(latest)
  failed.error(new Error('publication failed'))
  expect((await app.inject(snapshot + optIn)).json().data.error).toBe('publication failed')
  const old = retainStream({ ...latest, version: latest.version - 1 })
  old.end()
  expect((await app.inject(snapshot + optIn)).json().data.eventId).toBe(old.lastEventId)
  const next = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  const waiting = await rootRunStore.pending(ctx.tenantId, next.runId, {
    requestId: 'fixture-approval', kind: 'permission', toolCallId: 'pending-tool', toolName: 'execute_cmd',
    args: { command: 'node', args: ['--version'] }, description: 'Confirm command'
  })
  if (!waiting) throw new Error('Failed to persist fixture approval')
  const parked = retainStream(waiting)
  parked.end()
  const result = (await app.inject(snapshot + optIn)).json().data
  const compact = (await app.inject(snapshot + optIn + '&displayMode=window')).json().data
  expect(compact).toMatchObject({ source: 'live', eventId: parked.lastEventId, run: { status: 'waiting' } })
  expect(compact.run.pending).toMatchObject([{ requestId: 'fixture-approval', status: 'pending' }])
  expect(compact.projection).toEqual(result.projection)
  expect(compact.history).toEqual(result.history)
  expect(compact.displayHistory).toBeUndefined()
  expect(result.run.status).toBe('waiting')
  expect(result.displayHistory).toBeUndefined()
  expect((await app.inject(display + optIn)).json().data.messages.at(-2).content).toBe(toolText)
})

it('loads lightweight tool cards without hydrating the complete child tool archive', async () => {
  const latest = (await rootRunStore.latest(ctx.tenantId, ctx.sessionId))!
  const store = new SubagentStore(db)
  const child = await store.createRunDelta({ tenantId: ctx.tenantId, rootSessionId: ctx.sessionId, parentSessionId: ctx.sessionId,
    parentConversationId: latest.turnId, parentMessageId: latest.assistantMessageId, parentToolCallId: 'call-10',
    task: 'check', description: 'display card', modelId: 'fixture-model', agentId: 'fixture-agent' })
  await store.recordUsageDelta(ctx.tenantId, child.header.runId, { invocationId: 'one', promptTokens: 12, completionTokens: 3 })
  const readViews = vi.spyOn(SubagentStore.prototype, 'listRunViewsForParent')
  const readAll = vi.spyOn(SubagentStore.prototype, 'listRunsForParent')
  const lite = (await app.inject({ url: snapshot + optIn, headers: { 'x-aether-subagent-protocol': '2' } })).json().data
  const page = (await app.inject(display + optIn)).json().data
  for (const messages of [lite.history, page.messages]) {
    expect(messages.at(-2).metadata.subagent).toMatchObject({ runId: child.header.runId, toolCalls: [] })
  }
  expect(lite.sessionSubagentUsage).toMatchObject({ count: 1, totalTokens: 15, unknown: 0 })
  expect(readAll).not.toHaveBeenCalled()
  expect(readViews).not.toHaveBeenCalled()
})

it('does not transport full file versions or rescan usage while preparing a first page', async () => {
  const changes = new ChangeStore()
  const small = await changes.record(ctx.tenantId, { sessionId: ctx.sessionId, path: path.join(fixture, 'small.txt'),
    kind: 'write', oldContent: null, newContent: 'a'.repeat(8192) })
  const large = await changes.record(ctx.tenantId, { sessionId: ctx.sessionId, path: path.join(fixture, 'large.txt'),
    kind: 'write', oldContent: 'a'.repeat(8190), newContent: '好' })
  const history = createConversationHistory()
  await history.append({ id: 'billable', role: 'assistant', content: 'ok', usage: { totalTokens: 27 } }, ctx)
  const readChanges = vi.spyOn(ChangeStore.prototype, 'list')
  const scan = vi.spyOn(fs, 'createReadStream')
  const lite = (await app.inject(snapshot + optIn)).json().data
  expect(lite.changes[0]).toMatchObject({ id: large.id, oldContent: null, newContent: null, deferredContent: true })
  expect(lite.changes[1]).toMatchObject({ id: small.id, oldContent: null, newContent: small.newContent })
  expect(lite.changes[1]).not.toHaveProperty('deferredContent')
  expect(lite.sessionUsage.totalTokens).toBe(27)
  expect(readChanges).not.toHaveBeenCalled()
  expect(scan.mock.calls.filter(([name]) => String(name).endsWith('.jsonl'))).toHaveLength(0)
  expect((await app.inject(snapshot)).json().data.changes[0].newContent).toBe('好')
})

it('discards a speculative read when a new stream takes ownership before the response', async () => {
  const latest = await appendCompletedTurn()
  retainStream(latest).end()
  const read = rootRunStore.listForDisplay.bind(rootRunStore)
  vi.spyOn(rootRunStore, 'listForDisplay').mockImplementationOnce(async (...args) => {
    retainStream({ ...latest, status: 'running' })
    return read(...args)
  })
  const response = await app.inject(tail)
  expect(response.statusCode).toBe(409)
  expect(response.body).not.toContain(latest.assistantMessageId)
})

it('rechecks the live owner if a new stream appears during a page read', async () => {
  const latest = await appendCompletedTurn()
  retainStream(latest).end()
  const read = rootRunStore.listForDisplay.bind(rootRunStore)
  vi.spyOn(rootRunStore, 'listForDisplay').mockImplementationOnce(async (...args) => {
    retainStream({ ...latest, status: 'running' })
    return read(...args)
  })
  const result = (await app.inject(snapshot + optIn)).json().data
  expect(result.source).toBe('live')
  expect(result.run.status).toBe('running')
  expect(result.displayHistory).toBeUndefined()
  expect(result.changes[0].newContent).toBe(toolText)
})
