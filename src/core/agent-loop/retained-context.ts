import type { Message } from '../agent-context/index.js'
import { estimateTokens } from '../utils/tokens.js'
import { stripTurnRuntimeContextText } from '../llm-adapter/request-context.js'
import { CLEARED_TOOL_RESULT } from '../utils/tool-evidence.js'
import { compactEvidenceText } from './visual-evidence.js'

/**
 * Codex-aligned compaction retention budget:
 * retain recent real user messages verbatim (up to 20k tokens on full windows)
 * and verified `ask_user` confirmations across compaction boundaries so repeated
 * compactions never suffer summary drift on user constraints or confirmed choices.
 */
export const DEFAULT_RETAINED_USER_MAX_TOKENS = 20_000
export const DEFAULT_RETAINED_CONFIRMATION_MAX_TOKENS = 4_000
const MIN_TRUNCATED_ENTRY_TOKENS = 96
const DELIVERY_RULE_BLOCK_RE = /<!--aether-delivery:v1-->[\s\S]*?<!--\/aether-delivery-->/g
const PENDING_ASK_USER_PLACEHOLDER = '提问请求已发出，等待用户选择。'

export interface RetainedUserMessage {
  id: string
  content: string
  truncated?: boolean
}

export interface VerifiedConfirmation {
  toolCallId: string
  question: string
  answer: string
}

export interface CompactionRetainedContext {
  version: 1
  userMessages: RetainedUserMessage[]
  confirmations: VerifiedConfirmation[]
}

export interface CollectRetainedContextOptions {
  /** Authoritative surviving user messages from archive (post-edit / post-delete) up to compaction leaf. */
  authoritativeUsers?: readonly Message[]
  /** Deleted/tombstoned message UUIDs (if known) so carried-forward confirmations are pruned. */
  deletedIds?: ReadonlySet<string>
  /** Active model context window, used to clamp retention on small windows. */
  contextWindow?: number
  /** Pre-compaction history token count, used to ensure compaction always shrinks small histories. */
  preTokens?: number
  /** Explicit override for verbatim user-message token budget. */
  maxUserTokens?: number
  /** Explicit override for verified confirmation token budget. */
  maxConfirmationTokens?: number
}

function configuredUserTokenBudget(explicit?: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) {
    return Math.floor(explicit)
  }
  const env = parseInt(process.env.AETHER_COMPACT_RETAIN_USER_TOKENS ?? '', 10)
  if (Number.isFinite(env) && env >= 0) return env
  return DEFAULT_RETAINED_USER_MAX_TOKENS
}

function effectiveBudget(base: number, contextWindow: number | undefined, windowRatio: number, preTokens: number | undefined, preRatio: number): number {
  let limit = base
  if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) {
    limit = Math.min(limit, Math.max(256, Math.floor(contextWindow * windowRatio)))
  }
  if (typeof preTokens === 'number' && Number.isFinite(preTokens) && preTokens > 0) {
    limit = Math.min(limit, Math.max(256, Math.floor(preTokens * preRatio)))
  }
  return Math.max(0, limit)
}

function isRealRetainableUserMessage(message: Message): boolean {
  if (message.role !== 'user') return false
  const meta = message.metadata as Record<string, unknown> | undefined
  if (!meta) return true
  if (meta.isCompactSummary === true || meta.internal === true || meta.retainedFromCompaction === true) return false
  const delivery = meta.collaborationDelivery as { source?: unknown } | undefined
  if (delivery?.source === 'user-controller') return false
  return true
}

function sanitizeRetainedUserText(message: Message): string {
  const raw = compactEvidenceText(message)
  const stripped = stripTurnRuntimeContextText(raw).replace(DELIVERY_RULE_BLOCK_RE, '')
  return stripped.trim()
}

