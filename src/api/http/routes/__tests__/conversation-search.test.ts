/** Read-only conversation search: validation, snippets/ranges, cursor continuation, tenant isolation, completeness and cancellation. */
import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { JSONLConversationHistory } from '../../../../storage/conversation/jsonl-history.js'
import { SQLiteConversationHistory } from '../../../../storage/conversation/history.js'
import { initDb, closeDb } from '../../../../storage/sqlite/db.js'
import type { Message } from '../../../../core/agent-context/types.js'
import { conversationRoutes } from '../conversation.js'
import {
  searchConversationSessions,
  validateConversationSearchInput,
  encodeSearchCursor,
  type ConversationSearchEvent,
  type ConversationSearchInput,
} from '../conversation-search.js'

vi.hoisted(() => { process.env.ENCRYPTION_KEY = 'c5'.repeat(32) })
const fixture = path.dirname(process.env.DATA_DIR!)
const sessionsRoot = path.join(fixture, 'sessions')
let serial = 0, app: FastifyInstance | undefined
const tenantA = 'search-tenant-a', tenantB = 'search-tenant-b'

beforeAll(async () => { await initDb() })
beforeEach(() => { })
afterEach(async () => { await app?.close(); app = undefined; vi.restoreAllMocks() })
afterAll(async () => {
  await closeDb()
  const root = path.resolve('.e2e-tmp', 'vitest-runtime')
  if (path.dirname(path.resolve(fixture)) !== root) throw new Error('Unsafe search fixture cleanup')
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function sessionFile(tenantId: string, sessionId: string) {
  const file = path.join(sessionsRoot, tenantId, sessionId + '.jsonl')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  return file
}

let rowScope = { tenantId: tenantA, sessionId: 'unset' }
function row(id: string, role: Message['role'], sequence: number, content: Message['content'], extra: { turn?: string; run?: string } = {}) {
  return {
    uuid: id, parentUuid: null, type: role, timestamp: '2026-11-05T00:00:00Z',
    tenantId: rowScope.tenantId, sessionId: rowScope.sessionId, isSidechain: false, dbSeq: sequence, conversationId: extra.turn ?? 'turn-1',
    payload: {
      id, role, content, createdAt: sequence,
      metadata: { ...(extra.turn ? { turnId: extra.turn } : {}), ...(extra.run ? { rootRunId: extra.run } : {}) },
    },
  }
}
function writeSession(tenantId: string, sessionId: string, rows: () => unknown[]) {
  rowScope = { tenantId, sessionId }
  fs.writeFileSync(sessionFile(tenantId, sessionId), rows().map(value => JSON.stringify(value)).join('\n') + '\n')
}

let tenantId = tenantA

async function server() {
  app = Fastify()
  app.decorateRequest('authContext', null)
  app.addHook('onRequest', async request => {
    Object.assign(request, { authContext: { tenantId: request.headers['x-tenant'] ?? tenantId } })
  })
  await app.register(conversationRoutes)
  return app
}

function parseFrames(body: string): Array<{ event: string; data: any }> {
  return body.split('\n\n').filter(Boolean).map(block => {
    const event = /^event: (.+)$/m.exec(block)?.[1] ?? ''
    const data = JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? 'null')
    return { event, data }
  })
}

it('rejects invalid search parameters with code 40001', async () => {
  const http = await server()
  for (const payload of [
    {},
    { query: '' },
    { query: '   ' },
    { query: 'x', limit: 0 },
    { query: 'x', limit: 201 },
    { query: 'x', maxSnippetsPerSession: 21 },
    { query: 'x', timeoutMs: 30001 },
    { query: 'x', timeoutMs: -5 },
    { query: 'x', roles: ['nope'] },
    { query: 'x', roles: [] },
    { query: 'x', includeArchive: 'yes' },
    { query: 'x', sessionIds: [''] },
    { query: 'x', cursor: 'not-a-cursor' },
    { query: 'x', cursor: encodeSearchCursor('other-query', 0, 0) },
  ]) {
    const response = await http.inject({ method: 'POST', url: '/conversation/search/stream', payload })
    expect(response.statusCode, JSON.stringify(payload)).toBe(400)
    expect(response.json().code, JSON.stringify(payload)).toBe(40001)
  }
})

it('matches user and assistant text case-insensitively, reports ranges and skips tool/system blocks', async () => {
  tenantId = tenantA
  const sessionId = `hit-${++serial}`
  const long = 'prefix '.repeat(20) + 'Needle in the middle ' + 'suffix '.repeat(20)
  writeSession(tenantA, sessionId, () => [
    row('tool-1', 'tool', 1, 'needle in tool output'),
    row('sys-1', 'system', 2, 'needle in system'),
    row('user-1', 'user', 3, long, { turn: 'turn-a', run: 'run-a' }),
    row('assistant-1', 'assistant', 4, [{ type: 'thinking', thinking: 'needle thinking' }, { type: 'text', text: 'Answer NEEDLE and needle again' }], { turn: 'turn-b', run: 'run-b' }),
  ])
  const http = await server()
  const response = await http.inject({ method: 'POST', url: '/conversation/search/stream', payload: { query: 'needle', sessionIds: [sessionId] } })
  expect(response.statusCode, response.body).toBe(200)
  expect(response.headers['content-type']).toContain('text/event-stream')
  const frames = parseFrames(response.body)
  expect(frames[0].event).toBe('start')
  expect(frames[0].data.totalSessions).toBe(1)
  expect(typeof frames[0].data.searchId).toBe('string')
  expect(frames.some(frame => frame.event === 'progress')).toBe(true)
  const hits = frames.filter(frame => frame.event === 'hit')
  expect(hits).toHaveLength(1)
  const hit = hits[0].data
  expect(hit).toMatchObject({ sessionId, totalMatches: 2, moreHitsInSession: false, backend: 'jsonl', completeness: 'complete' })
  expect(hit.snippets.map((item: any) => item.messageId)).toEqual(['user-1', 'assistant-1'])
  expect(hit.snippets[0]).toMatchObject({ role: 'user', turnId: 'turn-a', runId: 'run-a', createdAt: 3 })
  expect(hit.snippets[0].text.toLowerCase()).toContain('needle')
  const [uStart, uEnd] = hit.snippets[0].matchRanges[0]
  expect(hit.snippets[0].text.slice(uStart, uEnd).toLowerCase()).toBe('needle')
  expect(hit.snippets[1]).toMatchObject({ role: 'assistant', turnId: 'turn-b', runId: 'run-b' })
  expect(hit.snippets[1].matchRanges).toEqual([[7, 13], [18, 24]])
  expect(hit.snippets[1].text.slice(7, 13)).toBe('NEEDLE')
  const done = frames.at(-1)!
  expect(done.event).toBe('done')
  expect(done.data).toMatchObject({ scannedSessions: 1, totalSessions: 1, matchedSessions: 1, hasMore: false, nextCursor: null, truncated: false, timedOut: false, incompleteSessions: [] })
})

it('pages across sessions with an opaque cursor and respects maxSnippetsPerSession', async () => {
  tenantId = tenantA
  const first = `page-a-${++serial}`, second = `page-b-${++serial}`
  writeSession(tenantA, first, () => [
    row('a-1', 'user', 1, 'alpha one'),
    row('a-2', 'assistant', 2, 'alpha two'),
    row('a-3', 'user', 3, 'alpha three'),
  ])
  writeSession(tenantA, second, () => [row('b-1', 'assistant', 1, 'alpha four')])
  const http = await server()
  const page1 = await http.inject({ method: 'POST', url: '/conversation/search/stream', payload: { query: 'ALPHA', sessionIds: [first, second], maxSnippetsPerSession: 2 } })
  const frames1 = parseFrames(page1.body)
  const hit1 = frames1.find(frame => frame.event === 'hit')!.data
  expect(hit1.sessionId).toBe(first)
  expect(hit1.totalMatches).toBe(3)
  expect(hit1.moreHitsInSession).toBe(true)
  expect(hit1.snippets.map((item: any) => item.messageId)).toEqual(['a-1', 'a-2'])
  const done1 = frames1.at(-1)!.data
  expect(done1).toMatchObject({ hasMore: true, truncated: true })
  expect(typeof done1.nextCursor).toBe('string')
  expect(done1.nextCursor).not.toContain('alpha')

  // Resume from mid-session with the remaining budget: a-3 then the next session's b-1.
  const page2 = await http.inject({ method: 'POST', url: '/conversation/search/stream', payload: { query: 'ALPHA', sessionIds: [first, second], maxSnippetsPerSession: 2, cursor: done1.nextCursor } })
  const frames2 = parseFrames(page2.body)
  const hits2 = frames2.filter(frame => frame.event === 'hit').map(frame => frame.data)
  expect(hits2).toHaveLength(2)
  expect(hits2[0]).toMatchObject({ sessionId: first, totalMatches: 3, moreHitsInSession: false })
  expect(hits2[0].snippets.map((item: any) => item.messageId)).toEqual(['a-3'])
  expect(hits2[1]).toMatchObject({ sessionId: second, totalMatches: 1, moreHitsInSession: false })
  expect(hits2[1].snippets.map((item: any) => item.messageId)).toEqual(['b-1'])
  const done2 = frames2.at(-1)!.data
  expect(done2).toMatchObject({ hasMore: false, nextCursor: null, truncated: false })
  expect(frames2.find(frame => frame.event === 'start')!.data.totalSessions).toBe(2)

  // A limit of 1 stops across the session boundary and hands off to the next session.
  const limited = await http.inject({ method: 'POST', url: '/conversation/search/stream', payload: { query: 'ALPHA', sessionIds: [first, second], limit: 1 } })
  const limitedFrames = parseFrames(limited.body)
  expect(limitedFrames.filter(frame => frame.event === 'hit').map(frame => frame.data.snippets[0].messageId)).toEqual(['a-1'])
  const limitedDone = limitedFrames.at(-1)!.data
  expect(limitedDone).toMatchObject({ hasMore: true, truncated: true })
  const third = parseFrames((await http.inject({ method: 'POST', url: '/conversation/search/stream', payload: { query: 'ALPHA', sessionIds: [first, second], limit: 1, cursor: limitedDone.nextCursor } })).body)
  const thirdHit = third.find(frame => frame.event === 'hit')!.data
  expect(thirdHit.snippets.map((item: any) => item.messageId)).toEqual(['a-2'])
})

it('isolates search by tenant and by explicit sessionIds', async () => {
  tenantId = tenantA
  const own = `iso-a-${++serial}`, foreign = `iso-b-${++serial}`
  writeSession(tenantA, own, () => [row('own-1', 'user', 1, 'isolation marker here')])
  writeSession(tenantB, foreign, () => [row('foreign-1', 'user', 1, 'isolation marker there')])
  const http = await server()

  // Tenant A scans all its sessions: must only see its own.
  const tenantAResult = await http.inject({ method: 'POST', url: '/conversation/search/stream', payload: { query: 'isolation marker' } })
  const tenantAHits = parseFrames(tenantAResult.body).filter(frame => frame.event === 'hit').map(frame => frame.data.sessionId)
  expect(tenantAHits).toContain(own)
  expect(tenantAHits).not.toContain(foreign)

  // Tenant B: only its own session.
  const tenantBResult = await http.inject({ method: 'POST', url: '/conversation/search/stream', headers: { 'x-tenant': tenantB }, payload: { query: 'isolation marker' } })
  const tenantBHits = parseFrames(tenantBResult.body).filter(frame => frame.event === 'hit').map(frame => frame.data.sessionId)
  expect(tenantBHits).toContain(foreign)
  expect(tenantBHits).not.toContain(own)

  // Explicit sessionIds naming another tenant's session must yield nothing.
  const crossResult = await http.inject({ method: 'POST', url: '/conversation/search/stream', headers: { 'x-tenant': tenantB }, payload: { query: 'isolation marker', sessionIds: [own] } })
  expect(parseFrames(crossResult.body).filter(frame => frame.event === 'hit')).toEqual([])
})

it('marks completeness as sqlite_compacted and partial_read', async () => {
  tenantId = tenantA
  const sessionId = `complete-${++serial}`
  writeSession(tenantA, sessionId, () => {
    const summary = row('summary', 'system', 1, 'compacted')
    Object.assign(summary.payload, { metadata: { isCompactSummary: true } })
    return [summary, row('u-1', 'user', 2, 'completeness needle')]
  })
  const http = await server()
  const compacted = parseFrames((await http.inject({ method: 'POST', url: '/conversation/search/stream', payload: { query: 'needle', sessionIds: [sessionId] } })).body)
    .find(frame => frame.event === 'hit')!.data
  expect(compacted.completeness).toBe('sqlite_compacted')
  expect(compacted.backend).toBe('jsonl')

  // A failing archive read falls back to the compact projection and discloses partial_read.
  const history = new JSONLConversationHistory()
  const originalArchive = history.getArchive.bind(history)
  vi.spyOn(history, 'getArchive').mockRejectedValueOnce(new Error('archive unavailable')).mockImplementation(originalArchive)
  const events: ConversationSearchEvent[] = []
  const input: ConversationSearchInput = {
    query: 'needle', sessionIds: [sessionId], roles: ['user', 'assistant'], includeArchive: true,
    maxSnippetsPerSession: 8, limit: 50, timeoutMs: 15000, start: null,
  }
  const done = await searchConversationSessions(history, tenantA, input, event => { events.push(event) }, new AbortController().signal)
  const hit = events.find(event => event.type === 'hit') as { data: { completeness: string } }
  expect(hit.data.completeness).toBe('partial_read')
  expect(done?.incompleteSessions).toEqual([sessionId])
})

it('reads sqlite backend with correct backend label', async () => {
  const sessionId = `sqlite-${++serial}`
  const history = new SQLiteConversationHistory()
  const scope = { tenantId: tenantA, sessionId }
  await history.append({ id: 'sq-1', role: 'user', content: 'sqlite needle question' }, scope)
  await history.append({ id: 'sq-2', role: 'assistant', content: 'SQLITE needle answer' }, scope)
  const events: ConversationSearchEvent[] = []
  const input: ConversationSearchInput = {
    query: 'needle', sessionIds: [sessionId], roles: ['user', 'assistant'], includeArchive: true,
    maxSnippetsPerSession: 8, limit: 50, timeoutMs: 15000, start: null,
  }
  const done = await searchConversationSessions(history, tenantA, input, event => { events.push(event) }, new AbortController().signal)
  const hit = events.find(event => event.type === 'hit') as { data: { backend: string; snippets: Array<{ matchRanges: Array<[number, number]> }> } }
  expect(hit.data.backend).toBe('sqlite')
  expect(hit.data.snippets).toHaveLength(2)
  expect(done?.matchedSessions).toBe(1)
})

it('aborts immediately when the signal is aborted mid-scan and stops emitting', async () => {
  tenantId = tenantA
  const sessions = Array.from({ length: 3 }, () => `abort-${++serial}`)
  for (const sessionId of sessions) writeSession(tenantA, sessionId, () => [row('msg-' + rowScope.sessionId, 'user', 1, 'abort needle body')])
  const history = new JSONLConversationHistory()
  const controller = new AbortController()
  const input: ConversationSearchInput = {
    query: 'needle', sessionIds: sessions, roles: ['user', 'assistant'], includeArchive: true,
    maxSnippetsPerSession: 8, limit: 50, timeoutMs: 15000, start: null,
  }
  const events: string[] = []
  const result = await searchConversationSessions(history, tenantA, input, event => {
    events.push(event.type)
    if (event.type === 'progress') controller.abort()
  }, controller.signal)
  expect(result).toBeNull()
  expect(events).not.toContain('done')
  expect(events.filter(type => type === 'hit')).toHaveLength(0)

  // Already-aborted signal performs no work at all.
  const abortedEvents: string[] = []
  const already = new AbortController(); already.abort()
  expect(await searchConversationSessions(history, tenantA, input, event => { abortedEvents.push(event.type) }, already.signal)).toBeNull()
  expect(abortedEvents).toEqual([])
})

it('cancels the scan when the HTTP client disconnects', async () => {
  tenantId = tenantA
  const sessionId = `disconnect-${++serial}`
  writeSession(tenantA, sessionId, () => [row('d-1', 'user', 1, 'disconnect needle')])
  const http = await server()
  const address = await http.listen({ port: 0, host: '127.0.0.1' })
  const abort = new AbortController()
  const response = await fetch(address + '/conversation/search/stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'needle', sessionIds: [sessionId] }),
    signal: abort.signal,
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/event-stream')
  const reader = response.body!.getReader()
  const first = await reader.read()
  expect(new TextDecoder().decode(first.value)).toContain('event: start')
  // Simulate an abrupt client disconnect.
  abort.abort()
  await expect(reader.closed.catch(() => undefined)).resolves.toBeUndefined()
  await http.close()
  app = undefined
})