import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as database from '../../../../storage/sqlite/db.js'
import { LocalSqliteProcessClient } from '../../../../storage/sqlite/local-process-client.js'
import { up as createTodoTables } from '../../../../storage/sqlite/migrations/006_add_todos_cron.js'
import { createConversationHistory } from '../../../../storage/conversation/factory.js'
import { rootRunStore } from '../../../../storage/root-runs/index.js'
import { ChangeStore } from '../../../../storage/changes/index.js'
import { conversationRoutes } from '../conversation.js'
import { chatRoutes } from '../chat.js'
import { changeRoutes } from '../changes.js'

vi.hoisted(() => { process.env.ENCRYPTION_KEY = 'c3'.repeat(32) })
const ctx = { tenantId: 'display-tenant', sessionId: 'display-session' }
const toolText = '大工具输出'.repeat(16000), answer = '完整回答'.repeat(1500)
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
  const run = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  for (let i = 0; i < 11; i++) {
    const turn = { conversationId: i === 10 ? run.turnId : `turn-${i}` }
    await history.append({ ...turn, id: `user-${i}`, role: 'user', content: `Question ${i}` }, ctx)
    await history.append({ ...turn, id: `tool-${i}`, role: 'tool', toolCallId: `call-${i}`, toolName: 'read_file',
      content: i === 0 || i === 10 ? toolText : 'short', modelInputContent: 'private-provider-input' }, ctx)
    await history.append({ ...turn, id: `answer-${i}`, role: 'assistant', content: i === 10 ? answer : 'ok' }, ctx)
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

it('combines one grouped page, reuses content, pages older tool bodies and preserves legacy responses', async () => {
  const response = await app.inject(snapshot + optIn)
  const lite = response.json().data
  expect(lite.displayHistory.loadedTurnIds).toHaveLength(10)
  expect(lite.displayHistory.grouping).toBe('root')
  expect(lite.displayHistory.messages.at(-1)).toMatchObject({ content: '', historyContentRef: 'answer-10' })
  expect(lite.history.at(-1).content).toBe(answer)
  expect(lite.changes[0]).toMatchObject({ id: changeId, oldContent: null, newContent: null, deferredContent: true })
  for (const messages of [lite.history, lite.displayHistory.messages]) {
    expect(messages.at(-2)).toMatchObject({ content: '', deferredBody: { sessionId: ctx.sessionId, messageId: 'tool-10', bytes: Buffer.byteLength(toolText) } })
    expect(messages.at(-5).content).toBe('short')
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
  expect(response.body).not.toContain('private-provider-input')
  const before = legacy.rawPayload.length + fullPage.rawPayload.length, after = response.rawPayload.length
  console.info('Initial display payload bytes', { before, after })
  expect(after).toBeLessThan(before / 4)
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
  expect((await app.inject(body.replace('tool-0', 'user-0'))).statusCode).toBe(404)
  expect((await app.inject('/conversation/message-body?messageId=tool-0')).statusCode).toBe(400)
  expect((await app.inject(`/changes/${changeId}`)).statusCode).toBe(400)
})

it('does not change running snapshots or display pages even when opted in', async () => {
  await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  const running = (await app.inject(snapshot + optIn)).json().data
  expect(running).not.toHaveProperty('displayHistory')
  expect(running.history.at(-2).content).toBe(toolText)
  expect(running.changes[0].newContent).toBe(toolText)
  expect((await app.inject(display + optIn)).json().data.messages.at(-2).content).toBe(toolText)
})
