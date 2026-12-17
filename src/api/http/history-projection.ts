import type { Message } from '../../core/agent-context/types.js'
import { isPayloadTooLargeImageMarker } from '../../core/agent-loop/image-history.js'
import { finalResults } from '../../storage/results/index.js'

/** UI history uses display content; exact provider snapshots stay in storage/search_history. */
export function publicHistoryMessage(message: Message): Message {
  const { modelInputContent: _modelInputContent, providerReasoning: _providerReasoning, toolCall, ...display } = message
  const clientMessageId = typeof message.metadata?.clientMessageId === 'string' && message.metadata.clientMessageId
    ? message.metadata.clientMessageId
    : undefined
  const base = clientMessageId ? { ...display, clientMessageId } : display
  if (!toolCall) return base
  const { thoughtSignature: _thoughtSignature, ...publicToolCall } = toolCall
  return { ...base, toolCall: publicToolCall }
}

export function publicHistoryMessages(messages: Message[]): Message[] {
  return messages.filter(message => !isPayloadTooLargeImageMarker(message)).map(publicHistoryMessage)
}

/** Rollback revokes attachments independently of whether all history could be truncated. */
export async function publicSessionHistoryMessages(tenantId: string, messages: Message[], checkpointSessionId?: string): Promise<Message[]> {
  return publicHistoryMessages(await finalResults.projectHistory(tenantId, messages, checkpointSessionId))
}
