import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AgentContext, Message } from '../agent-context/index.js'
import { appendRunHistory } from '../agent-loop/append-run-history.js'
import { bindSQLiteReActBoundary } from '../collaboration/sqlite-react-boundary.js'
import { bindJSONLReActBoundary } from '../collaboration/jsonl-react-boundary.js'
import { assertOwnedDispatch } from '../collaboration/execution-owner.js'
import { throwIfAborted } from '../utils/abort.js'
import { workspaceManager } from '../../workspace/index.js'
import { type WorkspaceBindingSnapshot } from '../../workspace/manager.js'
import { finalResults } from '../../storage/results/index.js'
import type { FinalResult } from '../final-result.js'
import { directPlan, type ConfirmedImageInput, type DirectImageBatch, type ImageFramePlan } from './batch-plan.js'
import { rootRunStore } from '../../storage/root-runs/index.js'
import { withFileLocks } from '../../shared/file-version.js'
import { readOldSnapshot, commitWriteChangeWithReceipt } from '../../tools/file/change-recorder.js'
import { generateImage, type ImageConnection, type ImageReference, ImageGenerationError } from './client.js'
import { resolveImageInputs } from './references.js'
import type { ChatAttachmentInput } from '../attachment-input.js'
import type { ImageEditBase } from '../model-kind.js'

/** Generated names belong to the engine. No prompt, provider path or redirect may select a file. */
function imageDirectory(ctx: AgentContext, binding: Readonly<WorkspaceBindingSnapshot>): string {
  const target = workspaceManager.resolveSafePathForSnapshot(ctx, binding, '生成图片')
  const root = path.resolve(binding.root)
  if (path.dirname(target) !== root || path.basename(target) !== '生成图片') throw new Error('无法在此工作区安全地保存图片。')
  try { const item = fs.lstatSync(target); if (item.isSymbolicLink() || !item.isDirectory()) throw new Error('工作区内的「生成图片」必须是普通目录，请改名或移除其占用后重试。') }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
  return target
}

/** Both direct turns and tool calls use the same validated provider response, workspace binding, file ledger and rollback rules. */
export async function generateWorkspaceImage(ctx: AgentContext, prompt: string, connection: ImageConnection, binding: Readonly<WorkspaceBindingSnapshot>, references: readonly ImageReference[]) {
  const check = () => { throwIfAborted(ctx.signal); assertOwnedDispatch(ctx.executionOwner) }
  const guard = workspaceManager.bindingReadGuard(ctx, binding)
  imageDirectory(ctx, guard.snapshot); check()
  const image = await generateImage(connection, prompt, ctx.signal, references)
  check(); guard.assertCurrent()
  const { change, receipt } = await workspaceManager.withBindingLease(ctx, guard.snapshot, async lease => {
    lease.assertCurrent(); check()
    const directory = imageDirectory(ctx, lease.snapshot)
    // An empty session may not have materialized its scratch root yet. It belongs to the session, not this file's rollback.
    fs.mkdirSync(lease.snapshot.root, { recursive: true })
    const name = `图片-${new Date().toISOString().slice(0, 10)}-${randomUUID()}.${image.extension}`
    const relative = path.join('生成图片', name), file = path.join(directory, name)
    return withFileLocks([file], async () => {
      const snapshot = await readOldSnapshot(file)
      if (snapshot.exists) throw new Error('生成图片的文件名发生冲突，请再试一次。')
      check(); lease.assertCurrent(); imageDirectory(ctx, lease.snapshot)
      const created = fs.mkdirSync(directory, { recursive: true }); imageDirectory(ctx, lease.snapshot)
      fs.writeFileSync(file, image.bytes, { flag: 'wx' })
      const identity = fs.lstatSync(file, { bigint: true })
      try { return { ...await commitWriteChangeWithReceipt(ctx, relative, file, snapshot), identity } }
      catch (error) {
        // Only roll back our unchanged bytes; never remove a path replaced by an external editor.
        try { const current = fs.lstatSync(file, { bigint: true }); if (current.dev === identity.dev && current.ino === identity.ino && !current.isSymbolicLink() && fs.readFileSync(file).equals(image.bytes)) fs.unlinkSync(file) } catch { /* retain the original failure */ }
        if (created && path.resolve(created) === directory) {
          try { if (!fs.lstatSync(directory).isSymbolicLink()) fs.rmdirSync(directory) } catch { /* preserve directories now in use */ }
        }
        throw error
      }
    })
  })
  return { guard, change, receipt }
}

