import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { assertSafePluginHttpUrl } from './http-tool-runner.js'
import { checkEngineCompatibility, isNewerVersion } from './semver.js'
import { pluginCapabilityIdSchema, type PluginCapabilityId } from './capabilities.js'
import type { PluginService } from './service.js'
import type { PluginImporter, PluginImportJob } from './importer.js'
import { PluginError } from './types.js'

const MARKET_CACHE_TTL_MS = 5 * 60_000
const MARKET_FETCH_TIMEOUT_MS = 5_000
const MAX_INDEX_BYTES = 2 * 1024 * 1024
const MAX_PACKAGE_ZIP_BYTES = 20 * 1024 * 1024

export const marketSourceSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
  name: z.string().trim().min(1).max(80),
  url: z.string().trim().min(1).max(1000),
  enabled: z.boolean().default(true),
  allowInsecureLocal: z.boolean().optional(),
}).strict()

export type PluginMarketSource = z.infer<typeof marketSourceSchema>

const marketPluginDownloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('zip'),
    url: z.string().trim().min(1).max(2000),
    sha256: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  }).strict(),
  z.object({
    type: z.literal('github'),
    repository: z.string().trim().min(1).max(300),
    ref: z.string().trim().min(1).max(120).optional(),
    subdirectory: z.string().trim().min(1).max(300).optional(),
  }).strict(),
])

const marketPluginEntrySchema = z.object({
  id: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/),
  name: z.string().trim().min(1).max(120),
  version: z.string().trim().min(1).max(64),
  description: z.string().trim().min(1).max(2000),
  author: z.string().trim().max(120).optional(),
  homepage: z.string().trim().max(500).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
  uiKind: z.enum(['native', 'webview', 'tool', 'none']).optional(),
  engines: z.object({ aether: z.string().trim().min(1).max(80).optional() }).strict().optional(),
  requestedPermissions: z.array(pluginCapabilityIdSchema).max(32).optional(),
  download: marketPluginDownloadSchema,
}).strict()

const marketIndexSchema = z.object({
  schemaVersion: z.literal(1),
  name: z.string().trim().min(1).max(120).optional(),
  updatedAt: z.string().optional(),
  plugins: z.array(marketPluginEntrySchema).max(500),
}).strict()

export type PluginMarketEntry = z.infer<typeof marketPluginEntrySchema>
export type PluginMarketIndex = z.infer<typeof marketIndexSchema>

export type PluginMarketItemStatus = 'not_installed' | 'installed' | 'update_available' | 'incompatible'

export interface PluginMarketCatalogueItem extends PluginMarketEntry {
  sourceId: string
  sourceName: string
  status: PluginMarketItemStatus
  installedVersion?: string
  compatible: boolean
  incompatibilityReason?: string
}

export interface PluginMarketSourceError {
  sourceId: string
  sourceName: string
  message: string
}

export interface PluginMarketCatalogueResult {
  items: PluginMarketCatalogueItem[]
  sources: PluginMarketSource[]
  errors: PluginMarketSourceError[]
  fetchedAt: number
}

interface CachedIndex {
  index: PluginMarketIndex
  etag?: string
  fetchedAt: number
}

function digestTenant(tenantId: string): string {
  return createHash('sha256').update(tenantId).digest('hex')
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new PluginError('PLUGIN_MARKET_LIMIT', `市场数据超过大小上限（${Math.round(maxBytes / 1024 / 1024)} MiB）`, 502)
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks)
}

export class PluginMarketService {
  private readonly cache = new Map<string, CachedIndex>()

  constructor(
    private readonly service: PluginService,
    private readonly importer: PluginImporter,
  ) {}

  private sourcesFile(tenantId: string): string {
    return path.join(this.service.rootDir, 'market', digestTenant(tenantId), 'sources.json')
  }

