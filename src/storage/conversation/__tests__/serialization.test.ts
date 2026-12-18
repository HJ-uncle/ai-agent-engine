import { expect, it } from 'vitest'
import { withHistoryLock, withSessionHistoryLock, serializeConversationHistory } from '../serialization.js'
import { createConversationHistory, routeConversationHistory } from '../factory.js'
import type { ConversationHistory } from '../../../core/agent-context/types.js'

function gate() {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  return { pending, release }
}

it('serializes the same session across instances and fences new sessions behind ID operations', async () => {
  const events: string[] = [], blocker = gate()
  const backend = () => serializeConversationHistory({
    async getFullHistory({ sessionId }: { sessionId: string }) { events.push(sessionId); return [] },
    async deleteMessage() { events.push('delete') },
  } as unknown as ConversationHistory)
  const tenantId = 'queue', a = backend(), b = backend()
  const first = withSessionHistoryLock(tenantId, 'a', () => blocker.pending)
  const same = a.getFullHistory({ tenantId, sessionId: 'a' })
  await b.getFullHistory({ tenantId, sessionId: 'b' })
  const barrier = b.deleteMessage('id', tenantId)
  const late = a.getFullHistory({ tenantId, sessionId: 'c' })
  await withHistoryLock('other', async () => {})
  expect(events).toEqual(['b'])
  blocker.release()
  await Promise.all([first, same, barrier, late])
  expect(events).toEqual(['b', 'a', 'delete', 'c'])
})

it('reenters covered scopes, rejects upgrades and releases on failure', async () => {
  const noop = async () => {}
  await withHistoryLock('nested', () => withSessionHistoryLock('nested', 'a', noop))
  await withSessionHistoryLock('nested', 'a', async () => {
    await withSessionHistoryLock('nested', 'a', noop)
    await expect(withHistoryLock('nested', noop)).rejects.toThrow(/upgrade/)
    await expect(withSessionHistoryLock('nested', 'b', noop)).rejects.toThrow(/switch/)
  })
  await expect(withHistoryLock('nested', async () => { throw new Error('failed') })).rejects.toThrow('failed')
  await withSessionHistoryLock('nested', 'a', noop)
})

it('shares a route history per server without warming standalone factories', () => {
  const server = {}, history = routeConversationHistory(server)
  expect(routeConversationHistory(server)).toBe(history)
  expect(routeConversationHistory({})).not.toBe(history)
  expect(createConversationHistory()).not.toBe(history)
  expect(createConversationHistory()).not.toBe(createConversationHistory())
})
