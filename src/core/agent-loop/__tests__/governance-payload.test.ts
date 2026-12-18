import { createHash } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { createClient } from '@libsql/client'
import { expect, it } from 'vitest'
import type { AgentContext } from '../../agent-context/index.js'
import { GovernanceJournal } from '../governance-journal.js'

it('claims an unchanged legacy payload without rewriting it and rejects damaged or oversized packed rows', async () => {
  const db = createClient({ url: 'file::memory:' })
  const ctx = { sessionId: 's', rootRunId: 'r', tools: { executionMode: () => 'readonly' } } as unknown as AgentContext
  const row = async () => (await db.execute('SELECT * FROM execution_governance')).rows[0]
  try {
    const j = await GovernanceJournal.open(ctx, 'enforce', false, db)
    for (let i = 1; i <= 32; i++) {
      const id = String(i)
      const receipt = j.tracker.observeBatch({ runId: j.logicalId, batchId: id, decisionRoundId: id, revision: 0,
        phase: 'settled', persistence: 'confirmed', calls: [{ id, name: 'read_file', args: { path: id } }],
        results: [{ success: true, output: id }] })
      if (receipt.kind !== 'accepted') throw Error('duplicate observation')
      j.governor.observe(receipt.observation)
      j.round = i
    }
    await j.save()
    const { identity, payload } = await row()
    expect(payload).toMatch(/^z1:/)
    const setPayload = (value: string) => db.execute({ sql: 'UPDATE execution_governance SET payload=?, checksum=?',
      args: [value, createHash('sha256').update(String(identity) + value).digest('hex')] })
    const legacy = inflateRawSync(Buffer.from(String(payload).slice(3), 'base64')).toString()
    await setPayload(legacy)
    const resumed = await GovernanceJournal.open(ctx, 'observe', true, db)
    expect((await row()).payload).toBe(legacy)
    expect(resumed.governor.checkpoint()).toEqual(j.governor.checkpoint())
    await expect(j.save()).rejects.toThrow()
    await resumed.save()
    expect((await row()).payload).toMatch(/^z1:/)
    for (const value of ['z1:bad', 'z1:' + deflateRawSync(legacy.padEnd(4194305)).toString('base64')]) {
      await setPayload(value)
      await expect(GovernanceJournal.open(ctx, 'observe', true, db)).rejects.toThrow(/无法安全继续/)
      expect((await row()).payload).toBe(value)
    }
  } finally { db.close() }
})