const guardMessages: Record<string, string> = {
  DUPLICATE_IMAGE_PLAN: '这一出图请求已经处理或提交过，不会重复收费。请使用已有成果，勿重试。',
  IMAGE_PLAN_CLOSED: '本批已有未完成的图片，不会自动重复购买。已成功的图片仍然可用。',
  IMAGE_PLAN_IN_FLIGHT: '本批还有正在生成的图片，未重复提交。'
}
function summarizeErrors(errors: readonly string[]): string {
  if (errors.length <= 6) return errors.join('；')
  return errors.slice(0, 5).join('；') + `；其余 ${errors.length - 5} 帧未完成。`
}
interface ImageBatchExecution {
  result?: FinalResult
  changes: Record<string, unknown>[]
  errors: string[]
  completed: number
  first: number
}
export async function executeImageBatch(
  ctx: AgentContext,
  callId: string,
  plan: readonly ImageFramePlan[],
  connection: ImageConnection,
  binding: Readonly<WorkspaceBindingSnapshot>,
  attachments: readonly ChatAttachmentInput[] = [],
  checkConnection?: () => Promise<ImageConnection>,
  shareOriginal = false,
  imageEditBase?: ImageEditBase
): Promise<ImageBatchExecution> {
  const frameDurations: Record<number, number> = {}
  const provider = { ...connection, onFrameDuration: (index: number, durationMs: number) => { frameDurations[index] = durationMs } }
  const owner = ctx.executionOwner
  if (!owner || !ctx.assistantMessageId) throw new ImageGenerationError('没有可交付图片的主会话。')
  const check = () => {
    throwIfAborted(ctx.signal)
    assertOwnedDispatch(owner)
  }
  check()
  let reservation
  try {
    reservation = await rootRunStore.reserveImageFrames(owner, callId, plan)
  } catch (error) {
    throw new ImageGenerationError(
      guardMessages[error instanceof Error ? error.message : ''] ?? '本轮出图状态无法确认，没有重新提交。'
    )
  }
  await ctx.emitRootActivity?.(reservation.run)
  const update = async (
    index: number,
    state: 'running' | 'succeeded' | 'failed' | 'skipped',
    asset?: string,
    error?: string
  ) => {
    const updated = await rootRunStore.setImageFrame(owner, index, state, asset, error)
    await ctx.emitRootActivity?.(updated)
  }
  const confirmInputs = async (index: number, inputs: readonly ImageReference[]): Promise<void> => {
    check()
    const confirmedInputs: ConfirmedImageInput[] = []
    for (const input of inputs) {
      if (input.sourceImage) confirmedInputs.push({ sourceImage: { ...input.sourceImage } })
      else if (input.sourceAttachment) confirmedInputs.push({ sourceAttachment: { ...input.sourceAttachment } })
    }
    const updated = await rootRunStore.setImageFrame(owner, index, 'running', undefined, undefined, confirmedInputs)
    // Versioned publication also carries this signal to clients that reconnect after this frame.
    await ctx.emitRootActivity?.(updated)
  }
  let result: FinalResult | undefined,
    completed = 0,
    previousFailed = false,
    originalInputs: ImageReference[] | undefined
  const changes: Record<string, unknown>[] = [],
    errors: string[] = []
  for (const [offset, frame] of plan.entries()) {
    const index = reservation.first + offset
    check()
    if (previousFailed && frame.useLastImage) {
      const reason = '前一帧未生成，已跳过，未提交出图。'
      await update(index, 'skipped', undefined, reason)
      errors.push('第' + index + '帧：' + reason)
      continue
    }
    await update(index, 'running')
    let next: FinalResult, change: Record<string, unknown>
    try {
      const verifiedConnection = checkConnection ? await checkConnection() : connection
      const currentConnection = { ...verifiedConnection, frameIndex: index, onFrameDuration: provider.onFrameDuration }
      check()
      // After frame 1 a sequence sends just the real preceding output, which already incorporates the originals.
      // Reuploading all four originals here would exceed the provider input limit and obscure the real lineage.
      const chainedFollowup = index > 1 && frame.useLastImage === true
      const files = chainedFollowup ? [] : attachments
      const frameEditBase = chainedFollowup ? undefined : imageEditBase
      const frameUseLastImage = frameEditBase ? false : frame.useLastImage === true || shareOriginal
      const frameReferencePaths = frame.referencePaths
      const inputs =
        shareOriginal && originalInputs && !frameReferencePaths?.length
          ? originalInputs
          : await resolveImageInputs(ctx, binding, files, frameUseLastImage, frameEditBase, frameReferencePaths)
      if (shareOriginal && !frameReferencePaths?.length) originalInputs = inputs
      await confirmInputs(index, inputs)
      const generated = await generateWorkspaceImage(ctx, frame.prompt, currentConnection, binding, inputs)
      generated.guard.assertCurrent()
      check()
      const cleanModelId = currentConnection.model.trim()
      const cleanDisplayName = currentConnection.displayName?.trim()
      const cleanHostModel = currentConnection.imageHostModel?.trim()
      const imageModel = cleanModelId
        ? {
            modelId: cleanModelId,
            ...(cleanDisplayName && cleanDisplayName !== cleanModelId ? { displayName: cleanDisplayName } : {}),
            ...(cleanHostModel ? { imageHostModel: cleanHostModel } : {})
          }
        : undefined
      next = await finalResults.appendGeneratedImage(
        ctx,
        { path: generated.receipt.path, expectedHash: generated.receipt.expectedHash },
        { index, prompt: frame.prompt, ...(frameDurations[index] !== undefined ? { durationMs: frameDurations[index] } : {}) },
        inputs,
        imageModel
      )
      change = generated.change
    } catch (error) {
      check()
      const reason =
        error instanceof ImageGenerationError ? error.message : '未能完成出图或保存到工作区。没有自动重试。'
      await update(index, 'failed', undefined, reason)
      errors.push('第' + index + '帧：' + reason)
      previousFailed = true
      continue
    }
    // Once stored the frame is a deliverable, even if a subscriber disconnects before its notification.
    const asset = next.items.find((item) => item.imageFrame?.index === index)
    if (!asset) throw new Error('已保存的图片缺少帧凭据。')
    result = next
    changes.push(change)
    completed++
    previousFailed = false
    await update(index, 'succeeded', asset.assetId)
    await ctx.emitImageResult?.(next)
  }
  return { result, changes, errors, completed, first: reservation.first }
}

