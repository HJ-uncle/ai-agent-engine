import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as database from '../../../../storage/sqlite/db.js'
import { LocalSqliteProcessClient } from '../../../../storage/sqlite/local-process-client.js'
import { up as createBaseTables } from '../../../../storage/sqlite/migrations/001_initial.js'
import { up as addMessageId } from '../../../../storage/sqlite/migrations/002_add_message_id.js'
import { up as addTokenUsage } from '../../../../storage/sqlite/migrations/005_add_token_usage.js'
import { up as createTodoTables } from '../../../../storage/sqlite/migrations/006_add_todos_cron.js'
import { up as addSessions } from '../../../../storage/sqlite/migrations/009_add_sessions.js'
import { up as addModelId } from '../../../../storage/sqlite/migrations/012_add_message_model_id.js'
import { up as addMetadata } from '../../../../storage/sqlite/migrations/015_add_metadata.js'
import { up as createUsageArchive } from '../../../../storage/sqlite/migrations/025_conversation_usage_archive.js'
import { createConversationHistory } from '../../../../storage/conversation/factory.js'
import { rootRunStore } from '../../../../storage/root-runs/index.js'
import { ChangeStore } from '../../../../storage/changes/index.js'
import { conversationRoutes } from '../conversation.js'
import { chatRoutes } from '../chat.js'
import { changeRoutes } from '../changes.js'

vi.hoisted(() => { process.env.ENCRYPTION_KEY = 'c4'.repeat(32) })

const ctx = { tenantId: 'sqlite-display-tenant', sessionId: 'sqlite-display-session' }
const toolText = 'SQLite 大工具输出\n'.repeat(18_000)
const reasoningText = 'SQLite reasoning 过程\n'.repeat(1_500)
let fixture: string, db: LocalSqliteProcessClient, app: FastifyInstance

beforeEach(async () => {
  fs.mkdirSync('.e2e-tmp', { recursive: true })
  fixture = fs.mkdtempSync(path.resolve('.e2e-tmp/sqlite-initial-display-'))
  const file = path.join(fixture, 'agent.db')
  vi.stubEnv('DATA_DIR', file)
  vi.stubEnv('HISTORY_BACKEND', 'sqlite')
  vi.stubEnv('WORKSPACE_ROOT', path.join(fixture, 'workspaces'))
  db = new LocalSqliteProcessClient({ url: `file:${file}` })
  vi.spyOn(database, 'getDb').mockReturnValue(db)
  await createBaseTables(db)
  await addMessageId(db)
  await addTokenUsage(db)
  await addSessions(db)
  await addModelId(db)
  await addMetadata(db)
  await db.execute('ALTER TABLE conversations ADD COLUMN reasoning_content TEXT')
  await createUsageArchive(db)
  await createTodoTables(db)

  const history = createConversationHistory()
  const oldRun = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  await rootRunStore.update(ctx.tenantId, oldRun.runId, { status: 'succeeded' })
  const run = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture-model', [], {})
  for (let i = 0; i < 3; i++) {
    const turn = { conversationId: i === 0 ? oldRun.turnId : i === 2 ? run.turnId : `sqlite-turn-${i}` }
    await history.append({ ...turn, id: `sqlite-user-${i}`, role: 'user', content: `SQLite question ${i}` }, ctx)
    await history.append({ ...turn, id: `sqlite-tool-${i}`, role: 'tool', toolCallId: `sqlite-call-${i}`, toolName: 'read_file',
      content: i === 2 ? toolText : 'short' }, ctx)
    await history.append({ ...turn, id: `sqlite-answer-${i}`, role: 'assistant', content: i === 2 ? 'SQLite answer' : 'ok',
      ...(i === 2 ? { reasoningContent: reasoningText } : {}) }, ctx)
  }
  await rootRunStore.update(ctx.tenantId, run.runId, { status: 'succeeded' })
  await new ChangeStore().record(ctx.tenantId, { sessionId: ctx.sessionId, path: path.join(fixture, 'doc.txt'), kind: 'write', oldContent: 'before', newContent: 'after' })

  app = Fastify({ ajv: { customOptions: { allowUnionTypes: true } } })
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async request => {
    Object.assign(request, { authContext: { tenantId: request.headers['x-tenant'] ?? ctx.tenantId } })
  })
  await app.register(conversationRoutes)
  await app.register(chatRoutes)
  await app.register(changeRoutes)
  await app.ready()
})

afterEach(async () => {
  await app?.close()
  db?.close()
  if (db) await db.whenClosed()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (fixture && path.dirname(fixture) === path.resolve('.e2e-tmp') && path.basename(fixture).startsWith('sqlite-initial-display-'))
    fs.rmSync(fixture, { recursive: true, force: true })
})

it('keeps SQLite initial display small while preserving deferred bodies and full recovery', async () => {
  const initial = (await app.inject(`/chat/snapshot?sessionId=${ctx.sessionId}&initialDisplay=1`)).json().data
  expect(initial.displayHistory.backend).toBe('sqlite')
  expect(initial.displayHistory.loadedTurnIds).toHaveLength(3)
  expect(initial.displayHistory.rootRuns).toHaveLength(2)
  expect(initial.executionRecovery).toMatchObject({ schemaVersion: 1 })
  expect(initial.executionRecovery.runs).toHaveLength(2)
  expect(initial.history.at(-2)).toMatchObject({
    content: '',
    deferredBody: { sessionId: ctx.sessionId, messageId: 'sqlite-tool-2', bytes: Buffer.byteLength(toolText) },
  })
  expect(initial.history.at(-1).content).toBe('SQLite answer')
  expect(initial.history.at(-1).reasoningContent).toBeUndefined()
  expect(initial.history.at(-1).deferredReasoning).toEqual({
    sessionId: ctx.sessionId,
    messageId: 'sqlite-answer-2',
    bytes: Buffer.byteLength(reasoningText),
  })

  const displayLite = (await app.inject(`/conversation/display?sessionId=${ctx.sessionId}&limit=3&initialDisplay=1&groupRootFollowups=true&groupSteers=true`)).json().data
  expect(displayLite.messages.find((row: { id: string }) => row.id === 'sqlite-answer-2')).toMatchObject({
    content: 'SQLite answer',
    deferredReasoning: { sessionId: ctx.sessionId, messageId: 'sqlite-answer-2', bytes: Buffer.byteLength(reasoningText) },
  })
  expect(displayLite.messages.find((row: { id: string }) => row.id === 'sqlite-answer-2').reasoningContent).toBeUndefined()

  const displayFull = (await app.inject(`/conversation/display?sessionId=${ctx.sessionId}&limit=3&groupRootFollowups=true&groupSteers=true`)).json().data
  expect(displayFull.messages.find((row: { id: string }) => row.id === 'sqlite-answer-2').reasoningContent).toBe(reasoningText)

  const body = (await app.inject(`/conversation/message-body?sessionId=${ctx.sessionId}&messageId=sqlite-tool-2`)).json().data
  expect(body.content).toBe(toolText)

  const full = (await app.inject(`/chat/snapshot?sessionId=${ctx.sessionId}`)).json().data
  expect(full.history).toHaveLength(9)
  expect(full.history.find((row: { id: string }) => row.id === 'sqlite-tool-2').content).toBe(toolText)
  expect(full.history.find((row: { id: string }) => row.id === 'sqlite-answer-2').reasoningContent).toBe(reasoningText)
  expect(full.displayHistory).toBeUndefined()
})

