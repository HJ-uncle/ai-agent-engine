import { createHash } from 'node:crypto'
import type { AnthropicThinkingReplayBlock, Message } from '../agent-context/index.js'

export const ANTHROPIC_PREFIX_BINDING_SEED = 'aether-anthropic-prefix-binding/v1'
const REQUEST_CONTEXT_PREFIX = '[Current runtime context]\n'

export interface AnthropicWireMessage {
  role: 'user' | 'assistant'
  content: string | Array<Record<string, unknown>>
}

export interface AnthropicPrefixContext {
  route: string
  system?: unknown
  tools?: readonly unknown[]
}

export interface AnthropicPrefixEntry {
  source: Message
  wire: AnthropicWireMessage
}

export interface BoundAnthropicMessagesResult {
  messages: AnthropicWireMessage[]
  finalPrefixDigest: string
  omittedCount: number
  /**
   * True when an assistant turn with `tool_use` inside the active (unclosed)
   * tool-call chain lost its signed thinking block due to prefix mismatch.
   * Anthropic rejects `thinking: { type: 'enabled' }` on that exact turn unless
   * every active assistant tool_use message begins with a thinking block.
   */
  strippedActiveToolTurnThinking: boolean
}

export function normalizeAnthropicRouteKey(baseURL: string | undefined, model: string): string {
  return `${(baseURL ?? '').replace(/\/+$/, '')}|${model}`
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue)
  }
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) {
    // Strip sliding prompt-cache markers so breakpoint movement never invalidates thinking signatures
    if (key === 'cache_control') continue
    const child = record[key]
    if (child === undefined) continue
    out[key] = canonicalizeValue(child)
  }
  return out
}

function stableJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value))
}

function sha256Hex(parts: readonly string[]): string {
  const hash = createHash('sha256')
  for (const part of parts) {
    hash.update(part)
    hash.update('\0')
  }
  return hash.digest('hex')
}

function isRequestContextTextBlock(block: unknown): boolean {
  if (!block || typeof block !== 'object') return false
  const record = block as { type?: unknown; text?: unknown }
  return record.type === 'text' && typeof record.text === 'string' && record.text.startsWith(REQUEST_CONTEXT_PREFIX)
}

function toBlockArray(content: string | Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return Array.isArray(content) ? content : [{ type: 'text', text: content }]
}

/**
 * Normalize one merged Anthropic wire turn for prefix hashing:
 * - Drops trailing `[Current runtime context]` user blocks (clock / dynamic state)
 * - Drops assistant `thinking` / `redacted_thinking` blocks so omitting an older
 *   thinking block does not cascade-invalidate newer turns.
 */
function stableWireTurnForHash(turn: AnthropicWireMessage, isLastTurn: boolean): AnthropicWireMessage | null {
  const blocks = toBlockArray(turn.content)
  if (turn.role === 'user') {
    const filtered = isLastTurn
      ? blocks.filter((block, idx) => !(idx === blocks.length - 1 && isRequestContextTextBlock(block)))
      : blocks
    if (filtered.length === 0) return null
    return { role: 'user', content: filtered }
  }

  const filtered = blocks.filter(block => block?.type !== 'thinking' && block?.type !== 'redacted_thinking')
  return { role: 'assistant', content: filtered }
}

export interface AnthropicPrefixChain {
  currentDigest(): string
  advance(turn: AnthropicWireMessage, isLastTurn?: boolean): string
}

export function createAnthropicPrefixChain(ctx: AnthropicPrefixContext): AnthropicPrefixChain {
  let digest = sha256Hex([
    ANTHROPIC_PREFIX_BINDING_SEED,
    ctx.route,
    stableJson(ctx.system ?? null),
    stableJson(ctx.tools ?? []),
  ])

  return {
    currentDigest(): string {
      return digest
    },
    advance(turn: AnthropicWireMessage, isLastTurn = false): string {
      const stable = stableWireTurnForHash(turn, isLastTurn)
      if (!stable) return digest
      digest = sha256Hex([digest, stableJson(stable)])
      return digest
    },
  }
}

function isPlainUserTurn(turn: AnthropicWireMessage): boolean {
  if (turn.role !== 'user') return false
  if (typeof turn.content === 'string') {
    return !turn.content.startsWith(REQUEST_CONTEXT_PREFIX)
  }
  const nonDynamic = turn.content.filter(block => !isRequestContextTextBlock(block))
  if (nonDynamic.length === 0) return false
  return nonDynamic.some(block => block?.type !== 'tool_result')
}

