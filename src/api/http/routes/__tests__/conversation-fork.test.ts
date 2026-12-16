import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalSqliteProcessClient } from '../../../../storage/sqlite/local-process-client.js'
import * as database from '../../../../storage/sqlite/db.js'
import { rootRunStore } from '../../../../storage/root-runs/index.js'
import { createConversationHistory } from '../../../../storage/conversation/factory.js'
import { conversationRoutes } from '../conversation.js'
import type { Message } from '../../../../core/agent-context/types.js'
import { SessionStore } from '../../../../storage/session/index.js'
import { forkLineageStore } from '../../../../storage/session/fork-lineage.js'
import { ensureSessionToolkitsSchema, getSessionToolkits, persistSessionToolkits } from '../../../../storage/session/toolkits.js'
import { clearSecurityMode, getExplicitSecurityMode, setSecurityMode } from '../../../../security/policy-engine.js'
import { finalResults } from '../../../../storage/results/index.js'
import { sessionMediaAssets } from '../../../../storage/media-assets/index.js'
import { WorkspaceManager, workspaceManager } from '../../../../workspace/index.js'
import type { FinalResult } from '../../../../core/final-result.js'

const mocks = vi.hoisted(() => ({
  abort: vi.fn(),
  stop: vi.fn(),
  cancelChildren: vi.fn(),
  listChildren: vi.fn(),
  listChildSessions: vi.fn(),
  deleteChildren: vi.fn(),
  deleteAllChildren: vi.fn(),
}))

vi.mock('../chat.js', () => ({ abortActiveChat: mocks.abort, stopOwnedSession: mocks.stop }))
vi.mock('../subagent.js', () => ({ subagentRoutes: async () => {} }))
vi.mock('../../../../core/subagent/runner.js', () => ({
  getSubagentRunner: () => ({ cancelRunsForParent: mocks.cancelChildren }),
}))
vi.mock('../../../../core/subagent/store.js', () => ({
  getSubagentStore: () => ({
    listRunsForParent: mocks.listChildren,
    listChildSessionIds: mocks.listChildSessions,
    deleteRuns: mocks.deleteChildren,
    deleteRunsForParent: mocks.deleteAllChildren,
  }),
}))
vi.mock('../../../../core/subagent/projection.js', () => ({ projectPendingSubagents: async () => {} }))

const tenantId = 'fork-tenant'

async function ensureConversationsTable(db: LocalSqliteProcessClient) {
  await db.execute(`CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    conversation_id TEXT,
    message_id TEXT,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    reasoning_content TEXT,
    tool_call_id TEXT,
    tool_call_name TEXT,
    tool_name TEXT,
    tool_args TEXT,
    tokens INTEGER DEFAULT 0,
    token_usage TEXT,
    model_id TEXT,
    metadata TEXT,
    created_at INTEGER DEFAULT (unixepoch())
  )`)
}

