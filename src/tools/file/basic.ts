import fs from 'node:fs'
import path from 'node:path'
import type { Tool, AgentContext, ToolResult } from '../../core/agent-context/index.js'
import { workspaceManager } from '../../workspace/index.js'
import { createListingBudget, listDirectoryEntries } from './bounded-listing.js'
import { readOldSnapshot, commitDeleteChange, ChangeRecordingError } from './change-recorder.js'
import { moveToSystemTrash } from './trash.js'
import { withFileLocks } from '../../shared/file-version.js'
import { throwIfAborted } from '../../core/utils/abort.js'
import { ChangeStore } from '../../storage/changes/index.js'
import { captureCreatedDirectories, missingParentDirectories } from '../../storage/changes/directories.js'

// ── list_files ───────────────────────────────────────────────────────────

function missingListedDirectory(error: unknown): error is NodeJS.ErrnoException & { path: string } {
  const cause = error as NodeJS.ErrnoException | null
  return cause?.code === 'ENOENT' && cause.syscall === 'opendir' && typeof cause.path === 'string'
}

/** Stable machine-readable failure codes; keeps metadata.code for compatibility. */
function listFilesErrorInfo(error: unknown): Pick<ToolResult, 'error' | 'metadata'> {
  if (missingListedDirectory(error)) return { error: 'DIRECTORY_NOT_FOUND', metadata: { code: 'DIRECTORY_NOT_FOUND' } }
  const cause = error as NodeJS.ErrnoException | null
  if (cause?.code === 'EACCES' || cause?.code === 'EPERM') return { error: 'PERMISSION_DENIED', metadata: { code: 'PERMISSION_DENIED' } }
  return { error: 'LIST_FILES_FAILED', metadata: { code: 'LIST_FILES_FAILED' } }
}

export const listFilesTool: Tool = {
  name: 'list_files',
  displayName: '列出文件',
  description: '列出目录文件（默认所有绑定工作区，最多 500 项，不跟随符号链接）。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '目标目录，默认工作区根目录' },
      recursive: { type: 'boolean' },
      maxResults: { type: 'integer', minimum: 1, maximum: 2000, description: '最大条目数，默认 500（兼容 limit）' },
      limit: { type: 'integer', minimum: 1, maximum: 2000, description: 'maxResults 的别名' },
      includeSizes: { type: 'boolean', description: '显示文件字节大小，默认 false' },
    },
    required: [],
  },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    const { path: dirPath = '.', recursive = false, maxResults: rawMax, limit, includeSizes = false } = rawArgs as { path?: string; recursive?: boolean; maxResults?: number; limit?: number; includeSizes?: boolean }
    const maxResults = rawMax ?? limit ?? 500
    try {
      const budget = createListingBudget(maxResults)
      const binding = workspaceManager.bindingReadGuard(ctx)
      const roots = dirPath === '.' || dirPath === '' ? workspaceManager.getPaths(ctx) : [dirPath]
      const sections: string[] = []
      for (const root of roots) {
        throwIfAborted(ctx.signal)
        if (budget.truncated) break
        // Recheck the workspace boundary before starting each filesystem walk.
        const safePath = workspaceManager.resolveReadPathForSnapshot(ctx, binding.snapshot, root)
        let entries: string[]
        try {
          entries = await listDirectoryEntries(safePath, recursive, budget, ctx.signal, includeSizes)
        } catch (error) {
          // Only the session's private root is lazy. Never turn a missing project,
          // a vanished descendant during recursion, or a permissions error into an empty list.
          if (!missingListedDirectory(error) || path.relative(safePath, error.path) !== '' ||
            path.relative(safePath, workspaceManager.getScratchDirectory(ctx)) !== '' ||
            path.relative(safePath, workspaceManager.getPath(ctx)) !== '') throw error
          const selected = workspaceManager.getBoundDirectory(ctx)
          if (selected && path.relative(safePath, selected) === '') throw error
          entries = []
        }
        if (budget.truncated && !entries.length) break // Not inspected completely; the truncation notice explains why.
        const output = entries.length ? entries.join('\n') : 'Directory is empty'
        sections.push(roots.length > 1 ? safePath + ':\n' + output : output)
      }
      throwIfAborted(ctx.signal)
      binding.assertCurrent()
      if (budget.truncated) sections.push('[Listing truncated: ' + budget.reason + '; returned ' + budget.count + ' entries. Specify a narrower directory.]')
      return { success: true, output: sections.join('\n\n') || 'No workspace directories found',
        metadata: { count: budget.count, truncated: budget.truncated, truncationReason: budget.reason } }

    } catch (err) {
      return { success: false, output: err instanceof Error ? err.message : 'Unknown error',
        ...listFilesErrorInfo(err) }
    }
  },
}

// ── delete_file ──────────────────────────────────────────────────────────

export const deleteFileTool: Tool = {
  name: 'delete_file',
  displayName: '删除文件',
  description:
    '删除文件（移入操作系统回收站，可恢复；不是永久删除）',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
    },
    required: ['path'],
  },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    const { path: filePath } = rawArgs as { path: string }
    try {
      const safePath = workspaceManager.resolveSafePath(ctx, filePath)
      return await withFileLocks([safePath], async ([canonicalPath]) => {
        throwIfAborted(ctx.signal)
        // Do not canonicalize a link then trash its target. Directories require
        // a different snapshot/lock protocol and are outside this file tool.
        const stat = fs.lstatSync(safePath)
        if (!stat.isFile() || stat.isSymbolicLink()) {
          return { success: false, output: 'delete_file 仅支持普通文件，不支持目录或符号链接' }
        }
        workspaceManager.resolveSafePath(ctx, canonicalPath)
        const snapshot = await readOldSnapshot(canonicalPath)
        await moveToSystemTrash(canonicalPath)
        const change = await commitDeleteChange(ctx, filePath, canonicalPath, snapshot)
        return { success: true, output: `Moved to trash: ${filePath}`, change }
      })
    } catch (err) {
      return {
        success: false, output: err instanceof Error ? err.message : 'Unknown error',
        ...(err instanceof ChangeRecordingError ? { metadata: { fileMutationApplied: true, rollbackAvailable: false } } : {}),
      }
    }
  },
}

// ── create_dir ────────────────────────────────────────────────────────────

export const createDirTool: Tool = {
  name: 'create_dir',
  displayName: '创建目录',
  description: '创建目录',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string' },
    },
    required: ['path'],
  },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    const { path: dirPath } = rawArgs as { path: string }
    try {
      const safePath = workspaceManager.resolveSafePath(ctx, dirPath)
      return await withFileLocks([safePath], async ([canonicalPath]) => {
        throwIfAborted(ctx.signal)
        workspaceManager.resolveSafePath(ctx, canonicalPath)
        const absent = missingParentDirectories(path.join(canonicalPath, '.directory-creation-probe'))
        fs.mkdirSync(canonicalPath, { recursive: true })
        const created = captureCreatedDirectories(path.join(canonicalPath, '.directory-creation-probe'), absent)
        const changes = await new ChangeStore().recordCreatedDirectories(ctx.tenantId, {
          sessionId: ctx.rootSessionId ?? ctx.sessionId, turnId: ctx.turnId ?? ctx.parentConversationId ?? ctx.conversationId,
          runId: ctx.rootRunId,
        }, created)
        return { success: true, output: `Created directory: ${dirPath}`, metadata: { createdDirectoryChangeIds: changes.map(change => change.id) } }
      })
    } catch (err) {
      return { success: false, output: err instanceof Error ? err.message : 'Unknown error' }
    }
  },
}
