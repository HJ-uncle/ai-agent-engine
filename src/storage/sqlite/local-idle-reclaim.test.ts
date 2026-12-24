import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalSqliteProcessClient, SqliteCloseLedger } from './local-process-client.js'

const tempDirs: string[] = []
const owned: LocalSqliteProcessClient[] = []

const childOf = (db: LocalSqliteProcessClient): ChildProcess =>
  (db as unknown as { child: ChildProcess }).child

function makeTempDb(name = 'aux.db'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aether-sqlite-idle-'))
  tempDirs.push(dir)
  return path.join(dir, name)
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

afterEach(async () => {
  await Promise.all(owned.splice(0).map(db => db.closeWithReceipt().catch(() => {})))
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('LocalSqliteProcessClient idle reclamation', () => {
  it('gracefully retires idle on-disk child process with healthy close receipt and transparently respawns on next query', async () => {
    const db = new LocalSqliteProcessClient(
      { url: `file:${makeTempDb()}` },
      { idleTimeoutMs: 120, closeTimeoutMs: 2000 }
    )
    owned.push(db)

    await db.execute('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)')
    await db.execute({ sql: 'INSERT INTO items (id, label) VALUES (?, ?)', args: [1, 'persisted'] })
    const firstPid = childOf(db).pid
    expect(firstPid).toBeTypeOf('number')

    // Wait for idle timeout + graceful child exit
    await waitFor(() => db.isHibernated && db.getCloseReceipts().length === 1)
    expect(db.closed).toBe(false)
    expect(db.getCloseReceipts()[0]).toMatchObject({
      pid: firstPid,
      requested: true,
      acknowledged: true,
      nativeClosed: true,
      exited: true,
      stdioClosed: true,
      exitCode: 0,
      forcedKill: false,
      healthy: true,
      errors: []
    })
    expect(() => process.kill(firstPid!, 0)).toThrow()

    // Next query transparently respawns a fresh process and reads persisted rows
    const row = await db.execute('SELECT label FROM items WHERE id = 1')
    expect(row.rows[0]?.label).toBe('persisted')
    expect(db.isHibernated).toBe(false)
    expect(childOf(db).pid).not.toBe(firstPid)

    // Explicit close via SqliteCloseLedger stays healthy across both epochs
    const ledger = new SqliteCloseLedger()
    const summary = await ledger.retire(db)
    expect(summary.healthy).toBe(true)
    expect(summary.receipts.length).toBe(2)
  })

  it('never retires while a transaction is active and returns healthy receipt when closed while hibernated', async () => {
    const db = new LocalSqliteProcessClient(
      { url: `file:${makeTempDb('tx.db')}` },
      { idleTimeoutMs: 100, closeTimeoutMs: 2000 }
    )
    owned.push(db)

    await db.execute('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)')
    const tx = await db.transaction('write')
    await tx.execute({ sql: 'INSERT INTO kv VALUES (?, ?)', args: ['a', '1'] })

    // Stay idle longer than idleTimeoutMs while transaction is open
    await new Promise(resolve => setTimeout(resolve, 220))
    expect(db.isHibernated).toBe(false)
    await tx.commit()

    // Once committed, idle timer retires the child
    await waitFor(() => db.isHibernated && db.getCloseReceipts().length === 1)

    // Closing while already hibernated preserves healthy receipt
    const receipt = await db.closeWithReceipt()
    expect(db.closed).toBe(true)
    expect(receipt.healthy).toBe(true)
    expect(receipt.nativeClosed).toBe(true)
  })

  it('disables idle retirement for :memory: databases to prevent data loss', async () => {
    const db = new LocalSqliteProcessClient(
      { url: 'file::memory:' },
      { idleTimeoutMs: 80, closeTimeoutMs: 2000 }
    )
    owned.push(db)

    await db.execute('CREATE TABLE ephemeral (x INTEGER)')
    await db.execute('INSERT INTO ephemeral VALUES (42)')
    await new Promise(resolve => setTimeout(resolve, 180))
    expect(db.isHibernated).toBe(false)
    const res = await db.execute('SELECT x FROM ephemeral')
    expect(res.rows[0]?.x).toBe(42)
  })
})