function truncateMiddleForBudget(text: string, tokenBudget: number, messageId: string): string {
  const marker = `\n... [truncated; use search_history({ messageId: ${JSON.stringify(messageId)} }) for full text] ...\n`
  const maxChars = Math.max(marker.length + 64, Math.floor(tokenBudget * 3.2))
  if (text.length <= maxChars) return text
  const keep = maxChars - marker.length
  const headLen = Math.ceil(keep * 0.6)
  const tailLen = Math.max(0, keep - headLen)
  const head = text.slice(0, headLen).replace(/[\uD800-\uDBFF]$/, '')
  const tail = tailLen > 0 ? text.slice(text.length - tailLen).replace(/^[\uDC00-\uDFFF]/, '') : ''
  return `${head}${marker}${tail}`
}

function formatAskUserQuestion(args: unknown, answer: string): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const record = args as Record<string, unknown>

  const appendMatchedOptions = (base: string, options: unknown): string => {
    if (!Array.isArray(options) || !options.length) return base
    const matched: string[] = []
    for (const item of options) {
      if (!item || typeof item !== 'object') continue
      const label = typeof (item as { label?: unknown }).label === 'string' ? (item as { label: string }).label.trim() : ''
      const description = typeof (item as { description?: unknown }).description === 'string'
        ? (item as { description: string }).description.trim()
        : ''
      if (label && description && answer.includes(label)) {
        matched.push(`${label}: ${description}`)
      }
    }
    return matched.length ? `${base} (${matched.join('; ')})` : base
  }

  if (typeof record.question === 'string' && record.question.trim()) {
    return appendMatchedOptions(record.question.trim(), record.options)
  }

  if (Array.isArray(record.questions) && record.questions.length > 0) {
    const parts: string[] = []
    for (const q of record.questions) {
      if (!q || typeof q !== 'object') continue
      const qRec = q as Record<string, unknown>
      const text = typeof qRec.question === 'string' ? qRec.question.trim() : ''
      if (!text) continue
      const header = typeof qRec.header === 'string' && qRec.header.trim() ? `[${qRec.header.trim()}] ` : ''
      parts.push(appendMatchedOptions(`${header}${text}`, qRec.options))
    }
    if (parts.length) return parts.join(' | ')
  }

  return undefined
}

function extractAskUserConfirmations(messages: readonly Message[]): VerifiedConfirmation[] {
  const calls = new Map<string, unknown>()
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.toolCall?.name === 'ask_user' && msg.toolCall.id) {
      calls.set(msg.toolCall.id, msg.toolCall.args)
    }
  }
  const results: VerifiedConfirmation[] = []
  for (const msg of messages) {
    if (msg.role !== 'tool' || msg.toolName !== 'ask_user' || !msg.toolCallId) continue
    const meta = msg.metadata as Record<string, unknown> | undefined
    if (meta?.status === 'failed' || meta?.success === false) continue
    const raw = compactEvidenceText(msg).trim()
    if (!raw || raw === CLEARED_TOOL_RESULT || raw === PENDING_ASK_USER_PLACEHOLDER) continue
    const args = calls.get(msg.toolCallId)
    const question = formatAskUserQuestion(args, raw) ?? '用户确认'
    results.push({ toolCallId: msg.toolCallId, question, answer: raw })
  }
  return results
}

export function storedRetainedContext(raw: unknown): CompactionRetainedContext | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  if (record.version !== 1) return undefined

  const userMessages: RetainedUserMessage[] = []
  if (Array.isArray(record.userMessages)) {
    for (const entry of record.userMessages) {
      if (!entry || typeof entry !== 'object') continue
      const e = entry as Record<string, unknown>
      if (typeof e.id !== 'string' || !e.id.trim() || typeof e.content !== 'string' || !e.content.trim()) continue
      userMessages.push({
        id: e.id,
        content: e.content,
        ...(e.truncated === true ? { truncated: true } : {}),
      })
    }
  }

  const confirmations: VerifiedConfirmation[] = []
  if (Array.isArray(record.confirmations)) {
    for (const entry of record.confirmations) {
      if (!entry || typeof entry !== 'object') continue
      const e = entry as Record<string, unknown>
      if (
        typeof e.toolCallId !== 'string' || !e.toolCallId.trim()
        || typeof e.question !== 'string' || !e.question.trim()
        || typeof e.answer !== 'string' || !e.answer.trim()
      ) continue
      confirmations.push({ toolCallId: e.toolCallId, question: e.question, answer: e.answer })
    }
  }

  if (!userMessages.length && !confirmations.length) return undefined
  return { version: 1, userMessages, confirmations }
}

