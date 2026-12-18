import { expect, it, vi } from 'vitest'
import { retainDelegatedInput } from '../delegated-input.js'

const db = vi.hoisted(() => ({}))
vi.mock('../../../storage/conversation/jsonl-origin.js', () => ({ jsonlHistoryIdentity: () => ({ db: () => db }) }))

it('stops at the newest user input without accepting an older matching task', async () => {
  const task = { role: 'user', id: 'id', content: 'task', metadata: { subagentRunId: 'run' }, conversationId: 'turn' }
  const older = vi.fn(() => 'user')
  const messages = [...Array(10000).fill({ get role() { return older() } }), task, { role: 'assistant' }]
  const history = { getFullHistory: async () => messages }
  const store = { db, delegatedInputAnchor: async () => undefined, recordDelegatedInputAnchor: vi.fn() }
  const run = { task: 'task', runId: 'run', parentConversationId: 'turn' }
  const retain = () => retainDelegatedInput(history as never, store as never, run as never)
  await expect(retain()).resolves.toMatchObject({ messageId: 'id' })
  expect(older).not.toHaveBeenCalled()
  messages.push({ ...task, content: 'changed' })
  await expect(retain()).rejects.toThrow('exact delegated task')
  expect(store.recordDelegatedInputAnchor).toHaveBeenCalledTimes(1)
})