function hasToolUseBlock(turn: AnthropicWireMessage): boolean {
  if (turn.role !== 'assistant' || !Array.isArray(turn.content)) return false
  return turn.content.some(block => block?.type === 'tool_use')
}

function hasThinkingBlock(turn: AnthropicWireMessage): boolean {
  if (turn.role !== 'assistant' || !Array.isArray(turn.content)) return false
  return turn.content.some(block => block?.type === 'thinking' || block?.type === 'redacted_thinking')
}

function extractAnthropicReplay(sources: readonly Message[]): {
  route: string
  prefixDigest: string
  blocks: AnthropicThinkingReplayBlock[]
} | undefined {
  for (const source of sources) {
    const replay = source.providerReasoning
    if (replay?.protocol === 'anthropic' && Array.isArray(replay.blocks) && replay.blocks.length > 0) {
      return replay
    }
  }
  return undefined
}

function isValidReplayBlock(block: AnthropicThinkingReplayBlock): boolean {
  if (block.type === 'thinking') {
    return typeof block.thinking === 'string' && typeof block.signature === 'string' && block.signature.length > 0
  }
  if (block.type === 'redacted_thinking') {
    return typeof block.data === 'string' && block.data.length > 0
  }
  return false
}

/**
 * Merge adjacent same-role Anthropic wire messages while preserving source
 * message provenance, then verify and inject signed thinking blocks whose
 * prefix digest matches the live conversation prefix.
 */
export function bindAnthropicThinkingBlocks(
  entries: readonly AnthropicPrefixEntry[],
  ctx: AnthropicPrefixContext,
  options: { thinkingEnabled: boolean },
): BoundAnthropicMessagesResult {
  const mergedTurns: Array<{ wire: AnthropicWireMessage; sources: Message[] }> = []

  for (const entry of entries) {
    const prev = mergedTurns[mergedTurns.length - 1]
    if (prev && prev.wire.role === entry.wire.role) {
      prev.wire = {
        role: prev.wire.role,
        content: [...toBlockArray(prev.wire.content), ...toBlockArray(entry.wire.content)],
      }
      prev.sources.push(entry.source)
    } else {
      mergedTurns.push({
        wire: {
          role: entry.wire.role,
          content: Array.isArray(entry.wire.content) ? entry.wire.content.slice() : entry.wire.content,
        },
        sources: [entry.source],
      })
    }
  }

  // Find the index of the latest genuine user turn (not pure tool_result or runtime context)
  let lastPlainUserIndex = -1
  for (let i = mergedTurns.length - 1; i >= 0; i--) {
    if (isPlainUserTurn(mergedTurns[i].wire)) {
      lastPlainUserIndex = i
      break
    }
  }

  const chain = createAnthropicPrefixChain(ctx)
  const messages: AnthropicWireMessage[] = []
  let omittedCount = 0
  let strippedActiveToolTurnThinking = false

  for (let i = 0; i < mergedTurns.length; i++) {
    const { wire, sources } = mergedTurns[i]
    const isLastTurn = i === mergedTurns.length - 1
    let outputWire = wire

    if (wire.role === 'assistant') {
      const replay = extractAnthropicReplay(sources)
      const inActiveToolChain = i > lastPlainUserIndex && hasToolUseBlock(wire)
      if (replay) {
        const validBlocks = replay.blocks.filter(isValidReplayBlock)
        const digestMatches = replay.route === ctx.route && replay.prefixDigest === chain.currentDigest()
        if (options.thinkingEnabled && digestMatches && validBlocks.length > 0) {
          const existingBlocks = toBlockArray(wire.content)
          outputWire = {
            role: 'assistant',
            content: [...validBlocks.map(b => ({ ...b })), ...existingBlocks],
          }
        } else if (validBlocks.length > 0) {
          omittedCount++
          if (options.thinkingEnabled && inActiveToolChain && !hasThinkingBlock(outputWire)) {
            strippedActiveToolTurnThinking = true
          }
        }
      } else if (options.thinkingEnabled && inActiveToolChain && !hasThinkingBlock(outputWire)) {
        // An active tool-use assistant turn created before signing or without a valid signature
        // also violates Anthropic's thinking-enabled tool-use precondition.
        const hadAnyReasoning = sources.some(s => Boolean(s.reasoningContent?.trim()))
        if (hadAnyReasoning) {
          strippedActiveToolTurnThinking = true
        }
      }
    }

    messages.push(outputWire)
    chain.advance(wire, isLastTurn)
  }

  return {
    messages,
    finalPrefixDigest: chain.currentDigest(),
    omittedCount,
    strippedActiveToolTurnThinking,
  }
}
