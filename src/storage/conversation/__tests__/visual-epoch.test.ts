import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import * as fs from 'node:fs/promises'
vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof import('node:fs/promises')>()
  return { ...original, rename: vi.fn(original.rename) }
})
import { createConversationHistory } from '../factory.js'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VisualReceipt } from '../../../core/agent-loop/visual-receipt.js'
import { closeDb, getDb, initDb } from '../../sqlite/db.js'
import { rootRunStore } from '../../root-runs/index.js'
import { SQLiteConversationHistory } from '../history.js'
import { JSONLConversationHistory } from '../jsonl-history.js'

const root = path.resolve('.e2e-tmp/visual-epoch')
const key = 'a'.repeat(64)
const receipt: VisualReceipt = { v: 1, request: 'b'.repeat(64), stage: 'confirmed',
  images: [{ source: key, original: key, variant: key, precision: 'original', exact: true }] }
const stale = { code: 'VISUAL_STALE' }
let dir: string, ctx: { tenantId: string; sessionId: string }
type Guard = { epoch: number; rootRunId: string; attemptId?: string; assertCurrent(): void }

beforeEach(async () => {
  await mkdir(root, { recursive: true })
  dir = await mkdtemp(path.join(root, 'sample-'))
  ctx = { tenantId: path.basename(dir), sessionId: 'synthetic' }
  for (const name of ['DATA_DIR', 'AETHER_ASSOCIATED_DB', 'AETHER_HISTORY_DATA_DIR']) vi.stubEnv(name, path.join(dir, 'fixture.db'))
  vi.stubEnv('AETHER_SQLITE_SCHEMA', 'full')
  await closeDb(); await initDb()
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.mocked(fs.rename).mockImplementation((await vi.importActual<typeof fs>('node:fs/promises')).rename)
  await closeDb(); vi.unstubAllEnvs()
  if (path.dirname(dir) === root && path.basename(dir).startsWith('sample-')) await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

async function authority(epoch: number): Promise<Guard> {
  const run = await rootRunStore.create(ctx.tenantId, ctx.sessionId, 'fixture', [], {})
  return { epoch, rootRunId: run.runId, attemptId: run.attemptId, assertCurrent: vi.fn() }
}

describe.each(['sqlite', 'jsonl'] as const)('%s visual generation fence', backend => {
  const create = () => backend === 'sqlite' ? new SQLiteConversationHistory() : new JSONLConversationHistory()
  it.each(['clear', 'truncate'])('rejects old readers and writers after %s and restart', async action => {
    const store = create()
    const epoch = await store.visualEpoch(ctx)
    const other = { ...ctx, sessionId: 'independent' }
    const independent = await store.visualEpoch(other)
    const guard = await authority(epoch)
    await store.append({ id: 'old', role: 'user', content: 'fixture' }, ctx)
    await store.appendVisual(ctx, key, receipt, guard)
    expect(await store.readVisual(ctx, key, guard)).toEqual([receipt])
    expect(guard.assertCurrent).toHaveBeenCalled()
    if (action === 'clear') await store.clear(ctx, { tombstone: false })
    else await store.deleteMessagesAfterId(0, ctx.sessionId, ctx.tenantId)
    await closeDb(); await initDb()
    const reopened = create()
    expect(await reopened.visualEpoch(ctx)).toBeGreaterThan(epoch)
    expect(await reopened.visualEpoch(other)).toBe(independent)
    expect(await reopened.getFullHistory(ctx)).toEqual([])
    expect(await reopened.readVisual(ctx, key)).toEqual([])
    await expect(reopened.readVisual(ctx, key, guard)).rejects.toMatchObject(stale)
    await expect(reopened.appendVisual(ctx, key, receipt, guard)).rejects.toMatchObject(stale)
    expect(await reopened.readVisual(ctx, key)).toEqual([])
  })

  it('rejects revoked local authority before publishing', async () => {
    const store = create()
    const guard = await authority(0)
    guard.assertCurrent = () => { throw Object.assign(new Error('revoked'), stale) }
    await expect(store.appendVisual(ctx, key, receipt, guard)).rejects.toMatchObject(stale)
    expect(await store.readVisual(ctx, key)).toEqual([])
  })

  it('rejects a finished attempt even with an unchanged attempt ID', async () => {
    const store = create()
    const guard = await authority(await store.visualEpoch(ctx))
    await store.appendVisual(ctx, key, receipt, guard)
    await getDb().execute({ sql: `UPDATE root_runs SET state=json_set(state,'$.status','completed') WHERE tenant_id=? AND run_id=?`,
      args: [ctx.tenantId, guard.rootRunId] })
    await expect(store.appendVisual(ctx, key, receipt, guard)).rejects.toMatchObject(stale)
    await expect(store.readVisual(ctx, key, guard)).rejects.toMatchObject(stale)
    expect(await store.readVisual(ctx, key)).toEqual([receipt])
  })

  it('checks local authority again before commit or rename', async () => {
    const store = create()
    const guard = await authority(await store.visualEpoch(ctx))
    let checks = 0
    guard.assertCurrent = () => { if (++checks > 1) throw new Error('revoked') }
    await expect(store.appendVisual(ctx, key, receipt, guard)).rejects.toMatchObject(stale)
    expect(await store.readVisual(ctx, key)).toEqual([])
  })

  it('does not trust the callback alone when the persisted attempt changed', async () => {
    const store = create()
    const guard = await authority(0)
    const result = await getDb().execute({ sql: `UPDATE root_runs SET state=json_set(state,'$.attemptId','replacement') WHERE tenant_id=? AND run_id=?`,
      args: [ctx.tenantId, guard.rootRunId] })
    expect(result.rowsAffected).toBe(1)
    await expect(store.readVisual(ctx, key, guard)).rejects.toMatchObject(stale)
    await expect(store.appendVisual(ctx, key, receipt, guard)).rejects.toMatchObject(stale)
    expect(await store.readVisual(ctx, key)).toEqual([])
  })
})

describe.each(['direct', 'factory'])('%s SQLite concurrent publication', mode => {
  function create() {
    vi.stubEnv('HISTORY_BACKEND', 'sqlite')
    return mode === 'direct' ? new SQLiteConversationHistory() : createConversationHistory() as SQLiteConversationHistory
  }

  it('shares a transaction without acknowledging before commit or skipping any live checks', async () => {
    const store = create(), guard = await authority(await store.visualEpoch(ctx))
    const db = getDb(), begin = db.transaction.bind(db)
    let release!: () => void, entered!: () => void
    const paused = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const transactions = vi.spyOn(db, 'transaction').mockImplementation(async (mode?: import('@libsql/client').TransactionMode) => {
      const tx = await begin(mode), commit = tx.commit.bind(tx)
      vi.spyOn(tx, 'commit').mockImplementation(async () => { entered(); await gate; await commit() })
      return tx
    })
    const events = Array.from({ length: 4 }, (_, i) => ({ ...receipt, request: String(i).repeat(64) }))
    const ack = vi.fn()
    const writes = Promise.all(events.map(event => store.appendVisual(ctx, key, event, guard).then(ack)))
    try { await Promise.race([paused, writes]); expect(ack).not.toHaveBeenCalled() } finally { release() }
    await writes
    expect(transactions).toHaveBeenCalledTimes(1)
    expect(guard.assertCurrent).toHaveBeenCalledTimes(8)
    expect(await store.readVisual(ctx, key, guard)).toEqual(events)
  })

  it('undoes trimming and stale inserts without losing valid siblings or crossing reads', async () => {
    const store = create(), guard = await authority(await store.visualEpoch(ctx))
    const initial = Array.from({ length: 32 }, (_, i) => ({ ...receipt, request: i.toString(16).padStart(64, '0') }))
    await Promise.all(initial.map(event => store.appendVisual(ctx, key, event, guard)))
    let checks = 0
    const revoked = { ...guard, assertCurrent: () => { if (++checks > 1) throw new Error('expired') } }
    const sent = { ...receipt, stage: 'sent' as const }
    const writes = Promise.allSettled([store.appendVisual(ctx, key, receipt, guard),
      store.appendVisual(ctx, key, { ...receipt, stage: 'rejected' }, revoked),
      store.appendVisual(ctx, key, receipt, { ...guard, attemptId: 'stale' }),
      store.appendVisual(ctx, key, sent, guard)])
    const read = store.readVisual(ctx, key, guard)
    const last = store.appendVisual(ctx, key, receipt, guard)
    expect(await writes).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: stale },
      { status: 'rejected', reason: stale }, { status: 'fulfilled' }])
    expect(await read).toEqual([...initial.slice(2), receipt, sent])
    await last
    expect(await store.readVisual(ctx, key)).toEqual([...initial.slice(3), receipt, sent, receipt])
  })
})

