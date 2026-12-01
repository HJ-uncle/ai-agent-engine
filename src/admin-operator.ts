import { constants, lstat, open, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Transaction } from '@libsql/client'
import { LocalSqliteProcessClient } from './storage/sqlite/local-process-client.js'

export const adminCommand = 'node dist/admin-cli.js'
export const title = { admin: '后台管理员', 'default-tenant-admin': '默认租户管理员' } as const
export const label = { admin: '后台管理员密钥', 'default-tenant-admin': '默认租户 API Key' } as const
export const display = (value: unknown) => String(value ?? '—').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�')
export class OperatorError extends Error {} // Only messages written by the CLI, never raw SQL, argv or secrets.
export type Reader = Pick<Transaction, 'execute'>
export const hasTable = async (db: Reader | undefined, table: string) => !!(db && (await db.execute({sql:"SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",args:[table]})).rows.length)

export async function configuredDatabase(explicit?: string) {
  await import('./env.js')
  const { resolveRuntimeLaunchConfig, resolveRuntimeWorkspaceRoot } = await import('./core/runtime-profile.js')
  resolveRuntimeLaunchConfig({workspaceRoot:resolveRuntimeWorkspaceRoot()})
  const { mainDatabaseFile } = await import('./storage/sqlite/db.js')
  const selected = explicit?.trim() || mainDatabaseFile()
  if (!selected || selected === ':memory:' || selected.startsWith('file::memory:')) throw new OperatorError('当前引擎使用内存数据库，没有可管理的持久实例。')
  return resolve(selected)
}

export async function primaryDatabase(explicit?: string) {
  const db = await realpath(await configuredDatabase(explicit)), handle = await open(db, constants.O_RDONLY)
  try {
    const header = Buffer.alloc(16)
    if (!(await handle.stat()).isFile() || (await handle.read(header,0,16,0)).bytesRead !== 16 || header.toString('latin1') !== 'SQLite format 3\0') throw new OperatorError('所选文件不是引擎主数据库，请检查服务的启动环境。')
  } finally { await handle.close() }
  return db
}

export async function existingFile(path: string) {
  try {
    if (!(await lstat(path)).isFile()) throw new OperatorError('需要普通文件，不使用目录或符号链接。')
    return true
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

export async function withLocalReader<T>(file: string, work: (reader: LocalSqliteProcessClient) => Promise<T>): Promise<T> {
  if (!await existingFile(file)) throw new OperatorError('未找到实例数据文件，请核对部署位置。')
  const db = new LocalSqliteProcessClient({url:'file:'+encodeURIComponent(file)}, {inspectOnly:true})
  try { return await work(db) } finally { if (!(await db.closeWithReceipt()).healthy) throw new OperatorError('未确认关闭数据库连接。') }
}
