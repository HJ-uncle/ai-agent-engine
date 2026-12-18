import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext, Message } from '../../../core/agent-context/types.js'
import { VisualContext } from '../../../core/agent-loop/visual-context.js'
import { projectHistoricalImages, collectRequestImageStats } from '../../../core/agent-loop/image-history.js'
import { VisualJournal, type VisualReceipt } from '../../../core/agent-loop/visual-receipt.js'
import { closeDb, getDb, initDb } from '../../sqlite/db.js'
import { SQLiteConversationHistory } from '../history.js'
import { JSONLConversationHistory } from '../jsonl-history.js'

const root = path.resolve('.e2e-tmp/visual-log')
let dir: string
const ctx = { tenantId: 'private-tenant', sessionId: 'private-session' }
const key = 'a'.repeat(64), other = 'b'.repeat(64)
function event(i: number): VisualReceipt {
  const stage = (['attempt', 'sent', 'confirmed', 'rejected'] as const)[i % 4]
  return { v: 1, request: i.toString(16).padStart(64, '0'), stage,
    images: [{ source: 'c'.repeat(64), original: 'd'.repeat(64), variant: 'e'.repeat(64), precision: 'standard', exact: false }] }
}

beforeEach(async () => {
  await mkdir(root, { recursive: true })
  dir = await mkdtemp(path.join(root, 'sample-'))
  const db = path.join(dir, 'synthetic.db')
  for (const name of ['DATA_DIR', 'AETHER_ASSOCIATED_DB', 'AETHER_HISTORY_DATA_DIR']) vi.stubEnv(name, db)
  vi.stubEnv('AETHER_SQLITE_SCHEMA', 'full')
  await closeDb()
  await initDb()
})
afterEach(async () => {
  await closeDb()
  vi.unstubAllEnvs()
  if (path.dirname(dir) === root && path.basename(dir).startsWith('sample-')) await rm(dir, { recursive: true, maxRetries: 4 })
})

