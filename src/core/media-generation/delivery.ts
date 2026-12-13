import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AgentContext } from '../agent-context/types.js'
import type { FinalResultItem } from '../final-result.js'
import { assertOwnedDispatch } from '../collaboration/execution-owner.js'
import { throwIfAborted } from '../utils/abort.js'
import type { MediaAssetRecord, SessionMediaAssetStore } from '../../storage/media-assets/index.js'
import { workspaceManager } from '../../workspace/index.js'
import type { WorkspaceBindingSnapshot } from '../../workspace/manager.js'
import { withFileLocks } from '../../shared/file-version.js'
import { readOldSnapshot, commitWriteChangeWithReceipt } from '../../tools/file/change-recorder.js'

const MIME_TO_EXT: Record<string, string> = {
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm',
  'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav',
  'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/ogg': '.ogg', 'audio/flac': '.flac',
}

/** Generated names belong to the engine; provider output never chooses a workspace path. */
export async function copyGeneratedMediaToWorkspace(
  ctx: AgentContext, binding: Readonly<WorkspaceBindingSnapshot>, assets: SessionMediaAssetStore,
  assetRecord: MediaAssetRecord, folderName: string, filePrefix: string,
): Promise<{ relativePath: string; absolutePath: string; change: Record<string, unknown> }> {
  const check = () => { throwIfAborted(ctx.signal); assertOwnedDispatch(ctx.executionOwner) }
  const directoryFor = (snapshot: Readonly<WorkspaceBindingSnapshot>): string => {
    const target = workspaceManager.resolveSafePathForSnapshot(ctx, snapshot, folderName)
    if (path.dirname(target) !== path.resolve(snapshot.root) || path.basename(target) !== folderName) {
      throw new Error(`无法在此工作区安全地保存${folderName}。`)
    }
    try {
      const item = fs.lstatSync(target)
      if (item.isSymbolicLink() || !item.isDirectory()) throw new Error(`工作区内的「${folderName}」必须是普通目录，请改名或移除其占用后重试。`)
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    return target
  }
  const guard = workspaceManager.bindingReadGuard(ctx, binding)
  directoryFor(guard.snapshot); check()
  const { filePath: blobPath } = await assets.resolveLocalFile(ctx.tenantId, ctx.sessionId, assetRecord.assetId)
  check(); guard.assertCurrent()
  const ext = MIME_TO_EXT[assetRecord.mimeType.toLowerCase()] || path.extname(assetRecord.name) || (assetRecord.kind === 'video' ? '.mp4' : '.mp3')
  return workspaceManager.withBindingLease(ctx, guard.snapshot, async lease => {
    lease.assertCurrent(); check()
    const directory = directoryFor(lease.snapshot)
    fs.mkdirSync(lease.snapshot.root, { recursive: true })
    const name = `${filePrefix}-${new Date().toISOString().slice(0, 10)}-${randomUUID()}${ext}`
    const relativePath = path.join(folderName, name), file = path.join(directory, name)
    const result = await withFileLocks([file], async () => {
      const snapshot = await readOldSnapshot(file)
      if (snapshot.exists) throw new Error('生成媒体文件名冲突，请重试。')
      check(); lease.assertCurrent(); directoryFor(lease.snapshot)
      const created = fs.mkdirSync(directory, { recursive: true }); directoryFor(lease.snapshot)
      fs.copyFileSync(blobPath, file, fs.constants.COPYFILE_EXCL)
      const identity = fs.lstatSync(file, { bigint: true })
      try {
        const committed = await commitWriteChangeWithReceipt(ctx, relativePath, file, snapshot)
        return { change: committed.change, relativePath, absolutePath: file }
      } catch (error) {
        try {
          const current = fs.lstatSync(file, { bigint: true })
          if (current.dev === identity.dev && current.ino === identity.ino && !current.isSymbolicLink()) fs.unlinkSync(file)
        } catch { /* retain original failure */ }
        if (created && path.resolve(created) === directory) {
          try { if (!fs.lstatSync(directory).isSymbolicLink()) fs.rmdirSync(directory) } catch { /* preserve */ }
        }
        throw error
      }
    })
    return result
  })
}

export function generatedMediaDeliverable(
  asset: MediaAssetRecord, saved: { absolutePath: string }, jobId: string, toolCallId?: string,
): FinalResultItem {
  const id = randomUUID()
  return {
    id, assetId: id, name: path.basename(saved.absolutePath), path: saved.absolutePath,
    mimeType: asset.mimeType, size: asset.sizeBytes, sha256: asset.sha256, kind: 'file',
    mediaAssetId: asset.assetId, mediaJobId: jobId,
    ...(toolCallId ? { toolCallId } : {}),
    ...(asset.durationMs !== undefined ? { durationMs: asset.durationMs } : {}),
    ...(asset.width !== undefined ? { width: asset.width } : {}),
    ...(asset.height !== undefined ? { height: asset.height } : {}),
  }
}
