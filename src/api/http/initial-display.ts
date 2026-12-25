import { isDeepStrictEqual } from 'node:util'
import type { ConversationDisplayHistory, ConversationHistory, Message } from '../../core/agent-context/types.js'
import type { DisplayOptions } from '../../storage/conversation/display-history.js'
import type { StreamSnapshot } from '../../core/stream-pipeline/stream-bus.js'
import { commandJobs } from '../../core/command-jobs/index.js'
import { getSubagentStore } from '../../core/subagent/store.js'
import type { FileChange } from '../../storage/changes/index.js'
import type { RootRun } from '../../storage/root-runs/index.js'
import { publicSessionHistoryMessages } from './history-projection.js'

export const DISPLAY_INLINE_BYTES = 8 * 1024
// Foreground restoration and background suggestions need the same completed turns.
export const INITIAL_WINDOW_TURNS = 3
export const INITIAL_WINDOW_BYTES = 384 * 1024

/** Upper bound for one lightweight history response. A single oversized turn is
 * still admitted so scrolling never gets stuck on an un-loadable catalog entry. */
export const DISPLAY_PAGE_BYTE_BUDGET = 1_500_000

export function hasUnfinishedRun(runs: RootRun[]): boolean {
  return runs.some(run => run.status === 'running' || run.status === 'waiting' || run.compaction?.phase === 'running')
}

/** A live projection only replaces the active root. Its complete durable turn is
 * still needed for tools, usage and approvals; never apply preview/step budgets here. */
export async function activeDisplayPage(history: ConversationHistory, ctx: { tenantId: string; sessionId: string },
  runs: RootRun[]): Promise<ConversationDisplayHistory | undefined> {
  const latest = runs.at(-1)
  if (!history.getDisplayHistory || !latest || !['running', 'waiting'].includes(latest.status) ||
    latest.compaction?.phase === 'running' || runs.some(run => run !== latest &&
      (run.status === 'running' || run.status === 'waiting' || run.compaction?.phase === 'running' ||
        run.pending.some(item => item.status === 'pending')))) return
  const options: DisplayOptions = { limit: 1, groupRootFollowups: true, groupSteers: true }
  const page = await history.getDisplayHistory(ctx, options)
  const tail = page.turns.at(-1)
  // A new admission may already have a stream but not yet have a history row.
  // A prior page, a split follow-up or a compacted summary is not that row.
  if (page.completeness !== 'complete' || tail?.userMessageId !== latest.userMessageId ||
    tail.conversationId !== latest.turnId || page.loadedTurnIds.length !== 1 || page.loadedTurnIds[0] !== tail.userMessageId ||
    page.messages[0]?.role !== 'user' || page.messages[0].id !== tail.userMessageId ||
    page.messages.some((row, i) => i > 0 && row.role === 'user')) return
  return page
}

/** A parked approval may outlive its SSE bus. A running execution may not. */
export function matchesActiveDisplay(latest: RootRun, snapshot: StreamSnapshot | undefined): boolean {
  if (latest.status === 'waiting' && !latest.pending.some(item => item.status === 'pending')) return false
  if (!snapshot) return latest.status === 'waiting'
  if (snapshot.error !== undefined || snapshot.projectionTruncated || snapshot.publicationRecovery ||
    snapshot.subagentWatermarks?.length || (snapshot.finished && latest.status !== 'waiting')) return false
  const published = snapshot.projection.find(frame => frame.run)?.run as RootRun | undefined
  return published?.runId === latest.runId && published.sessionId === latest.sessionId &&
    published.turnId === latest.turnId && published.userMessageId === latest.userMessageId &&
    published.assistantMessageId === latest.assistantMessageId && published.attemptId === latest.attemptId &&
    published.version === latest.version && published.status === latest.status &&
    isDeepStrictEqual(published.pending, latest.pending)
}