describe.each(['direct', 'factory'])('%s JSONL concurrent publication', mode => {
  function create() {
    vi.stubEnv('HISTORY_BACKEND', 'jsonl')
    return mode === 'direct' ? new JSONLConversationHistory() : createConversationHistory() as JSONLConversationHistory
  }
  it('publishes four receipts only once and acknowledges none before rename', async () => {
    const store = create()
    const guard = await authority(await store.visualEpoch(ctx))
    const transaction = vi.spyOn(getDb(), 'transaction')
    const { rename: publish } = await vi.importActual<typeof fs>('node:fs/promises')
    let release!: () => void, entered!: () => void
    const paused = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const renames = vi.mocked(fs.rename).mockClear().mockImplementation(async (from, to) => {
      entered(); await gate; return publish(from, to)
    })
    const events = Array.from({ length: 4 }, (_, i) => ({ ...receipt, request: String(i).repeat(64) }))
    const ack = vi.fn()
    const writes = Promise.all(events.map(event => store.appendVisual(ctx, key, event, guard).then(ack)))
    try { await Promise.race([paused, writes]); expect(ack).not.toHaveBeenCalled() } finally { release() }
    await writes
    expect(renames).toHaveBeenCalledTimes(1)
    expect(transaction).toHaveBeenCalledTimes(1)
    expect(guard.assertCurrent).toHaveBeenCalledTimes(8)
    expect(await store.readVisual(ctx, key, guard)).toEqual(events)
  })

  it('isolates revocation at publication, old attempts and read barriers', async () => {
    const store = create()
    const guard = await authority(await store.visualEpoch(ctx))
    let checks = 0
    const revoked = { ...guard, assertCurrent: () => { if (++checks > 1) throw new Error('expired') } }
    const sent = { ...receipt, stage: 'sent' as const }
    const writes = Promise.allSettled([store.appendVisual(ctx, key, receipt, guard),
      store.appendVisual(ctx, key, { ...receipt, stage: 'rejected' }, revoked),
      store.appendVisual(ctx, key, receipt, { ...guard, attemptId: 'stale' }),
      store.appendVisual(ctx, key, sent, guard)])
    const read = store.readVisual(ctx, key, guard)
    const last = store.appendVisual(ctx, key, receipt, guard)
    expect(await writes).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: stale },
      { status: 'rejected', reason: stale }, { status: 'fulfilled' }])
    expect(await read).toEqual([receipt, sent])
    await last
    expect(await store.readVisual(ctx, key)).toEqual([receipt, sent, receipt])
  })

  it('reports failed publication to every affected caller and recovers on the next batch', async () => {
    const store = create()
    await store.appendVisual(ctx, key, receipt)
    vi.mocked(fs.rename).mockRejectedValueOnce(new Error('synthetic failure'))
    const result = await Promise.allSettled([store.appendVisual(ctx, key, receipt), store.appendVisual(ctx, key, receipt)])
    expect(result.map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(await store.readVisual(ctx, key)).toEqual([receipt])
    await store.appendVisual(ctx, key, receipt)
    expect(await store.readVisual(ctx, key)).toEqual([receipt, receipt])
  })
})

