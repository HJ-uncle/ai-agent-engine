import { createClient, type Client } from '@libsql/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentContext } from '../../agent-context/index.js'
import { SteerJournal } from '../steer-journal.js'

const ctx = { tenantId: 'tenant', sessionId: 'session', rootRunId: 'root' } as AgentContext
const item = { clientMessageId: 'id', deliveryId: 'delivery', message: '正文', attachments: [{ name: '附件' }], enqueuedAt: 42 }
const continuation = { kind: 'child', previousRunId: 'old', previousAttemptId: 'a', attemptId: 'b' } as const

describe('SteerJournal', () => {
  let db: Client
  beforeEach(() => { db = createClient({ url: 'file::memory:' }) })
  afterEach(() => db.close())

  async function open(overrides: Partial<AgentContext> = {}) {
    const journal = await SteerJournal.open({ ...ctx, ...overrides }, db)
    if (!journal) throw new Error('Expected journal')
    return journal
  }

  it('requires a database and a run identity', async () => {
    expect(await SteerJournal.open(ctx)).toBeUndefined()
    expect(await SteerJournal.open({ ...ctx, rootRunId: undefined }, db)).toBeUndefined()
  })

  it('restores in insertion order and keeps only a dedup receipt after acknowledgement', async () => {
    const journal = await open()
    const second = { ...item, clientMessageId: 'second', deliveryId: 'another', enqueuedAt: 1 }
    expect(await journal.put(item)).toBe(true)
    expect(await journal.put(second)).toBe(true)
    const resumed = await open()
    expect(await resumed.pending()).toEqual([item, second])
    await resumed.ack(item)
    await resumed.ack(item)
    expect((await db.execute('SELECT payload FROM steer_journal ORDER BY seq')).rows[0].payload).toBeNull()
    expect(await journal.put({ ...item, source: 'user', message: 'retry' })).toBe(false)
    expect(await journal.pending()).toEqual([second])
  })

  it('deduplicates concurrent producers by source, sender and client message, not delivery ID', async () => {
    const [a, b] = await Promise.all([open(), open()])
    const retry = { ...item, deliveryId: 'retry', source: 'user' }
    const inserted = await Promise.all([a.put(item), b.put(retry)])
    expect(inserted.filter(Boolean)).toHaveLength(1)
    const peer = { ...item, deliveryId: 'peer', source: 'subagent_send', senderParticipantId: 'a' }
    const other = { ...peer, deliveryId: 'other', senderParticipantId: 'b' }
    const followup = { ...peer, deliveryId: 'followup', source: 'subagent_followup' }
    for (const message of [peer, other, followup]) expect(await b.put(message)).toBe(true)
    await a.ack(peer)
    expect(await b.pending()).toEqual([inserted[0] ? item : retry, other, followup])
  })

  it('does not inherit across tenant, session, new run, or root/child namespaces', async () => {
    const root = await open()
    await root.put(item)
    for (const scope of [{ tenantId: 'other' }, { sessionId: 'other' }, { runId: 'root' },
      { rootRunId: 'next', executionContinuation: { ...continuation, kind: 'root' as const, previousRunId: 'root' } }]) {
      const other = await open(scope)
      expect(await other.pending()).toEqual([])
      expect(await other.put(item)).toBe(true)
      await other.ack(item)
    }
    expect(await root.pending()).toEqual([item])
  })

  it('moves pending items and receipts only for explicit child continuation, including a second recovery', async () => {
    const old = await open({ runId: 'old' })
    const done = { ...item, clientMessageId: 'done', deliveryId: 'done' }
    await old.put(item)
    await old.put(done)
    await old.ack(done)
    expect(await (await open({ runId: 'new' })).pending()).toEqual([])
    const next = { runId: 'new', executionContinuation: continuation }
    expect(await (await open({ ...next, sessionId: 'other' })).pending()).toEqual([])
    expect(await (await open(next)).pending()).toEqual([item])
    expect(await old.pending()).toEqual([])
    expect(await (await open(next)).put(done)).toBe(false)
    const last = await open({ runId: 'last', executionContinuation: { ...continuation, previousRunId: 'new' } })
    expect(await last.pending()).toEqual([item])
    await last.ack(item)
    expect(await (await open({ runId: 'last' })).pending()).toEqual([])
  })
})