export async function* runImageTurn(
  ctx: AgentContext,
  prompt: string,
  connection: ImageConnection,
  displayContent: Message['content'],
  metadata: Record<string, unknown> | undefined,
  binding: Readonly<WorkspaceBindingSnapshot>,
  attachments?: readonly ChatAttachmentInput[],
  batch?: DirectImageBatch,
  imageEditBase?: ImageEditBase
): AsyncGenerator<string> {
  if (!ctx.executionOwner || !ctx.rootRunId || !ctx.turnId || !ctx.userMessageId || !ctx.assistantMessageId)
    throw new ImageGenerationError('没有可交付图片的会话，请开启新的 Work 对话。')
  const check = () => {
    throwIfAborted(ctx.signal)
    assertOwnedDispatch(ctx.executionOwner)
  }
  check()
  const base = { rootRunId: ctx.rootRunId, turnId: ctx.turnId },
    conversationId = ctx.turnId
  const user: Message & { conversationId: string } = {
    id: ctx.userMessageId,
    role: 'user',
    content: displayContent,
    conversationId,
    createdAt: Date.now(),
    metadata: { ...metadata, ...base }
  }
  const savedUserId = (await appendRunHistory(user, ctx)) ?? ctx.userMessageId
  if (ctx.sqliteDelivery) await bindSQLiteReActBoundary(ctx.sqliteDelivery, ctx, savedUserId, displayContent)
  else if (ctx.jsonlDelivery) await bindJSONLReActBoundary(ctx.jsonlDelivery, ctx, savedUserId, displayContent)
  yield `\x00__user_msg_id__${savedUserId}`
  const frames = directPlan(prompt, batch)
  const shareOriginal =
    frames.length > 1 && frames[0].useLastImage === true && frames.slice(1).every((f) => !f.useLastImage)
  const output = await executeImageBatch(
    ctx,
    'direct:' + ctx.userMessageId,
    frames,
    connection,
    binding,
    attachments,
    undefined,
    shareOriginal,
    imageEditBase
  )
  for (const change of output.changes) yield '\x00__file_change__' + JSON.stringify(change)
  if (!output.result) throw new ImageGenerationError(summarizeErrors(output.errors) || '没有生成图片。')
  const text = output.errors.length
    ? '本批已生成 ' + output.completed + ' / ' + frames.length + ' 张。' + summarizeErrors(output.errors)
    : frames.length === 1
      ? '图片已生成，原图已保存到工作区。'
      : '本批 ' + frames.length + ' 张图片已生成，原图已保存到工作区。'
  const messageId = ctx.assistantMessageId,
    final = await finalResults.prepare(ctx, text, messageId)
  if (!final) throw new Error('无法将图片交付到当前会话。')
  const answer: Message & { conversationId: string } = {
    id: messageId,
    role: 'assistant',
    content: text,
    modelId: connection.model,
    conversationId,
    createdAt: Date.now(),
    metadata: { ...base, finalResult: final }
  }
  await appendRunHistory(answer, ctx)
  yield '\x00__assistant_msg_id__' + messageId
  check()
  await ctx.runObserver?.onOutcome?.({
    status: 'succeeded',
    output: text,
    finalOutput: text,
    stopReason: output.errors.length ? 'image_batch_partial' : 'completed'
  })
  const settled = await rootRunStore.get(ctx.tenantId, final.runId)
  if (settled?.status === 'succeeded' && settled.turnId === final.turnId && settled.sessionId === final.sessionId) {
    yield text
    yield '\x00__final_result__' + JSON.stringify(final)
  }
}