/**
 * Collect verbatim user messages and verified `ask_user` confirmations from the
 * compacted prefix (carrying forward prior compacted retention without drift).
 */
export function collectRetainedContext(
  compactedMessages: readonly Message[],
  options: CollectRetainedContextOptions = {},
): CompactionRetainedContext | undefined {
  const userBudget = effectiveBudget(
    configuredUserTokenBudget(options.maxUserTokens),
    options.contextWindow,
    0.25,
    options.preTokens,
    0.50,
  )
  const confirmationBudget = effectiveBudget(
    options.maxConfirmationTokens ?? DEFAULT_RETAINED_CONFIRMATION_MAX_TOKENS,
    options.contextWindow,
    0.08,
    options.preTokens,
    0.20,
  )

  // 1. Collect candidate user messages in chronological order.
  const userCandidates: RetainedUserMessage[] = []
  const userIndexById = new Map<string, number>()
  const pushUserCandidate = (entry: RetainedUserMessage) => {
    const existingIdx = userIndexById.get(entry.id)
    if (existingIdx !== undefined) {
      userCandidates[existingIdx] = entry
      return
    }
    userIndexById.set(entry.id, userCandidates.length)
    userCandidates.push(entry)
  }

  if (options.authoritativeUsers) {
    // Authoritative archive path (JSONL): reflects all edits and omits deleted/tombstoned rows.
    for (const msg of options.authoritativeUsers) {
      if (!isRealRetainableUserMessage(msg)) continue
      const content = sanitizeRetainedUserText(msg)
      if (!content) continue
      const id = msg.id ?? `user-${userCandidates.length}`
      pushUserCandidate({ id, content })
    }
  } else {
    // Carry-forward path (SQLite / in-memory): merge prior retained user messages + current prefix user messages.
    for (const msg of compactedMessages) {
      if (msg.role === 'system' && msg.metadata?.isCompactSummary) {
        const prior = storedRetainedContext(msg.metadata.retainedContext)
        if (prior) {
          for (const entry of prior.userMessages) {
            if (!options.deletedIds?.has(entry.id)) pushUserCandidate(entry)
          }
        }
        continue
      }
      if (!isRealRetainableUserMessage(msg)) continue
      const content = sanitizeRetainedUserText(msg)
      if (!content) continue
      const id = msg.id ?? `user-${userCandidates.length}`
      pushUserCandidate({ id, content })
    }
  }

  // Select user messages newest-first within `userBudget`, then restore chronological order.
  const selectedUsersReversed: RetainedUserMessage[] = []
  let remainingUserTokens = userBudget
  for (let i = userCandidates.length - 1; i >= 0 && remainingUserTokens > 0; i--) {
    const candidate = userCandidates[i]
    const tokens = estimateTokens(candidate.content)
    if (tokens <= remainingUserTokens) {
      selectedUsersReversed.push(candidate)
      remainingUserTokens -= tokens
    } else if (remainingUserTokens >= MIN_TRUNCATED_ENTRY_TOKENS) {
      selectedUsersReversed.push({
        id: candidate.id,
        content: truncateMiddleForBudget(candidate.content, remainingUserTokens, candidate.id),
        truncated: true,
      })
      remainingUserTokens = 0
      break
    } else {
      break
    }
  }
  const userMessages = selectedUsersReversed.reverse()

  // 2. Collect verified `ask_user` confirmations (carry forward prior + extract new from prefix).
  const confirmationCandidates: VerifiedConfirmation[] = []
  const confirmationIndexByCallId = new Map<string, number>()
  const pushConfirmation = (entry: VerifiedConfirmation) => {
    const existingIdx = confirmationIndexByCallId.get(entry.toolCallId)
    if (existingIdx !== undefined) {
      confirmationCandidates[existingIdx] = entry
      return
    }
    confirmationIndexByCallId.set(entry.toolCallId, confirmationCandidates.length)
    confirmationCandidates.push(entry)
  }

  for (const msg of compactedMessages) {
    if (msg.role === 'system' && msg.metadata?.isCompactSummary) {
      const prior = storedRetainedContext(msg.metadata.retainedContext)
      if (prior) {
        for (const entry of prior.confirmations) {
          pushConfirmation(entry)
        }
      }
    }
  }
  for (const entry of extractAskUserConfirmations(compactedMessages)) {
    pushConfirmation(entry)
  }

  const selectedConfirmationsReversed: VerifiedConfirmation[] = []
  let remainingConfirmTokens = confirmationBudget
  for (let i = confirmationCandidates.length - 1; i >= 0 && remainingConfirmTokens > 0; i--) {
    const entry = confirmationCandidates[i]
    const tokens = estimateTokens(`${entry.question}\n${entry.answer}`) + 12
    if (tokens <= remainingConfirmTokens) {
      selectedConfirmationsReversed.push(entry)
      remainingConfirmTokens -= tokens
    } else {
      break
    }
  }
  const confirmations = selectedConfirmationsReversed.reverse()

  if (!userMessages.length && !confirmations.length) return undefined
  return { version: 1, userMessages, confirmations }
}

