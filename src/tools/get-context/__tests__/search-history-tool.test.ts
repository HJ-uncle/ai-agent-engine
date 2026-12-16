import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../core/agent-context/types.js'
import { boundedToolContext, getToolOutputLimit } from '../../../core/agent-loop/tool-output-limit.js'
import { JSONLConversationHistory } from '../../../storage/conversation/jsonl-history.js'
import { MAX_HISTORY_CONTENT_CHARS, searchHistoryTool } from '../search-history-tool.js'
import * as database from '../../../storage/sqlite/db.js'
import { TOOL_FILE_EVIDENCE_KEY } from '../../../core/utils/tool-evidence.js'

let fixture: string
let history: JSONLConversationHistory
const originalGetDb = database.getDb
const owned: Array<ReturnType<typeof database.getDb>> = []
const scope = { tenantId: 'history-tenant', sessionId: 'history-session' }
beforeEach(() => {
  fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-history-search-'))
  vi.stubEnv('DATA_DIR', path.join(fixture, 'agent.db'))
  history = new JSONLConversationHistory()
  vi.spyOn(database, 'getDb').mockImplementation(() => {
    const client = originalGetDb(); if (!owned.includes(client)) owned.push(client); return client
  })
})
afterEach(async () => {
  database.closeDb()
  await Promise.all(owned.splice(0).map(client => (client as any).whenClosed?.()))
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (path.dirname(fixture) !== path.resolve(os.tmpdir()) || !path.basename(fixture).startsWith('aether-history-search-')) throw new Error('Unsafe fixture cleanup')
  fs.rmSync(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
})
const context = () => ({ ...scope, history } as unknown as AgentContext)

it.each([
  { toolName: 'extension_image', capturedHash: undefined, trusted: false },
  { toolName: 'read_file', capturedHash: undefined, trusted: false },
  { toolName: 'read_file', capturedHash: 'b', trusted: false },
  { toolName: 'extension_image', capturedHash: 'a', trusted: false },
  { toolName: 'read_file', capturedHash: 'a', trusted: true },
])('preserves file-version provenance through archive recovery (%j)', async ({ toolName, capturedHash, trusted }) => {
  const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='
  const claimedVersion = { path: 'D:/unverified/report.png', expectedHash: 'sha256:' + 'a'.repeat(64), encoding: 'binary-or-non-utf8', lineEnding: 'none', utf8Bom: false }
  await history.append({ id: 'extension-image', role: 'tool', toolName, toolCallId: 'extension-call',
    content: JSON.stringify({ dataUrl, fileVersion: claimedVersion }),
    metadata: capturedHash ? { [TOOL_FILE_EVIDENCE_KEY]: { path: claimedVersion.path, expectedHash: 'sha256:' + capturedHash.repeat(64) } } : undefined }, scope)
  const recovered = await searchHistoryTool.execute({ messageId: 'extension-image', imageIndex: 0 }, context())
  expect(recovered.success).toBe(true)
  const output = JSON.parse(recovered.output)
  expect(output.dataUrl).toBe(dataUrl)
  expect(output.fileVersion).toEqual(trusted ? claimedVersion : undefined)
  expect(output.archivedFileVersionDeclaration).toEqual(trusted ? undefined : claimedVersion)
  expect(output.description).toContain(trusted ? 'fileVersion matches the captured builtin read_file receipt'
    : 'archivedFileVersionDeclaration is an unverified historical declaration, not a trusted file receipt')
  expect(recovered.metadata?.[TOOL_FILE_EVIDENCE_KEY]).toBeUndefined()
})

it('finds exact old evidence after compaction and restart, without exposing another session or tenant', async () => {
  await history.append({ id: 'early-decision', role: 'user', content: 'Settlement reference: amber-7319; preserve integer cents.', metadata: { turnId: 'early-turn' } }, scope)
  for (let i = 0; i < 20; i++) await history.append({ id: `later-${i}`, role: 'assistant', content: 'continued development' }, scope)
  await history.compress(scope, async () => 'The project uses a settlement reference.', 4)
  await history.append({ id: 'other-session', role: 'user', content: 'Settlement reference: PRIVATE-B' }, { ...scope, sessionId: 'private-session' })
  await history.append({ id: 'other-tenant', role: 'user', content: 'Settlement reference: PRIVATE-C' }, { ...scope, tenantId: 'private-tenant' })
  const restarted = new JSONLConversationHistory()
  const result = await searchHistoryTool.execute({ query: 'settlement reference' }, { ...context(), history: restarted })
  expect(result.success).toBe(true)
  const data = JSON.parse(result.output)
  expect(data.totalMatches).toBe(1)
  expect(data.messages[0]).toMatchObject({ messageId: 'early-decision', turnId: 'early-turn', content: 'Settlement reference: amber-7319; preserve integer cents.' })
  expect(result.output).not.toContain('PRIVATE')
  expect((await restarted.getFullHistory(scope)).some(message => message.id === 'early-decision')).toBe(false)
})

it('folds explicit edits and deletions, recovers micro-compacted output, and honors clear', async () => {
  await history.append({ id: 'edited', role: 'user', content: 'old policy' }, scope)
  await history.append({ id: 'deleted', role: 'assistant', content: 'evidence removed' }, scope)
  await history.append({ id: 'tool-evidence', role: 'tool', content: 'exact evidence '.repeat(100), toolCallId: 'run' }, scope)
  for (let i = 0; i < 12; i++) await history.append({ id: `tail-${i}`, role: 'assistant', content: 'work' }, scope)
  await history.updateMessageContent('edited', scope.tenantId, 'current policy', 2)
  await history.deleteMessage('deleted', scope.tenantId)
  await history.microCompactToolResults(scope, { keepRecent: 2, maxChars: 64 })
  expect((await history.searchArchive(scope, { query: 'old policy' })).totalMatches).toBe(0)
  expect((await history.searchArchive(scope, { query: 'current policy' })).messages.map(message => message.id)).toEqual(['edited'])
  expect((await history.searchArchive(scope, { query: 'evidence' })).messages.map(message => message.id)).toEqual(['tool-evidence'])
  expect((await history.searchArchive(scope, { messageId: 'tool-evidence' })).messages[0].content).toBe('exact evidence '.repeat(100))
  await history.clear(scope)
  expect((await history.searchArchive(scope, { query: 'policy' })).messages).toEqual([])
})

it('paginates all matches and retrieves long original text in bounded output pages', async () => {
  for (let i = 0; i < 27; i++) await history.append({ id: `match-${i}`, role: 'user', content: `Milestone ${i}` }, scope)
  const ids: string[] = []
  let offset: number | null = 0
  while (offset !== null) {
    const result = await searchHistoryTool.execute({ query: 'Milestone', offset, limit: 10 }, context())
    const data = JSON.parse(result.output)
    expect(data.totalMatches).toBe(27)
    ids.push(...data.messages.map((message: any) => message.messageId)); offset = data.nextOffset
  }
  expect(ids).toEqual(Array.from({ length: 27 }, (_, i) => `match-${i}`))
  const text = 'long original '.repeat(2500) + 'TAIL_EXACT_VALUE=42'
  await history.append({ id: 'long', role: 'user', content: text }, scope)
  let contentOffset: number | null = 0, reconstructed = '', pages = 0
  while (contentOffset !== null) {
    const result = await searchHistoryTool.execute({ messageId: 'long', contentOffset }, context())
    expect(result.output.length).toBeLessThanOrEqual(getToolOutputLimit(undefined, context()))
    const data = JSON.parse(result.output)
    expect(data.messages[0].content.length).toBeLessThanOrEqual(MAX_HISTORY_CONTENT_CHARS)
    reconstructed += data.messages[0].content; contentOffset = data.messages[0].nextContentOffset; pages++
  }
  expect(pages).toBeGreaterThan(1)
  expect(reconstructed).toBe(text)
})

it('serves up to 16,000 chars per page when budget permits and fits strictly inside bounded output budgets', async () => {
  const payload = 'abcdefghij'.repeat(2000) // 20,000 chars
  await history.append({ id: 'big-tool', role: 'tool', toolName: 'execute_cmd', toolCallId: 'cmd-1', content: payload }, scope)
  const codeCtx = { ...context(), toolProfile: 'code' as const }
  const codePage = await searchHistoryTool.execute({ messageId: 'big-tool' }, codeCtx)
  expect(codePage.success).toBe(true)
  expect(codePage.output.length).toBeLessThanOrEqual(getToolOutputLimit('code', codeCtx))
  const codeData = JSON.parse(codePage.output)
  expect(codeData.messages[0]).toMatchObject({ messageId: 'big-tool', toolName: 'execute_cmd', toolCallId: 'cmd-1', contentOffset: 0, contentChars: 20_000, nextContentOffset: 16_000 })
  expect(codeData.messages[0].content.length).toBe(MAX_HISTORY_CONTENT_CHARS)

  // Under a tight general budget (e.g. OSM=off or explicit 4,000 cap), serialized JSON stays valid and <= limit.
  const tightCtx = boundedToolContext(context(), 4_000)
  let offset: number | null = 0, rebuilt = '', pageCount = 0
  while (offset !== null) {
    const res = await searchHistoryTool.execute({ messageId: 'big-tool', contentOffset: offset }, tightCtx)
    expect(res.success).toBe(true)
    expect(res.output.length).toBeLessThanOrEqual(4_000)
    const parsed = JSON.parse(res.output)
    rebuilt += parsed.messages[0].content
    offset = parsed.messages[0].nextContentOffset
    pageCount++
    expect(pageCount).toBeLessThan(20)
  }
  expect(rebuilt).toBe(payload)
})

it('batch-reads multiple messageIds in request order, isolates missing/foreign IDs, and distributes shared budget', async () => {
  await history.append({ id: 'short-1', role: 'tool', toolName: 'execute_cmd', toolCallId: 'c1', content: 'SHORT_OK_1' }, scope)
  await history.append({ id: 'long-2', role: 'tool', toolName: 'subagent_wait', toolCallId: 'c2', content: 'L'.repeat(6_000) }, scope)
  await history.append({ id: 'long-3', role: 'assistant', content: 'A'.repeat(6_000) }, scope)
  await history.append({ id: 'deleted-id', role: 'user', content: 'REMOVED_SECRET' }, scope)
  await history.deleteMessage('deleted-id', scope.tenantId)
  await history.append({ id: 'foreign-id', role: 'user', content: 'OTHER_SESSION_SECRET' }, { ...scope, sessionId: 'other-session' })

  const read = vi.spyOn(history, 'searchArchive')
  const codeCtx = { ...context(), toolProfile: 'code' as const }
  const batch = await searchHistoryTool.execute({
    messageIds: ['long-3', 'short-1', 'long-3', 'deleted-id', 'foreign-id', 'nonexistent', 'long-2'],
  }, codeCtx)
  expect(batch.success).toBe(true)
  expect(read).toHaveBeenCalledTimes(1)
  expect(batch.output).not.toContain('REMOVED_SECRET')
  expect(batch.output).not.toContain('OTHER_SESSION_SECRET')
  const parsed = JSON.parse(batch.output)
  expect(parsed.messages.map((m: any) => m.messageId)).toEqual(['long-3', 'short-1', 'long-2'])
  expect(parsed.messages[1]).toMatchObject({ messageId: 'short-1', toolName: 'execute_cmd', toolCallId: 'c1', content: 'SHORT_OK_1', nextContentOffset: null })
  expect(parsed.messages[2]).toMatchObject({ messageId: 'long-2', toolName: 'subagent_wait', toolCallId: 'c2', contentChars: 6_000, nextContentOffset: null })
  expect(parsed.missingMessageIds).toEqual(['deleted-id', 'foreign-id', 'nonexistent'])
  expect(parsed.totalMatches).toBe(3)
  expect(parsed.nextOffset).toBeNull()

  // Tight budget: short-1 gets its full 10 chars and unused quota flows to long-2 & long-3; every item retains metadata.
  const tightCtx = boundedToolContext(context(), 3_000)
  const tight = await searchHistoryTool.execute({ messageIds: ['short-1', 'long-2', 'long-3'] }, tightCtx)
  expect(tight.success).toBe(true)
  expect(tight.output.length).toBeLessThanOrEqual(3_000)
  const tightData = JSON.parse(tight.output)
  expect(tightData.messages).toHaveLength(3)
  expect(tightData.messages[0]).toMatchObject({ messageId: 'short-1', content: 'SHORT_OK_1', nextContentOffset: null })
  expect(tightData.messages[1].content.length).toBeGreaterThan(500)
  expect(tightData.messages[1].nextContentOffset).toBe(tightData.messages[1].content.length)
  expect(tightData.messages[2].content.length).toBeGreaterThan(500)
  expect(tightData.messages[2].nextContentOffset).toBe(tightData.messages[2].content.length)
})

it.each([
  { query: 'policy', sessionId: 'private' },
  { query: 'policy', tenantId: 'private' },
  { query: 'policy', limit: 0 },
  { query: 'policy', offset: -1 },
  { query: 'policy', offset: '0' },
  { messageIds: [] },
  { messageIds: Array.from({ length: 17 }, (_, i) => `id-${i}`) },
  { messageIds: ['a', ''] },
  { messageIds: ['a'], query: 'x' },
  { messageIds: ['a'], messageId: 'b' },
  { messageIds: ['a'], contentOffset: 10 },
  { messageIds: ['a'], offset: 0 },
  { messageIds: ['a'], limit: 2 },
  { messageIds: ['a'], imageIndex: 0 },
  { messageIds: ['a'], toolArguments: true },
  { messageIds: ['a'], sessionId: 'other' },
  {},
  null,
])('rejects scope injection and invalid input %# before reading storage', async args => {
  const read = vi.spyOn(history, 'searchArchive')
  const result = await searchHistoryTool.execute(args, context())
  expect(result.success).toBe(false)
  expect(read).not.toHaveBeenCalled()
})

it.each(['../private-tenant/known-session', '..\\private-tenant\\known-session', 'D:\\private', '..', 'default.', 'CON', 'null\u0000suffix'])('rejects unsafe executing session identifiers without reading another tenant %#', async sessionId => {
  await history.append({ id: 'private', role: 'user', content: 'PRIVATE_TENANT_SECRET' }, { tenantId: 'private-tenant', sessionId: 'known-session' })
  const result = await searchHistoryTool.execute({ query: 'PRIVATE' }, { ...context(), sessionId })
  expect(result.success).toBe(false)
  expect(result.output).not.toContain('PRIVATE_TENANT_SECRET')
  await expect(history.getArchive({ ...scope, tenantId: sessionId })).rejects.toThrow(/path segment/)
})
