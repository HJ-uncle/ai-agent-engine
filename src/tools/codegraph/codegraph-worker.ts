import { createRequire } from 'node:module'
import { Worker } from 'node:worker_threads'
import { PROJECT_DATA_DIRECTORY } from '../../core/project-storage.js'

export interface CodeGraphIndexProgress {
  phase: string
  current: number
  total: number
  currentFile?: string
}

export interface CodeGraphWorkerSyncResult {
  filesChanged: number
  durationMs: number
}

export interface CodeGraphWorkerIndexResult {
  filesIndexed?: number
}

export class CodeGraphWorkerUnavailableError extends Error {
  readonly code = 'CODEGRAPH_WORKER_UNAVAILABLE'
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'CodeGraphWorkerUnavailableError'
  }
}

export class CodeGraphWorkerLockUnavailableError extends Error {
  readonly code = 'LOCK_UNAVAILABLE'
  constructor(message = 'Lock unavailable') {
    super(message)
    this.name = 'CodeGraphWorkerLockUnavailableError'
  }
}

/**
 * 是否启用独立 worker_threads 执行 codegraph 索引与增量同步。
 * 设置 AETHER_CODEGRAPH_WORKER=0 可显式回退到主线程（用于调试或特定测试）。
 */
export function isCodeGraphWorkerEnabled(): boolean {
  return process.env.AETHER_CODEGRAPH_WORKER !== '0'
}

/**
 * 内联 CommonJS worker 脚本，无需外部 .mjs/.js 资产复制，
 * 兼容 tsx、vitest、tsc 编译后的 dist/ 以及 esbuild 打包产物。
 */
const CODEGRAPH_WORKER_SCRIPT = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const { parentPort, workerData } = require('node:worker_threads')

const SDK_DEFAULT_GITIGNORE = '# CodeGraph data files — local to each machine, not for committing.\n' +
  '# Ignore everything in .codegraph/ except this file itself, so transient\n' +
  '# files (the database, daemon.pid, sockets, logs) never show up in git.\n*\n!.gitignore\n'

function preserveProjectGitignore(root, projectDataDir) {
  const ignorePath = path.join(root, projectDataDir, '.gitignore')
  let original
  try {
    original = fs.readFileSync(ignorePath)
  } catch (error) {
    if (error && error.code === 'ENOENT') return () => {}
    throw error
  }
  return () => {
    let current
    try {
      current = fs.readFileSync(ignorePath)
    } catch (error) {
      if (error && error.code === 'ENOENT') return
      throw error
    }
    if (!current.equals(original) && current.equals(Buffer.from(SDK_DEFAULT_GITIGNORE))) {
      fs.writeFileSync(ignorePath, original)
    }
  }
}

function resolveCodeGraphClass(mod) {
  const candidates = [mod && mod.CodeGraph, mod && mod.default && mod.default.CodeGraph]
  const required = ['openSync', 'isInitialized', 'init', 'recreate']
  for (const candidate of candidates) {
    if (candidate && required.every(method => typeof candidate[method] === 'function')) {
      return candidate
    }
  }
  throw new Error('代码图组件接口不兼容：缺少 CodeGraph.openSync/isInitialized/init/recreate')
}

