import { isDeepStrictEqual } from 'node:util'
import type { ConversationDisplayHistory, Message } from '../../core/agent-context/types.js'
import { commandJobs } from '../../core/command-jobs/index.js'
import { getSubagentStore } from '../../core/subagent/store.js'
import type { FileChange } from '../../storage/changes/index.js'
import type { RootRun } from '../../storage/root-runs/index.js'
import { publicSessionHistoryMessages } from './history-projection.js'

const inlineLimit = 8 * 1024

export function hasUnfinishedRun(runs: RootRun[]): boolean {
  return runs.some(run => run.status === 'running' || run.status === 'waiting' || run.compaction?.phase === 'running')
}

export function deferChangeContent(changes: FileChange[]) {
  return changes.map(change => Buffer.byteLength(change.oldContent ?? '') + Buffer.byteLength(change.newContent ?? '') > inlineLimit
    ? { ...change, oldContent: null, newContent: null, deferredContent: true } : change)
}

// These are response-only fields; never mutate backend messages or the shared route cache.
export function lightweightMessages(messages: Message[], sessionId: string, history?: Message[]) {
  const known = history && new Map(history.map(message => [message.id, message]))
  return messages.map(message => {
    if (!message.id || (!known && message.role !== 'tool')) return message
    const { content } = message
    const bytes = Buffer.byteLength(typeof content === 'string' ? content : JSON.stringify(content))
    if (bytes <= inlineLimit) return message
    if (message.role === 'tool') {
      return { ...message, content: '', deferredBody: { sessionId, messageId: message.id, bytes } }
    }
    const original = known?.get(message.id)
    return original?.role === message.role && isDeepStrictEqual(original.content, content)
      ? { ...message, content: '', historyContentRef: message.id } : message
  })
}

/** Keep bootstrap and paginated display enrichment and public filtering identical. */
export async function publicDisplayPage(tenantId: string, sessionId: string, display: ConversationDisplayHistory,
  lightweight: boolean, history?: Message[], jobs?: Awaited<ReturnType<typeof commandJobs.list>>) {
  const children = await getSubagentStore().listRunsForParent(tenantId, sessionId)
  const commands = jobs ?? await commandJobs.list({ tenantId, sessionId })
  const enriched = display.messages.map(message => {
    const run = children.find(item => item.parentToolCallId === message.toolCallId)
    const job = commands.find(item => item.toolCallId && item.toolCallId === message.toolCallId && item.ownerSessionId === sessionId)
    if (!run && !job) return message
    return { ...message, metadata: { ...message.metadata,
      ...(run ? { subagent: run, success: run.status === 'succeeded', error: run.error?.message } : {}),
      ...(job ? { commandJob: job } : {}) } }
  })
  const messages = await publicSessionHistoryMessages(tenantId, enriched, sessionId)
  return { ...display, messages: lightweight ? lightweightMessages(messages, sessionId, history) : messages }
}
