import { createHash } from 'node:crypto'
import { hasProviderReasoningReplay, type Message, type ToolCall, type ToolExecutionMode } from '../agent-context/types.js'
import { isTaskPlanControl } from '../task-plan/control.js'
import { modelMessageContent } from '../utils/model-context.js'
import { estimateTokens } from '../utils/tokens.js'
import { waitingOnActiveWork } from './tool-progress.js'

export interface ReadonlyHistoryProjection {
  messages: Message[]
  collapsedPairs: number
}

type Query = Pick<ToolCall, 'name' | 'args'>
const RECENT_QUERIES = 64

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => [key, canonical(item)]))
  return value
}
const fingerprint = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function carriesImagePayload(output: string): boolean {
  if (!output.trimStart().startsWith('{')) return false
  try {
    const value = JSON.parse(output) as unknown
    // Providers expand these JSON markers into native image blocks or a
    // synthetic user/image exchange. Keep those semantic boundaries intact.
    return Boolean(value && typeof value === 'object' && !Array.isArray(value)
      && ['dataUrl', 'dataUrlStripped', 'hasDataUrl'].some(key => Object.prototype.hasOwnProperty.call(value, key)))
  } catch { return false }
}

/** Counts and static bookkeeping cannot turn untrusted tool data into system instructions. */
export function readonlyHistoryNotice(collapsedPairs: number): string | undefined {
  return collapsedPairs > 0
    ? `Request context bookkeeping: ${collapsedPairs} later redundant successful read-only call/result pairs omitted only here. Earlier identical observations retained; full history searchable.`
    : undefined
}

/**
 * Gateways can reject an accumulated repeated-tool transcript before the model
 * can act on correction advice. Project only proven redundant complete exchanges;
 * durable history, audit, replay and each actual execution stay untouched.
 */