export function deferChangeContent(changes: FileChange[]) {
  return changes.map(change => Buffer.byteLength(change.oldContent ?? '') + Buffer.byteLength(change.newContent ?? '') > DISPLAY_INLINE_BYTES
    ? { ...change, oldContent: null, newContent: null, deferredContent: true } : change)
}

function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value) ?? '')
}

function deferMetadataChange(value: unknown): unknown {
  if (!record(value)) return value
  const oldContent = value.oldContent, newContent = value.newContent
  if (byteLength(oldContent) + byteLength(newContent) <= DISPLAY_INLINE_BYTES) return value
  return { ...value, oldContent: null, newContent: null, deferredContent: true }
}

/** Keep the visible subagent card usable without embedding its full transcript
 * and tool-call ledger once per parent tool row. The card's run store hydrates
 * the detailed child record when it becomes visible. */
function trimPreview(value: unknown, limit = 2048): unknown {
  return typeof value === 'string' && value.length > limit ? `${value.slice(0, limit)}…` : value
}

function compactEvidence(value: unknown): unknown {
  if (!record(value)) return value
  const copy = { ...value }
  for (const key of ['output', 'content', 'oldContent', 'newContent', 'args']) delete copy[key]
  return copy
}

function lightweightSubagent(value: unknown): unknown {
  if (!record(value)) return value
  const { toolCalls: _toolCalls, continuation: _continuation, continuationDisplay: _display,
    toolCount: _count, activeToolCount: _active, nonPlanToolCount: _effects, latestActivity: _activity, ...rest } = value
  return { ...rest, toolCalls: [],
    ...(rest.resultSummary !== undefined ? { resultSummary: trimPreview(rest.resultSummary) } : {}),
    ...(rest.partialOutput !== undefined ? { partialOutput: trimPreview(rest.partialOutput) } : {}) }
}

function lightweightMetadata(metadata: unknown): unknown {
  if (!record(metadata)) return metadata
  const copy = { ...metadata }
  if (copy.subagent !== undefined) copy.subagent = lightweightSubagent(copy.subagent)
  if (copy.change !== undefined) copy.change = deferMetadataChange(copy.change)
  if (Array.isArray(copy.changes)) copy.changes = copy.changes.map(deferMetadataChange)
  if (Array.isArray(copy.files)) copy.files = copy.files.slice(0, 16).map(compactEvidence)
  if (Array.isArray(copy.commandJobs)) copy.commandJobs = copy.commandJobs.slice(0, 8).map(compactEvidence)
  delete copy.__aetherClearedToolEvidence
  delete copy.__aetherFileBatchEvidence
  if (record(copy.commandJob)) {
    copy.commandJob = { ...copy.commandJob,
      ...(Array.isArray(copy.commandJob.changes) ? { changes: copy.commandJob.changes.map(deferMetadataChange) } : {}) }
  }
  if (copy.outputPreview !== undefined) copy.outputPreview = trimPreview(copy.outputPreview)
  return copy
}

// These are response-only fields; never mutate backend messages or the shared route cache.
export function lightweightMessages(messages: Message[], sessionId: string, history?: Message[]) {
  const known = history && new Map(history.map(message => [message.id, message]))
  return messages.map(message => {
    if (!message.id) return message
    const { content } = message
    const bytes = Buffer.byteLength(typeof content === 'string' ? content : JSON.stringify(content) ?? '')
    // Tool output is an interaction detail, not the turn's visible summary.
    // Deferring even small tool bodies prevents a long ReAct turn containing
    // hundreds of short command rows from defeating the page byte budget. The
    // compact tool row still renders from its metadata and fetches the result
    // only when the disclosure is opened.
    if (message.role === 'tool' && bytes > 0) {
      return { ...message, content: '', deferredBody: { sessionId, messageId: message.id, bytes } }
    }
    if (bytes <= DISPLAY_INLINE_BYTES) return message
    const original = known?.get(message.id)
    if (original?.role === message.role && isDeepStrictEqual(original.content, content)) {
      return { ...message, content: '', historyContentRef: message.id }
    }
    return { ...message, content: '', deferredContent: {
      sessionId, messageIds: [message.id], bytes
    } }
  })
}