it('SQLite failure deleting retired receipts cannot roll back authoritative clear', async () => {
  const store = new SQLiteConversationHistory()
  await store.append({ id: 'old', role: 'user', content: 'synthetic' }, ctx)
  await store.appendVisual(ctx, key, receipt)
  await getDb().execute(`CREATE TRIGGER keep_old BEFORE DELETE ON conversation_visual_log BEGIN SELECT RAISE(ABORT, 'fixture'); END`)
  await store.clear(ctx, { tombstone: false })
  expect(await store.getFullHistory(ctx)).toEqual([])
  expect(await store.readVisual(ctx, key)).toEqual([])
  expect((await getDb().execute('SELECT 1 FROM conversation_visual_log')).rows.length).toBe(1)
})

it('JSONL writer times out on a held file lease without blocking truncate or reviving retired receipts', async () => {
  const store = new JSONLConversationHistory()
  const guard = await authority(await store.visualEpoch(ctx))
  await store.append({ id: 'old', role: 'user', content: 'synthetic' }, ctx)
  await store.appendVisual(ctx, key, receipt, guard)
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const lock = new DatabaseSync(path.join(dir, '.visual-lock.db'))
  try {
    lock.exec('BEGIN IMMEDIATE')
    await expect(store.appendVisual(ctx, key, receipt, guard)).rejects.toMatchObject({ code: 'VISUAL_BUSY' })
    await store.deleteMessagesAfterId(0, ctx.sessionId, ctx.tenantId)
    expect(await store.getFullHistory(ctx)).toEqual([])
    expect(await store.readVisual(ctx, key)).toEqual([])
    expect(await readdir(path.join(dir, '.visual-log'))).toHaveLength(1)
  } finally { lock.close() }
  await expect(store.appendVisual(ctx, key, receipt, guard)).rejects.toMatchObject(stale)
  await store.appendVisual(ctx, key, { ...receipt, stage: 'sent' })
  expect(await store.readVisual(ctx, key)).toEqual([{ ...receipt, stage: 'sent' }])
})

it('JSONL clear succeeds despite unavailable sidecar; restoring stale files cannot revive receipts', async () => {
  const store = new JSONLConversationHistory()
  await store.append({ id: 'old', role: 'user', content: 'synthetic' }, ctx)
  await store.appendVisual(ctx, key, receipt)
  const folder = path.join(dir, '.visual-log'), saved = path.join(dir, 'saved')
  expect(await readdir(folder)).toHaveLength(1)
  await rename(folder, saved)
  await writeFile(folder, 'unavailable')
  await store.clear(ctx, { tombstone: false })
  await rm(folder); await rename(saved, folder)
  await closeDb(); await initDb()
  const reopened = new JSONLConversationHistory()
  expect(await reopened.getFullHistory(ctx)).toEqual([])
  expect(await reopened.readVisual(ctx, key)).toEqual([])
  await reopened.appendVisual(ctx, key, { ...receipt, stage: 'attempt' })
  expect(await reopened.readVisual(ctx, key)).toEqual([{ ...receipt, stage: 'attempt' }])
})
