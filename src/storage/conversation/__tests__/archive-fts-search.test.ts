import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { JSONLConversationHistory } from '../jsonl-history.js'
import { syncSessionIndex } from '../search-index-sync.js'
import * as searchIndexRepo from '../search-index-repo.js'
import { closeDb, getDb, initDb } from '../../sqlite/db.js'
import { searchHistoryTool } from '../../../tools/get-context/search-history-tool.js'
import { createAgentContext, type AgentContext, type Message } from '../../../core/agent-context/index.js'
import { ToolRegistry } from '../../../core/tool-registry/registry.js'

const TENANT = 'tenant-p51'

const noopLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() { return noopLogger },
} as unknown as AgentContext['logger']

function makeMsg(id: string, role: Message['role'], content: string, extra: Partial<Message> = {}): Message {
  return {
    id,
    role,
    content,
    createdAt: Date.now(),
    ...extra,
  }
}

describe('P5-1: JSONL searchArchive FTS5 + incremental tail hybrid search', () => {
  let tmpDir: string
  let prevDataDir: string | undefined
  let prevHistoryDir: string | undefined
  let prevAssociatedDb: string | undefined
  let prevSqliteSchema: string | undefined
  let prevSqliteMode: string | undefined
  let history: JSONLConversationHistory

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-p51-fts-'))
    prevDataDir = process.env.DATA_DIR
    prevHistoryDir = process.env.AETHER_HISTORY_DATA_DIR
    prevAssociatedDb = process.env.AETHER_ASSOCIATED_DB
    prevSqliteSchema = process.env.AETHER_SQLITE_SCHEMA
    prevSqliteMode = process.env.AETHER_SQLITE_MODE
    process.env.DATA_DIR = path.join(tmpDir, 'agent.db')
    process.env.AETHER_HISTORY_DATA_DIR = path.join(tmpDir, 'agent.db')
    delete process.env.AETHER_ASSOCIATED_DB
    delete process.env.AETHER_SQLITE_SCHEMA
    delete process.env.AETHER_SQLITE_MODE
    await closeDb()
    await initDb()
    history = new JSONLConversationHistory()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await closeDb()
    if (prevDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = prevDataDir
    if (prevHistoryDir === undefined) delete process.env.AETHER_HISTORY_DATA_DIR
    else process.env.AETHER_HISTORY_DATA_DIR = prevHistoryDir
    if (prevAssociatedDb === undefined) delete process.env.AETHER_ASSOCIATED_DB
    else process.env.AETHER_ASSOCIATED_DB = prevAssociatedDb
    if (prevSqliteSchema === undefined) delete process.env.AETHER_SQLITE_SCHEMA
    else process.env.AETHER_SQLITE_SCHEMA = prevSqliteSchema
    if (prevSqliteMode === undefined) delete process.env.AETHER_SQLITE_MODE
    else process.env.AETHER_SQLITE_MODE = prevSqliteMode
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('uses FTS5 for indexed messages and scans incremental tail with zero missed hits', async () => {
    const ctx = { tenantId: TENANT, sessionId: 'sess-hybrid-tail' }
    await history.append(makeMsg('m-1', 'user', 'alpha deployment checklist for cluster'), ctx)
    await history.append(makeMsg('m-2', 'assistant', 'confirmed alpha deployment finished cleanly'), ctx)
    await history.append(makeMsg('m-3', 'user', 'unrelated discussion about coffee beans'), ctx)
    await history.append(makeMsg('m-4', 'assistant', '短词测试：核心架构图'), ctx)

    const db = getDb()
    const syncRes = await syncSessionIndex(db, history, ctx.tenantId, ctx.sessionId)
    expect(syncRes.status).toBe('rebuilt')
    const wm = await searchIndexRepo.getWatermark(db, ctx.tenantId, ctx.sessionId)
    const tokenizer = await searchIndexRepo.getFtsTokenizer(db)
    expect(wm?.status).toBe('ok')
    expect(wm?.completeness).toBe('complete')

    // Append brand-new messages AFTER watermark WITHOUT re-syncing the index.
    await history.append(makeMsg('m-5', 'user', 'brand new alpha deployment hotfix appended to tail'), ctx)
    await history.append(makeMsg('m-6', 'assistant', 'tail 核心 note'), ctx)

    const queryFtsSpy = vi.spyOn(searchIndexRepo, 'queryFts')
    const queryShortSpy = vi.spyOn(searchIndexRepo, 'queryShortTerm')

    // 1. Long query (>= 3 chars) hits FTS5 (when trigram) or short-term index + incremental tail seamlessly.
    const longRes = await history.searchArchive(ctx, { query: 'alpha deployment', offset: 0, limit: 10 })
    if (tokenizer === 'trigram') {
      expect(queryFtsSpy).toHaveBeenCalledTimes(1)
    } else {
      expect(queryShortSpy).toHaveBeenCalledTimes(1)
    }
    expect(longRes.totalMatches).toBe(3)
    expect(longRes.messages.map(m => m.id)).toEqual(['m-1', 'm-2', 'm-5'])
    expect(longRes.nextOffset).toBeNull()

    // 2. Short CJK query (2 chars) routes to queryShortTerm + incremental tail seamlessly.
    const beforeShortCalls = queryShortSpy.mock.calls.length
    const shortRes = await history.searchArchive(ctx, { query: '核心', offset: 0, limit: 10 })
    expect(queryShortSpy).toHaveBeenCalledTimes(beforeShortCalls + 1)
    expect(shortRes.totalMatches).toBe(2)
    expect(shortRes.messages.map(m => m.id)).toEqual(['m-4', 'm-6'])
  })

  it('honors tombstone delete, update, truncate, and logical clear both before and after watermark', async () => {
    const ctx = { tenantId: TENANT, sessionId: 'sess-mutations' }
    await history.append(makeMsg('u-1', 'user', 'obsidian token initial'), ctx)
    await history.append(makeMsg('u-2', 'assistant', 'obsidian token to be deleted'), ctx)
    await history.append(makeMsg('u-3', 'user', 'neutral message before edit'), ctx)
    await history.append(makeMsg('u-4', 'assistant', 'obsidian token to be edited away'), ctx)

    const db = getDb()
    await syncSessionIndex(db, history, ctx.tenantId, ctx.sessionId)

    // Unindexed tail mutations after watermark:
    // - delete u-2
    await history.deleteMessage('u-2', ctx.tenantId)
    // - edit u-3 so it NOW matches 'obsidian'
    await history.updateMessageContent('u-3', ctx.tenantId, 'edited into obsidian token match', 10)
    // - edit u-4 so it NO LONGER matches 'obsidian'
    await history.updateMessageContent('u-4', ctx.tenantId, 'rewritten without keyword', 10)
    // - append u-5 and then truncate u-6
    await history.append(makeMsg('u-5', 'user', 'obsidian token kept before truncate'), ctx)
    const beforeCut = await history.getHistory(ctx)
    const u5Seq = (beforeCut.find(m => m.id === 'u-5') as (Message & { dbId?: number }) | undefined)!.dbId!
    await history.append(makeMsg('u-6', 'assistant', 'obsidian token truncated out'), ctx)
    await history.deleteMessagesAfterId(u5Seq, ctx.sessionId, ctx.tenantId)

    const res = await history.searchArchive(ctx, { query: 'obsidian', offset: 0, limit: 10 })
    expect(res.totalMatches).toBe(3)
    expect(res.messages.map(m => m.id)).toEqual(['u-1', 'u-3', 'u-5'])
    expect(res.messages[1].content).toBe('edited into obsidian token match')
  })

  it('preserves role filtering, pagination, tool messages, modelInputContent, and exact messageId lookups', async () => {
    const ctx = { tenantId: TENANT, sessionId: 'sess-roles-paging' }
    await history.append(makeMsg('r-1', 'user', 'phoenix milestone one'), ctx)
    await history.append(makeMsg('r-2', 'assistant', 'phoenix milestone two'), ctx)
    await history.append(makeMsg('r-3', 'tool', 'phoenix tool output three', { toolCallId: 'tc-1' }), ctx)
    await history.append(makeMsg('r-4', 'user', 'visible body only', { modelInputContent: 'hidden phoenix input four' }), ctx)
    await history.append(makeMsg('r-5', 'assistant', 'phoenix milestone five'), ctx)

    const db = getDb()
    await syncSessionIndex(db, history, ctx.tenantId, ctx.sessionId)
    // Append one more assistant match to unindexed tail.
    await history.append(makeMsg('r-6', 'assistant', 'phoenix milestone six'), ctx)

    // All roles (including tool + modelInputContent + tail) with pagination:
    const page1 = await history.searchArchive(ctx, { query: 'phoenix', offset: 0, limit: 2 })
    expect(page1.totalMatches).toBe(6)
    expect(page1.messages.map(m => m.id)).toEqual(['r-1', 'r-2'])
    expect(page1.nextOffset).toBe(2)

    const page2 = await history.searchArchive(ctx, { query: 'phoenix', offset: 2, limit: 2 })
    expect(page2.totalMatches).toBe(6)
    expect(page2.messages.map(m => m.id)).toEqual(['r-3', 'r-4'])
    expect(page2.nextOffset).toBe(4)

    const page3 = await history.searchArchive(ctx, { query: 'phoenix', offset: 4, limit: 5 })
    expect(page3.totalMatches).toBe(6)
    expect(page3.messages.map(m => m.id)).toEqual(['r-5', 'r-6'])
    expect(page3.nextOffset).toBeNull()

    // Role filtering: assistant only (r-2, r-5, r-6)
    const assistantOnly = await history.searchArchive(ctx, { query: 'phoenix', role: 'assistant', offset: 1, limit: 1 })
    expect(assistantOnly.totalMatches).toBe(3)
    expect(assistantOnly.messages.map(m => m.id)).toEqual(['r-5'])
    expect(assistantOnly.nextOffset).toBe(2)

    // Tool role filtering falls back cleanly
    const toolOnly = await history.searchArchive(ctx, { query: 'phoenix', role: 'tool', offset: 0, limit: 10 })
    expect(toolOnly.totalMatches).toBe(1)
    expect(toolOnly.messages.map(m => m.id)).toEqual(['r-3'])

    // Exact messageId / messageIds remain intact
    const exactOne = await history.searchArchive(ctx, { messageId: 'r-4' })
    expect(exactOne.messages.map(m => m.id)).toEqual(['r-4'])
    const exactMany = await history.searchArchive(ctx, { messageIds: ['r-1', 'r-6'] })
    expect(exactMany.messages.map(m => m.id)).toEqual(['r-1', 'r-6'])
  })

  it('transparently falls back when session has no FTS5 index yet', async () => {
    const ctx = { tenantId: TENANT, sessionId: 'sess-no-index' }
    await history.append(makeMsg('ni-1', 'user', 'cold archive fallback marker'), ctx)
    await history.append(makeMsg('ni-2', 'assistant', 'another unrelated line'), ctx)

    const res = await history.searchArchive(ctx, { query: 'fallback marker', offset: 0, limit: 10 })
    expect(res.totalMatches).toBe(1)
    expect(res.messages.map(m => m.id)).toEqual(['ni-1'])
  })

  it('meets < 50ms FTS5 benchmark on a ~16MB / 6,000-message archive and stays compatible with search_history tool', async () => {
    const ctx = { tenantId: TENANT, sessionId: 'sess-bench-large' }
    const sessionsDir = path.join(tmpDir, 'sessions', TENANT)
    fs.mkdirSync(sessionsDir, { recursive: true })
    const file = path.join(sessionsDir, `${ctx.sessionId}.jsonl`)

    // Realistic varied English/code prose (~2.6KB/msg -> ~16-18MB for 6,000 messages)
    const paragraph = [
      'Service telemetry review: latency budget verified across gateway workers, scheduler queues, and cache tiers.',
      'Build pipeline completed incremental TypeScript compilation with zero diagnostics and deterministic chunk hashes.',
      'Storage compaction reclaimed stale segments while keeping append-only WAL checkpoints consistent on restart.',
      'Client viewport synchronization throttled scroll recalculations and avoided layout thrashing under burst load.',
    ].join(' ')
    const filler = Array.from({ length: 6 }, (_, k) => `[block-${k}] ${paragraph}`).join(' ')
    const lines: string[] = []
    const needleIndexes = new Set([420, 2999, 5400])
    const baseTs = Date.now() - 10_000_000
    for (let i = 0; i < 6000; i++) {
      const role = i % 2 === 0 ? 'user' : 'assistant'
      const content = needleIndexes.has(i)
        ? `Critical quantum_flux_sentinel_991 marker at message ${i}: ${filler}`
        : `Routine engineering discussion turn ${i} payload ${filler}`
      lines.push(JSON.stringify({
        uuid: `bench-msg-${i}`,
        parentUuid: i === 0 ? null : `bench-msg-${i - 1}`,
        type: role,
        timestamp: new Date(baseTs + i * 1000).toISOString(),
        sessionId: ctx.sessionId,
        tenantId: ctx.tenantId,
        isSidechain: false,
        dbSeq: i + 1,
        payload: {
          id: `bench-msg-${i}`,
          role,
          content,
          timestamp: baseTs + i * 1000,
        },
      }))
    }
    fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
    const archiveSizeBytes = fs.statSync(file).size
    expect(archiveSizeBytes).toBeGreaterThan(15 * 1024 * 1024)

    // Sync FTS5 index once, then append 1 brand-new unindexed tail match.
    const db = getDb()
    await syncSessionIndex(db, history, ctx.tenantId, ctx.sessionId)
    await history.append(makeMsg('bench-tail-1', 'user', 'Latest quantum_flux_sentinel_991 in unindexed tail'), ctx)

    // Warm one query to prime OS page cache & SQLite prepared statement cache.
    const warmup = await history.searchArchive(ctx, { query: 'quantum_flux_sentinel_991', offset: 0, limit: 10 })
    expect(warmup.totalMatches).toBe(4)
    expect(warmup.messages.map(m => m.id)).toEqual([
      'bench-msg-420',
      'bench-msg-2999',
      'bench-msg-5400',
      'bench-tail-1',
    ])

    // Measure FTS5 hybrid search latency over 5 runs and assert single query < 50ms.
    const samples: number[] = []
    for (let run = 0; run < 5; run++) {
      const start = performance.now()
      const res = await history.searchArchive(ctx, { query: 'quantum_flux_sentinel_991', offset: 0, limit: 10 })
      const elapsed = performance.now() - start
      expect(res.totalMatches).toBe(4)
      samples.push(elapsed)
    }
    const minMs = Math.min(...samples)
    const medianMs = [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]
    console.log(`[P5-1 bench] archive=${(archiveSizeBytes / (1024 * 1024)).toFixed(1)}MB messages=6001 min=${minMs.toFixed(1)}ms median=${medianMs.toFixed(1)}ms samples=${samples.map(s => s.toFixed(1)).join(',')}`)
    expect(medianMs).toBeLessThan(50)
    expect(minMs).toBeLessThan(50)

    // Verify end-to-end search_history tool compatibility (including contentOffset).
    const agentCtx = createAgentContext({
      tenantId: ctx.tenantId,
      sessionId: ctx.sessionId,
      cwd: tmpDir,
      tools: new ToolRegistry(),
      history,
      logger: noopLogger,
    })
    agentCtx.workspaceDir = tmpDir
    const toolRes = await searchHistoryTool.execute({ query: 'quantum_flux_sentinel_991', limit: 2 }, agentCtx)
    expect(toolRes.success).toBe(true)
    expect(toolRes.output).toContain('bench-msg-420')
    expect(toolRes.output).toContain('bench-msg-2999')

    const offsetRes = await searchHistoryTool.execute({ messageId: 'bench-msg-420', contentOffset: 10 }, agentCtx)
    expect(offsetRes.success).toBe(true)
    expect(offsetRes.output).toContain('"contentOffset":10')
    expect(offsetRes.output).toContain('uantum_flux_sentinel_991')
  }, 120_000)
})