async function main() {
  const { sdkPath, projectDataDir, op, root, rebuild, paths } = workerData
  process.env.CODEGRAPH_DIR = projectDataDir
  const mod = require(sdkPath)
  const CodeGraph = resolveCodeGraphClass(mod)

  if (op === 'index') {
    const onProgress = progress => {
      if (parentPort && progress) {
        parentPort.postMessage({
          type: 'progress',
          progress: {
            phase: progress.phase,
            current: progress.current,
            total: progress.total,
            currentFile: progress.currentFile,
          },
        })
      }
    }
    const restore = preserveProjectGitignore(root, projectDataDir)
    const cg = rebuild
      ? await CodeGraph.recreate(root).finally(restore)
      : await CodeGraph.init(root, { index: false }).finally(restore)
    let filesIndexed
    try {
      const result = await cg.indexAll({ onProgress })
      if (result && result.success === false) {
        throw new Error((result.errors && result.errors[0] && result.errors[0].message) || (rebuild ? '重新索引失败' : '创建代码图索引失败'))
      }
      try { filesIndexed = cg.getStats().fileCount } catch {}
    } finally {
      cg.close()
    }
    parentPort.postMessage({ type: 'result', filesIndexed })
    return
  }

  if (op === 'sync') {
    if (!CodeGraph.isInitialized(root)) {
      throw new Error('代码图尚未初始化')
    }
    const restore = preserveProjectGitignore(root, projectDataDir)
    let graph
    try {
      graph = CodeGraph.openSync(root)
    } finally {
      restore()
    }
    let syncOut = null
    let lockUnavailable = false
    try {
      const result = await graph.sync({ paths })
      if (result.filesChecked === 0 && result.durationMs === 0) {
        lockUnavailable = true
      } else {
        syncOut = {
          filesChanged: result.filesAdded + result.filesModified + result.filesRemoved,
          durationMs: result.durationMs,
        }
      }
    } finally {
      graph.close()
    }
    if (lockUnavailable) {
      parentPort.postMessage({ type: 'error', code: 'LOCK_UNAVAILABLE', message: 'Lock unavailable' })
    } else {
      parentPort.postMessage({ type: 'result', ...syncOut })
    }
    return
  }

  throw new Error('Unknown codegraph worker operation: ' + String(op))
}

main().catch(error => {
  if (parentPort) {
    parentPort.postMessage({
      type: 'error',
      code: error && error.code,
      message: error && error.message ? error.message : String(error),
    })
  }
})
`

function resolveSdkPath(): string {
  try {
    return createRequire(import.meta.url).resolve('@colbymchenry/codegraph')
  } catch (error) {
    throw new CodeGraphWorkerUnavailableError('Unable to resolve @colbymchenry/codegraph for worker', error)
  }
}

function runWorker<T>(
  workerData: Record<string, unknown>,
  onProgress?: (progress: CodeGraphIndexProgress) => void,
): Promise<T> {
  if (!isCodeGraphWorkerEnabled()) {
    return Promise.reject(new CodeGraphWorkerUnavailableError('Codegraph worker disabled by AETHER_CODEGRAPH_WORKER=0'))
  }
  const sdkPath = resolveSdkPath()
  let worker: Worker
  try {
    worker = new Worker(CODEGRAPH_WORKER_SCRIPT, {
      eval: true,
      workerData: { ...workerData, sdkPath, projectDataDir: PROJECT_DATA_DIRECTORY },
    })
  } catch (error) {
    return Promise.reject(new CodeGraphWorkerUnavailableError('Failed to spawn codegraph worker thread', error))
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }

    worker.on('message', (msg: any) => {
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'progress' && msg.progress) {
        onProgress?.(msg.progress)
        return
      }
      if (msg.type === 'result') {
        finish(() => resolve(msg as T))
        return
      }
      if (msg.type === 'error') {
        finish(() => {
          if (msg.code === 'LOCK_UNAVAILABLE') {
            reject(new CodeGraphWorkerLockUnavailableError(msg.message))
          } else {
            reject(new Error(msg.message || 'Codegraph worker error'))
          }
        })
      }
    })

    worker.on('error', error => {
      finish(() => reject(error))
    })

    worker.on('exit', code => {
      if (!settled) {
        finish(() => reject(new Error(`Codegraph worker exited unexpectedly (code ${code})`)))
      }
    })
  })
}

export async function runCodeGraphIndexWorker(
  root: string,
  rebuild: boolean,
  onProgress?: (progress: CodeGraphIndexProgress) => void,
): Promise<CodeGraphWorkerIndexResult> {
  const result = await runWorker<{ filesIndexed?: number }>({ op: 'index', root, rebuild }, onProgress)
  return { filesIndexed: result.filesIndexed }
}

export async function runCodeGraphSyncWorker(
  root: string,
  paths?: string[],
): Promise<CodeGraphWorkerSyncResult> {
  const result = await runWorker<{ filesChanged: number; durationMs: number }>({ op: 'sync', root, paths })
  return { filesChanged: result.filesChanged, durationMs: result.durationMs }
}
