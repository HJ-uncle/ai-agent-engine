import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import type { Client } from '@libsql/client'
import { mainDatabaseFile } from '../storage/sqlite/db.js'
import { workspaceManager } from '../workspace/index.js'
import { PortabilityError } from './types.js'

export interface EngineStoragePaths {
  globalDir: string
  historyDataPath: string
  historyStateDir: string
  sessionsDir: string
  blobsDir: string
  visualLogDir: string
  dataStateDir: string
  resultAssetsDir: string
  mediaAssetsDir: string
  changeSnapshotsDir: string
  memoryDbPath: string | null
  workspaceRoot: string
  stagingRoot: string
  backupRoot: string
}

export function sha256Hex(value: string | Uint8Array): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function isSafeSessionSegment(value: string): boolean {
  if (typeof value !== 'string' || !value || value.length > 200) return false
  if (value === '.' || value === '..') return false
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(value)) return false
  if (/[. ]$/.test(value)) return false
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value)) return false
  return true
}

export function assertSafeSessionSegment(value: string, label: string): void {
  if (!isSafeSessionSegment(value)) {
    throw new PortabilityError('INVALID_SESSION_ID', `Invalid ${label}: ${String(value)}`, 400)
  }
}

export function resolveGlobalDir(): string {
  const configured = process.env.AETHER_GLOBAL_DIR?.trim()
  if (configured) return path.resolve(configured)
  return path.join(os.homedir(), '.aether')
}

/**
 * Resolves every physical storage directory in exact alignment with
 * JSONLConversationHistory, FinalResultStore, SessionMediaAssetStore,
 * FileChangeStore, MemoryDb, and WorkspaceManager.
 */
export function resolveEngineStoragePaths(): EngineStoragePaths {
  const globalDir = resolveGlobalDir()
  const historyDataPath = path.resolve(
    process.env.AETHER_HISTORY_DATA_DIR
      ?? process.env.AETHER_ASSOCIATED_DB
      ?? process.env.DATA_DIR
      ?? './data/agent.db',
  )
  const historyStateDir = path.dirname(historyDataPath)
  const dataFile = path.resolve(process.env.DATA_DIR ?? './data/agent.db')
  const dataStateDir = path.dirname(dataFile)

  const configuredGlobal = process.env.AETHER_GLOBAL_DIR?.trim()
  const mediaAssetsDir = configuredGlobal
    ? path.join(path.resolve(configuredGlobal), 'media-assets')
    : path.join(dataStateDir, 'media-assets')

  const isMemorySqlite = process.env.AETHER_SQLITE_MODE === 'memory'
    && !process.env.DATA_DIR?.trim()
  const memoryDbPath = isMemorySqlite ? null : path.join(dataStateDir, 'memory', 'memory.db')

  const probePath = workspaceManager.getPath({ tenantId: '__root__', sessionId: '__root__' })
  const workspaceRoot = path.resolve(path.dirname(path.dirname(probePath)))

  return {
    globalDir,
    historyDataPath,
    historyStateDir,
    sessionsDir: path.join(historyStateDir, 'sessions'),
    blobsDir: path.join(historyStateDir, 'blobs'),
    visualLogDir: path.join(historyStateDir, '.visual-log'),
    dataStateDir,
    resultAssetsDir: path.join(dataStateDir, 'result-assets'),
    mediaAssetsDir,
    changeSnapshotsDir: path.join(dataStateDir, 'change-snapshots'),
    memoryDbPath,
    workspaceRoot,
    stagingRoot: path.join(historyStateDir, '.aether-import-staging'),
    backupRoot: path.join(historyStateDir, '.aether-import-backups'),
  }
}

/**
 * Resolve `<dbFile>.subagent-payloads` directly from the active SQLite connection
 * so tests and custom DB locations always resolve the exact payload directory.
 */
export async function resolveSubagentPayloadsDir(db: Client): Promise<string | null> {
  if (db.protocol === 'file') {
    try {
      const res = await db.execute('PRAGMA database_list')
      const mainRow = res.rows.find(row => row.name === 'main')
      const file = typeof mainRow?.file === 'string' ? mainRow.file : ''
      if (file && file !== ':memory:' && path.isAbsolute(file)) {
        return `${path.resolve(file)}.subagent-payloads`
      }
    } catch {
      /* fallback below */
    }
  }
  const fallback = mainDatabaseFile()
  return fallback ? `${path.resolve(fallback)}.subagent-payloads` : null
}
