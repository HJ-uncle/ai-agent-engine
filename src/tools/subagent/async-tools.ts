import { createHash } from 'node:crypto'
import type { AgentContext, Tool, ToolResult } from '../../core/agent-context/types.js'
import { serviceForOwner } from '../../core/collaboration/execution-owner.js'
import { getSubagentRunner, type SubagentRunner, type SubagentWait, type SubagentWaitMany } from '../../core/subagent/runner.js'
import { isTerminalRun } from '../../core/subagent/types.js'
import { getToolOutputLimit } from '../../core/agent-loop/tool-output-limit.js'
import { fitResultPage, SUBAGENT_RESULT_PAGE_BYTES } from '../../core/subagent/result.js'
import { admitInput, peekPendingSteers } from '../../core/agent-loop/steer-queue.js'

function argsOnly(raw: unknown, allowed: string[]): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Arguments must be an object')
  const args = raw as Record<string, unknown>
  if (Object.keys(args).some(key => !allowed.includes(key))) throw new Error('Unknown or authority-bearing tool argument')
  return args
}
function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a nonempty string`)
  return value
}
function page(args: Record<string, unknown>): { cursor?: string; limit?: number } {
  if (args.cursor !== undefined && typeof args.cursor !== 'string') throw new Error('Invalid cursor')
  if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || Number(args.limit) < 1 || Number(args.limit) > 64)) throw new Error('Page limit must be 1..64')
  // Models sometimes fill optional first-page fields. Never reset a real continuation token.
  const cursor = args.cursor === '' || args.cursor === '0' ? undefined : args.cursor
  return { cursor, limit: args.limit as number | undefined }
}
const MAX_SUBAGENT_WAIT_MS = 3_600_000
function timeout(value: unknown): number | undefined {
  if (value !== undefined && (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > MAX_SUBAGENT_WAIT_MS)) throw new Error(`Wait timeout must be 0..${MAX_SUBAGENT_WAIT_MS} ms`)
  return value as number | undefined
}
async function canonical(ctx: AgentContext) {
  if (!ctx.executionOwner) throw new Error('A canonical execution owner is required')
  ctx.signal?.throwIfAborted()
  const service = serviceForOwner(ctx.executionOwner), runtime = service.collaboration
  const producer = service.producerForExecution(ctx.executionOwner), binding = runtime.executionBinding(producer)
  if (binding.tenantId !== ctx.tenantId || binding.sessionId !== ctx.sessionId || binding.rootRunId !== ctx.rootRunId
    || binding.rootSessionId !== (ctx.rootSessionId ?? ctx.sessionId) || binding.turnId !== ctx.turnId
    || binding.kind === 'child' && binding.invocationRunId !== ctx.runId) throw new Error('Collaboration context does not match its canonical producer')
  await runtime.store.assertProducer(service.db, binding)
  service.producerForExecution(ctx.executionOwner); ctx.signal?.throwIfAborted()
  return { service, runtime, producer, binding }
}
function guarded(execute: (args: unknown, ctx: AgentContext) => Promise<ToolResult>): Tool['execute'] {
  return async (args, ctx) => {
    try { return await execute(args, ctx) }
    catch (error) { return { success: false, output: error instanceof Error ? error.message : String(error), metadata: { code: 'SUBAGENT_CONTROL_FAILED' } } }
  }
}
const pageParameters = { type: 'object', properties: { cursor: { type: 'string', description: 'Omit for the first page; otherwise pass this tool’s nextCursor unchanged for the same root and participant.' }, limit: { type: 'integer', minimum: 1, maximum: 64 } }, additionalProperties: false }
const batchWaitParameters = { type: 'object', properties: {
  runId: { type: 'string', description: 'Single target; mutually exclusive with runIds and all.' },
  runIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8, uniqueItems: true, description: 'Wait for all targets together; prefer this for multiple tasks.' },
  all: { type: 'boolean', description: 'Set true to wait for all owned runs of the current parent task; mutually exclusive with runId and runIds.' },
  timeoutMs: { type: 'integer', minimum: 0, maximum: MAX_SUBAGENT_WAIT_MS, description: 'One shared deadline; batch default 60000.' },
}, additionalProperties: false }
const batchCancelParameters = { type: 'object', properties: {
  runId: { type: 'string', description: 'Single target runId; mutually exclusive with runIds and all.' },
  runIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8, uniqueItems: true, description: 'Cancel 1-8 unique owned runIds together; mutually exclusive with runId and all.' },
  all: { type: 'boolean', description: 'Set true to cancel all active owned runs of the current parent task; mutually exclusive with runId and runIds.' },
  timeoutMs: { type: 'integer', minimum: 0, maximum: MAX_SUBAGENT_WAIT_MS, description: 'One shared cleanup deadline; default 30000.' },
}, additionalProperties: false }

function parseTargetSelector(args: Record<string, unknown>, label: string): { mode: 'single'; runId: string } | { mode: 'many'; runIds: string[] } | { mode: 'all' } {
  const hasRunId = args.runId !== undefined
  const hasRunIds = args.runIds !== undefined
  const hasAll = args.all !== undefined
  const count = Number(hasRunId) + Number(hasRunIds) + Number(hasAll)
  if (count !== 1) throw new Error(`Provide exactly one of runId, runIds, or all:true for ${label}`)
  if (hasAll) {
    if (args.all !== true) throw new Error('all must be true when provided')
    return { mode: 'all' }
  }
  if (hasRunId) return { mode: 'single', runId: text(args.runId, 'runId') }
  if (!Array.isArray(args.runIds) || args.runIds.length < 1 || args.runIds.length > 8) throw new Error('runIds must contain 1..8 unique nonempty IDs')
  const runIds = (args.runIds as unknown[]).map(value => text(value, 'runIds item'))
  if (new Set(runIds).size !== runIds.length) throw new Error('runIds must contain unique IDs')
  return { mode: 'many', runIds }
}

async function formatObservationReceipt(
  ctx: AgentContext,
  runner: Pick<SubagentRunner, 'store'>,
  single: boolean,
  result: SubagentWaitMany,
  note: string,
  emptyNote?: string,
): Promise<ToolResult> {
  if (single && result.runs[0]?.state === 'pending') {
    return { success: true, output: JSON.stringify(result.runs[0]), metadata: { subagentObservation: result.runs[0] } }
  }
  const runs = await Promise.all(result.runs.map(async item => {
    if (item.state === 'pending') return item
    const run = item.run
    const projection = await runner.store.ownedParentProjection(ctx.tenantId, run.runId, run.lastSeq)
    if (!projection.acknowledged || !projection.disposition) throw new Error('SUBAGENT_RESULT_PROJECTION_UNKNOWN')
    return { state: item.state, runId: run.runId, planStepId: run.planStepId, childSessionId: run.childSessionId, status: run.status,
      stopReason: run.stopReason, errorCode: run.error?.code, projection: projection.disposition,
      ...(projection.disposition === 'suppressed' ? {} : { resultMessageId: 'subagent-result:' + run.runId }) }
  }))
  // Completed bodies already have canonical parent-history notifications. Repeating
  // them here multiplies context and can cut a multi-result JSON receipt in half.
  await canonical(ctx)
  const effectiveNote = runs.length === 0 && emptyNote ? emptyNote : note
  const receipt = (items: Array<Record<string, unknown>>) => single ? { ...items[0], note: effectiveNote }
    : { state: result.state, ...(result.reason ? { reason: result.reason } : {}), runs: items, note: effectiveNote }
  const limit = getToolOutputLimit(ctx.toolProfile, ctx)
  let output = JSON.stringify(receipt(runs))
  if (output.length > limit) output = JSON.stringify(receipt(runs.map(item => item.state === 'pending' ? item
    : { ...item, childSessionId: undefined, stopReason: undefined, errorCode: undefined })))
  if (output.length > limit) throw new Error('Tool output allowance is too small for the batch wait receipt; wait for fewer targets together')
  return { success: true, output, metadata: { subagentObservation: single
    ? { state: result.state, run: runs[0] }
    : { state: result.state, reason: result.reason, runs } } }
}

export const subagentSendTool: Tool = {
  name: 'subagent_send', displayName: '发送子代理消息',
  description: '向当前根任务中运行中的参与者发送消息，支持 recipientParticipantId 或 runId（二选一）。发送者由当前执行身份确定，不能指定 sender。返回 queued 仅代表持久接纳，不代表对方已读取或处理；若目标 runId 已终态请改用 subagent_followup。相同 requestKey 只能重试完全相同的接收者与正文。',
  parameters: { type: 'object', properties: {
    recipientParticipantId: { type: 'string', description: '当前根任务参与者 ID（如 child:<childSessionId>）；与 runId 互斥。' },
    runId: { type: 'string', description: '当前根任务中运行中子代理的精确 runId；与 recipientParticipantId 互斥。' },
    message: { type: 'string' },
    requestKey: { type: 'string' },
  }, required: ['message'], additionalProperties: false },
  execute: guarded((raw, ctx) => sendAgentMessage(raw, ctx, 'progress')),
}

export async function sendAgentMessage(raw: unknown, ctx: AgentContext, collaborationKind: 'progress' | 'final'): Promise<ToolResult> {
    ctx.signal?.throwIfAborted()
    const args = argsOnly(raw, ['recipientParticipantId', 'runId', 'message', 'requestKey'])
    const hasParticipant = typeof args.recipientParticipantId === 'string' ? args.recipientParticipantId.trim().length > 0 : args.recipientParticipantId !== undefined
    const hasRunId = typeof args.runId === 'string' ? args.runId.trim().length > 0 : args.runId !== undefined
    if (hasParticipant && hasRunId) throw new Error('Provide either recipientParticipantId or runId, not both')
    const message = text(args.message, 'message')
    const requestKey = text(args.requestKey ?? ctx.currentToolCallId, 'requestKey')
    const rootSessionId = ctx.rootSessionId ?? ctx.sessionId
    const isChild = Boolean(ctx.parentSessionId && ctx.sessionId !== rootSessionId)
    const senderParticipantId = isChild ? `child:${ctx.sessionId}` : `root:${ctx.rootRunId ?? ctx.runId ?? ctx.sessionId}`
    const runner = getSubagentRunner()

    let planStepId: string | undefined
    let targetSessionId: string
    let recipientParticipantId: string
    let expectedRunId: string | undefined

    if (!hasParticipant && !hasRunId) {
      if (!isChild) throw new Error('Provide recipientParticipantId or runId')
      targetSessionId = rootSessionId
      recipientParticipantId = `root:${ctx.rootRunId ?? rootSessionId}`
      expectedRunId = ctx.rootRunId
    } else if (hasParticipant) {
      const rawTarget = text(args.recipientParticipantId, 'recipientParticipantId').trim()
      if (/^(parent|root|main)$/i.test(rawTarget)) {
        targetSessionId = rootSessionId
        recipientParticipantId = `root:${ctx.rootRunId ?? rootSessionId}`
        expectedRunId = ctx.rootRunId
      } else if (rawTarget.startsWith('root:')) {
        targetSessionId = rootSessionId
        recipientParticipantId = rawTarget
        expectedRunId = rawTarget.slice('root:'.length).trim() || ctx.rootRunId
      } else if (rawTarget.startsWith('child:')) {
        const childSessionId = rawTarget.slice('child:'.length).trim()
        if (!childSessionId) throw new Error('Invalid recipientParticipantId')
        const latest = await runner.store.latestChildHeader(ctx.tenantId, rootSessionId, childSessionId, true)
        if (!latest || latest.rootSessionId !== rootSessionId) {
          throw new Error('Target child does not belong to the current active root collaboration')
        }
        if (isTerminalRun(latest.status)) {
          throw new Error('Target child has already terminated; use subagent_followup to continue or supplement it')
        }
        targetSessionId = childSessionId
        recipientParticipantId = rawTarget
        expectedRunId = latest.runId
        planStepId = latest.planStepId
      } else {
        throw new Error('Invalid recipientParticipantId')
      }
    } else {
      const targetRunId = text(args.runId, 'runId')
      const header = await runner.store.getRunHeader(ctx.tenantId, targetRunId)
      if (!header || header.rootSessionId !== rootSessionId) {
        throw new Error('Target runId does not belong to the current active root collaboration')
      }
      if (isTerminalRun(header.status)) {
        throw new Error('Target runId has already terminated; use subagent_followup to continue or supplement it')
      }
      targetSessionId = header.childSessionId
      recipientParticipantId = `child:${header.childSessionId}`
      expectedRunId = targetRunId
      planStepId = header.planStepId
    }

    if (isChild && ctx.runId) {
      const sender = await runner.store.getRunHeader(ctx.tenantId, ctx.runId)
      planStepId = sender?.childSessionId === ctx.sessionId && sender.rootSessionId === rootSessionId ? sender.planStepId : undefined
    }
    const enqueued = await admitInput(
      targetSessionId,
      {
        clientMessageId: requestKey,
        message,
        enqueuedAt: Date.now(),
        senderParticipantId,
        recipientParticipantId,
        source: 'subagent_send', collaborationKind, ...(planStepId ? { planStepId } : {}),
      },
      expectedRunId,
    )
    if (!enqueued.ok) {
      if (enqueued.reason === 'run_mismatch') {
        throw new Error(`Target run mismatch (active run: ${enqueued.activeRunId})`)
      }
      throw new Error('Target is not actively running; use subagent_followup to continue or supplement it')
    }
    const receipt = {
      status: 'queued' as const,
      requestKey,
      recipientParticipantId,
      runId: enqueued.runId,
      ...(planStepId ? { planStepId } : {}),
    }
    return { success: true, output: JSON.stringify(receipt), metadata: { collaborationReceipt: receipt } }
}
export const subagentWaitTool: Tool = {
  name: 'subagent_wait', displayName: '等待子代理',
  description: '有界等待本次父任务实际启动的任务，无需先查目录。支持 runId、runIds（1–8个）或 all:true（等待当前父任务全部子代理），三者互斥，共用截止时间一次收齐；超时或新消息提前返回已完成和待完成项。completed需真实执行、结果持久投影和任务票据均完成，不等于任务成功；pending不取消任务。回执引用父会话结果通知，不重复正文。', parameters: batchWaitParameters,
  execute: guarded(async (raw, ctx) => {
    const args = argsOnly(raw, ['runId', 'runIds', 'all', 'timeoutMs']), runner = getSubagentRunner()
    const timeoutMs = timeout(args.timeoutMs)
    const target = parseTargetSelector(args, 'subagent_wait')
    const single = target.mode === 'single'
    const result: SubagentWaitMany = target.mode === 'single'
      ? await runner.waitOwned(ctx, target.runId, { timeoutMs }).then(item => ({
          state: item.state, runs: [item], reason: item.state === 'pending' ? item.reason : undefined,
        }))
      : target.mode === 'many'
        ? await runner.waitManyOwned(ctx, target.runIds, { timeoutMs })
        : await runner.waitAllOwned(ctx, { timeoutMs })
    return formatObservationReceipt(
      ctx,
      runner,
      single,
      result,
      'completed为等待完成，成败看status。结果正文见resultMessageId对应父会话通知；suppressed表示通知未写入，不能据此验收。',
      '当前父任务没有由本轮启动的子代理需要等待。',
    )
  }),
}
export const subagentCancelTool: Tool = {
  name: 'subagent_cancel', displayName: '取消子代理',
  description: '取消本次父任务实际启动的子代理并有界等待真实清理与落盘。支持 runId、runIds（1–8个）或 all:true（仅取消当前父任务运行中的子代理），三者互斥；pending 仅代表已请求取消，不能宣称已终止。已结束项回执引用父会话结果通知，不重复正文。', parameters: batchCancelParameters,
  execute: guarded(async (raw, ctx) => {
    const args = argsOnly(raw, ['runId', 'runIds', 'all', 'timeoutMs']), runner = getSubagentRunner()
    const timeoutMs = timeout(args.timeoutMs)
    const target = parseTargetSelector(args, 'subagent_cancel')
    const single = target.mode === 'single'
    const result: SubagentWaitMany = target.mode === 'single'
      ? await runner.cancelOwned(ctx, target.runId, { timeoutMs }).then(item => ({
          state: item.state, runs: [item], reason: item.state === 'pending' ? item.reason : undefined,
        }))
      : target.mode === 'many'
        ? await runner.cancelManyOwned(ctx, target.runIds, { timeoutMs })
        : await runner.cancelAllOwned(ctx, { timeoutMs })
    return formatObservationReceipt(
      ctx,
      runner,
      single,
      result,
      'completed表示清理与落盘已完成，终态以status为准；pending仅代表已请求取消，不代表已终止。结果正文见resultMessageId对应父会话通知。',
      '当前父任务没有运行中的子代理需要取消。',
    )
  }),
}
export const subagentParticipantsTool: Tool = {
  name: 'subagent_participants', displayName: '查看协作参与者',
  description: '分页查看当前根任务的参与者（每页至多 64）。', parameters: pageParameters,
  execute: guarded(async (raw, ctx) => {
    ctx.signal?.throwIfAborted()
    const options = page(argsOnly(raw, ['cursor', 'limit']))
    const rootSessionId = ctx.rootSessionId ?? ctx.sessionId
    const isChild = Boolean(ctx.parentSessionId && ctx.sessionId !== rootSessionId)
    const participantId = isChild ? `child:${ctx.sessionId}` : `root:${ctx.rootRunId ?? ctx.sessionId}`
    const result = await getSubagentRunner().store.listChildSessionsPage(ctx.tenantId, rootSessionId, options)
    const participants = [
      { participantId: `root:${ctx.rootRunId ?? rootSessionId}`, kind: 'root', sessionId: rootSessionId, runId: ctx.rootRunId },
      ...result.items.map(({ run }) => ({
        participantId: `child:${run.childSessionId}`,
        kind: 'child',
        sessionId: run.childSessionId,
        runId: run.runId,
        planStepId: run.planStepId,
        agentId: run.agentId,
        agentName: run.agentName,
        status: run.status,
      })),
    ]
    return {
      success: true,
      output: JSON.stringify({
        participantId,
        participants,
        hasMore: result.hasMore,
        ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      }),
    }
  }),
}
export const subagentInboxTool: Tool = {
  name: 'subagent_inbox', displayName: '查看协作收件回执',
  description: '查看当前参与者待消费的内存插话/协作消息队列。', parameters: pageParameters,
  execute: guarded(async (raw, ctx) => {
    ctx.signal?.throwIfAborted()
    const options = page(argsOnly(raw, ['cursor', 'limit']))
    const rootSessionId = ctx.rootSessionId ?? ctx.sessionId
    const isChild = Boolean(ctx.parentSessionId && ctx.sessionId !== rootSessionId)
    const participantId = isChild ? `child:${ctx.sessionId}` : `root:${ctx.rootRunId ?? ctx.sessionId}`
    const pending = peekPendingSteers(ctx.sessionId, ctx.runId ?? ctx.rootRunId)
    const limit = options.limit ?? 64
    const items = pending.slice(0, limit).map(item => ({
      clientMessageId: item.clientMessageId,
      senderParticipantId: item.senderParticipantId,
      ...('planStepId' in item && typeof item.planStepId === 'string' ? { planStepId: item.planStepId } : {}),
      source: item.source,
      enqueuedAt: item.enqueuedAt,
    }))
    return {
      success: true,
      output: JSON.stringify({
        participantId,
        items,
        hasMore: pending.length > limit,
      }),
    }
  }),
}

export const subagentReadResultTool: Tool = {
  name: 'subagent_read_result', displayName: '读取子代理完整结果',
  description: '按 UTF-8 字节分页读取子代理已落盘且经过哈希校验的完整最终回答或部分结果。只读当前父会话所属 runId；子代理仅可读当前协作根任务中的同伴结果。先 offset=0，随后严格使用 nextOffset，直到 hasMore=false。结果引用不能代表执行成功，终态仍以机器状态为准。旧记录无完整引用时明确报错，不把摘要当全文。',
  parameters: { type: 'object', properties: { runId: { type: 'string' }, offset: { type: 'integer', minimum: 0 },
    limitBytes: { type: 'integer', minimum: 4, maximum: SUBAGENT_RESULT_PAGE_BYTES } }, required: ['runId'], additionalProperties: false },
  execute: guarded(async (raw, ctx) => {
    const args = argsOnly(raw, ['runId', 'offset', 'limitBytes']), runId = text(args.runId, 'runId')
    if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || Number(args.offset) < 0)
      || args.limitBytes !== undefined && (!Number.isSafeInteger(args.limitBytes) || Number(args.limitBytes) < 4 || Number(args.limitBytes) > SUBAGENT_RESULT_PAGE_BYTES))
      throw new RangeError('Invalid result page range')
    const { service, runtime, binding } = await canonical(ctx), store = getSubagentRunner().store
    if (store.db !== service.db) throw new Error('Subagent result datasource mismatch')
    if (binding.kind === 'child' && !(await runtime.store.executionInvocations(binding)).some(run => run.runId === runId))
      throw new Error('Subagent result does not belong to the current collaboration')
    const allowance = getToolOutputLimit(ctx.toolProfile, ctx)
    const page = await store.getResultPage(binding.tenantId, binding.kind === 'root' ? binding.sessionId : binding.rootSessionId, runId,
      { rootSessionId: binding.rootSessionId, offset: args.offset as number | undefined,
        limitBytes: Math.min(Number(args.limitBytes ?? 16 * 1024), Math.max(4, allowance)) })
    if (!page) throw new Error('Owned subagent result not found')
    const fitted = fitResultPage(page, allowance)
    await runtime.store.assertProducer(service.db, binding); service.producerForExecution(ctx.executionOwner!); ctx.signal?.throwIfAborted()
    return { success: true, output: JSON.stringify(fitted), metadata: { subagentResultPage: {
      runId, resultRef: fitted.resultRef, resultHash: fitted.resultHash, resultKind: fitted.resultKind, offset: fitted.offset,
      totalBytes: fitted.totalBytes, hasMore: fitted.hasMore, nextOffset: fitted.nextOffset,
      ...(fitted.summary ? { summary: fitted.summary } : {}) } } }
  }),
}

export const asyncSubagentTools = [subagentSendTool, subagentWaitTool, subagentCancelTool, subagentParticipantsTool, subagentInboxTool, subagentReadResultTool]
export const readonlySubagentTools = [subagentWaitTool, subagentParticipantsTool, subagentInboxTool, subagentReadResultTool]
