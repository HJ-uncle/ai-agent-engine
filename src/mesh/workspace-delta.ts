import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { unzipSync, zipSync, type Zippable } from 'fflate'
import { sha256Hex } from '../portability/storage-paths.js'
import { scanWorkspaceDirectory } from '../portability/workspace-fingerprint.js'
import { MeshError, type WorkspaceDeltaFileEntry, type WorkspaceDeltaPlan } from './types.js'

const MAX_DELTA_ARCHIVE_BYTES = 256 * 1024 * 1024 // 256 MiB safety cap per delta push/pull

export function assertSafeRelativePosixPath(rel: string): string {
  const normalized = rel.replace(/\\/g, '/').replace(/^\/+/, '')
  if (
    !normalized
    || normalized.includes('\0')
    || normalized.split('/').some(seg => seg === '' || seg === '.' || seg === '..')
    || /^[A-Za-z]:/.test(normalized)
  ) {
    throw new MeshError('INVALID_INPUT', `检测到非法工作区相对路径：${rel}`, 400)
  }
  return normalized
}

/**
 * Compute per-file SHA-256 manifest for a workspace directory, reusing Phase 1's
 * security exclusion rules (.git, node_modules, .env, *.key, etc.).
 */
export function buildWorkspaceFileManifest(workspaceDir: string): {
  files: WorkspaceDeltaFileEntry[]
  gitRemote?: string
  gitHeadCommit?: string
  totalBytes: number
} {
  if (!fs.existsSync(workspaceDir) || !fs.statSync(workspaceDir).isDirectory()) {
    return { files: [], totalBytes: 0 }
  }
  const scan = scanWorkspaceDirectory(workspaceDir)
  const files: WorkspaceDeltaFileEntry[] = []
  let totalBytes = 0
  for (const f of scan.files) {
    try {
      const data = fs.readFileSync(f.absolutePath)
      files.push({
        relativePosixPath: f.relativePosixPath,
        size: data.byteLength,
        mtimeMs: f.mtimeMs,
        sha256: sha256Hex(data),
      })
      totalBytes += data.byteLength
    } catch {
      /* skip unreadable transient file */
    }
  }
  return {
    files,
    ...(scan.gitRemote ? { gitRemote: scan.gitRemote } : {}),
    ...(scan.gitHeadCommit ? { gitHeadCommit: scan.gitHeadCommit } : {}),
    totalBytes,
  }
}

/**
 * Compare source manifest against target manifest and compute minimal delta transfer plan.
 */
export function computeWorkspaceDeltaPlan(params: {
  sourceFiles: readonly WorkspaceDeltaFileEntry[]
  targetFiles: readonly WorkspaceDeltaFileEntry[]
  workspacePath: string | null
  gitRemote?: string
  gitHeadCommit?: string
  propagateDeletes?: boolean
}): WorkspaceDeltaPlan {
  const targetByPath = new Map(params.targetFiles.map(f => [f.relativePosixPath, f]))
  const sourcePaths = new Set<string>()
  const changedFiles: WorkspaceDeltaFileEntry[] = []
  let unchangedCount = 0
  let transferBytes = 0

  for (const src of params.sourceFiles) {
    sourcePaths.add(src.relativePosixPath)
    const dst = targetByPath.get(src.relativePosixPath)
    if (dst && dst.sha256 === src.sha256) {
      unchangedCount += 1
    } else {
      changedFiles.push(src)
      transferBytes += src.size
    }
  }

  const deletedRelativePaths: string[] = []
  if (params.propagateDeletes) {
    for (const dst of params.targetFiles) {
      if (!sourcePaths.has(dst.relativePosixPath)) {
        deletedRelativePaths.push(dst.relativePosixPath)
      }
    }
  }

  return {
    workspacePath: params.workspacePath,
    ...(params.gitRemote ? { gitRemote: params.gitRemote } : {}),
    ...(params.gitHeadCommit ? { gitHeadCommit: params.gitHeadCommit } : {}),
    changedFiles,
    deletedRelativePaths,
    unchangedCount,
    transferBytes,
  }
}

/**
 * Pack only the requested relative file paths from `workspaceDir` into a compact zip Buffer.
 */
export function packWorkspaceDeltaFiles(workspaceDir: string, relativePaths: readonly string[]): Buffer {
  const resolvedRoot = path.resolve(workspaceDir)
  const zippable: Zippable = {}
  let totalBytes = 0

  for (const rawRel of relativePaths) {
    const safeRel = assertSafeRelativePosixPath(rawRel)
    const abs = path.resolve(resolvedRoot, ...safeRel.split('/'))
    const relativeBack = path.relative(resolvedRoot, abs)
    if (relativeBack.startsWith('..') || path.isAbsolute(relativeBack)) {
      throw new MeshError('INVALID_INPUT', `路径越界：${safeRel}`, 400)
    }
    if (!fs.existsSync(abs)) continue
    const st = fs.lstatSync(abs)
    if (!st.isFile() || st.isSymbolicLink()) continue
    const data = fs.readFileSync(abs)
    totalBytes += data.byteLength
    if (totalBytes > MAX_DELTA_ARCHIVE_BYTES) {
      throw new MeshError('SYNC_FAILED', '工作区增量体积超过 256 MiB 限制，请使用离线导出包或缩小范围。', 413)
    }
    zippable[safeRel] = [new Uint8Array(data), { level: 6 }]
  }

  return Buffer.from(zipSync(zippable))
}

/**
 * Atomically apply a packed delta archive (plus optional deletions) into `targetDir`.
 */
export function applyWorkspaceDeltaArchive(params: {
  targetDir: string
  archiveBuffer: Buffer
  deletedRelativePaths?: readonly string[]
}): { appliedFiles: number; deletedFiles: number } {
  const resolvedRoot = path.resolve(params.targetDir)
  fs.mkdirSync(resolvedRoot, { recursive: true })

  let appliedFiles = 0
  if (params.archiveBuffer.byteLength > 0) {
    const unzipped = unzipSync(new Uint8Array(params.archiveBuffer))
    for (const [entryName, bytes] of Object.entries(unzipped)) {
      if (entryName.endsWith('/')) continue
      const safeRel = assertSafeRelativePosixPath(entryName)
      const dest = path.resolve(resolvedRoot, ...safeRel.split('/'))
      const relBack = path.relative(resolvedRoot, dest)
      if (relBack.startsWith('..') || path.isAbsolute(relBack)) {
        throw new MeshError('INVALID_INPUT', `拒绝写入越界文件：${safeRel}`, 400)
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      const tmp = `${dest}.${process.pid}.${randomUUID()}.tmp`
      fs.writeFileSync(tmp, bytes)
      fs.renameSync(tmp, dest)
      appliedFiles += 1
    }
  }

  let deletedFiles = 0
  for (const rawDel of params.deletedRelativePaths ?? []) {
    const safeRel = assertSafeRelativePosixPath(rawDel)
    const dest = path.resolve(resolvedRoot, ...safeRel.split('/'))
    const relBack = path.relative(resolvedRoot, dest)
    if (relBack.startsWith('..') || path.isAbsolute(relBack)) continue
    try {
      if (fs.existsSync(dest) && fs.lstatSync(dest).isFile()) {
        fs.unlinkSync(dest)
        deletedFiles += 1
      }
    } catch {
      /* ignore */
    }
  }

  return { appliedFiles, deletedFiles }
}
