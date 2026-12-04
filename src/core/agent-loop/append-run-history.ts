import type { AgentContext, Message } from '../agent-context/index.js'

/** Keep the original history object so authenticated collaboration origins remain intact. */
export function appendRunHistory(message: Message, ctx: AgentContext): ReturnType<AgentContext['history']['append']> {
  const metadata = { ...message.metadata }
  // This display identity is minted by the runtime, never by tool/provider metadata.
  delete metadata.subagentRunId
  if (ctx.runId && ctx.parentSessionId && ctx.sessionId !== ctx.parentSessionId) metadata.subagentRunId = ctx.runId
  delete metadata.executionAttemptId
  delete metadata.attemptId
  delete metadata.assistantSegmentId
  delete metadata.executionContinuation
  const attemptId = ctx.executionContinuation?.attemptId ?? ctx.executionAttemptId
  if (attemptId) {
    metadata.attemptId = attemptId
    metadata.executionAttemptId = attemptId
    if (ctx.assistantMessageId) metadata.assistantSegmentId = ctx.assistantMessageId
  }
  if (ctx.executionContinuation) {
    metadata.executionContinuation = { ...ctx.executionContinuation }
  }
  return ctx.history.append({ ...message, metadata }, ctx)
}