  listSources(tenantId: string): PluginMarketSource[] {
    const file = this.sourcesFile(tenantId)
    if (!fs.existsSync(file)) return []
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      const parsed = z.array(marketSourceSchema).max(20).safeParse(raw)
      return parsed.success ? parsed.data : []
    } catch {
      return []
    }
  }

  saveSources(tenantId: string, sources: unknown): PluginMarketSource[] {
    const parsed = z.array(marketSourceSchema).max(20).parse(sources)
    if (new Set(parsed.map(s => s.id)).size !== parsed.length) {
      throw new PluginError('PLUGIN_MARKET_SOURCE', '插件源 ID 不能重复')
    }
    const file = this.sourcesFile(tenantId)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(parsed, null, 2) + '\n', 'utf8')
    this.cache.clear()
    return parsed
  }

  private async loadSourceIndex(source: PluginMarketSource, forceRefresh = false): Promise<PluginMarketIndex> {
    const cacheKey = `${source.id}:${source.url}`
    const cached = this.cache.get(cacheKey)
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < MARKET_CACHE_TTL_MS) {
      return cached.index
    }

    // Support local static JSON file path for air-gapped enterprise deployments or tests.
    if (!/^https?:\/\//i.test(source.url)) {
      const localPath = path.resolve(source.url)
      const stat = fs.lstatSync(localPath)
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_INDEX_BYTES) {
        throw new PluginError('PLUGIN_MARKET_INDEX', '本地市场索引文件无效或超过大小上限')
      }
      const parsed = marketIndexSchema.parse(JSON.parse(fs.readFileSync(localPath, 'utf8')))
      this.cache.set(cacheKey, { index: parsed, fetchedAt: Date.now() })
      return parsed
    }

    const parsedUrl = new URL(source.url)
    await assertSafePluginHttpUrl(source.url, [parsedUrl.hostname], {
      allowLoopbackForTests: Boolean(source.allowInsecureLocal),
    })

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), MARKET_FETCH_TIMEOUT_MS)
    try {
      const headers: Record<string, string> = { accept: 'application/json' }
      if (cached?.etag && !forceRefresh) headers['if-none-match'] = cached.etag
      const response = await fetch(parsedUrl, { headers, redirect: 'manual', signal: controller.signal })
      if (response.status === 304 && cached) {
        cached.fetchedAt = Date.now()
        return cached.index
      }
      if (!response.ok) {
        throw new PluginError('PLUGIN_MARKET_HTTP', `拉取索引失败（HTTP ${response.status}）`, 502)
      }
      const body = await readBoundedBytes(response, MAX_INDEX_BYTES)
      const index = marketIndexSchema.parse(JSON.parse(body.toString('utf8')))
      this.cache.set(cacheKey, { index, etag: response.headers.get('etag') ?? undefined, fetchedAt: Date.now() })
      return index
    } catch (error) {
      if (error instanceof PluginError) throw error
      if (controller.signal.aborted) throw new PluginError('PLUGIN_MARKET_TIMEOUT', '拉取插件源超时', 504)
      throw new PluginError('PLUGIN_MARKET_INDEX', `插件源格式或网络异常：${error instanceof Error ? error.message : String(error)}`, 502)
    } finally {
      clearTimeout(timer)
    }
  }

  async fetchCatalogue(
    tenantId: string,
    options: { hostVersion?: string; forceRefresh?: boolean } = {},
  ): Promise<PluginMarketCatalogueResult> {
    if (process.env.AETHER_PLUGIN_MARKET_ENABLED === '0') {
      return { items: [], sources: [], errors: [], fetchedAt: Date.now() }
    }
    const sources = this.listSources(tenantId)
    const installed = await this.service.list(tenantId)
    const installedById = new Map(installed.map(rec => [rec.id, rec]))
    const items: PluginMarketCatalogueItem[] = []
    const errors: PluginMarketSourceError[] = []

    const enabledSources = sources.filter(s => s.enabled)
    const results = await Promise.all(enabledSources.map(async source => {
      try {
        const index = await this.loadSourceIndex(source, options.forceRefresh)
        return { source, index }
      } catch (error) {
        errors.push({
          sourceId: source.id,
          sourceName: source.name,
          message: error instanceof Error ? error.message : String(error),
        })
        return null
      }
    }))

    for (const entry of results) {
      if (!entry) continue
      const { source, index } = entry
      for (const plugin of index.plugins) {
        const compat = checkEngineCompatibility(plugin.engines?.aether, options.hostVersion)
        const existing = installedById.get(plugin.id)
        let status: PluginMarketItemStatus = 'not_installed'
        if (!compat.compatible) {
          status = 'incompatible'
        } else if (existing) {
          status = isNewerVersion(plugin.version, existing.manifest.version) ? 'update_available' : 'installed'
        }
        items.push({
          ...plugin,
          sourceId: source.id,
          sourceName: source.name,
          status,
          installedVersion: existing?.manifest.version,
          compatible: compat.compatible,
          incompatibilityReason: compat.reason,
        })
      }
    }

    return { items, sources, errors, fetchedAt: Date.now() }
  }

  async previewFromMarket(
    tenantId: string,
    input: { sourceId: string; pluginId: string; hostVersion?: string; ignoreCompatibility?: boolean },
    signal?: AbortSignal,
  ): Promise<PluginImportJob> {
    if (process.env.AETHER_PLUGIN_MARKET_ENABLED === '0') {
      throw new PluginError('PLUGIN_MARKET_DISABLED', '插件发现市场当前已关闭', 403)
    }
    const source = this.listSources(tenantId).find(s => s.id === input.sourceId && s.enabled)
    if (!source) throw new PluginError('PLUGIN_MARKET_SOURCE', '指定的插件源不存在或未启用', 404)
    const index = await this.loadSourceIndex(source, false)
    const entry = index.plugins.find(p => p.id === input.pluginId)
    if (!entry) throw new PluginError('PLUGIN_MARKET_PLUGIN', `插件源 ${source.name} 中未找到插件 ${input.pluginId}`, 404)

    const compat = checkEngineCompatibility(entry.engines?.aether, input.hostVersion)
    if (!compat.compatible && !input.ignoreCompatibility) {
      throw new PluginError('PLUGIN_ENGINE_INCOMPATIBLE', compat.reason ?? '插件与当前 Aether 版本不兼容', 409)
    }

    const marketMeta = { marketSourceId: source.id, marketSourceName: source.name, marketPluginId: entry.id }
    if (entry.download.type === 'github') {
      const job = await this.importer.previewImport(tenantId, {
        type: 'github',
        repository: entry.download.repository,
        ref: entry.download.ref,
        subdirectory: entry.download.subdirectory,
        marketMeta,
      }, signal)
      return job
    }

    // Resolve relative ZIP path against source index location (local or HTTP)
    let zipBytes: Buffer
    if (!/^https?:\/\//i.test(entry.download.url)) {
      if (/^https?:\/\//i.test(source.url)) {
        const resolvedUrl = new URL(entry.download.url, source.url).toString()
        zipBytes = await this.downloadVerifiedZip(resolvedUrl, entry.download.sha256, Boolean(source.allowInsecureLocal), signal)
      } else {
        const localZip = path.resolve(path.dirname(path.resolve(source.url)), entry.download.url)
        const stat = fs.lstatSync(localZip)
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_PACKAGE_ZIP_BYTES) {
          throw new PluginError('PLUGIN_MARKET_PACKAGE', '本地插件包无效或超过大小限制')
        }
        zipBytes = fs.readFileSync(localZip)
        if (entry.download.sha256) {
          const actual = createHash('sha256').update(zipBytes).digest('hex')
          if (actual.toLowerCase() !== entry.download.sha256.toLowerCase()) {
            throw new PluginError('PLUGIN_MARKET_CHECKSUM', '插件包 SHA-256 校验失败，文件可能已被篡改', 409)
          }
        }
      }
    } else {
      zipBytes = await this.downloadVerifiedZip(entry.download.url, entry.download.sha256, Boolean(source.allowInsecureLocal), signal)
    }

    return await this.importer.previewImport(tenantId, {
      type: 'zip',
      base64: zipBytes.toString('base64'),
      marketMeta,
    }, signal)
  }

  private async downloadVerifiedZip(
    rawUrl: string,
    expectedSha256: string | undefined,
    allowInsecureLocal: boolean,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const parsedUrl = new URL(rawUrl)
    await assertSafePluginHttpUrl(rawUrl, [parsedUrl.hostname], { allowLoopbackForTests: allowInsecureLocal })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30_000)
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const response = await fetch(parsedUrl, { redirect: 'manual', signal: controller.signal })
      if (!response.ok) {
        throw new PluginError('PLUGIN_MARKET_DOWNLOAD', `下载插件包失败（HTTP ${response.status}）`, 502)
      }
      const bytes = await readBoundedBytes(response, MAX_PACKAGE_ZIP_BYTES)
      if (expectedSha256) {
        const actual = createHash('sha256').update(bytes).digest('hex')
        if (actual.toLowerCase() !== expectedSha256.toLowerCase()) {
          throw new PluginError('PLUGIN_MARKET_CHECKSUM', '插件包 SHA-256 校验失败，文件可能已被篡改', 409)
        }
      }
      return bytes
    } catch (error) {
      if (error instanceof PluginError) throw error
      if (signal?.aborted) throw new PluginError('import-cancelled', '已取消下载插件包', 409)
      if (controller.signal.aborted) throw new PluginError('PLUGIN_MARKET_TIMEOUT', '下载插件包超时', 504)
      throw new PluginError('PLUGIN_MARKET_DOWNLOAD', `下载插件包失败：${error instanceof Error ? error.message : String(error)}`, 502)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
}

export type MarketPermissionId = PluginCapabilityId