/** Keep bootstrap and paginated display enrichment and public filtering identical. */
export async function publicDisplayPage(tenantId: string, sessionId: string, display: ConversationDisplayHistory,
  lightweight: boolean, history?: Message[], jobs?: Awaited<ReturnType<typeof commandJobs.list>>) {
  const store = getSubagentStore()
  const children = lightweight
    ? await store.listHeadersForParentTools(tenantId, sessionId, display.messages.flatMap(m => m.toolCallId ? [m.toolCallId] : []))
    : await store.listRunsForParent(tenantId, sessionId)
  const commands = jobs ?? await commandJobs.list({ tenantId, sessionId })
  const childrenByToolCallId = new Map(children.flatMap(item => item.parentToolCallId ? [[item.parentToolCallId, item] as const] : []))
  const commandsByToolCallId = new Map(commands.flatMap(item => item.toolCallId && item.ownerSessionId === sessionId ? [[item.toolCallId, item] as const] : []))
  const enriched = display.messages.map(message => {
    const run = message.toolCallId ? childrenByToolCallId.get(message.toolCallId) : undefined
    const job = message.toolCallId ? commandsByToolCallId.get(message.toolCallId) : undefined
    if (!run && !job) return message
    return { ...message, metadata: { ...message.metadata,
      ...(run ? { subagent: run, success: run.status === 'succeeded', error: run.error?.message } : {}),
      ...(job ? { commandJob: job } : {}) } }
  })
  const messages = await publicSessionHistoryMessages(tenantId, enriched, sessionId)
  const responseMessages = lightweight ? messages.map(message => message.metadata === undefined ? message
    : { ...message, metadata: lightweightMetadata(message.metadata) }) : messages
  return { ...display, messages: lightweight ? lightweightMessages(responseMessages, sessionId, history) : responseMessages }
}

/**
 * Bound the wire payload after response-only body deferral. Storage still reads
 * the requested turn window for integrity, but only a contiguous prefix of the
 * newest page is sent when the lightweight page would exceed the byte budget.
 * The full navigation catalog remains intact, so the renderer can request the
 * omitted turns by anchor as the viewport reaches them.
 */
