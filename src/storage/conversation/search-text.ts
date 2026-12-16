import type { Message, MessageRole } from '../../core/agent-context/types.js'

export const SNIPPET_CONTEXT = 60
export type SearchMatchMode = 'literal' | 'regex'
export type SearchCaseMode = 'insensitive' | 'sensitive' | 'smart'
export type SearchSortMode = 'recent' | 'matches' | 'relevance'

export interface SearchTimeRange {
  sinceMs?: number
  untilMs?: number
}

export function matchesSearchTimeRange(createdAt: unknown, range?: SearchTimeRange): boolean {
  if (!range || (range.sinceMs === undefined && range.untilMs === undefined)) return true
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return false
  if (range.sinceMs !== undefined && createdAt < range.sinceMs) return false
  if (range.untilMs !== undefined && createdAt > range.untilMs) return false
  return true
}

export interface ConversationTextMatcher {
  readonly query: string
  readonly matchMode: SearchMatchMode
  readonly caseMode: SearchCaseMode
  readonly caseSensitive: boolean
  /** Conservative 3+ char literal substring required by every match; null when FTS cannot prefilter safely. */
  readonly ftsAnchor: string | null
  buildSnippet(text: string): { text: string; matchRanges: Array<[number, number]> } | null
}

const UPPERCASE_RE = /\p{Lu}/u
const REGEX_META_ESCAPES = new Set([
  'd', 'D', 'w', 'W', 's', 'S', 'b', 'B', 'p', 'P',
  'n', 'r', 't', 'f', 'v', 'x', 'u', 'c', 'k',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
])

/**
 * Smart Case: lowercase queries stay case-insensitive; any unescaped uppercase
 * letter switches to case-sensitive. In regex mode, escape sequences such as
 * `\S`, `\D`, `\W`, `\B`, `\P{...}` and `\p{Lu}` are ignored so metacharacters
 * do not falsely trigger case sensitivity.
 */
export function resolveCaseSensitive(query: string, matchMode: SearchMatchMode, caseMode: SearchCaseMode): boolean {
  if (caseMode === 'sensitive') return true
  if (caseMode === 'insensitive') return false
  if (matchMode === 'literal') return UPPERCASE_RE.test(query)
  for (let i = 0; i < query.length; i++) {
    const ch = query[i]
    if (ch === '\\') {
      const next = query[i + 1]
      if (!next) break
      if ((next === 'p' || next === 'P' || next === 'k') && query[i + 2] === '{') {
        const close = query.indexOf('}', i + 3)
        i = close >= 0 ? close : query.length
        continue
      }
      if (next === 'u' && query[i + 2] === '{') {
        const close = query.indexOf('}', i + 3)
        i = close >= 0 ? close : query.length
        continue
      }
      i += 1
      continue
    }
    if (UPPERCASE_RE.test(ch)) return true
  }
  return false
}

function isZeroMinQuantifier(pattern: string, index: number): boolean {
  const ch = pattern[index]
  if (ch === '?' || ch === '*') return true
  if (ch === '{') {
    const match = /^\{0(?:,\d*)?\}/.exec(pattern.slice(index))
    return Boolean(match)
  }
  return false
}

/**
 * Extract the longest guaranteed literal run (>= 3 chars) at top-level regex
 * depth so FTS5/SQLite can narrow candidates without missing any match.
 * Returns null whenever top-level alternation (`|`) or optional/class constructs
 * prevent a sound literal prefilter.
 */
