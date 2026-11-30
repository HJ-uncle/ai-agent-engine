import fs from 'node:fs/promises'
import path from 'node:path'
import { getUserAetherDir } from '../core/aether-config.js'
import type { CliOptions } from './args.js'
import type { ModelWhitelist } from '../storage/sqlite/models.js'

interface ModelExportResult {
  sourceSqlite: string
  targetRoot: string
  dryRun: boolean
  exported: number
  created: number
  updated: number
  missingApiKeys: number
  preservedApiKeys: number
  whitelists: number
  whitelistsCreated: number
  whitelistsUpdated: number
}

function printResult(result: ModelExportResult, json: boolean): void {
  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    return
  }

  const title = result.dryRun ? '模型迁移预览（未写入）' : '模型已迁移到文件配置'
  process.stdout.write(title + '\n')
  process.stdout.write('来源 SQLite：' + result.sourceSqlite + '\n')
  process.stdout.write('目标配置目录：' + result.targetRoot + '\n')
  process.stdout.write('模型总数：' + result.exported + '\n')
  process.stdout.write('新增：' + result.created + '，更新：' + result.updated + '\n')
  process.stdout.write('缺少 API Key：' + result.missingApiKeys)
  if (result.preservedApiKeys > 0) process.stdout.write('（其中复用了目标文件中的已有凭据：' + result.preservedApiKeys + '）')
  process.stdout.write('\n')
  process.stdout.write('思考模式目录：' + result.whitelists + '（新增 ' + result.whitelistsCreated + '，更新 ' + result.whitelistsUpdated + '）\n')
  if (result.dryRun) process.stdout.write('确认目标目录和数量无误后，加上 --apply 执行写入。\n')
  else if (result.missingApiKeys > 0) process.stdout.write('部分模型没有可迁移的 API Key，请在 CLI 中重新配置这些模型。\n')
}

/**
 * Read only the legacy SQLite models table and merge it into file storage.
 * Deliberately does not call initDb(): a migration must not mutate the source
 * database by creating tables or applying schema migrations.
 */
export async function runModelExport(options: CliOptions): Promise<number> {
  const sourceSqlite = options.sourceSqlite ? path.resolve(options.sourceSqlite) : undefined
  if (!sourceSqlite) throw new Error('models export 必须提供 --from-sqlite <文件>')

  let sourceStat: Awaited<ReturnType<typeof fs.stat>>
  try {
    sourceStat = await fs.stat(sourceSqlite)
  } catch {
    throw new Error('来源 SQLite 不存在：' + sourceSqlite)
  }
  if (!sourceStat.isFile()) throw new Error('来源 SQLite 不是文件：' + sourceSqlite)

  // Load .env before importing encryption-backed storage modules. The source
  // database must be opened with the same ENCRYPTION_KEY that created it.
  await import('../env.js')
  const previousDataDir = process.env.DATA_DIR
  const previousAssociatedDb = process.env.AETHER_ASSOCIATED_DB
  const previousSqliteMode = process.env.AETHER_SQLITE_MODE
  const previousSqliteSchema = process.env.AETHER_SQLITE_SCHEMA
  const previousInspectOnly = process.env.AETHER_SQLITE_INSPECT_ONLY
  // cli-lite normally points getDb() at ~/.aether/state/associations.db. A
  // migration must temporarily bypass that runtime association path and open
  // exactly the user-selected legacy file in read-only/inspect-only mode.
  delete process.env.AETHER_ASSOCIATED_DB
  process.env.DATA_DIR = sourceSqlite
  process.env.AETHER_SQLITE_MODE = 'persistent'
  process.env.AETHER_SQLITE_SCHEMA = 'full'
  process.env.AETHER_SQLITE_INSPECT_ONLY = '1'
  let closeDb: (() => Promise<unknown>) | undefined
  try {
    const [{ SqliteModelsStore }, { FileModelsStore }, db] = await Promise.all([
      import('../storage/sqlite/models.js'),
      import('../storage/models/file-store.js'),
      import('../storage/sqlite/db.js'),
    ])
    closeDb = db.closeDb

    const sourceStore = new SqliteModelsStore()
    let models
    try {
      // Do not call initDb here; see the function comment above.
      models = await sourceStore.getModels(options.tenantId)
    } catch {
      throw new Error('无法读取来源 SQLite 的 models 表：' + sourceSqlite)
    }
    let whitelists: ModelWhitelist[] = []
    try {
      whitelists = await sourceStore.getWhitelists()
    } catch {
      // Very old databases may have models but no optional whitelist table.
      whitelists = []
    }

    const targetRoot = path.resolve(options.globalDir ?? process.env.AETHER_GLOBAL_DIR ?? getUserAetherDir())
    const fileStore = new FileModelsStore(targetRoot)
    const summary = await fileStore.importModels(models, { dryRun: options.apply !== true })
    const whitelistSummary = await fileStore.importWhitelists(whitelists, { dryRun: options.apply !== true })
    printResult({
      sourceSqlite,
      targetRoot,
      dryRun: options.apply !== true,
      exported: summary.exported,
      created: summary.created,
      updated: summary.updated,
      missingApiKeys: summary.missingApiKeys,
      preservedApiKeys: summary.preservedApiKeys,
      whitelists: whitelistSummary.imported,
      whitelistsCreated: whitelistSummary.created,
      whitelistsUpdated: whitelistSummary.updated,
    }, options.json)
    return 0
  } finally {
    if (closeDb) await closeDb()
    if (previousDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = previousDataDir
    if (previousAssociatedDb === undefined) delete process.env.AETHER_ASSOCIATED_DB
    else process.env.AETHER_ASSOCIATED_DB = previousAssociatedDb
    if (previousSqliteMode === undefined) delete process.env.AETHER_SQLITE_MODE
    else process.env.AETHER_SQLITE_MODE = previousSqliteMode
    if (previousSqliteSchema === undefined) delete process.env.AETHER_SQLITE_SCHEMA
    else process.env.AETHER_SQLITE_SCHEMA = previousSqliteSchema
    if (previousInspectOnly === undefined) delete process.env.AETHER_SQLITE_INSPECT_ONLY
    else process.env.AETHER_SQLITE_INSPECT_ONLY = previousInspectOnly
  }
}
