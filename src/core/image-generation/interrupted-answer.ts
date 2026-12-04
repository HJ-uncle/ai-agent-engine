import type { AgentContext, Message, ToolResult } from '../agent-context/types.js'
import { appendRunHistory } from '../agent-loop/append-run-history.js'
import { assertOwnedDispatch } from '../collaboration/execution-owner.js'
import { finalResults } from '../../storage/results/index.js'
import { rootRunStore } from '../../storage/root-runs/index.js'

// Only the trusted image tool can mint these in-process receipts. A successful plugin or a model's string output is not proof of delivery.
const singleImageReceipt = Object.freeze({}),
  componentImageReceipt = Object.freeze({})
export const imageDeliveryReceipt = (imageIsOnlyDeliverable: boolean): Record<string, unknown> =>
  imageIsOnlyDeliverable ? singleImageReceipt : componentImageReceipt
export function deliveredImageScope(receipt: ToolResult): 'only' | 'part' | undefined {
  if (receipt.success && receipt.metadata === singleImageReceipt) return 'only'
  if (receipt.success && receipt.metadata === componentImageReceipt) return 'part'
  return undefined
}

/** A terminal upstream rejection, content filter, or bad credential is not a truncated text stream. */
export function isInterruptedImageCloseout(error: unknown, streamStarted: boolean): boolean {
  let cause = error
  for (let depth = 0; depth < 4 && cause && typeof cause === 'object'; depth++) {
    const { code, cause: inner } = cause as { code?: unknown; cause?: unknown }
    if (
      code === 'INCOMPLETE_STREAM' ||
      (streamStarted && (code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'UND_ERR_SOCKET'))
    )
      return true
    cause = inner
  }
  return false
}

/** Only a previously prepared, validated original is deliverable after its text-only follow-up disconnects. */
export async function deliverImageAfterTextInterruption(ctx: AgentContext): Promise<string[] | undefined> {
  if (!ctx.executionOwner || ctx.signal?.aborted || !ctx.rootRunId || !ctx.turnId || !ctx.assistantMessageId)
    return undefined
  const requested = (await rootRunStore.get(ctx.tenantId, ctx.rootRunId))?.imageBatch?.frames
  if (!requested?.length || requested.some((frame) => frame.state !== 'succeeded')) return undefined
  const text = '原图已生成并保存。后续文字回复中断，无需重新出图。'
  let result
  try {
    result = await finalResults.prepare(ctx, text, ctx.assistantMessageId)
  } catch {
    return undefined
  } // The user may have changed the file or cancelled; the provider failure remains authoritative.
  if (
    result?.presentation !== 'generated-image' ||
    result.items.length !== requested.length ||
    !requested.every((frame) => result.items.some((item) => item.kind === 'image' && frame.assetId === item.assetId))
  )
    return undefined
  assertOwnedDispatch(ctx.executionOwner)
  const answer: Message & { conversationId: string } = {
    id: ctx.assistantMessageId,
    role: 'assistant',
    modelId: ctx.resolvedModel?.model ?? ctx.modelName,
    content: text,
    createdAt: Date.now(),
    metadata: { rootRunId: ctx.rootRunId, turnId: ctx.turnId, finalResult: result, textInterrupted: true },
    conversationId: ctx.turnId
  }
  await appendRunHistory(answer, ctx)
  await ctx.runObserver?.onOutcome?.({
    status: 'succeeded',
    stopReason: 'image_delivered_text_interrupted',
    output: text,
    finalOutput: text
  })
  const run = await rootRunStore.get(ctx.tenantId, result.runId)
  if (run?.status !== 'succeeded' || run.sessionId !== result.sessionId || run.turnId !== result.turnId) return []
  return [
    `\x00__assistant_msg_id__${ctx.assistantMessageId}`,
    '\n\n' + text,
    `\x00__final_result__${JSON.stringify(result)}`
  ]
}