export function extractRegexLiteralAnchor(pattern: string): string | null {
  let depth = 0
  let inClass = false
  const runs: string[] = []
  let current = ''
  const flush = (): void => {
    const trimmed = current.trim()
    if (trimmed.length >= 3) runs.push(trimmed)
    current = ''
  }

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (inClass) {
      if (ch === '\\') { i++; continue }
      if (ch === ']') inClass = false
      continue
    }
    if (ch === '\\') {
      const next = pattern[i + 1]
      if (!next) { flush(); break }
      if (depth === 0 && !REGEX_META_ESCAPES.has(next)) {
        const after = i + 2
        if (isZeroMinQuantifier(pattern, after)) {
          flush()
        } else {
          current += next
        }
      } else {
        flush()
      }
      i += 1
      continue
    }
    if (ch === '[') {
      flush()
      inClass = true
      continue
    }
    if (ch === '(') {
      flush()
      depth++
      continue
    }
    if (ch === ')') {
      flush()
      if (depth > 0) depth--
      continue
    }
    if (ch === '|' && depth === 0) {
      return null
    }
    if (depth > 0) continue

    if (ch === '.' || ch === '^' || ch === '$' || ch === '*' || ch === '+' || ch === '?' || ch === '{' || ch === '}') {
      flush()
      if (ch === '{') {
        const close = pattern.indexOf('}', i + 1)
        if (close > i) i = close
      }
      continue
    }
    if (isZeroMinQuantifier(pattern, i + 1)) {
      flush()
      continue
    }
    current += ch
  }
  flush()
  if (!runs.length) return null
  runs.sort((a, b) => b.length - a.length)
  return runs[0]
}

/** Only visible text blocks are searchable; images, thinking and tool blocks are skipped. */
export function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const item = part as { type?: unknown; text?: unknown }
    if ((item.type === 'text' || item.type === 'input_text') && typeof item.text === 'string') parts.push(item.text)
  }
  return parts.join('\n')
}

/** Interpret a JSON-encoded multipart body stored in a SQLite row like rowToMessage does. */
export function parseStoredContent(role: MessageRole | string, raw: unknown): unknown {
  if (typeof raw !== 'string' || role === 'tool') return raw
  if (raw.startsWith('[') || raw.startsWith('{')) {
    try { return JSON.parse(raw) } catch { /* not JSON */ }
  }
  return raw
}

function buildLiteralSnippet(
  text: string,
  needle: string,
  caseSensitive: boolean,
): { text: string; matchRanges: Array<[number, number]> } | null {
  if (!needle) return null
  const haystack = caseSensitive ? text : text.toLowerCase()
  const target = caseSensitive ? needle : needle.toLowerCase()
  const first = haystack.indexOf(target)
  if (first < 0) return null
  const start = Math.max(0, first - SNIPPET_CONTEXT)
  const end = Math.min(text.length, first + target.length + SNIPPET_CONTEXT)
  const matchRanges: Array<[number, number]> = []
  let from = first
  while (from + target.length <= end) {
    const index = haystack.indexOf(target, from)
    if (index < 0 || index + target.length > end) break
    matchRanges.push([index - start, index - start + target.length])
    from = index + target.length
  }
  return { text: text.slice(start, end), matchRanges }
}

const MAX_SNIPPET_REGEX_MATCHES = 128
const MAX_ZERO_WIDTH_ADVANCES = 10_000

function advanceCodePoint(text: string, index: number): number {
  const code = text.charCodeAt(index)
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const next = text.charCodeAt(index + 1)
    if (next >= 0xdc00 && next <= 0xdfff) return index + 2
  }
  return index + 1
}

