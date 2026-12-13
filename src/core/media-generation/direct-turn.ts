import type { AgentContext, Message } from '../agent-context/index.js'
import type { DirectMediaRequest } from '../../shared/direct-media-contract.js'
import { appendRunHistory } from '../agent-loop/append-run-history.js'
import { bindSQLiteReActBoundary } from '../collaboration/sqlite-react-boundary.js'
import { bindJSONLReActBoundary } from '../collaboration/jsonl-react-boundary.js'
import { assertOwnedDispatch } from '../collaboration/execution-owner.js'
import { throwIfAborted } from '../utils/abort.js'
import { finalResults } from '../../storage/results/index.js'
import { rootRunStore } from '../../storage/root-runs/index.js'
import { sessionMediaAssets } from '../../storage/media-assets/index.js'
import { mediaJobs } from '../media-jobs/manager.js'
import { MediaJobError } from '../media-jobs/types.js'
import type { WorkspaceBindingSnapshot } from '../../workspace/manager.js'
import {
  resolveDelegatedVideoConnection, resolveDelegatedAudioTtsConnection,
  resolveDelegatedAudioMusicConnection, type DelegatedMediaDeps,
} from './delegated-tools.js'
import { copyGeneratedMediaToWorkspace, generatedMediaDeliverable } from './delivery.js'

const labels = { video: '视频', audioTts: '配音', audioMusic: '音乐' } as const

/** A direct media turn has no tool call or LLM admission; its durable job is the provider boundary. */
export async function* runDirectMediaTurn(
  ctx: AgentContext, prompt: string, request: DirectMediaRequest,
  displayContent: Message['content'], metadata: Record<string, unknown> | undefined,
  binding: Readonly<WorkspaceBindingSnapshot>, deps: DelegatedMediaDeps = {},
): AsyncGenerator<string> {
  if (!ctx.executionOwner || !ctx.rootRunId || !ctx.turnId || !ctx.userMessageId || !ctx.assistantMessageId || ctx.parentSessionId) {
    throw new MediaJobError('DIRECT_MEDIA_SESSION_INVALID', '没有可交付媒体的主会话，请开启新的 Work 对话。')
  }
  const check = () => { throwIfAborted(ctx.signal); assertOwnedDispatch(ctx.executionOwner) }
  check()
  const jobs = deps.jobs ?? mediaJobs, assets = deps.assets ?? sessionMediaAssets, results = deps.results ?? finalResults
  const label = labels[request.slot]
  const connection = request.slot === 'video'
    ? await resolveDelegatedVideoConnection(ctx.tenantId, request.connectionId)
    : request.slot === 'audioTts'
      ? await resolveDelegatedAudioTtsConnection(ctx.tenantId, request.connectionId)
      : await resolveDelegatedAudioMusicConnection(ctx.tenantId, request.connectionId)
  if (!connection || connection.modelRecordId !== request.connectionId) {
    throw new MediaJobError('DIRECT_MEDIA_MODEL_CHANGED', '所选媒体连接已变化或不再支持此用途，请重新选择，未发送生成请求。', 409)
  }
  const base = { rootRunId: ctx.rootRunId, turnId: ctx.turnId }
  const user: Message & { conversationId: string } = {
    id: ctx.userMessageId, role: 'user', content: displayContent,
    conversationId: ctx.turnId, createdAt: Date.now(), metadata: { ...metadata, ...base },
  }
  const savedUserId = (await appendRunHistory(user, ctx)) ?? ctx.userMessageId
  if (ctx.sqliteDelivery) await bindSQLiteReActBoundary(ctx.sqliteDelivery, ctx, savedUserId, displayContent)
  else if (ctx.jsonlDelivery) await bindJSONLReActBoundary(ctx.jsonlDelivery, ctx, savedUserId, displayContent)
  yield '\x00__user_msg_id__' + savedUserId
  check()
  const job = await jobs.submit({
    tenantId: ctx.tenantId, sessionId: ctx.sessionId, modelRecordId: connection.modelRecordId,
    operation: request.operation, prompt: prompt.trim(), params: request.params,
    idempotencyKey: `direct-media:${ctx.rootRunId}:${ctx.userMessageId}`,
  })
  let finished
  try {
    finished = await jobs.waitForTerminal(ctx.tenantId, ctx.sessionId, job.jobId,
      request.slot === 'video' ? 10 * 60_000 : request.slot === 'audioTts' ? 3 * 60_000 : 6 * 60_000, ctx.signal)
  } catch (error) {
    if (ctx.signal?.aborted) {
      await jobs.cancel(ctx.tenantId, ctx.sessionId, job.jobId).catch(() => {})
      throwIfAborted(ctx.signal)
    }
    throw error
  }
  check()
  if (finished.status !== 'succeeded' || !finished.outputAssetId) {
    throw new MediaJobError(finished.errorCode ?? 'DIRECT_MEDIA_FAILED',
      finished.errorMessage ?? `${label}生成未完成（状态：${finished.status}），没有自动重试。`)
  }
  const asset = await assets.getById(ctx.tenantId, ctx.sessionId, finished.outputAssetId)
  if (!asset) throw new MediaJobError('DIRECT_MEDIA_ASSET_MISSING', `${label}已生成但无法读取归档资产。`, 500)

  // An empty workspace has no project output directory. The immutable session asset is sufficient for playback/export.
  let saved: { absolutePath: string; change?: Record<string, unknown> }
  const { workspaceManager } = await import('../../workspace/index.js')
  const currentBinding = workspaceManager.bindingReadGuard(ctx, binding)
  const emptyWorkspace = currentBinding.snapshot.root === workspaceManager.getScratchDirectory(ctx) &&
    workspaceManager.getBoundDirectory(ctx) === null
  if (emptyWorkspace) saved = { absolutePath: `session-media://${asset.assetId}/${asset.name}` }
  else saved = await copyGeneratedMediaToWorkspace(ctx, currentBinding.snapshot, assets, asset,
    request.slot === 'video' ? '生成视频' : '生成音频', request.slot === 'video' ? '视频' : request.slot === 'audioTts' ? '配音' : '音乐')
  if (saved.change) yield '\x00__file_change__' + JSON.stringify(saved.change)
  const item = generatedMediaDeliverable(asset, saved, finished.jobId)
  await results.appendGeneratedMedia(ctx, item, typeof saved.change?.id === 'string' ? saved.change.id : null)
  await ctx.emitImageResult?.(await results.prepareMedia(ctx, ctx.assistantMessageId))
  const text = `${label}已生成${emptyWorkspace ? '并保存为会话媒体资产。' : '并保存到工作区。'}`
  const final = await results.prepare(ctx, text, ctx.assistantMessageId)
  if (!final) throw new Error('无法将媒体交付到当前会话。')
  check()
  const answer: Message & { conversationId: string } = {
    id: ctx.assistantMessageId, role: 'assistant', content: text, modelId: connection.modelId,
    conversationId: ctx.turnId, createdAt: Date.now(), metadata: { ...base, finalResult: final },
  }
  await appendRunHistory(answer, ctx)
  yield '\x00__assistant_msg_id__' + ctx.assistantMessageId
  await ctx.runObserver?.onOutcome?.({ status: 'succeeded', output: text, finalOutput: text, stopReason: 'completed' })
  const settled = await rootRunStore.get(ctx.tenantId, final.runId)
  if (settled?.status === 'succeeded' && settled.turnId === final.turnId && settled.sessionId === final.sessionId) {
    yield text
    yield '\x00__final_result__' + JSON.stringify(final)
  }
}
