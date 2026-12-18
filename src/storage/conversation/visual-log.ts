import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Client } from '@libsql/client'
import { visualGeneration, withVisualSnapshot, type VisualGuard } from './visual-epoch.js'
import { createRequire } from 'node:module'
import { parseVisualReceipt, type VisualReceipt } from '../../core/agent-loop/visual-receipt.js'

type Scope = { tenantId: string; sessionId: string }
export const VISUAL_LIMIT = 32
const LIMIT = VISUAL_LIMIT
const MAX_LINE = 12 * 1024
const MAX_LOG = (MAX_LINE + 1) * LIMIT + 128
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

// Do not place session names or untrusted receipt extensions in the private store.
export function visualScope(ctx: Scope): string {
  if (typeof ctx.tenantId !== 'string' || !ctx.tenantId || typeof ctx.sessionId !== 'string' || !ctx.sessionId)
    throw new Error('Invalid visual scope')
  return hash(JSON.stringify([ctx.tenantId, ctx.sessionId]))
}

export function visualKey(key: string): string {
  if (typeof key !== 'string' || !/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid visual key')
  return key
}

export function visualLine(key: string, value: VisualReceipt): string {
  const receipt = parseVisualReceipt(value)
  if (!receipt) throw new Error('Invalid visual receipt')
  return encodeLine(visualKey(key), receipt)
}

function encodeLine(key: string, receipt: VisualReceipt) {
  const { v, request, stage, images } = receipt
  const line = JSON.stringify({ key, receipt: { v, request, stage,
    images: images.map(({ source, original, variant, precision, exact }) => ({ source, original, variant, precision, exact })) } })
  if (line.length > MAX_LINE) throw new Error('Oversized visual receipt')
  return line
}

function selected(lines: string[], key: string): VisualReceipt[] {
  const receipts: VisualReceipt[] = []
  for (const line of lines) {
    try {
      const item = JSON.parse(line)
      if (item.key !== key) continue
      const receipt = parseVisualReceipt(item.receipt)
      if (!receipt || encodeLine(key, receipt) !== line) return []
      receipts.push(receipt)
    } catch { return [] }
  }
  return receipts
}

const schema = `CREATE TABLE IF NOT EXISTS conversation_visual_log (
  scope TEXT NOT NULL, seq INTEGER PRIMARY KEY, line TEXT NOT NULL, digest TEXT NOT NULL)`
const index = 'CREATE INDEX IF NOT EXISTS conversation_visual_scope ON conversation_visual_log(scope, seq)'

export async function cleanupSQLiteVisual(db: Client, scope: string, retired: number) {
  if (!Number.isSafeInteger(retired) || retired < 0) return
  await db.execute({ sql: 'DELETE FROM conversation_visual_log WHERE scope=?', args: [visualGeneration(scope, retired)] }).catch(() => {})
}

// Only adjacent calls on the same connection and scope may join. Reserve the
// transaction synchronously; another visual operation cuts the batch immediately.
type SQLiteGroup = { base: string; items: VisualWrite[]; done: Promise<void> }
const pending = new WeakMap<Client, SQLiteGroup>()
// Only cache successful schema creation; epoch and owner stay transaction-local.
const initialized = new WeakSet<Client>()
export function endSQLiteGroup(db: Client) { pending.delete(db) }

export async function appendSQLiteVisual(db: Client, ctx: Scope, line: string, guard?: VisualGuard): Promise<void> {
  const base = visualScope(ctx)
  let group = pending.get(db)
  if (!group || group.base !== base || group.items.length >= LIMIT) {
    const items: VisualWrite[] = []
    const owner = { tenantId: ctx.tenantId, sessionId: ctx.sessionId }
    const seal = () => { if (pending.get(db)?.items === items) pending.delete(db) }
    const done = withVisualSnapshot(db, owner, base, () => {
      seal()
      return items.map(item => item.guard)
    }, async (tx, scope, check) => {
      const live = authorized(check)
      let valid = items.filter(live)
      const savepoint = valid.length > 1
      const setup = initialized.has(db) ? [] : [schema, index]
      while (valid.length) {
        // A local cancellation during SQL must also undo trimming of older entries.
        // Keep the savepoint until commit; exceptional retries shrink the batch.
        await tx.batch([...setup, ...(savepoint ? ['SAVEPOINT visual_group'] : []), {
          sql: `INSERT INTO conversation_visual_log(scope,line,digest) VALUES ${valid.map(() => '(?,?,?)').join(',')}`,
          args: valid.flatMap(({ line }) => [scope, line, hash(scope + line)]),
        }, {
          sql: `DELETE FROM conversation_visual_log WHERE scope=? AND seq <
            (SELECT seq FROM conversation_visual_log WHERE scope=? ORDER BY seq DESC LIMIT 1 OFFSET ?)`,
          args: [scope, scope, LIMIT - 1],
        }])
        const survivors = valid.filter(live)
        if (survivors.length === valid.length) return
        if (!savepoint) throw valid[0].error
        await tx.batch(['ROLLBACK TO visual_group', 'RELEASE visual_group'])
        valid = survivors
      }
    }).then(() => {
      if (items.some(item => !item.error)) initialized.add(db)
    })
    group = { base, items, done }
    pending.set(db, group)
    // Do not join a later turn while waiting for a busy connection.
    queueMicrotask(seal)
  }
  await joinVisualWrite(group, { line, guard })
}

export async function readSQLiteVisual(db: Pick<Client, 'execute'>, scope: string, key: string): Promise<VisualReceipt[]> {
  const exists = await db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_visual_log'")
  if (!exists.rows.length) return []
  const { rows } = await db.execute({
    sql: `SELECT substr(line,1,?) AS line, substr(digest,1,65) AS digest FROM conversation_visual_log
          WHERE scope=? ORDER BY seq DESC LIMIT ?`, args: [MAX_LINE + 1, scope, LIMIT],
  })
  const lines: string[] = []
  // Keep only the intact suffix newer than the most recent damaged event.
  for (const { line, digest } of rows) {
    if (typeof line !== 'string' || line.length > MAX_LINE || hash(scope + line) !== digest) break
    lines.push(line)
  }
  return selected(lines.reverse(), key)
}

// Outside sessions/: not part of the transcript, search/export, blob marking or migration.
function location(dataPath: string, scope: string) {
  return path.join(path.dirname(dataPath), '.visual-log', `${scope}.jsonl`)
}

async function checkDirectory(file: string) {
  const stat = await lstat(path.dirname(file))
  if (!stat.isDirectory()) throw new Error('Unsafe visual log directory')
}

async function load(file: string, scope: string, locked = false): Promise<string[]> {
  try {
    if (!locked) await checkDirectory(file)
    const stat = await lstat(file)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_LOG) return []
    const handle = await open(file, 'r')
    try {
      // A concurrent publication can replace the directory entry between lstat and open.
      const current = await handle.stat()
      if (!current.isFile() || current.nlink > 1 || current.size > MAX_LOG) return []
      const bytes = Buffer.alloc(current.size)
      if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length) return []
      const text = bytes.toString('utf8')
      const boundary = text.indexOf('\n')
      const body = text.slice(boundary + 1)
      // A torn tail must not resurrect a previous confirmation. Discard the entire cache.
      if (!body.endsWith('\n') || text.slice(0, boundary) !== JSON.stringify({ v: 1, digest: hash(scope + body) })) return []
      const lines = body.slice(0, -1).split('\n')
      return lines.length <= LIMIT && lines.every(line => line.length <= MAX_LINE) ? lines : []
    } finally { await handle.close() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export async function readJSONLVisual(dataPath: string, scope: string, key: string) {
  return selected(await load(location(dataPath, scope), scope), key)
}

// Native SQLite closes immediately even on Windows. Older Node versions use the
// existing libsql client; no native dependency is required at module load time.
async function openLease(file: string) {
  const require = createRequire(import.meta.url)
  let sqlite: { DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void } } | undefined
  try { sqlite = require('node:sqlite') } catch { /* Node < 22.13 */ }
  if (sqlite) {
    const db = new sqlite.DatabaseSync(file)
    return { execute: (sql: string) => db.exec(sql), close: () => db.close() }
  }
  const { createClient } = await import('@libsql/client')
  return createClient({ url: `file:${file.replace(/\\/g, '/')}` })
}

// Process queues cannot serialize another engine. Use SQLite's OS-backed write lease
// on one empty file per history root, never the application DB. No user data, schema,
// stale PID recovery or unlinking the lock inode while another process may own it.
async function mutate(file: string, change: () => Promise<void>, timeout = 750) {
  const mutex = path.join(path.dirname(path.dirname(file)), '.visual-lock.db')
  const [, existing] = await Promise.all([
    checkDirectory(file).catch(async error => {
      if (error.code !== 'ENOENT' || !timeout) throw error
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      await checkDirectory(file)
    }),
    lstat(mutex).catch(error => { if (error.code !== 'ENOENT') throw error }),
  ])
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error('Unsafe visual lock')
  const db = await openLease(mutex)
  try {
    await db.execute('PRAGMA busy_timeout=0')
    const until = performance.now() + timeout
    for (;;) {
      try { await db.execute('BEGIN IMMEDIATE'); break }
      catch (error) {
        const { code, errcode } = error as { code?: string; errcode?: number }
        if (code !== 'SQLITE_BUSY' && errcode !== 5) throw error
        if (performance.now() >= until) throw Object.assign(new Error('Visual log lock timed out'), { code: 'VISUAL_BUSY' })
        await delay(5 + Math.random() * 10)
      }
    }
    try { await change() } finally { await db.execute('ROLLBACK') }
  } finally { db.close() }
}

async function removeIfPresent(file: string) {
  try { await unlink(file) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

export type VisualWrite = { line: string; guard?: VisualGuard; error?: unknown }

function authorized(check: (guard?: VisualGuard) => void) {
  return (item: VisualWrite) => {
    try { check(item.guard); return true }
    catch (error) { item.error = error; return false }
  }
}

export async function joinVisualWrite(group: { items: VisualWrite[]; done: Promise<void> }, item: VisualWrite) {
  group.items.push(item)
  try { await group.done } catch (error) { throw item.error ?? error }
  if (item.error) throw item.error
}

export async function appendJSONLVisual(dataPath: string, db: () => Client, ctx: Scope, batch: VisualWrite[]): Promise<void> {
  const base = visualScope(ctx)
  const target = location(dataPath, base)
  await mutate(target, () => withVisualSnapshot(db(), ctx, base, batch.map(item => item.guard), async (_tx, scope, check) => {
    const live = authorized(check)
    let valid = batch.filter(live)
    if (!valid.length) return
    const file = location(dataPath, scope)
    const temp = `${file}.tmp`
    const lines = await load(file, scope, true)
    // A guard may expire during file I/O. Rebuild from the original lines without
    // revoked entries, rechecking every survivor. Each retry strictly shrinks.
    while (valid.length) {
      const body = [...lines, ...valid.map(item => item.line)].slice(-LIMIT).join('\n') + '\n'
      const header = JSON.stringify({ v: 1, digest: hash(scope + body) })
      try {
        const write = () => writeFile(temp, `${header}\n${body}`, { mode: 0o600, flag: 'wx' })
        try { await write() } catch (error) {
          // Only the lease owner can recover a temp left by an interrupted writer.
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          await removeIfPresent(temp)
          await write()
        }
        const survivors = valid.filter(live)
        if (survivors.length === valid.length) {
          await rename(temp, file)
          return
        }
        valid = survivors
      } catch (error) {
        await removeIfPresent(temp)
        throw error
      }
      await removeIfPresent(temp)
    }
  }))
}

export async function clearJSONLVisual(dataPath: string, scope: string): Promise<void> {
  const file = location(dataPath, scope)
  // This generation is already unreachable. Never wait on a cache lock to delete history.
  await mutate(file, async () => { await removeIfPresent(`${file}.tmp`); await removeIfPresent(file) }, 0).catch(() => {})
}