function buildRegexSnippet(
  text: string,
  regex: RegExp,
): { text: string; matchRanges: Array<[number, number]> } | null {
  regex.lastIndex = 0
  let firstStart = -1
  let firstEnd = -1
  let zeroWidthSteps = 0
  while (regex.lastIndex <= text.length) {
    const match = regex.exec(text)
    if (!match) break
    if (match[0].length === 0) {
      if (regex.lastIndex >= text.length || ++zeroWidthSteps > MAX_ZERO_WIDTH_ADVANCES) break
      regex.lastIndex = advanceCodePoint(text, regex.lastIndex)
      continue
    }
    firstStart = match.index
    firstEnd = match.index + match[0].length
    break
  }
  if (firstStart < 0) return null

  const start = Math.max(0, firstStart - SNIPPET_CONTEXT)
  const end = Math.min(text.length, firstEnd + SNIPPET_CONTEXT)
  const matchRanges: Array<[number, number]> = [[firstStart - start, firstEnd - start]]

  // Only continue scanning within the visible snippet window; matches past `end` cannot appear in the snippet.
  while (matchRanges.length < MAX_SNIPPET_REGEX_MATCHES && regex.lastIndex < end) {
    const match = regex.exec(text)
    if (!match) break
    if (match[0].length === 0) {
      if (regex.lastIndex >= end || ++zeroWidthSteps > MAX_ZERO_WIDTH_ADVANCES) break
      regex.lastIndex = advanceCodePoint(text, regex.lastIndex)
      continue
    }
    const mStart = match.index
    const mEnd = mStart + match[0].length
    if (mStart >= end) break
    if (mEnd <= end) {
      matchRanges.push([mStart - start, mEnd - start])
    }
  }
  return { text: text.slice(start, end), matchRanges }
}

export function createConversationTextMatcher(
  query: string,
  matchMode: SearchMatchMode = 'literal',
  caseMode: SearchCaseMode = 'insensitive',
): { ok: true; matcher: ConversationTextMatcher } | { ok: false; message: string } {
  const caseSensitive = resolveCaseSensitive(query, matchMode, caseMode)
  if (matchMode === 'regex') {
    let regex: RegExp
    try {
      regex = new RegExp(query, caseSensitive ? 'gu' : 'giu')
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return { ok: false, message: `参数验证失败：正则表达式无效（${detail}）` }
    }
    const ftsAnchor = extractRegexLiteralAnchor(query)
    return {
      ok: true,
      matcher: {
        query,
        matchMode,
        caseMode,
        caseSensitive,
        ftsAnchor,
        buildSnippet: text => buildRegexSnippet(text, regex),
      },
    }
  }

  const trimmed = query.trim()
  return {
    ok: true,
    matcher: {
      query,
      matchMode,
      caseMode,
      caseSensitive,
      ftsAnchor: trimmed.length >= 3 ? trimmed : null,
      buildSnippet: text => buildLiteralSnippet(text, query, caseSensitive),
    },
  }
}

export function buildSnippet(text: string, needleLower: string): { text: string; matchRanges: Array<[number, number]> } | null {
  return buildLiteralSnippet(text, needleLower, false)
}

export interface ExtractedSearchSnippet {
  messageId: string
  turnId?: string
  runId?: string
  role: MessageRole
  createdAt?: number
  text: string
  matchRanges: Array<[number, number]>
}

export function metadataTurnRun(message: Message, fallbackTurnId?: string): { turnId?: string; runId?: string } {
  const metadata = message.metadata && typeof message.metadata === 'object'
    ? message.metadata as Record<string, unknown> : undefined
  const turnId = typeof metadata?.turnId === 'string' && metadata.turnId
    ? metadata.turnId : typeof fallbackTurnId === 'string' && fallbackTurnId ? fallbackTurnId : undefined
  const runId = typeof metadata?.rootRunId === 'string' && metadata.rootRunId
    ? metadata.rootRunId : typeof metadata?.runId === 'string' && metadata.runId ? metadata.runId : undefined
  return { ...(turnId ? { turnId } : {}), ...(runId ? { runId } : {}) }
}

const SLICE_YIELD_MS = 8

