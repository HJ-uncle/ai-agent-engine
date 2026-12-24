import fs from 'node:fs'
import path from 'node:path'
import type { CliOptions } from './args.js'
import { closeDb, initDb } from '../storage/sqlite/db.js'
import {
  BUNDLE_EXTENSION,
  exportSessionBundle,
  importSessionBundle,
  inspectSessionBundle,
  rollbackImportedSession,
} from '../portability/index.js'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`
}

function buildRemoteHeaders(options: CliOptions): Record<string, string> {
  const headers: Record<string, string> = {}
  const apiKey = options.apiKey ?? process.env.AETHER_API_KEY
  const instanceToken = options.instanceToken ?? process.env.AETHER_INSTANCE_TOKEN
  if (apiKey) headers['x-api-key'] = apiKey
  if (instanceToken) headers['x-aether-instance-token'] = instanceToken
  return headers
}

async function runRemoteSessionPortability(options: CliOptions): Promise<number> {
  const baseUrl = options.url!.replace(/\/+$/, '')
  const headers = buildRemoteHeaders(options)

  if (options.command === 'session-export') {
    const sid = options.sessionId!
    const outPath = path.resolve(options.bundleFile ?? `${sid}${BUNDLE_EXTENSION}`)
    const res = await fetch(`${baseUrl}/api/v1/sessions/${encodeURIComponent(sid)}/export`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        includeWorkspace: Boolean(options.withWorkspace),
        includeScratch: !options.noScratch,
        title: options.title,
        passphrase: options.passphrase,
      }),
    })
    if (!res.ok) {
      const errText = await res.text()
      throw new Error(`远程导出失败 (${res.status}): ${errText}`)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    await fs.promises.mkdir(path.dirname(outPath), { recursive: true })
    await fs.promises.writeFile(outPath, buf)
    if (options.json) {
      process.stdout.write(JSON.stringify({ outputPath: outPath, bundleBytes: buf.byteLength, sessionId: sid }, null, 2) + '\n')
    } else {
      process.stdout.write(`已导出会话 ${sid} -> ${outPath} (${formatBytes(buf.byteLength)})\n`)
    }
    return 0
  }

  if (options.command === 'session-inspect' || options.command === 'session-import') {
    const file = path.resolve(options.bundleFile!)
    const fileBytes = await fs.promises.readFile(file)
    const form = new FormData()
    form.append('bundle', new Blob([fileBytes], { type: 'application/octet-stream' }), path.basename(file))
    const reqOpts: Record<string, unknown> = {
      passphrase: options.passphrase,
      workspaceMode: options.workspaceMode,
      targetWorkspaceDir: options.workspaceDir,
      overwriteWorkspaceFiles: Boolean(options.overwriteWorkspace),
      overwrite: !options.noOverwrite,
      asCopy: Boolean(options.asCopy),
      targetSessionId: options.targetSessionId,
      isRemoteTarget: true,
    }
    form.append('options', JSON.stringify(reqOpts))

    const endpoint = options.command === 'session-inspect'
      ? `${baseUrl}/api/v1/sessions/import/inspect`
      : `${baseUrl}/api/v1/sessions/import`
    const res = await fetch(endpoint, { method: 'POST', headers, body: form })
    const payload = await res.json() as { code?: number; message?: string; data?: unknown }
    if (!res.ok || (payload.code !== undefined && payload.code !== 200 && payload.code !== 0)) {
      throw new Error(payload.message || `远程请求失败 (${res.status})`)
    }
    if (options.json) {
      process.stdout.write(JSON.stringify(payload.data, null, 2) + '\n')
    } else if (options.command === 'session-inspect') {
      printInspectHuman(payload.data as any)
    } else {
      printImportHuman(payload.data as any)
    }
    return 0
  }

  if (options.command === 'session-rollback') {
    const txId = options.rollbackTxId!
    const res = await fetch(`${baseUrl}/api/v1/sessions/import/${encodeURIComponent(txId)}/rollback`, {
      method: 'POST',
      headers,
    })
    const payload = await res.json() as { code?: number; message?: string; data?: unknown }
    if (!res.ok || (payload.code !== undefined && payload.code !== 200 && payload.code !== 0)) {
      throw new Error(payload.message || `远程撤回失败 (${res.status})`)
    }
    if (options.json) {
      process.stdout.write(JSON.stringify(payload.data, null, 2) + '\n')
    } else {
      const d = payload.data as { sessionId: string; restoredPreviousSession: boolean; restoredWorkspaceFiles: number }
      process.stdout.write(`已撤回导入事务 ${txId}（会话 ${d.sessionId}，恢复原会话=${d.restoredPreviousSession}，恢复文件=${d.restoredWorkspaceFiles}）\n`)
    }
    return 0
  }

  return 1
}

function printInspectHuman(result: Awaited<ReturnType<typeof inspectSessionBundle>>): void {
  const m = result.manifest
  process.stdout.write(`会话包信息：\n`)
  process.stdout.write(`  会话 ID：   ${m.session.sessionId}${result.targetSessionId !== m.session.sessionId ? ` -> ${result.targetSessionId}` : ''}\n`)
  if (m.session.title) process.stdout.write(`  标题：      ${m.session.title}\n`)
  process.stdout.write(`  模式：      ${m.session.mode}（消息 ${m.session.messageCount} 条，子代理 ${m.session.subagentCount} 个）\n`)
  process.stdout.write(`  导出平台：  ${m.source.platform} | 引擎 v${m.source.engineVersion}${result.encrypted ? ' | AES-256-GCM 加密' : ''}\n`)
  process.stdout.write(`  冲突检测：  ${result.conflict.exists ? `已存在（${result.conflict.existingMessageCount} 条消息，覆盖支持撤回）` : '新会话（无冲突）'}\n`)
  process.stdout.write(`  工作区策略：${result.workspacePlan.kind} — ${result.workspacePlan.reason}\n`)
  if (result.warnings.length) {
    process.stdout.write(`  提示：\n`)
    for (const w of result.warnings) process.stdout.write(`    - ${w}\n`)
  }
}

function printImportHuman(result: Awaited<ReturnType<typeof importSessionBundle>>): void {
  process.stdout.write(`会话导入完成（${result.durationMs}ms）：\n`)
  process.stdout.write(`  会话 ID：   ${result.sessionId}${result.overwritten ? '（已覆盖原会话）' : '（新建）'}\n`)
  process.stdout.write(`  工作区：    ${result.workspaceResolution}${result.workspaceRoot ? ` -> ${result.workspaceRoot}` : ''}\n`)
  process.stdout.write(`  恢复统计：  消息 ${result.restored.messages} | 子代理 ${result.restored.subagents} | 交付物 ${result.restored.deliverables} | 私有区写入 ${result.restored.scratchFilesWritten} | 项目区写入 ${result.restored.projectFilesWritten}\n`)
  process.stdout.write(`  撤回事务：  ${result.txId}（如需撤回：aether session rollback ${result.txId}）\n`)
}

export async function runSessionPortabilityCli(options: CliOptions): Promise<number> {
  if (options.url) {
    return await runRemoteSessionPortability(options)
  }

  // Configure local state paths consistently with CLI --data / --global-dir flags
  if (options.globalDir) process.env.AETHER_GLOBAL_DIR = options.globalDir
  if (options.dataDir) {
    process.env.AETHER_ASSOCIATED_DB = options.dataDir
    process.env.DATA_DIR = options.dataDir
  }

  await initDb()
  try {
    if (options.command === 'session-export') {
      const sid = options.sessionId!
      const outPath = path.resolve(options.bundleFile ?? `${sid}${BUNDLE_EXTENSION}`)
      const result = await exportSessionBundle(options.tenantId, sid, {
        includeWorkspace: Boolean(options.withWorkspace),
        includeScratch: !options.noScratch,
        title: options.title,
        outputPath: outPath,
        passphrase: options.passphrase,
      })
      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      } else {
        process.stdout.write(
          `已导出会话 ${sid} -> ${result.outputPath} (${formatBytes(result.bundleBytes)}, ${result.durationMs}ms)\n`,
        )
      }
      return 0
    }

    if (options.command === 'session-inspect') {
      const file = path.resolve(options.bundleFile!)
      const result = await inspectSessionBundle(options.tenantId, file, {
        passphrase: options.passphrase,
        workspaceMode: options.workspaceMode,
        targetWorkspaceDir: options.workspaceDir,
        overwriteWorkspaceFiles: Boolean(options.overwriteWorkspace),
        asCopy: Boolean(options.asCopy),
        targetSessionId: options.targetSessionId,
      })
      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      } else {
        printInspectHuman(result)
      }
      return 0
    }

    if (options.command === 'session-import') {
      const file = path.resolve(options.bundleFile!)
      const result = await importSessionBundle(options.tenantId, file, {
        passphrase: options.passphrase,
        workspaceMode: options.workspaceMode,
        targetWorkspaceDir: options.workspaceDir,
        overwriteWorkspaceFiles: Boolean(options.overwriteWorkspace),
        overwrite: !options.noOverwrite,
        asCopy: Boolean(options.asCopy),
        targetSessionId: options.targetSessionId,
      })
      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      } else {
        printImportHuman(result)
      }
      return 0
    }

    if (options.command === 'session-rollback') {
      const txId = options.rollbackTxId!
      const result = await rollbackImportedSession(options.tenantId, txId)
      if (options.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      } else {
        process.stdout.write(
          `已撤回导入事务 ${result.txId}（会话 ${result.sessionId}，恢复原会话=${result.restoredPreviousSession}，恢复文件=${result.restoredWorkspaceFiles}，清理新增文件=${result.removedWorkspaceFiles}）\n`,
        )
      }
      return 0
    }

    return 1
  } finally {
    await closeDb()
  }
}