export function boundDisplayPageBytes<T extends {
  grouping?: 'root'
  messages: Array<{ id?: string; role?: string; conversationId?: string; metadata?: Record<string, any> }>
  turns?: Array<{ userMessageId: string; conversationId?: string }>
  loadedTurnIds: string[]
  pageTruncated?: boolean
}>(page: T, maxBytes = DISPLAY_PAGE_BYTE_BUDGET, anchorMessageId?: string): T {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || page.loadedTurnIds.length < 2) return page
  const selected = new Set(page.loadedTurnIds)
  const conversationOwners = new Map((page.turns ?? []).flatMap(turn =>
    turn.conversationId ? [[turn.conversationId, turn.userMessageId] as const] : []))
  const ownerForUser = (message: { id?: string; conversationId?: string; metadata?: Record<string, any> }): string | undefined => {
    if (message.id && selected.has(message.id)) return message.id
    if (page.grouping !== 'root') return undefined
    const root = typeof message.metadata?.rootUserMessageId === 'string' ? message.metadata.rootUserMessageId : undefined
    if (root && selected.has(root)) return root
    const conversation = message.conversationId ?? (typeof message.metadata?.turnId === 'string' ? message.metadata.turnId : undefined)
    const owner = conversation ? conversationOwners.get(conversation) : undefined
    return owner && selected.has(owner) ? owner : undefined
  }
  const sizes = new Map<string, number>()
  let current: string | undefined
  for (const message of page.messages) {
    if (message.role === 'user') current = ownerForUser(message)
    if (!current || !selected.has(current)) continue
    const size = Buffer.byteLength(JSON.stringify(message))
    sizes.set(current, (sizes.get(current) ?? 0) + size)
  }
  let total = 0
  const keep: string[] = []
  const anchorIndex = anchorMessageId ? page.loadedTurnIds.indexOf(anchorMessageId) : -1
  if (anchorIndex >= 0) {
    // Anchored reads are validated as [anchor, newer turns]. Keep the anchor
    // even when it is large, then admit as many newer turns as the budget
    // allows. Dropping the anchor would make the renderer reject an otherwise
    // valid page and turn a single large message into a permanent retry row.
    for (let index = anchorIndex; index < page.loadedTurnIds.length; index++) {
      const id = page.loadedTurnIds[index]
      const size = sizes.get(id) ?? 0
      if (keep.length > 0 && total + size > maxBytes) break
      keep.push(id)
      total += size
    }
  } else {
    // The initial no-anchor request represents the visible tail. Retain a
    // contiguous suffix, not the oldest prefix: opening a large session must
    // show the latest answer immediately, while older pages can be fetched by
    // anchoring on the first omitted turn as the user scrolls upward.
    for (let index = page.loadedTurnIds.length - 1; index >= 0; index--) {
      const id = page.loadedTurnIds[index]
      const size = sizes.get(id) ?? 0
      if (keep.length > 0 && total + size > maxBytes) break
      keep.push(id)
      total += size
    }
    keep.reverse()
  }
  if (keep.length === page.loadedTurnIds.length) return page
  const keepSet = new Set(keep)
  current = undefined
  const messages = page.messages.filter(message => {
    if (message.role === 'user') current = ownerForUser(message) && keepSet.has(ownerForUser(message)!)
      ? ownerForUser(message) : undefined
    return Boolean(current && keepSet.has(current))
  })
  return { ...page, messages, loadedTurnIds: keep, pageTruncated: true }
}


/**
 * Select the stable identities needed to decorate one display page with its
 * root-run metadata. The route uses these selectors to query only matching
 * rows instead of re-reading the complete run ledger on every scroll page.
 */
export function displayRunSelectors(display: ConversationDisplayHistory): {
  runIds: string[]
  turnIds: string[]
  userMessageIds: string[]
} {
  const runIds = new Set<string>(), turnIds = new Set<string>(), userMessageIds = new Set<string>()
  const loadedTurnIds = new Set(display.loadedTurnIds)
  for (const turn of display.turns) {
    if (!loadedTurnIds.has(turn.userMessageId)) continue
    userMessageIds.add(turn.userMessageId)
    if (turn.conversationId) turnIds.add(turn.conversationId)
  }
  for (const message of display.messages) {
    const metadata = message.metadata
    for (const value of [metadata?.runId, metadata?.rootRunId]) if (typeof value === 'string' && value) runIds.add(value)
    const conversationId = (message as Message & { conversationId?: string }).conversationId ?? metadata?.turnId
    if (typeof conversationId === 'string' && conversationId) turnIds.add(conversationId)
    if (message.role === 'user' && typeof message.id === 'string' && message.id) userMessageIds.add(message.id)
  }
  return { runIds: [...runIds], turnIds: [...turnIds], userMessageIds: [...userMessageIds] }
}
/**
 * Recovery needs durable identity/status and the bounded interaction/request
 * projection, but never needs workspace paths or admission receipts for the
 * first render. Strip those per-run fields from the all-session index so a
 * 5,000-turn session does not reintroduce a second large bootstrap payload.
 */
export function executionRecoveryRuns(runs: RootRun[]): Array<Omit<RootRun, 'workspacePaths' | 'admissionReceipt' | 'serverAdmissionReceipt'>> {
  return runs.map(({ workspacePaths: _workspacePaths, admissionReceipt: _admissionReceipt,
    serverAdmissionReceipt: _serverAdmissionReceipt, ...run }) => run)
}