export function yieldTimeSlice(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

export function collectMessageMatches(
  messages: Message[],
  queryOrMatcher: string | ConversationTextMatcher,
  roles: MessageRole[],
  timeRange?: SearchTimeRange,
): ExtractedSearchSnippet[] {
  const matcher = typeof queryOrMatcher === 'string'
    ? (() => {
        const created = createConversationTextMatcher(queryOrMatcher, 'literal', 'insensitive')
        return created.ok ? created.matcher : null
      })()
    : queryOrMatcher
  if (!matcher) return []
  const roleSet = new Set(roles)
  const out: ExtractedSearchSnippet[] = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (!roleSet.has(message.role)) continue
    if (!matchesSearchTimeRange(message.createdAt, timeRange)) continue
    const text = extractMessageText(message.content)
    if (!text) continue
    const snippet = matcher.buildSnippet(text)
    if (!snippet) continue
    const ids = metadataTurnRun(message, (message as Message & { conversationId?: string }).conversationId)
    out.push({
      messageId: message.id || `row-${index}`,
      ...ids,
      role: message.role,
      ...(typeof message.createdAt === 'number' && Number.isFinite(message.createdAt) ? { createdAt: message.createdAt } : {}),
      text: snippet.text,
      matchRanges: snippet.matchRanges,
    })
  }
  return out
}

/**
 * Async variant that yields to the Node event loop roughly every 8ms so heavy
 * regex or unindexed live scans never starve active chat streams or heartbeats.
 */
export async function collectMessageMatchesAsync(
  messages: Message[],
  matcher: ConversationTextMatcher,
  roles: MessageRole[],
  signal?: AbortSignal,
  deadlineMs?: number,
  timeRange?: SearchTimeRange,
): Promise<{ snippets: ExtractedSearchSnippet[]; aborted: boolean; timedOut: boolean }> {
  const roleSet = new Set(roles)
  const out: ExtractedSearchSnippet[] = []
  let sliceStart = Date.now()
  for (let index = 0; index < messages.length; index++) {
    if (signal?.aborted) return { snippets: out, aborted: true, timedOut: false }
    const now = Date.now()
    if (deadlineMs !== undefined && now >= deadlineMs) {
      return { snippets: out, aborted: false, timedOut: true }
    }
    if (now - sliceStart >= SLICE_YIELD_MS) {
      await yieldTimeSlice()
      sliceStart = Date.now()
      if (signal?.aborted) return { snippets: out, aborted: true, timedOut: false }
      if (deadlineMs !== undefined && sliceStart >= deadlineMs) {
        return { snippets: out, aborted: false, timedOut: true }
      }
    }
    const message = messages[index]
    if (!roleSet.has(message.role)) continue
    if (!matchesSearchTimeRange(message.createdAt, timeRange)) continue
    const text = extractMessageText(message.content)
    if (!text) continue
    const snippet = matcher.buildSnippet(text)
    if (!snippet) continue
    const ids = metadataTurnRun(message, (message as Message & { conversationId?: string }).conversationId)
    out.push({
      messageId: message.id || `row-${index}`,
      ...ids,
      role: message.role,
      ...(typeof message.createdAt === 'number' && Number.isFinite(message.createdAt) ? { createdAt: message.createdAt } : {}),
      text: snippet.text,
      matchRanges: snippet.matchRanges,
    })
  }
  return { snippets: out, aborted: false, timedOut: false }
}

/**
 * Fallback relevance heuristic for matches that do not have an FTS5 BM25 score
 * (short 1-2 char literals, anchorless regexes, or unindexed live scans).
 * Higher score means more relevant: rewards match count, density and earlier occurrence.
 */
export function computeFallbackSnippetRelevance(snippet: { text: string; matchRanges: Array<[number, number]> }): number {
  const rangeCount = Math.max(1, snippet.matchRanges.length)
  const textLen = Math.max(1, snippet.text.length)
  let matchedChars = 0
  for (const [start, end] of snippet.matchRanges) {
    if (end > start) matchedChars += end - start
  }
  const density = Math.min(1, matchedChars / textLen)
  const firstPos = snippet.matchRanges[0]?.[0] ?? textLen
  const earlyBonus = 1 / (1 + firstPos / 40)
  return rangeCount + density * 2 + earlyBonus
}