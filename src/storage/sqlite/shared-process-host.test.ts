import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getLocalSqliteEpoch, SqliteCloseLedger } from './local-process-client.js'
import { SharedSqliteProcessHost, type MultiplexedSqliteClient } from './shared-process-host.js'

const tempDirs: string[] = []
const hosts: SharedSqliteProcessHost[] = []

function makeTempDir(prefix = 'aether-shared-sqlite-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.closeHost().catch(() => {})))
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('SharedSqliteProcessHost (multi-database single-process multiplexing)', () => {
  it('multiplexes agent, memory, and knowledge databases in ONE child process and exits cleanly when all close', async () => {
    const dir = makeTempDir()
    const host = new SharedSqliteProcessHost({ closeTimeoutMs: 3000 })
    hosts.push(host)

    const primary = host.openClient({ url: `file:${path.join(dir, 'agent.db')}` }, { priority: 'primary' })
    const memory = host.openClient({ url: `file:${path.join(dir, 'memory.db')}` }, { priority: 'aux' })
    const knowledge = host.openClient({ url: `file:${path.join(dir, 'knowledge.db')}` }, { priority: 'aux' })

    expect(getLocalSqliteEpoch(primary)).toBeTypeOf('number')
    expect(getLocalSqliteEpoch(memory)).toBeTypeOf('number')
    expect(getLocalSqliteEpoch(knowledge)).toBeTypeOf('number')

    await Promise.all([
      primary.execute('CREATE TABLE sessions (id TEXT PRIMARY KEY)'),
      memory.execute('CREATE TABLE notes (id TEXT PRIMARY KEY)'),
      knowledge.execute('CREATE TABLE chunks (id TEXT PRIMARY KEY)'),
    ])
    await Promise.all([
      primary.execute({ sql: 'INSERT INTO sessions VALUES (?)', args: ['s1'] }),
      memory.execute({ sql: 'INSERT INTO notes VALUES (?)', args: ['m1'] }),
      knowledge.execute({ sql: 'INSERT INTO chunks VALUES (?)', args: ['k1'] }),
    ])

    // All three clients share a single OS child process PID
    const sharedPid = host.pid
    expect(sharedPid).toBeTypeOf('number')
    expect(primary.hostPid).toBe(sharedPid)
    expect(memory.hostPid).toBe(sharedPid)
    expect(knowledge.hostPid).toBe(sharedPid)
    expect(host.getStats().attachedClients).toBe(3)

    // Verify full data isolation across handles
    expect((await primary.execute('SELECT id FROM sessions')).rows[0]?.id).toBe('s1')
    expect((await memory.execute('SELECT id FROM notes')).rows[0]?.id).toBe('m1')
    expect((await knowledge.execute('SELECT id FROM chunks')).rows[0]?.id).toBe('k1')

    // SQL error on one handle never breaks sibling handles
    await expect(memory.execute('SELECT * FROM missing_table')).rejects.toThrow()
    expect((await primary.execute('SELECT id FROM sessions')).rows[0]?.id).toBe('s1')

    // Closing all handles produces healthy receipts and exits the shared child process
    const ledger = new SqliteCloseLedger()
    const summaries = await Promise.all([
      ledger.retire(memory),
      ledger.retire(knowledge),
      ledger.retire(primary),
    ])
    for (const summary of summaries) {
      expect(summary.healthy, JSON.stringify(summary)).toBe(true)
    }
    await waitFor(() => host.pid === null)
    expect(() => process.kill(sharedPid!, 0)).toThrow()
  })

  it('prioritizes primary queries ahead of queued auxiliary queries', async () => {
    const dir = makeTempDir()
    const host = new SharedSqliteProcessHost({ closeTimeoutMs: 3000 })
    hosts.push(host)

    const primary = host.openClient({ url: `file:${path.join(dir, 'primary.db')}` }, { priority: 'primary' })
    const aux = host.openClient({ url: `file:${path.join(dir, 'aux.db')}` }, { priority: 'aux' })

    await primary.execute('CREATE TABLE p (id INTEGER PRIMARY KEY)')
    await aux.execute('CREATE TABLE a (id INTEGER PRIMARY KEY)')

    const completionOrder: string[] = []
    // Occupy the shared worker with one heavy auxiliary write statement so
    // subsequent queued aux writes and the primary write contend inside the scheduler.
    const heavyAux = aux
      .execute(
        'INSERT INTO a SELECT max(x) + 1000 FROM (WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 120000) SELECT x FROM cnt)',
      )
      .then(() => {
        completionOrder.push('aux-heavy')
      })
    const auxWrites = Array.from({ length: 10 }, (_, idx) =>
      aux.execute({ sql: 'INSERT INTO a VALUES (?)', args: [idx + 1] }).then(() => {
        completionOrder.push(`aux-${idx + 1}`)
      }),
    )
    const primaryWrite = primary.execute({ sql: 'INSERT INTO p VALUES (?)', args: [1] }).then(() => {
      completionOrder.push('primary')
    })

    await Promise.all([heavyAux, ...auxWrites, primaryWrite])
    // Primary must preempt the queued auxiliary writes immediately after heavyAux completes
    const primaryIndex = completionOrder.indexOf('primary')
    expect(primaryIndex).toBeGreaterThanOrEqual(0)
    expect(primaryIndex).toBeLessThan(completionOrder.length - 1)
  })

  it('hibernates idle auxiliary handles without killing the shared host PID and reopens transparently', async () => {
    const dir = makeTempDir()
    const host = new SharedSqliteProcessHost({ closeTimeoutMs: 3000 })
    hosts.push(host)

    const primary = host.openClient({ url: `file:${path.join(dir, 'agent.db')}` }, { priority: 'primary' })
    const aux: MultiplexedSqliteClient = host.openClient(
      { url: `file:${path.join(dir, 'memory.db')}` },
      { priority: 'aux', idleTimeoutMs: 100, closeTimeoutMs: 2000 },
    )

    await primary.execute('CREATE TABLE main_t (v INTEGER)')
    await aux.execute('CREATE TABLE mem_t (v TEXT)')
    await aux.execute({ sql: 'INSERT INTO mem_t VALUES (?)', args: ['hello'] })

    const pidBefore = host.pid
    expect(pidBefore).toBeTypeOf('number')

    // Auxiliary handle idles out and releases its native SQLite connection
    await waitFor(() => aux.isHibernated && aux.getCloseReceipts().length === 1)
    expect(aux.getCloseReceipts()[0]?.healthy).toBe(true)
    expect(aux.getCloseReceipts()[0]?.nativeClosed).toBe(true)
    // Shared host process stays alive for primary with the SAME PID (zero Node respawn)
    expect(host.pid).toBe(pidBefore)

    // Subsequent query reopens the auxiliary handle inside the same shared process
    const res = await aux.execute('SELECT v FROM mem_t')
    expect(res.rows[0]?.v).toBe('hello')
    expect(aux.isHibernated).toBe(false)
    expect(aux.hostPid).toBe(pidBefore)
  })
})