const RECOMMENDATION_PROMPT_CHARS = 4000
const RECOMMENDATION_RESPONSE_CHARS = 12000
const RECOMMENDATION_RESPONSE_HEAD_CHARS = 4000
const RECOMMENDATION_OMITTED_MARKER = '\n\n[中间内容已省略]\n\n'

function boundRecommendationText(text: string, maxChars: number, headChars?: number): string {
  if (text.length <= maxChars) return text
  const bodyBudget = maxChars - RECOMMENDATION_OMITTED_MARKER.length
  const head = headChars ?? Math.floor(bodyBudget / 2)
  const tail = bodyBudget - head
  return `${text.slice(0, head)}${RECOMMENDATION_OMITTED_MARKER}${text.slice(-tail)}`
}

/**
 * Drop the oldest turn(s) from an already-bounded display page while preserving
 * a contiguous suffix of at least one turn. Used when `turns` + `rootRuns` +
 * response envelope push a tailOnly payload past INITIAL_WINDOW_BYTES.
 */
export function dropOldestDisplayTurn<T extends {
  grouping?: 'root'
  messages: Array<{ id?: string; role?: string; conversationId?: string; metadata?: Record<string, any> }>
  turns?: Array<{ userMessageId: string; conversationId?: string }>
  loadedTurnIds: string[]
  pageTruncated?: boolean
}>(page: T): T {
  if (page.loadedTurnIds.length < 2) return page
  const keep = page.loadedTurnIds.slice(1)
  const keepSet = new Set(keep)
  const conversationOwners = new Map((page.turns ?? []).flatMap(turn =>
    turn.conversationId ? [[turn.conversationId, turn.userMessageId] as const] : []))
  const ownerForUser = (message: { id?: string; conversationId?: string; metadata?: Record<string, any> }): string | undefined => {
    if (message.id && keepSet.has(message.id)) return message.id
    if (page.grouping !== 'root') return undefined
    const root = typeof message.metadata?.rootUserMessageId === 'string' ? message.metadata.rootUserMessageId : undefined
    if (root && keepSet.has(root)) return root
    const conversation = message.conversationId ?? (typeof message.metadata?.turnId === 'string' ? message.metadata.turnId : undefined)
    const owner = conversation ? conversationOwners.get(conversation) : undefined
    return owner && keepSet.has(owner) ? owner : undefined
  }
  let current: string | undefined
  const messages = page.messages.filter(message => {
    if (message.role === 'user') current = ownerForUser(message)
    return Boolean(current && keepSet.has(current))
  })
  return { ...page, messages, loadedTurnIds: keep, pageTruncated: true }
}

/**
 * Compact an oversized `tailOnly=1&recommendationTail=1` page down to the exact
 * head+tail text needed by background next-step recommendations. Drops tool
 * rows and intermediate tool-only assistant rows, and bounds `finalResult.text`
 * using the same budget as the client's `boundedText` / `boundedResponse`.
 */