export function projectReadonlyHistory(messages: Message[], executionMode: (call: Query) => ToolExecutionMode | undefined, recoveryAvailable = false): ReadonlyHistoryProjection {
  const previews = new Map<number, Message>()
  const ids = new Map<string, number>()
  let completedBefore = 0
  if (recoveryAvailable) {
    for (const [i, message] of messages.entries()) {
      if (message.id) ids.set(message.id, (ids.get(message.id) ?? 0) + 1)
      const prior = messages[i - 1]
      if (message.role === 'user' && prior?.role === 'assistant' && !prior.toolCall
        && typeof prior.content === 'string' && prior.content.trim() && !prior.metadata?.error
        && !message.metadata?.steer && !message.metadata?.synthetic) completedBefore = i
    }
  }
  const removed = new Set<number>()
  // Compare existing immutable strings directly rather than serializing and hashing large results.
  const recent = new Map<string, string>()
  let collapsedPairs = 0
  for (let index = 0; index < messages.length;) {
    const first = messages[index]
    if (first.role !== 'assistant' || !first.toolCall) {
      recent.clear()
      index++
      continue
    }
    const assistants: number[] = []
    const results: number[] = []
    while (index < messages.length && messages[index].role === 'assistant' && messages[index].toolCall) assistants.push(index++)
    while (index < messages.length && messages[index].role === 'tool') results.push(index++)
    const resultsById = new Map(results.map(at => [messages[at].toolCallId, at]))
    const callIds = new Set(assistants.map(at => messages[at].toolCall!.id))
    // A failing sibling or ambiguous pairing may carry information about a
    // partial mutation. Never fold a successful neighbor out of such a batch.
    const completeBatch = results.length === assistants.length && callIds.size === assistants.length
      && assistants.every(at => typeof messages[at].toolCall!.id === 'string' && messages[at].toolCall!.id.trim()
        && typeof messages[at].toolCall!.name === 'string' && messages[at].toolCall!.name.trim())
      && resultsById.size === results.length && results.every(at => typeof messages[at].toolCallId === 'string'
        && messages[at].toolCallId!.trim() && callIds.has(messages[at].toolCallId!))
    const safeBatch = completeBatch && assistants.every(at => {
      const message = messages[at], call = message.toolCall!
      const resultAt = resultsById.get(call.id)
      const assistantContent = modelMessageContent(message)
      if (resultAt === undefined || typeof assistantContent !== 'string' || assistantContent.trim()
        || message.reasoningContent?.trim() || isTaskPlanControl(call.name)) return false
      // Classification comes from trusted registry implementations, never tool names.
      if (executionMode(call) !== 'readonly') return false
      const result = messages[resultAt], metadata = result.metadata
      const output = modelMessageContent(result)
      if (typeof output !== 'string' || carriesImagePayload(output) || metadata?.status !== 'succeeded' || metadata?.success !== true
        || metadata?.error !== undefined || metadata?.change || (Array.isArray(metadata?.changes) && metadata.changes.length > 0)
        || metadata?.outputTruncated || metadata?.__aetherMicroCompactArchive) return false
      // Polls may advance cursors or job state even when the visible text repeats.
      if (metadata.commandJob || call.name === 'task_status') return false
      return !waitingOnActiveWork(call, { success: true, status: 'succeeded', output, metadata })
    })
    if (!safeBatch || assistants.some(at => messages[at].toolCall?.thoughtSignature || hasProviderReasoningReplay(messages[at]))) {
      recent.clear()
      continue
    }
    if (index <= completedBefore) {
      for (const at of assistants) {
        const call = messages[at].toolCall!
        const resultAt = resultsById.get(call.id)!
        const result = messages[resultAt], id = result.id, output = result.content
        if (!['read_file', 'grep', 'glob', 'list_files', 'codegraph'].includes(call.name)
          || result.toolName !== call.name || !id?.trim() || ids.get(id) !== 1 || id.length > 256
          || typeof output !== 'string' || output.length < 8192 || modelMessageContent(result) !== output) continue
        const content = `[Past ${call.name}: ${output.length} chars; partial preview. Recover via search_history ${JSON.stringify({ messageId: id, contentOffset: 0 })}]\n`
          + output.slice(0, 1024).replace(/[\uD800-\uDBFF]$/, '') + '\n[…]\n' + output.slice(-512).replace(/^[\uDC00-\uDFFF]/, '')
        previews.set(resultAt, { ...result, content, modelInputContent: content, tokens: estimateTokens(content) })
      }
    }
    const observations = assistants.map(at => {
      const call = messages[at].toolCall!
      const resultAt = resultsById.get(call.id)!
      const result = messages[resultAt]
      return { at, resultAt, query: fingerprint({ name: call.name, args: canonical(call.args) }),
        outcome: modelMessageContent(result) as string }
    })
    const batchOutcomes = new Map<string, string>()
    const changed = observations.some(({ query, outcome }) => {
      const previous = batchOutcomes.get(query) ?? recent.get(query)
      batchOutcomes.set(query, outcome)
      return previous !== undefined && previous !== outcome
    })
    if (changed) {
      // A parallel sibling can observe a change after another has read an old
      // value. Preserve this whole temporal boundary independent of save order.
      recent.clear()
      continue
    }
    for (const { at, resultAt, query, outcome } of observations) {
      const previous = recent.get(query)
      if (previous === outcome) {
        // Omit the newer duplicate instead of rewriting earlier history so the
        // prompt prefix stays byte-stable for KV cache reuse.
        removed.add(at)
        removed.add(resultAt)
        collapsedPairs++
        recent.delete(query)
        recent.set(query, previous)
      } else {
        // Only the latest distinct outcome for this query is comparable.
        // v1 -> v2 -> v1 remains three meaningful observations.
        recent.delete(query)
        recent.set(query, outcome)
      }
      if (recent.size > RECENT_QUERIES) recent.delete(recent.keys().next().value!)
    }
  }
  const projected = previews.size ? messages.map((message, i) => previews.get(i) ?? message) : messages
  return { messages: removed.size ? projected.filter((_message, index) => !removed.has(index)) : projected, collapsedPairs }
}
