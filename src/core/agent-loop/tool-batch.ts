import { isDeepStrictEqual } from 'node:util'
import type { AgentContext, Pending, ToolCall, ToolNotExecutedReason, ToolOutcomeStatus, ToolResult } from '../agent-context/index.js'
import { isAbortError } from '../utils/abort.js'

export interface ParsedToolCall extends ToolCall {
  _parseError?: string
  _rawArgs?: string
  _providerId?: string
  _messageId?: string
}

export interface PreLaunchedToolCall {
  rawArgs: string
  messageId: string
  preflight: Promise<ToolResult | undefined>
  execute: Promise<ToolResult | undefined>
}

export interface RegisteredToolCall {
  call: ParsedToolCall
  messageId: string
}

export type DeferredRegisteredToolCall = RegisteredToolCall & { batchIndex: number }

export interface BatchExecution {
  results: ToolResult[]
  pending?: Pending
  pendingList?: Pending[]
  deferredToolCalls?: DeferredRegisteredToolCall[]
  yieldedForUserInput?: boolean
  /** Propagate after all announced calls have durable terminal receipts. */
  inputCheckError?: unknown
}

function statusResult(status: ToolOutcomeStatus, output: string, error?: string): ToolResult {
  return { success: status === 'succeeded', status, output, error, durationMs: 0 }
}

/** These calls never started; preserve a terminal receipt without claiming an in-flight interruption. */
export function notExecutedResult(output: string, reason: ToolNotExecutedReason, error?: string): ToolResult {
  return { ...statusResult('cancelled', output, error), metadata: { notExecuted: true, notExecutedReason: reason } }
}

export function normalizeToolResult(result: ToolResult, durationMs = result.durationMs ?? 0): ToolResult {
  const metadataStatus = result.metadata?.status ?? result.metadata?.diagnosticStatus
  const status = result.status ?? (result.needsConfirmation ? 'waiting'
    : metadataStatus === 'cancelled' ? 'cancelled'
    : metadataStatus === 'interrupted' ? 'interrupted'
    : result.success ? 'succeeded' : 'failed')
  return { ...result, success: status === 'succeeded', status, durationMs: result.durationMs ?? durationMs }
}

function invocationContext(ctx: AgentContext, item: RegisteredToolCall): AgentContext {
  return { ...ctx, currentToolCallId: item.call.id, currentMessageId: item.messageId }
}

function askQuestionSummary(args: Record<string, unknown>): string {
  if (typeof args.question === 'string' && args.question.trim()) return args.question
  if (Array.isArray(args.questions)) {
    const prompts = args.questions
      .map(entry => (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as Record<string, unknown>).question === 'string')
        ? String((entry as Record<string, unknown>).question).trim()
        : '')
      .filter(Boolean)
    if (prompts.length === 1) return prompts[0]
    if (prompts.length > 1) return `${prompts[0]}（共 ${prompts.length} 个问题）`
  }
  return ''
}

function pendingFor(item: RegisteredToolCall, result: ToolResult): Pending {
  const { call, messageId } = item
  const ask = call.name === 'ask_user'
  const question = ask ? askQuestionSummary(call.args)
    : result.pendingAction?.type === 'source_change'
      ? String(result.pendingAction.reason ?? result.output)
      : `安全策略拦截了此操作，是否允许执行？\n原因：${result.pendingAction?.reason ?? result.output}`
  const sourceChoices = result.pendingAction?.type === 'source_change' && Array.isArray(result.pendingAction.choices)
    ? result.pendingAction.choices.filter(choice => typeof choice === 'string') : undefined
  return {
    requestId: call.id, toolCallId: call.id, toolName: call.name, args: call.args,
    messageId, kind: ask ? 'ask' : 'permission', status: 'pending', question,
    options: ask ? (Array.isArray(call.args.options) ? call.args.options : undefined) : sourceChoices ?? ['approved', 'rejected'],
    pendingAction: result.pendingAction,
  }
}