export function compactRecommendationTailPage<T extends {
  grouping?: 'root'
  messages: Array<{ id?: string; role?: string; content?: unknown; conversationId?: string; toolCall?: unknown; metadata?: Record<string, any> }>
  turns?: Array<{ userMessageId: string; conversationId?: string }>
  loadedTurnIds: string[]
}>(page: T, runs: ReadonlyArray<{ assistantMessageId?: string }>): T {
  const runAssistantIds = new Set(runs.flatMap(run => run.assistantMessageId ? [run.assistantMessageId] : []))
  const loadedSet = new Set(page.loadedTurnIds)
  const conversationOwners = new Map((page.turns ?? []).flatMap(turn =>
    turn.conversationId ? [[turn.conversationId, turn.userMessageId] as const] : []))
  const ownerForUser = (message: { id?: string; conversationId?: string; metadata?: Record<string, any> }): string | undefined => {
    if (message.id && loadedSet.has(message.id)) return message.id
    if (page.grouping !== 'root') return undefined
    const root = typeof message.metadata?.rootUserMessageId === 'string' ? message.metadata.rootUserMessageId : undefined
    if (root && loadedSet.has(root)) return root
    const conversation = message.conversationId ?? (typeof message.metadata?.turnId === 'string' ? message.metadata.turnId : undefined)
    const owner = conversation ? conversationOwners.get(conversation) : undefined
    return owner && loadedSet.has(owner) ? owner : undefined
  }
  const lastAssistantByTurn = new Map<string, number>()
  let currentTurn: string | undefined
  page.messages.forEach((message, index) => {
    if (message.role === 'user') {
      currentTurn = ownerForUser(message) ?? currentTurn
      return
    }
    if (message.role === 'assistant' && currentTurn) {
      if (message.id && runAssistantIds.has(message.id)) {
        lastAssistantByTurn.set(currentTurn, index)
      } else if (!message.toolCall && !lastAssistantByTurn.has(currentTurn)) {
        lastAssistantByTurn.set(currentTurn, index)
      } else if (!message.toolCall) {
        const prevIdx = lastAssistantByTurn.get(currentTurn)!
        if (!(page.messages[prevIdx]?.id && runAssistantIds.has(page.messages[prevIdx].id!))) {
          lastAssistantByTurn.set(currentTurn, index)
        }
      }
    }
  })
  const keptAssistantIndices = new Set(lastAssistantByTurn.values())
  const messages = page.messages.flatMap((message, index) => {
    if (message.role === 'user') {
      const content = typeof message.content === 'string'
        ? boundRecommendationText(message.content, RECOMMENDATION_PROMPT_CHARS)
        : message.content
      return [content === message.content ? message : { ...message, content }]
    }
    if (message.role !== 'assistant' || !(keptAssistantIndices.has(index) || (message.id && runAssistantIds.has(message.id)))) {
      return []
    }
    const content = typeof message.content === 'string'
      ? boundRecommendationText(message.content, RECOMMENDATION_RESPONSE_CHARS, RECOMMENDATION_RESPONSE_HEAD_CHARS)
      : message.content
    const metadata = message.metadata
    if (!metadata) return [content === message.content ? message : { ...message, content }]
    const compactMetadata: Record<string, any> = {}
    for (const key of ['runId', 'rootRunId', 'turnId', 'rootUserMessageId', 'assistantSegmentId', 'deliveryOrigin', 'collaborationOrigin']) {
      if (metadata[key] !== undefined) compactMetadata[key] = metadata[key]
    }
    if (metadata.finalResult && typeof metadata.finalResult === 'object') {
      const fr = metadata.finalResult as Record<string, any>
      compactMetadata.finalResult = {
        ...fr,
        text: typeof fr.text === 'string'
          ? boundRecommendationText(fr.text, RECOMMENDATION_RESPONSE_CHARS, RECOMMENDATION_RESPONSE_HEAD_CHARS)
          : fr.text,
        items: []
      }
    }
    const { toolCall: _toolCall, reasoningContent: _reasoning, processWindow: _process, ...rest } = message as Record<string, any>
    return [{ ...rest, content, metadata: compactMetadata }]
  })
  return { ...page, messages }
}

export function initialDisplayRuns<T extends { runId: string; userMessageId: string }>(runs: T[], materialized: Message[], limit = 12): T[] {
  const visibleUsers = new Set(materialized.filter(message => message.role === 'user').flatMap(message => message.id ? [message.id] : []))
  const selected = runs.filter(run => visibleUsers.has(run.userMessageId))
  const latest = runs.at(-1)
  if (latest && !selected.some(run => run.runId === latest.runId)) selected.push(latest)
  if (selected.length >= limit) return selected.slice(-limit)
  const known = new Set(selected.map(run => run.runId))
  for (let index = runs.length - 1; index >= 0 && selected.length < limit; index--) {
    const run = runs[index]
    if (!known.has(run.runId)) { selected.unshift(run); known.add(run.runId) }
  }
  return selected.sort((a, b) => (a as { seq?: number }).seq! - (b as { seq?: number }).seq!)
}
