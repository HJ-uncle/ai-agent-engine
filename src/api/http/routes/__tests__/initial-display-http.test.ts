import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as database from '../../../../storage/sqlite/db.js'
import { LocalSqliteProcessClient } from '../../../../storage/sqlite/local-process-client.js'
import { up as createTodoTables } from '../../../../storage/sqlite/migrations/006_add_todos_cron.js'
import { createConversationHistory } from '../../../../storage/conversation/factory.js'
import { rootRunStore, type RootRun } from '../../../../storage/root-runs/index.js'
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
  fs.mkdirSync('.e2e-tmp', { recursive: true })
  fixture = fs.mkdtempSync(path.resolve('.e2e-tmp/initial-display-'))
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
  await app?.close()
  db?.close()
  if (db) await db.whenClosed()
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  if (fixture && path.dirname(fixture) === path.resolve('.e2e-tmp') && path.basename(fixture).startsWith('initial-display-'))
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
  const running = (await app.inject(snapshot + optIn)).json().data
  expect(running).not.toHaveProperty('displayHistory')
  expect(running.history.at(-2).content).toBe(toolText)
  expect(running.changes[0].newContent).toBe(toolText)
  expect((await app.inject(display + optIn)).json().data.messages.at(-2).content).toBe(toolText)
})
