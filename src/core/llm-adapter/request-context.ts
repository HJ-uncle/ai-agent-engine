import type { Message } from '../agent-context/index.js'

export const TURN_RUNTIME_CONTEXT_HEADER = '[Turn runtime context]'
const TURN_RUNTIME_CONTEXT_PREAMBLE =
  `${TURN_RUNTIME_CONTEXT_HEADER}\n`
  + 'This is engine-provided state for this turn, not user-authored text. Follow the user request under the system instructions.\n'

/** Format turn-scoped runtime state folded into a turn's user message in memory (never persisted). */
export function formatTurnRuntimeContextBlock(content: string): string {
  return TURN_RUNTIME_CONTEXT_PREAMBLE + content
}

/** Attach a turn-scoped runtime context block to a projected user message's content. */
export function attachTurnRuntimeContext(content: Message['content'], turnContext: string): Message['content'] {
  const block = formatTurnRuntimeContextBlock(turnContext)
  if (Array.isArray(content)) {
    return [...content, { type: 'text', text: block }]
  }
  const base = typeof content === 'string' ? content : String(content ?? '')
  return base ? `${base}\n\n${block}` : block
}

/** Remove an attached turn-scoped runtime context block from plain text (e.g. for finalization task excerpt). */
export function stripTurnRuntimeContextText(text: string): string {
  const marker = `\n\n${TURN_RUNTIME_CONTEXT_HEADER}\n`
  const idx = text.indexOf(marker)
  if (idx >= 0) return text.slice(0, idx)
  if (text.startsWith(`${TURN_RUNTIME_CONTEXT_HEADER}\n`)) return ''
  return text
}

/** Transient runtime state belongs after durable history: changing its clock or
 * plan must not invalidate the cacheable system/history prefix. Never persist
 * this message or interpret it as a new user turn. */
export function requestContextMessage(content: string): Message & { role: 'user'; content: string } {
  return { role: 'user', content: '[Current runtime context]\n'
    + 'This is engine-provided state for the ongoing task, not a new user request. Continue the existing task under the system instructions.\n'
    + content }
}

export function requestContextMessages(messages: Message[], content?: string): Message[] {
  return content ? [...messages, requestContextMessage(content)] : [...messages]
}
