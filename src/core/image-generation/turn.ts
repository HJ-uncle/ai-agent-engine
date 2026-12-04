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
import { ChangeStore } from '../../storage/changes/index.js'
import { rootRunStore } from '../../storage/root-runs/index.js'
import { withFileLocks } from '../../shared/file-version.js'
import { readOldSnapshot, commitWriteChangeWithReceipt } from '../../tools/file/change-recorder.js'
import { generateImage, type ImageConnection, ImageGenerationError } from './client.js'

/** Generated names belong to the engine. No prompt, provider path or redirect may select a file. */
function imageDirectory(ctx: AgentContext, binding: Readonly<WorkspaceBindingSnapshot>): string {
  const target = workspaceManager.resolveSafePathForSnapshot(ctx, binding, '生成图片')
  const root = path.resolve(binding.root)
  if (path.dirname(target) !== root || path.basename(target) !== '生成图片') throw new Error('无法在此工作区安全地保存图片。')
  try { const item = fs.lstatSync(target); if (item.isSymbolicLink() || !item.isDirectory()) throw new Error('工作区内的「生成图片」必须是普通目录，请改名或移除其占用后重试。') }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
  return target
}

export async function* runImageTurn(ctx: AgentContext, prompt: string, connection: ImageConnection, displayContent: Message['content'], metadata: Record<string, unknown> | undefined, binding: Readonly<WorkspaceBindingSnapshot>): AsyncGenerator<string> {
  if (!ctx.executionOwner || !ctx.rootRunId || !ctx.turnId || !ctx.userMessageId || !ctx.assistantMessageId) throw new ImageGenerationError('没有可交付图片的会话，请开启新的 Work 对话。')
  const check = () => { throwIfAborted(ctx.signal); assertOwnedDispatch(ctx.executionOwner) }
  check()
  const base = { rootRunId: ctx.rootRunId, turnId: ctx.turnId }, conversationId = ctx.turnId
  const user: Message & { conversationId: string } = { id: ctx.userMessageId, role: 'user', content: displayContent, conversationId, createdAt: Date.now(), metadata: { ...metadata, ...base } }
  const savedUserId = await appendRunHistory(user, ctx) ?? ctx.userMessageId
  if (ctx.sqliteDelivery) await bindSQLiteReActBoundary(ctx.sqliteDelivery, ctx, savedUserId, displayContent)
  else if (ctx.jsonlDelivery) await bindJSONLReActBoundary(ctx.jsonlDelivery, ctx, savedUserId, displayContent)
  yield `\x00__user_msg_id__${savedUserId}`
  const guard = workspaceManager.bindingReadGuard(ctx, binding)
  imageDirectory(ctx, guard.snapshot); check()
  const image = await generateImage(connection, prompt, ctx.signal)
  check(); guard.assertCurrent()
  const { change, receipt, identity } = await workspaceManager.withBindingLease(ctx, guard.snapshot, async lease => {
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
  let delivered = false
  try {
    yield `\x00__file_change__${JSON.stringify(change)}`
    check(); guard.assertCurrent()
    await finalResults.stage(ctx, [{ path: receipt.path, expectedHash: receipt.expectedHash }])
    const text = '图片已生成，原图已保存到工作区。', messageId = ctx.assistantMessageId
    const final = await finalResults.prepare(ctx, text, messageId, 'generated-image')
    if (!final) throw new Error('无法将图片交付到当前会话。')
    const answer: Message & { conversationId: string } = { id: messageId, role: 'assistant', content: text, modelId: connection.model, conversationId,
      createdAt: Date.now(), metadata: { ...base, finalResult: final } }
    await appendRunHistory(answer, ctx)
    yield `\x00__assistant_msg_id__${messageId}`
    check()
    await ctx.runObserver?.onOutcome?.({ status: 'succeeded', output: text, finalOutput: text, stopReason: 'completed' })
    const settled = await rootRunStore.get(ctx.tenantId, final.runId)
    if (settled?.status === 'succeeded' && settled.turnId === final.turnId && settled.sessionId === final.sessionId) {
      delivered = true
      yield text
      yield `\x00__final_result__${JSON.stringify(final)}`
    }
  } finally {
    if (!delivered && ctx.executionAttemptId && typeof change.id === 'string') {
      try {
        if (await finalResults.discardUnpublishedImage(ctx, ctx.rootRunId, ctx.executionAttemptId)) {
          const current = fs.lstatSync(receipt.path, { bigint: true, throwIfNoEntry: false })
          // A concurrent editor may have replaced the path, even with identical bytes. The ledger also checks the content hash under its own lock.
          if (current?.isFile() && current.dev === identity.dev && current.ino === identity.ino && !fs.lstatSync(path.dirname(receipt.path)).isSymbolicLink()) {
            await new ChangeStore().revertBatch(ctx.tenantId, { sessionId: ctx.sessionId, ids: [change.id], scope: 'pending' })
          }
        }
      } catch { ctx.logger.warn({ runId: ctx.rootRunId }, 'Unpublished image cleanup could not be confirmed') }
    }
  }
}