describe.each(['jsonl', 'sqlite'] as const)('POST /conversation/fork (%s backend)', backend => {
  let fixture: string
  let db: LocalSqliteProcessClient
  let app: FastifyInstance
  let history: ReturnType<typeof createConversationHistory>
  let sourceSessionId: string
  const boundSessions: string[] = []

  beforeEach(async () => {
    sourceSessionId = `source-${randomUUID()}`
    fs.mkdirSync('.e2e-tmp', { recursive: true })
    fixture = fs.mkdtempSync(path.resolve(`.e2e-tmp/conversation-fork-${backend}-`))
    vi.stubEnv('DATA_DIR', path.join(fixture, 'agent.db'))
    vi.stubEnv('WORKSPACE_ROOT', path.join(fixture, 'workspaces'))
    vi.stubEnv('AETHER_DESKTOP_OWNED', '1')
    vi.stubEnv('AUTH_ENABLED', 'false')
    vi.stubEnv('HISTORY_BACKEND', backend)
    // Keep session scratch (and therefore attachment copies) inside this fixture so every case is isolated and cleaned up.
    const isolatedScratch = new WorkspaceManager(path.join(fixture, 'scratch-workspaces'))
    vi.spyOn(workspaceManager, 'getScratchDirectory').mockImplementation(context => isolatedScratch.getScratchDirectory(context))
    db = new LocalSqliteProcessClient({ url: `file:${path.join(fixture, 'agent.db').replace(/\\/g, '/')}` })
    vi.spyOn(database, 'getDb').mockImplementation(() => db)
    await ensureConversationsTable(db)
    for (const mock of Object.values(mocks)) mock.mockReset()
    mocks.listChildren.mockResolvedValue([])
    mocks.listChildSessions.mockResolvedValue([])
    mocks.deleteChildren.mockResolvedValue(undefined)
    mocks.deleteAllChildren.mockResolvedValue(undefined)
    mocks.cancelChildren.mockResolvedValue(undefined)
    history = createConversationHistory()
    app = Fastify()
    app.decorateRequest('authContext', null)
    app.addHook('onRequest', async request => {
      Object.assign(request, { authContext: { tenantId } })
    })
    await app.register(conversationRoutes)
    boundSessions.length = 0
  })

  afterEach(async () => {
    for (const sessionId of boundSessions) {
      clearSecurityMode(tenantId, sessionId)
      try { workspaceManager.clearBinding({ tenantId, sessionId }) } catch { /* ignore */ }
    }
    clearSecurityMode(tenantId, sourceSessionId)
    try { workspaceManager.clearBinding({ tenantId, sessionId: sourceSessionId }) } catch { /* ignore */ }
    await app?.close()
    if (db) expect((await db.closeWithReceipt()).healthy).toBe(true)
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    fs.rmSync(fixture, { recursive: true, force: true })
  })

  async function appendMsg(msg: Message & { conversationId?: string }, sid = sourceSessionId) {
    await history.append(msg, { tenantId, sessionId: sid })
  }

  function scratchFile(sessionId: string, relativePath: string) {
    return path.join(workspaceManager.getScratchDirectory({ tenantId, sessionId }), relativePath)
  }

  function writeScratchFile(sessionId: string, relativePath: string, bytes: Buffer | string) {
    const file = scratchFile(sessionId, relativePath)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, bytes)
    return file
  }

  function downloadLink(sessionId: string, relativePath: string) {
    const query = new URLSearchParams({ sessionId, path: relativePath }).toString()
    return `/api/v1/workspace/file/download?${query}`
  }

  function markdownLinks(content: string) {
    return new Map([...content.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g)].map(match => [match[1], match[2]]))
  }

  function expectDownloadLink(href: string | undefined, expectedSessionId: string, expectedPath: string) {
    expect(href).toBeDefined()
    const url = new URL(href!, 'http://fixture.invalid')
    expect(url.pathname).toBe('/api/v1/workspace/file/download')
    expect(url.searchParams.get('sessionId')).toBe(expectedSessionId)
    expect(url.searchParams.get('path')).toBe(expectedPath)
  }

  async function seedCompletedTurn(opts: {
    sessionId?: string
    userText: string
    assistantText: string
    withTool?: boolean
    modelId?: string
    createdAt?: number
    userAttachments?: Array<{ name: string; type?: string }>
    beforeAnswer?: (run: { runId: string; turnId: string }) => Promise<void>
  }) {
    const sid = opts.sessionId ?? sourceSessionId
    const baseTime = opts.createdAt ?? Date.now()
    const run = await rootRunStore.create(tenantId, sid, opts.modelId ?? 'gpt-4.1', [], {
      model: opts.modelId ?? 'gpt-4.1',
      thinkingMode: 'medium',
      toolkits: ['agent-management'],
    })
    await appendMsg({
      id: run.userMessageId,
      role: 'user',
      content: opts.userText,
      modelInputContent: `provider:${opts.userText}`,
      tokens: 10,
      createdAt: baseTime,
      conversationId: run.turnId,
      metadata: {
        rootRunId: run.runId,
        turnId: run.turnId,
        ...(opts.userAttachments ? { attachments: opts.userAttachments } : {}),
      },
    }, sid)

    let toolCallId: string | undefined
    if (opts.withTool) {
      toolCallId = `call_${randomUUID().slice(0, 8)}`
      await appendMsg({
        id: randomUUID(),
        role: 'assistant',
        content: '',
        reasoningContent: 'thinking before tool',
        toolCall: { id: toolCallId, name: 'read_file', args: { path: 'README.md' }, thoughtSignature: 'sig-xyz' },
        tokens: 12,
        createdAt: baseTime + 10,
        conversationId: run.turnId,
        modelId: opts.modelId ?? 'gpt-4.1',
        metadata: { rootRunId: run.runId, turnId: run.turnId, attemptId: run.attemptId, assistantSegmentId: run.assistantMessageId },
      }, sid)
      await appendMsg({
        id: `tool-result:${run.runId}:${toolCallId}`,
        role: 'tool',
        toolCallId,
        toolName: 'read_file',
        content: 'README contents',
        tokens: 15,
        createdAt: baseTime + 20,
        conversationId: run.turnId,
        metadata: { rootRunId: run.runId, turnId: run.turnId, success: true },
      }, sid)
    }

    await opts.beforeAnswer?.(run)
    await appendMsg({
      id: run.assistantMessageId,
      role: 'assistant',
      content: opts.assistantText,
      reasoningContent: 'final thought',
      tokens: 20,
      usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
      createdAt: baseTime + 30,
      conversationId: run.turnId,
      modelId: opts.modelId ?? 'gpt-4.1',
      metadata: { rootRunId: run.runId, turnId: run.turnId, attemptId: run.attemptId, assistantSegmentId: run.assistantMessageId },
    }, sid)

    const finished = await rootRunStore.update(tenantId, run.runId, {
      status: 'succeeded',
      actualModelId: opts.modelId ?? 'gpt-4.1',
      finishedAt: baseTime + 35,
    })
    return { run: finished!, toolCallId }
  }

  it('forks a mid-conversation turn with tool calls, preserves provider fields, remaps all IDs, and leaves source untouched', async () => {
    const t1 = await seedCompletedTurn({ userText: 'turn 1 question', assistantText: 'turn 1 answer', withTool: true, createdAt: 1_700_000_000_000 })
    const t2 = await seedCompletedTurn({ userText: 'turn 2 question', assistantText: 'turn 2 answer', createdAt: 1_700_000_001_000 })
    const t3 = await seedCompletedTurn({ userText: 'turn 3 question', assistantText: 'turn 3 answer', createdAt: 1_700_000_002_000 })
    // Bind source metadata: agent binding, toolkits, security mode, workspace
    const sessionStore = new SessionStore()
    await sessionStore.bindAgent(sourceSessionId, tenantId, 'agent-alpha', { customTag: 'v1' })
    await ensureSessionToolkitsSchema(db)
    await persistSessionToolkits(db, tenantId, sourceSessionId, { toolkits: ['agent-management', 'automation'] })
    setSecurityMode(tenantId, sourceSessionId, 'full-access')
    const projectDir = path.join(fixture, 'project-a')
    fs.mkdirSync(projectDir, { recursive: true })
    workspaceManager.bind({ tenantId, sessionId: sourceSessionId }, projectDir)

    const targetSessionId = `work-${randomUUID()}`
    boundSessions.push(targetSessionId)

    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId,
        targetSessionId,
        anchorMessageId: t2.run.assistantMessageId,
        anchorTurnId: t2.run.turnId,
        anchorRunId: t2.run.runId,
      },
    })
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.code).toBe(200)
    expect(body.data.sessionId).toBe(targetSessionId)
    expect(body.data.sourceSessionId).toBe(sourceSessionId)
    expect(body.data.copiedMessages).toBe(6) // turn1: user + toolCall + tool + assistant (4) + turn2: user + assistant (2)
    expect(body.data.copiedRuns).toBe(2)
    expect(body.data.compacted).toBe(false)
    expect(body.data.anchor.assistantMessageId).toBe(t2.run.assistantMessageId)
    expect(body.data.anchor.mappedAssistantMessageId).not.toBe(t2.run.assistantMessageId)
    expect(body.data.anchor.mappedTurnId).not.toBe(t2.run.turnId)
    expect(body.data.anchor.mappedRunId).not.toBe(t2.run.runId)
    expect(body.data.workspaceRoot).toBeTruthy()
    expect(body.data.modelId).toBe('gpt-4.1')

    // Verify forked history contents & ID isolation
    const sourceHistory = await history.getFullHistory({ tenantId, sessionId: sourceSessionId })
    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    expect(sourceHistory).toHaveLength(8) // t1(4) + t2(2) + t3(2) untouched
    expect(forkedHistory).toHaveLength(6)
    expect(forkedHistory.some(m => typeof m.content === 'string' && m.content.includes('turn 3'))).toBe(false)

    // Verify provider-specific fields preserved
    expect(forkedHistory[0].modelInputContent).toBe('provider:turn 1 question')
    expect(forkedHistory[1].toolCall?.thoughtSignature).toBe('sig-xyz')
    expect(forkedHistory[1].reasoningContent).toBe('thinking before tool')
    // Paired toolCall.id and toolCallId remapped identically and distinct from source
    expect(forkedHistory[1].toolCall?.id).toBeTruthy()
    expect(forkedHistory[1].toolCall?.id).not.toBe(t1.toolCallId)
    expect(forkedHistory[2].toolCallId).toBe(forkedHistory[1].toolCall?.id)

    // Every message ID and conversationId is disjoint from source
    const sourceMsgIds = new Set(sourceHistory.map(m => m.id))
    for (const msg of forkedHistory) {
      expect(sourceMsgIds.has(msg.id)).toBe(false)
    }

    // Verify root runs cloned and isolated
    const forkedRuns = await rootRunStore.list(tenantId, targetSessionId)
    expect(forkedRuns).toHaveLength(2)
    expect(forkedRuns[0].runId).not.toBe(t1.run.runId)
    expect(forkedRuns[1].runId).toBe(body.data.anchor.mappedRunId)
    expect(forkedRuns[1].assistantMessageId).toBe(body.data.anchor.mappedAssistantMessageId)
    expect(forkedRuns[1].turnId).toBe(body.data.anchor.mappedTurnId)

    // Verify copied metadata
    const targetBinding = await sessionStore.getBinding(targetSessionId, tenantId)
    expect(targetBinding).toEqual({ agentId: 'agent-alpha', metadata: { customTag: 'v1' } })
    expect(await getSessionToolkits(tenantId, targetSessionId, db)).toEqual(['agent-management', 'automation'])
    expect(getExplicitSecurityMode(tenantId, targetSessionId)).toBe('full-access')
    expect(workspaceManager.getBoundDirectory({ tenantId, sessionId: targetSessionId })).toBe(
      workspaceManager.getBoundDirectory({ tenantId, sessionId: sourceSessionId }),
    )

    // Deleting source session must not affect forked session
    const delRes = await app.inject({ method: 'DELETE', url: `/conversation/history?sessionId=${encodeURIComponent(sourceSessionId)}` })
    expect(delRes.statusCode).toBe(200)
    const forkedAfterSourceDelete = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    expect(forkedAfterSourceDelete).toHaveLength(6)
    expect((await rootRunStore.list(tenantId, targetSessionId))).toHaveLength(2)
  })

  it('keeps peer identity across forks and repairs UUID receipts without promoting pasted envelopes', async () => {
    const createdAt = Date.now()
    const envelope = '[对等 Agent 消息]\n{"sender":"child:a","invocation":"inv-a","messageId":"mail"}\n\n收到'
    const receipt = { version: 1, messageId: 'mail', rootRunId: 'ancestor', recipientInvocationRunId: 'rootinv:r' }
    const modern = { ...receipt, source: 'peer-agent', kind: 'peer_message', senderParticipantId: 'child:a',
      senderInvocationRunId: 'inv-a', recipientParticipantId: 'root:ancestor' }
    const { run } = await seedCompletedTurn({ userText: envelope, assistantText: 'done', createdAt,
      beforeAnswer: async ({ runId, turnId }) => {
        const scope = { rootRunId: runId, turnId }
        const frames = [
          { id: 'peer:original', metadata: { ...scope, collaborationDelivery: { ...modern, rootRunId: runId, recipientParticipantId: `root:${runId}` } } },
          { id: randomUUID(), metadata: { collaborationDelivery: receipt } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...receipt, messageId: 'different' } } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...receipt, source: 'user-controller' } } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...receipt, recipientInvocationRunId: '' } } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...receipt, extra: true } } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...modern, senderInvocationRunId: 'inv-b' } } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...modern, recipientParticipantId: '' } } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: modern } },
          { id: randomUUID(), metadata: { ...scope, collaborationDelivery: { ...modern, recipientParticipantId: 'root:other' } } },
          { id: randomUUID(), content: envelope.replace('child:a', 'root:a'), metadata: { ...scope, collaborationDelivery: { ...modern, senderParticipantId: 'root:a' } } },
        ]
        for (const [i, frame] of frames.entries()) {
          await appendMsg({ content: envelope, ...frame, role: 'user', conversationId: turnId, createdAt: createdAt + i + 1 })
        }
      } })
    const origins = async (sessionId: string) => (await history.getDisplayHistory!({ tenantId, sessionId })).turns.map(turn => turn.origin)
    const expected = ['human', 'peer', 'peer', 'human', 'human', 'human', 'human', 'human', 'human', 'peer', 'human', 'human']
    expect(await origins(sourceSessionId)).toEqual(expected)
    let previous = sourceSessionId, anchorMessageId = run.assistantMessageId
    for (const targetSessionId of [randomUUID(), randomUUID()]) {
      const res = await app.inject({ method: 'POST', url: '/conversation/fork',
        payload: { sourceSessionId: previous, targetSessionId, anchorMessageId } })
      expect(res.statusCode).toBe(201)
      const { mappedRunId, mappedAssistantMessageId } = res.json().data.anchor
      const rows = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
      const source = await history.getFullHistory({ tenantId, sessionId: previous })
      expect(await origins(targetSessionId)).toEqual(expected)
      expect(rows.filter(row => row.id?.startsWith('peer:'))).toEqual([rows[1], rows[2], rows[9]])
      for (const i of [1, 2, 9]) {
        expect(rows[i].id).not.toBe(source[i].id)
        expect(rows[i].content).toBe(envelope)
        expect(rows[i].metadata.rootRunId).toBe(mappedRunId)
        expect(rows[i].metadata.collaborationDelivery).toEqual(i === 2
          ? { ...receipt, rootRunId: mappedRunId }
          : { ...modern, rootRunId: mappedRunId, recipientParticipantId: `root:${mappedRunId}` })
      }
      expect(rows[4].metadata.collaborationDelivery).toEqual({ ...receipt, source: 'user-controller' })
      expect(rows[10].metadata.collaborationDelivery).toEqual({ ...modern, recipientParticipantId: 'root:other' })
      previous = targetSessionId
      anchorMessageId = mappedAssistantMessageId
    }
    expect((await history.getFullHistory({ tenantId, sessionId: sourceSessionId }))[2].metadata.collaborationDelivery).toEqual(receipt)
  })

  it('allows forking an earlier completed turn while a later turn in source is still running', async () => {
    const t1 = await seedCompletedTurn({ userText: 'first', assistantText: 'first done', createdAt: 1_700_000_000_000 })
    // Create an active running turn in source
    const activeRun = await rootRunStore.create(tenantId, sourceSessionId, 'gpt-4.1', [], { model: 'gpt-4.1' })
    await appendMsg({
      id: activeRun.userMessageId,
      role: 'user',
      content: 'in progress prompt',
      createdAt: 1_700_000_005_000,
      conversationId: activeRun.turnId,
    })

    const targetSessionId = `work-${randomUUID()}`
    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId,
        targetSessionId,
        anchorMessageId: t1.run.assistantMessageId,
      },
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().data.copiedMessages).toBe(2)
    expect(res.json().data.copiedRuns).toBe(1)

    // Source active run remains running and untouched
    const sourceRuns = await rootRunStore.list(tenantId, sourceSessionId)
    expect(sourceRuns.find(r => r.runId === activeRun.runId)?.status).toBe('running')
    expect(mocks.stop).not.toHaveBeenCalled()
  })

  it('rejects unfinished, failed, non-assistant, conflicting, missing, and duplicate target requests', async () => {
    const t1 = await seedCompletedTurn({ userText: 'ok', assistantText: 'done', createdAt: 1_700_000_000_000 })
    const failedRun = await rootRunStore.create(tenantId, sourceSessionId, 'gpt-4.1', [], { model: 'gpt-4.1' })
    await appendMsg({ id: failedRun.userMessageId, role: 'user', content: 'fail me', createdAt: 1_700_000_001_000, conversationId: failedRun.turnId })
    await appendMsg({ id: failedRun.assistantMessageId, role: 'assistant', content: 'partial', createdAt: 1_700_000_001_010, conversationId: failedRun.turnId })
    await rootRunStore.update(tenantId, failedRun.runId, { status: 'failed' })

    // Missing anchor fields -> 400
    expect((await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId } })).statusCode).toBe(400)
    // User message anchor -> 400
    expect((await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId, anchorMessageId: t1.run.userMessageId } })).statusCode).toBe(400)
    // Conflicting anchorMessageId & anchorRunId -> 400
    expect((await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId, anchorMessageId: t1.run.assistantMessageId, anchorRunId: failedRun.runId } })).statusCode).toBe(400)
    // Failed anchor -> 409
    expect((await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId, anchorMessageId: failedRun.assistantMessageId } })).statusCode).toBe(409)
    // Unknown source -> 404
    expect((await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId: 'nope', anchorMessageId: 'x' } })).statusCode).toBe(404)
    // Existing target -> 409
    const existingTarget = `work-${randomUUID()}`
    await seedCompletedTurn({ sessionId: existingTarget, userText: 'occupied', assistantText: 'occupied', createdAt: 1_700_000_002_000 })
    expect((await app.inject({ method: 'POST', url: '/conversation/fork', payload: { sourceSessionId, targetSessionId: existingTarget, anchorMessageId: t1.run.assistantMessageId } })).statusCode).toBe(409)
  })

  it('handles compaction boundaries: allows both pre-compaction (from archive) and post-compaction (with summary) anchors', async () => {
    const t1 = await seedCompletedTurn({ userText: 'old turn 1', assistantText: 'old reply 1', createdAt: 1_700_000_000_000 })
    const t2 = await seedCompletedTurn({ userText: 'old turn 2', assistantText: 'old reply 2', createdAt: 1_700_000_001_000 })
    const t3 = await seedCompletedTurn({ userText: 'recent turn 3', assistantText: 'recent reply 3', createdAt: 1_700_000_002_000 })
    await seedCompletedTurn({ userText: 'recent turn 4', assistantText: 'recent reply 4', createdAt: 1_700_000_003_000 })

    await history.compress(
      { tenantId, sessionId: sourceSessionId },
      async () => 'Compacted earlier turns summary',
      4, // keep last 4 messages (t3 + t4), summarize t1 + t2
    )

    // Pre-compaction anchor: JSONL retains full append-only archive so it forks cleanly;
    // SQLite physically purges summarized rows during compress() so it still rejects with 409.
    const preTargetSessionId = `work-${randomUUID()}`
    const preRes = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId,
        targetSessionId: preTargetSessionId,
        anchorMessageId: t1.run.assistantMessageId,
      },
    })
    if (backend === 'jsonl') {
      expect(preRes.statusCode).toBe(201)
      expect(preRes.json().data.compacted).toBe(false)
      const preHistory = await history.getFullHistory({ tenantId, sessionId: preTargetSessionId })
      expect(preHistory.map(m => ({ role: m.role, content: m.content }))).toEqual([
        { role: 'user', content: 'old turn 1' },
        { role: 'assistant', content: 'old reply 1' },
      ])

      // Pre-compaction anchor by anchorRunId only also succeeds from archive up to t2
      const preRunTargetSessionId = `work-${randomUUID()}`
      const preRunRes = await app.inject({
        method: 'POST',
        url: '/conversation/fork',
        payload: {
          sourceSessionId,
          targetSessionId: preRunTargetSessionId,
          anchorRunId: t2.run.runId,
        },
      })
      expect(preRunRes.statusCode).toBe(201)
      expect(preRunRes.json().data.compacted).toBe(false)
      const preRunHistory = await history.getFullHistory({ tenantId, sessionId: preRunTargetSessionId })
      expect(preRunHistory.map(m => ({ role: m.role, content: m.content }))).toEqual([
        { role: 'user', content: 'old turn 1' },
        { role: 'assistant', content: 'old reply 1' },
        { role: 'user', content: 'old turn 2' },
        { role: 'assistant', content: 'old reply 2' },
      ])
    } else {
      expect(preRes.statusCode).toBe(409)
      expect(preRes.json().data?.code).toBe('ANCHOR_BEFORE_COMPACTION')
    }

    // Post-compaction anchor succeeds and preserves the summary system message
    const targetSessionId = `work-${randomUUID()}`
    const postRes = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId,
        targetSessionId,
        anchorMessageId: t3.run.assistantMessageId,
      },
    })
    expect(postRes.statusCode).toBe(201)
    expect(postRes.json().data.compacted).toBe(true)
    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    expect(forkedHistory[0].role).toBe('system')
    expect(forkedHistory[0].metadata?.isCompactSummary).toBe(true)
    expect(String(forkedHistory[0].content)).toContain('Compacted earlier turns summary')
    expect(forkedHistory.some(m => m.content === 'recent reply 3')).toBe(true)
    expect(forkedHistory.some(m => m.content === 'recent reply 4')).toBe(false)
  })

  it('clones final results and session media assets so forked session can authorize and read deliverables', async () => {
    const pngBytes = Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      Buffer.from('fake-png-payload-bytes'),
    ])
    const uploaded = await sessionMediaAssets.ingestBuffer(pngBytes, {
      tenantId,
      sessionId: sourceSessionId,
      kind: 'image',
      role: 'generated',
      name: 'diagram.png',
      mimeType: 'image/png',
    })
    const run = await rootRunStore.create(tenantId, sourceSessionId, 'gpt-4.1', [], { model: 'gpt-4.1' })
    const sourceAssetId = randomUUID()
    const finalResult: FinalResult = {
      schemaVersion: 1,
      sessionId: sourceSessionId,
      turnId: run.turnId,
      runId: run.runId,
      assistantMessageId: run.assistantMessageId,
      text: 'Here is the deliverable',
      items: [{
        id: sourceAssetId,
        assetId: sourceAssetId,
        name: 'diagram.png',
        path: 'diagram.png',
        mimeType: 'image/png',
        size: pngBytes.length,
        sha256: createHash('sha256').update(pngBytes).digest('hex'),
        kind: 'image',
        mediaAssetId: uploaded.assetId,
      }],
      publishedAt: Date.now(),
    }
    await appendMsg({ id: run.userMessageId, role: 'user', content: 'make a diagram', createdAt: 1_700_000_000_000, conversationId: run.turnId })
    await appendMsg({
      id: run.assistantMessageId,
      role: 'assistant',
      content: 'Here is the deliverable',
      createdAt: 1_700_000_000_010,
      conversationId: run.turnId,
      metadata: { rootRunId: run.runId, turnId: run.turnId, attemptId: run.attemptId, finalResult },
    })
    const storedRun = await rootRunStore.get(tenantId, run.runId)
    await finalResults.insertClonedManifest(tenantId, sourceSessionId, run.runId, run.turnId, storedRun!.attemptId, finalResult)
    await rootRunStore.update(tenantId, run.runId, { status: 'succeeded' })

    const targetSessionId = `work-${randomUUID()}`
    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: run.assistantMessageId },
    })
    expect(res.statusCode).toBe(201)

    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    const assistant = forkedHistory.find(m => m.role === 'assistant')!
    const clonedFinal = assistant.metadata?.finalResult as FinalResult
    expect(clonedFinal.sessionId).toBe(targetSessionId)
    expect(clonedFinal.runId).toBe(res.json().data.anchor.mappedRunId)
    expect(clonedFinal.items[0].assetId).not.toBe(sourceAssetId)
    expect(clonedFinal.items[0].mediaAssetId).not.toBe(uploaded.assetId)

    const readBack = await finalResults.readAsset(tenantId, targetSessionId, clonedFinal.runId, clonedFinal.items[0].assetId, history)
    expect(Buffer.from(readBack.content, 'base64').equals(pngBytes)).toBe(true)
  })

  it('supports idempotent requestKey replay and rejects mismatched reuse', async () => {
    const t1 = await seedCompletedTurn({ userText: 'hello', assistantText: 'world', createdAt: 1_700_000_000_000 })
    const targetSessionId = `work-${randomUUID()}`
    const requestKey = `fork-key-${randomUUID()}`

    const first = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId, requestKey },
    })
    expect(first.statusCode).toBe(201)

    const second = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId, requestKey },
    })
    expect(second.statusCode).toBe(200)
    expect(second.json().data).toEqual(first.json().data)

    const conflict = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId: `work-${randomUUID()}`, anchorMessageId: t1.run.assistantMessageId, requestKey },
    })
    expect(conflict.statusCode).toBe(409)
  })

  it('rolls back partial writes cleanly if persisting runs fails midway', async () => {
    const t1 = await seedCompletedTurn({ userText: 'hello', assistantText: 'world', createdAt: 1_700_000_000_000 })
    const targetSessionId = `work-${randomUUID()}`
    const spy = vi.spyOn(rootRunStore, 'insertClonedRuns').mockRejectedValueOnce(new Error('simulated run write failure'))

    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(res.statusCode).toBe(500)
    spy.mockRestore()

    expect(await history.getFullHistory({ tenantId, sessionId: targetSessionId })).toHaveLength(0)
    expect(await rootRunStore.list(tenantId, targetSessionId)).toHaveLength(0)
    expect(await forkLineageStore.getOrigin(tenantId, targetSessionId)).toBeNull()
  })

  it('persists fork lineage, enriches GET /conversation/sessions, and preserves grandchild provenance on middle-node deletion', async () => {
    const t1 = await seedCompletedTurn({ userText: 'root prompt', assistantText: 'root answer', createdAt: 1_700_000_000_000 })
    const branchB = `work-branch-b-${randomUUID()}`
    const branchC = `work-branch-c-${randomUUID()}`

    const resB = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId,
        targetSessionId: branchB,
        sourceTitle: '原始根会话',
        anchorMessageId: t1.run.assistantMessageId,
      },
    })
    expect(resB.statusCode).toBe(201)
    const bodyB = resB.json().data
    expect(typeof bodyB.forkedAt).toBe('number')
    expect(bodyB.forkedAt).toBeGreaterThan(0)

    const originB = await forkLineageStore.getOrigin(tenantId, branchB)
    expect(originB).toMatchObject({
      sourceSessionId,
      sourceTitle: '原始根会话',
      sourceTurnId: t1.run.turnId,
      sourceRunId: t1.run.runId,
      sourceAssistantMessageId: t1.run.assistantMessageId,
      mappedTurnId: bodyB.anchor.mappedTurnId,
      mappedRunId: bodyB.anchor.mappedRunId,
      mappedAssistantMessageId: bodyB.anchor.mappedAssistantMessageId,
      forkedAt: bodyB.forkedAt,
    })

    // Fork C from B (multi-level A -> B -> C)
    const resC = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: {
        sourceSessionId: branchB,
        targetSessionId: branchC,
        sourceTitle: '原始根会话 (分支)',
        anchorMessageId: bodyB.anchor.mappedAssistantMessageId,
      },
    })
    expect(resC.statusCode).toBe(201)

    const list1 = await app.inject({ method: 'GET', url: '/conversation/sessions?pageSize=50' })
    expect(list1.statusCode).toBe(200)
    const items1 = list1.json().data as Array<Record<string, unknown>>
    const itemA = items1.find(item => item.sessionId === sourceSessionId)
    const itemB = items1.find(item => item.sessionId === branchB)
    const itemC = items1.find(item => item.sessionId === branchC)
    expect(itemA?.forkCount).toBe(1)
    expect(itemB?.forkCount).toBe(1)
    expect(itemB?.forkOrigin).toMatchObject({ sourceSessionId, sourceTitle: '原始根会话', sourceExists: true })
    expect(itemC?.forkOrigin).toMatchObject({ sourceSessionId: branchB, sourceTitle: '原始根会话 (分支)', sourceExists: true })

    // Delete middle node B: B's inbound edge is removed, A's forkCount drops, but C keeps its provenance with sourceExists=false
    const delB = await app.inject({ method: 'DELETE', url: `/sessions/${encodeURIComponent(branchB)}?keepWorkspace=true` })
    expect(delB.statusCode).toBe(200)
    expect(await forkLineageStore.getOrigin(tenantId, branchB)).toBeNull()
    expect(await forkLineageStore.getOrigin(tenantId, branchC)).toMatchObject({
      sourceSessionId: branchB,
      sourceTitle: '原始根会话 (分支)',
    })

    const list2 = await app.inject({ method: 'GET', url: '/conversation/sessions?pageSize=50' })
    const items2 = list2.json().data as Array<Record<string, unknown>>
    const itemA2 = items2.find(item => item.sessionId === sourceSessionId)
    const itemC2 = items2.find(item => item.sessionId === branchC)
    expect(itemA2?.forkCount).toBeUndefined()
    expect(itemC2?.forkOrigin).toMatchObject({ sourceSessionId: branchB, sourceTitle: '原始根会话 (分支)', sourceExists: false })
  })

  it('copies referenced .ae/attachments files into branch scratch and rewrites inherited download links', async () => {
    const textPath = '.ae/attachments/plan.txt'
    const binaryPath = '.ae/attachments/nested/diagram.png'
    const textBytes = Buffer.from('forked attachment bytes\n', 'utf8')
    const binaryBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x7f, 0x80, 0xff])
    writeScratchFile(sourceSessionId, textPath, textBytes)
    writeScratchFile(sourceSessionId, binaryPath, binaryBytes)

    const originalUserText = `请查看 [文字附件](${downloadLink(sourceSessionId, textPath)})`
    const originalAssistantText = `已生成说明 [结构图](${downloadLink(sourceSessionId, binaryPath)})`
    const t1 = await seedCompletedTurn({
      userText: originalUserText,
      assistantText: originalAssistantText,
      userAttachments: [
        { name: textPath, type: 'text/plain' },
        { name: binaryPath, type: 'image/png' },
      ],
      createdAt: 1_700_000_000_000,
    })

    const targetSessionId = `work-${randomUUID()}`
    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(res.statusCode).toBe(201)

    const copiedText = scratchFile(targetSessionId, textPath)
    const copiedBinary = scratchFile(targetSessionId, binaryPath)
    expect(fs.existsSync(copiedText)).toBe(true)
    expect(fs.existsSync(copiedBinary)).toBe(true)
    expect(fs.readFileSync(copiedText).equals(textBytes)).toBe(true)
    expect(fs.readFileSync(copiedBinary).equals(binaryBytes)).toBe(true)
    expect(fs.readFileSync(scratchFile(sourceSessionId, textPath)).equals(textBytes)).toBe(true)
    expect(fs.readFileSync(scratchFile(sourceSessionId, binaryPath)).equals(binaryBytes)).toBe(true)

    const sourceHistory = await history.getFullHistory({ tenantId, sessionId: sourceSessionId })
    expect(sourceHistory.map(m => m.content)).toEqual([originalUserText, originalAssistantText])

    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    const forkedUser = forkedHistory.find(m => m.role === 'user')!
    const forkedAssistant = forkedHistory.find(m => m.role === 'assistant')!
    expect(forkedUser.metadata?.attachments).toEqual([
      { name: textPath, type: 'text/plain' },
      { name: binaryPath, type: 'image/png' },
    ])
    expectDownloadLink(markdownLinks(String(forkedUser.content)).get('文字附件'), targetSessionId, textPath)
    expectDownloadLink(markdownLinks(String(forkedAssistant.content)).get('结构图'), targetSessionId, binaryPath)
  })

  it('does not copy or rewrite unreferenced source attachments', async () => {
    const referencedPath = '.ae/attachments/referenced.txt'
    const orphanPath = '.ae/attachments/orphan.txt'
    const orphanBytes = Buffer.from('orphan attachment bytes', 'utf8')
    writeScratchFile(sourceSessionId, referencedPath, Buffer.from('referenced bytes', 'utf8'))
    writeScratchFile(sourceSessionId, orphanPath, orphanBytes)

    const orphanLink = downloadLink(sourceSessionId, orphanPath)
    const originalUserText = `已引用 [引用附件](${downloadLink(sourceSessionId, referencedPath)}) 未引用 [未引用附件](${orphanLink})`
    const originalAssistantText = `未引用直链 [孤立附件](${orphanLink})`
    const t1 = await seedCompletedTurn({
      userText: originalUserText,
      assistantText: originalAssistantText,
      userAttachments: [{ name: referencedPath, type: 'text/plain' }],
      createdAt: 1_700_000_000_000,
    })

    const targetSessionId = `work-${randomUUID()}`
    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(res.statusCode).toBe(201)

    expect(fs.existsSync(scratchFile(targetSessionId, referencedPath))).toBe(true)
    expect(fs.existsSync(scratchFile(targetSessionId, orphanPath))).toBe(false)
    expect(fs.existsSync(scratchFile(sourceSessionId, orphanPath))).toBe(true)
    expect(fs.readFileSync(scratchFile(sourceSessionId, orphanPath)).equals(orphanBytes)).toBe(true)

    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    const userLinks = markdownLinks(String(forkedHistory.find(m => m.role === 'user')!.content))
    expectDownloadLink(userLinks.get('引用附件'), targetSessionId, referencedPath)
    expect(userLinks.get('未引用附件')).toBe(orphanLink)
    const assistantLinks = markdownLinks(String(forkedHistory.find(m => m.role === 'assistant')!.content))
    expect(assistantLinks.get('孤立附件')).toBe(orphanLink)

    const sourceHistory = await history.getFullHistory({ tenantId, sessionId: sourceSessionId })
    expect(sourceHistory.map(m => m.content)).toEqual([originalUserText, originalAssistantText])
  })

  it('does not copy attachments referenced only after the fork point', async () => {
    const beforePath = '.ae/attachments/before.txt'
    const afterPath = '.ae/attachments/after.txt'
    const beforeBytes = Buffer.from('before branch bytes', 'utf8')
    const afterBytes = Buffer.from('after branch bytes', 'utf8')
    writeScratchFile(sourceSessionId, beforePath, beforeBytes)
    writeScratchFile(sourceSessionId, afterPath, afterBytes)

    const t1 = await seedCompletedTurn({
      userText: `分支前 [分支前附件](${downloadLink(sourceSessionId, beforePath)})`,
      assistantText: 'first answer',
      userAttachments: [{ name: beforePath, type: 'text/plain' }],
      createdAt: 1_700_000_000_000,
    })
    const t2 = await seedCompletedTurn({
      userText: `分支后 [分支后附件](${downloadLink(sourceSessionId, afterPath)})`,
      assistantText: 'second answer',
      userAttachments: [{ name: afterPath, type: 'text/plain' }],
      createdAt: 1_700_000_001_000,
    })

    const targetSessionId = `work-${randomUUID()}`
    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(res.statusCode).toBe(201)
    expect(res.json().data.copiedMessages).toBe(2)

    expect(fs.readFileSync(scratchFile(targetSessionId, beforePath)).equals(beforeBytes)).toBe(true)
    expect(fs.existsSync(scratchFile(targetSessionId, afterPath))).toBe(false)
    expect(fs.existsSync(scratchFile(sourceSessionId, afterPath))).toBe(true)
    expect(fs.readFileSync(scratchFile(sourceSessionId, afterPath)).equals(afterBytes)).toBe(true)

    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    expect(forkedHistory).toHaveLength(2)
    expect(String(forkedHistory[0].content)).not.toContain('分支后')
    expectDownloadLink(markdownLinks(String(forkedHistory[0].content)).get('分支前附件'), targetSessionId, beforePath)

    const sourceHistory = await history.getFullHistory({ tenantId, sessionId: sourceSessionId })
    expect(sourceHistory).toHaveLength(4)
    expect(sourceHistory.find(m => m.id === t2.run.userMessageId)?.content).toBe(
      `分支后 [分支后附件](${downloadLink(sourceSessionId, afterPath)})`,
    )
  })

  it('leaves third-party and foreign-session download links unchanged', async () => {
    const inheritedPath = '.ae/attachments/shared.txt'
    const inheritedBytes = Buffer.from('shared inherited bytes', 'utf8')
    writeScratchFile(sourceSessionId, inheritedPath, inheritedBytes)

    const foreignSessionId = `foreign-${randomUUID()}`
    const sourceLink = downloadLink(sourceSessionId, inheritedPath)
    const foreignLink = downloadLink(foreignSessionId, inheritedPath)
    const externalLink = `https://third-party.example/files/report?sessionId=${sourceSessionId}&path=${encodeURIComponent(inheritedPath)}`
    const plainExternalLink = 'https://docs.example.org/guide?tab=fork#links'
    const originalUserText = [
      `[继承附件](${sourceLink})`,
      `[第三方下载](${externalLink})`,
      `[其他会话附件](${foreignLink})`,
      `[外部文档](${plainExternalLink})`,
    ].join(' ')
    const t1 = await seedCompletedTurn({
      userText: originalUserText,
      assistantText: 'links preserved',
      userAttachments: [{ name: inheritedPath, type: 'text/plain' }],
      createdAt: 1_700_000_000_000,
    })

    const targetSessionId = `work-${randomUUID()}`
    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(res.statusCode).toBe(201)

    expect(fs.readFileSync(scratchFile(targetSessionId, inheritedPath)).equals(inheritedBytes)).toBe(true)
    const forkedHistory = await history.getFullHistory({ tenantId, sessionId: targetSessionId })
    const links = markdownLinks(String(forkedHistory.find(m => m.role === 'user')!.content))
    expectDownloadLink(links.get('继承附件'), targetSessionId, inheritedPath)
    expect(links.get('第三方下载')).toBe(externalLink)
    expect(links.get('其他会话附件')).toBe(foreignLink)
    expect(links.get('外部文档')).toBe(plainExternalLink)

    const sourceHistory = await history.getFullHistory({ tenantId, sessionId: sourceSessionId })
    expect(sourceHistory.find(m => m.id === t1.run.userMessageId)?.content).toBe(originalUserText)
  })

  it('aborts without overwriting a pre-existing target attachment and rolls back earlier copies', async () => {
    const firstPath = '.ae/attachments/first.txt'
    const conflictPath = '.ae/attachments/conflict.txt'
    const firstBytes = Buffer.from('first source bytes', 'utf8')
    const conflictBytes = Buffer.from('source bytes that must not win', 'utf8')
    const preExistingBytes = Buffer.from('pre-existing branch bytes', 'utf8')
    writeScratchFile(sourceSessionId, firstPath, firstBytes)
    writeScratchFile(sourceSessionId, conflictPath, conflictBytes)

    const t1 = await seedCompletedTurn({
      userText: `两个附件 [第一个](${downloadLink(sourceSessionId, firstPath)}) [第二个](${downloadLink(sourceSessionId, conflictPath)})`,
      assistantText: 'done',
      userAttachments: [
        { name: firstPath, type: 'text/plain' },
        { name: conflictPath, type: 'text/plain' },
      ],
      createdAt: 1_700_000_000_000,
    })

    const targetSessionId = `work-${randomUUID()}`
    const preExistingTarget = writeScratchFile(targetSessionId, conflictPath, preExistingBytes)

    const res = await app.inject({
      method: 'POST',
      url: '/conversation/fork',
      payload: { sourceSessionId, targetSessionId, anchorMessageId: t1.run.assistantMessageId },
    })
    expect(res.statusCode).toBe(500)

    expect(fs.existsSync(preExistingTarget)).toBe(true)
    expect(fs.readFileSync(preExistingTarget).equals(preExistingBytes)).toBe(true)
    expect(fs.existsSync(scratchFile(targetSessionId, firstPath))).toBe(false)
    expect(fs.existsSync(scratchFile(sourceSessionId, firstPath))).toBe(true)
    expect(fs.readFileSync(scratchFile(sourceSessionId, firstPath)).equals(firstBytes)).toBe(true)
    expect(fs.existsSync(scratchFile(sourceSessionId, conflictPath))).toBe(true)
    expect(fs.readFileSync(scratchFile(sourceSessionId, conflictPath)).equals(conflictBytes)).toBe(true)

    expect(await history.getFullHistory({ tenantId, sessionId: targetSessionId })).toHaveLength(0)
    expect(await rootRunStore.list(tenantId, targetSessionId)).toHaveLength(0)
    expect(await forkLineageStore.getOrigin(tenantId, targetSessionId)).toBeNull()
  })
})