describe.each(['sqlite', 'jsonl'] as const)('%s private visual log', backend => {
  const create = () => backend === 'sqlite' ? new SQLiteConversationHistory() : new JSONLConversationHistory()
  it('reopens a task with distinct confirmed, unknown and rejected deliveries, never a pixel source', async () => {
    vi.stubEnv('AETHER_IMAGE_CONTEXT_POLICY', 'adaptive')
    const task = { rootRunId: 'root', turnId: 'turn' }
    const open = (history: ReturnType<typeof create>, scope = 'model') => VisualJournal.open(
      { ...ctx, ...task, history, modelCaps: { vision: true } } as unknown as AgentContext, scope, true)!
    const history = create()
    const journal = open(history)
    const file = { path: '/private.png', expectedHash: 'sha256:' + 'a'.repeat(64) }
    const url = 'data:image/png;base64,YWJj'
    const user: Message = { role: 'user', id: 'u', content: 'test', createdAt: 1,
      modelInputContent: [{ type: 'image_url', image_url: { url } }],
      metadata: { ...task, initialVisionInput: true, initialVisionImages: [file] } }
    const tool: Message = { role: 'tool', id: 't', toolCallId: 'call', createdAt: 2, metadata: task,
      content: JSON.stringify({ dataUrl: url, hasDataUrl: true, mimeType: 'image/png', fileVersion: {
        ...file, encoding: 'binary-or-non-utf8', utf8Bom: false, lineEnding: 'none' } }) }
    const rejected: Message = { ...tool, id: 'r', toolCallId: 'other', createdAt: 3 }
    for (const msg of [user, tool, rejected]) await history.append(msg, ctx)
    await journal.attempt([user]); await journal.sent(); await journal.confirm()
    await journal.attempt([tool]); await journal.sent()
    await journal.attempt([rejected]); await journal.reject()
    await closeDb(); await initDb()
    const reader = create()
    const messages = await reader.getFullHistory(ctx)
    const visual = new VisualContext()
    await open(reader).restore(messages, visual)
    expect(visual.state(visual.initialId('u', 0))).toBe('presented')
    expect(visual.state('t')).toBe('loaded')
    expect(visual.state('r')).toBe('rejected_413')
    expect(visual.metrics()).toMatchObject({ imageReads: 0, presentedImages: 0 })
    expect(collectRequestImageStats(projectHistoricalImages([rejected], { visual, stable: true }).messages).totalImages).toBe(0)
    const invalid: [string, Message[]][] = [['other', messages], ['model', []], ['model', [{ ...user, modelInputContent: [] }]],
      ['model', [{ ...user, modelInputContent: [{ type: 'image_url', image_url: { url: url + 'AAAA' } }] }]],
      ['model', [{ ...user, metadata: { ...user.metadata, turnId: 'changed' } }]]]
    for (const [scope, input] of invalid) {
      const empty = new VisualContext()
      await open(reader, scope).restore([...input], empty)
      expect(empty.metrics()).toBeUndefined()
    }
  })

  it('serializes independent writers, filters after the session cap, survives reopening and stays out of chat', async () => {
    const a = create(), b = create()
    expect(await a.readVisual(ctx, key)).toEqual([])
    await a.append({ id: 'ordinary', role: 'user', content: 'synthetic' }, ctx)
    const events = Array.from({ length: 36 }, (_, i) => event(i))
    await Promise.all(events.map((receipt, i) => (i % 2 ? a : b).appendVisual(ctx, i % 3 ? key : other, receipt)))
    await closeDb()
    await initDb()
    const reopened = create()
    expect(await reopened.readVisual(ctx, key)).toEqual(events.filter((_, i) => i >= 4 && i % 3))
    expect(await reopened.readVisual(ctx, other)).toEqual(events.filter((_, i) => i >= 4 && !(i % 3)))
    expect(await reopened.readVisual({ ...ctx, tenantId: 'other' }, key)).toEqual([])
    expect(await reopened.readVisual({ ...ctx, sessionId: 'other' }, key)).toEqual([])
    expect((await reopened.getFullHistory(ctx)).map(message => message.content)).toEqual(['synthetic'])
    if (backend === 'jsonl') {
      const folder = path.join(dir, '.visual-log')
      const files = await readdir(folder)
      expect(files).toHaveLength(1)
      expect(files[0]).toMatch(/^[a-f0-9]{64}\.jsonl$/)
      const file = path.join(folder, files[0])
      expect(await readFile(file, 'utf8')).not.toContain('private-')
      if (process.platform !== 'win32') expect((await stat(file)).mode & 0o077).toBe(0)
    }
    await reopened.clear(ctx, { tombstone: false })
    expect(await create().readVisual(ctx, other)).toEqual([])
  })

  it('rejects unsafe keys and image fields; corruption cannot restore a stale confirmation', async () => {
    const history = create()
    await expect(history.appendVisual(ctx, key.toUpperCase(), event(0))).rejects.toThrow()
    await expect(history.readVisual(ctx, '../private')).rejects.toThrow()
    const invalid = event(1)
    invalid.images[0].source = 'data:image/png;base64,PRIVATE'
    await expect(history.appendVisual(ctx, key, invalid)).rejects.toThrow()
    await history.appendVisual(ctx, key, event(2))
    await history.appendVisual(ctx, key, event(3))
    if (backend === 'sqlite') {
      await getDb().execute("UPDATE conversation_visual_log SET line='broken' WHERE seq=(SELECT max(seq) FROM conversation_visual_log)")
    } else {
      const folder = path.join(dir, '.visual-log')
      await writeFile(path.join(folder, (await readdir(folder))[0]), 'broken', { flag: 'a' })
    }
    expect(await create().readVisual(ctx, key)).toEqual([])
    await history.appendVisual(ctx, key, event(4))
    expect(await create().readVisual(ctx, key)).toEqual([event(4)])
  })
})

it('rolls back SQLite insert if trimming fails', async () => {
  const history = new SQLiteConversationHistory()
  for (let i = 0; i < 32; i++) await history.appendVisual(ctx, key, event(i))
  const before = await history.readVisual(ctx, key)
  await getDb().execute(`CREATE TRIGGER deny_trim BEFORE DELETE ON conversation_visual_log BEGIN SELECT RAISE(ABORT, 'trim failure'); END`)
  await expect(history.appendVisual(ctx, key, event(32))).rejects.toThrow()
  expect(await history.readVisual(ctx, key)).toEqual(before)
})