/**
 * Expand `summaryMsg.metadata.retainedContext` into role-separated `user` model messages
 * right after the compaction summary (never mutating stored history or UI display rows).
 */
export function expandRetainedContextMessages(messages: Message[]): Message[] {
  const summaryIndex = messages.findIndex(
    m => m.role === 'system' && m.metadata?.isCompactSummary && m.metadata.retainedContext !== undefined,
  )
  if (summaryIndex < 0) return messages

  const summaryMsg = messages[summaryIndex]
  const retained = storedRetainedContext(summaryMsg.metadata?.retainedContext)
  if (!retained) return messages

  const liveUserIds = new Set<string>()
  const liveAskUserCallIds = new Set<string>()
  for (let i = summaryIndex + 1; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'user' && m.id) liveUserIds.add(m.id)
    if (m.role === 'tool' && m.toolName === 'ask_user' && m.toolCallId) liveAskUserCallIds.add(m.toolCallId)
  }

  const injected: Message[] = []
  for (const entry of retained.userMessages) {
    if (liveUserIds.has(entry.id)) continue
    const suffix = entry.truncated ? ' (已截断，完整原文可用 search_history 检索)' : ''
    injected.push({
      id: `retained-user:${entry.id}`,
      role: 'user',
      content: `[早先用户原文保留 messageId=${entry.id}${suffix}]\n${entry.content}`,
      metadata: {
        retainedFromCompaction: true,
        sourceMessageId: entry.id,
      },
    })
  }

  const survivingConfirmations = retained.confirmations.filter(c => !liveAskUserCallIds.has(c.toolCallId))
  if (survivingConfirmations.length > 0) {
    const lines = survivingConfirmations.map(
      c => `- [toolCallId=${c.toolCallId}] 问：${c.question}\n  用户确认：${c.answer}`,
    )
    injected.push({
      id: `retained-confirmations:${summaryMsg.id ?? 'compact'}`,
      role: 'user',
      content: `[早先已确认的用户决策 (ask_user 逐字保留)]\n${lines.join('\n')}`,
      metadata: {
        retainedFromCompaction: true,
      },
    })
  }

  if (!injected.length) return messages
  return [
    ...messages.slice(0, summaryIndex + 1),
    ...injected,
    ...messages.slice(summaryIndex + 1),
  ]
}