export async function executeRegisteredTool(item: RegisteredToolCall, ctx: AgentContext): Promise<ToolResult> {
  if (ctx.signal?.aborted) return statusResult('cancelled', 'Tool execution cancelled before start', 'Cancelled')
  const started = Date.now()
  try {
    await ctx.runObserver?.onToolStart?.({ toolCallId: item.call.id, name: item.call.name, args: item.call.args })
    const result = await ctx.tools.execute(item.call.name, item.call.args, invocationContext(ctx, item))
    return normalizeToolResult(result, Date.now() - started)
  } catch (error) {
    const cancelled = isAbortError(error, ctx.signal)
    return {
      ...statusResult(cancelled ? 'cancelled' : 'failed', cancelled ? 'Tool execution cancelled' : `Tool error: ${error instanceof Error ? error.message : String(error)}`,
        cancelled ? 'Cancelled' : error instanceof Error ? error.message : String(error)),
      durationMs: Date.now() - started,
    }
  }
}

/** All decisions precede side effects; only explicitly classified groups overlap. */
export async function executeToolBatch(items: RegisteredToolCall[], ctx: AgentContext, offeredTools?: ReadonlySet<string>,
  hasPendingUserInput?: () => Promise<boolean>, preLaunched?: ReadonlyMap<string, PreLaunchedToolCall>): Promise<BatchExecution> {
  const results: Array<ToolResult | undefined> = new Array(items.length)
  const started = new Set<number>()
  const deferUnstarted = async (): Promise<BatchExecution | undefined> => {
    if (!hasPendingUserInput || ctx.signal?.aborted) return undefined
    let pending: boolean
    try { pending = await hasPendingUserInput() }
    catch (error) {
      for (let index = 0; index < items.length; index++) if (!started.has(index)) {
        results[index] = notExecutedResult('用户补充检查失败，此工具未执行。', 'run_ended', 'USER_INPUT_CHECK_FAILED')
      }
      return { results: results as ToolResult[], inputCheckError: error }
    }
    if (!pending) return undefined
    for (let index = 0; index < items.length; index++) if (!started.has(index)) {
      results[index] = notExecutedResult('收到用户补充，此工具尚未执行；先处理最新要求，再重新规划。', 'user_input_pending', 'USER_INPUT_PENDING')
    }
    return { results: results as ToolResult[], yieldedForUserInput: true }
  }
  const beforePreflight = await deferUnstarted()
  if (beforePreflight) return beforePreflight
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (ctx.signal?.aborted) {
      results[index] = statusResult('cancelled', 'Tool execution cancelled before start', 'Cancelled')
      continue
    }
    if (offeredTools && !offeredTools.has(item.call.name)) {
      const recoverable = ctx.tools.has(item.call.name) && offeredTools.has('load_tools')
      results[index] = statusResult('failed', JSON.stringify({
        code: 'TOOL_NOT_LOADED', toolName: item.call.name, retryable: recoverable,
        message: recoverable
          ? 'Tool not executed: its definition was not offered in this request. Call load_tools with this exact name, then use the complete schema in the next request.'
          : 'Tool not executed: this tool was not offered in the current request. Use the available definitions.',
      }))
      continue
    }
    if (item.call._parseError) {
      // Keep malformed provider output actionable without replaying the full
      // argument blob into the next model request. Large embedded workbooks,
      // shell snippets and escaped JSON can turn this receipt into a second
      // token sink, while the model only needs to know which call to regenerate.
      const output = JSON.stringify({
        code: 'TOOL_ARGUMENTS_INVALID',
        message: '工具参数不是有效 JSON，工具未执行。请重新生成一条完整的工具调用，不要追加到上一条参数片段；大型内容请先写入文件，再传路径或引用。',
        toolName: item.call.name,
        retryable: true,
        parseError: item.call._parseError,
        rawArgsCharacters: item.call._rawArgs?.length ?? 0,
      })
      results[index] = statusResult('failed', output, item.call._parseError)
      continue
    }
    try {
      const pre = preLaunched?.get(item.call.id)
      const decision = pre && pre.rawArgs === item.call._rawArgs
        ? await pre.preflight
        : await ctx.tools.preflight?.(item.call.name, item.call.args, invocationContext(ctx, item))
      if (decision) results[index] = normalizeToolResult(decision)
      else if (item.call.name === 'ask_user') results[index] = { ...statusResult('waiting', '等待用户回答'), needsConfirmation: true }
    } catch (error) {
      results[index] = statusResult(isAbortError(error, ctx.signal) ? 'cancelled' : 'failed', `Tool preflight failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const collectWaitingIndexes = (): number[] => {
    const indexes: number[] = []
    for (let index = 0; index < items.length; index++) {
      if (results[index]?.status === 'waiting') indexes.push(index)
    }
    return indexes
  }

  // Preflight awaits may admit steering while preparing an old approval. No
  // operation has run yet, so defer that approval with the unstarted batch.
  const afterPreflight = await deferUnstarted()
  if (afterPreflight) return afterPreflight
  let waitingIndexes = collectWaitingIndexes()
  if (waitingIndexes.length === 0) {
    let deliveryStaged = false
    for (let index = 0; index < items.length;) {
      if (results[index]) { index++; continue }
      if (started.size) {
        const beforeNextGroup = await deferUnstarted()
        if (beforeNextGroup) return beforeNextGroup
      }
      if (deliveryStaged && !['plan_update', 'deliver_files'].includes(items[index].call.name)) {
        results[index++] = statusResult('failed', JSON.stringify({ code: 'FINAL_DELIVERY_CLOSEOUT',
          message: 'Tool not executed: the complete final file list was already registered in this batch. Reconcile the plan and answer. For a concrete repair, first clear deliver_files with items:[], then repair, validate and register again.' }))
        continue
      }
      const mode = items[index].call.name === 'deliver_files' ? 'serial'
        : ctx.tools.executionMode?.(items[index].call.name, items[index].call.args) ?? 'serial'
      const indexes = [index++]
      if (mode !== 'serial' && !deliveryStaged) {
        while (index < items.length && !results[index] && ctx.tools.executionMode?.(items[index].call.name, items[index].call.args) === mode
          && items[index].call.name !== 'deliver_files') indexes.push(index++)
      }
      // Each wrapper captures execution errors; every launched sibling finishes.
      await Promise.all(indexes.map(async i => {
        started.add(i)
        const item = items[i]
        const pre = preLaunched?.get(item.call.id)
        if (pre && pre.rawArgs === item.call._rawArgs) {
          await ctx.runObserver?.onToolStart?.({ toolCallId: item.call.id, name: item.call.name, args: item.call.args })
          results[i] = (await pre.execute) ?? statusResult('cancelled', 'Tool execution cancelled before start', 'Cancelled')
        } else {
          results[i] = await executeRegisteredTool(item, ctx)
        }
      }))
      for (const i of indexes) if (!ctx.parentSessionId && ctx.rootRunId && ctx.turnId && items[i].call.name === 'deliver_files'
        && results[i]?.success && Array.isArray(items[i].call.args.items)) {
        deliveryStaged = (items[i].call.args.items as unknown[]).length > 0
      }
      waitingIndexes = collectWaitingIndexes()
      if (waitingIndexes.length > 0) break
    }
  }

  if (waitingIndexes.length > 0 && !ctx.signal?.aborted) {
    const waitingSet = new Set(waitingIndexes)
    const pendingList: Pending[] = []
    for (const index of waitingIndexes) {
      const pending = pendingFor(items[index], results[index]!)
      // Coalesce only identical pre-execution command prompts in this batch.
      // Never grant the duplicate an approval or enqueue it for later execution.
      if (pending.toolName === 'execute_cmd' && pending.pendingAction?.type === 'confirm_command'
        && pendingList.some(first => first.toolName === pending.toolName && isDeepStrictEqual(first.args, pending.args)
          && isDeepStrictEqual(first.pendingAction, pending.pendingAction))) {
        results[index] = { ...statusResult('interrupted', '同批相同命令已请求确认，此重复调用未执行'), metadata: { notExecuted: true } }
      } else pendingList.push(pending)
    }
    const deferredToolCalls: DeferredRegisteredToolCall[] = []
    for (let index = 0; index < items.length; index++) {
      if (!waitingSet.has(index) && !results[index]) {
        results[index] = {
          ...statusResult('waiting', '等待同批提问或确认完成后继续执行'),
          metadata: { deferred: true, waitingReason: 'batch_waiting' },
        }
        deferredToolCalls.push({ ...items[index], batchIndex: index })
      }
    }
    return { results: results as ToolResult[], pending: pendingList[0], pendingList, deferredToolCalls }
  }
  return {
    results: items.map((_item, index) => results[index]?.status === 'waiting'
      ? statusResult('cancelled', '等待请求已取消', 'Cancelled')
      : results[index] ?? statusResult('cancelled', 'Tool execution cancelled before start', 'Cancelled')),
  }
}
