import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { compilePluginSchema } from './schema.js'
import { withFileLocks } from '../shared/file-version.js'
import { PluginError, type CreatePluginInput, type PluginManifest, type PluginPermissionDiff, type PluginRecord, type PluginSnapshot, type UpdatePluginInput } from './types.js'
import { describePluginRecord, type DescribedPluginRecord } from './metadata.js'
import { pluginContributionsSchema } from './contributions.js'
import { validateNativeFragment, validateNativePluginDocument } from './native-ui.js'
import { notifyPluginChanged } from './change-events.js'
import { normalizePluginCapabilityRequests, pluginCapabilityIdSchema, type PluginCapabilityId, PLUGIN_CAPABILITIES } from './capabilities.js'
import { revokePluginSessionPermissions } from './session-grants.js'
import { decrypt, encrypt } from '../utils/encryption.js'
import {
  applyPluginSettingsDefaults,
  computeSettingsDiff,
  secretSettingKeys,
  validatePluginSettingsSchema,
  validatePluginSettingsValues,
  type PluginSettingsSnapshot,
  type UpdatePluginSettingsInput,
  type UpdatePluginSettingsResult,
} from './settings-schema.js'

/** Derive a stable origin fingerprint from an import source object for same-origin upgrade detection. */
export function normalizePluginOriginFingerprint(source?: Record<string, unknown>, manifestId?: string): string | undefined {
  if (!source || typeof source !== 'object') return undefined
  if (typeof source.marketSourceId === 'string' && source.marketSourceId.trim() && manifestId) {
    return `market:${source.marketSourceId.trim().toLowerCase()}:${manifestId}`
  }
  const type = typeof source.type === 'string' ? source.type : ''
  if (type === 'github' && typeof source.repository === 'string' && source.repository.trim()) {
    const repo = source.repository.trim().toLowerCase()
    const subdir = typeof source.subdirectory === 'string' && source.subdirectory.trim()
      ? `#${source.subdirectory.trim().replace(/^\/+|\/+$/g, '')}`
      : ''
    return `github:${repo}${subdir}`
  }
  if (type === 'local' && typeof source.path === 'string' && source.path.trim()) {
    const normalized = path.resolve(source.path.trim()).replace(/\\/g, '/').toLowerCase()
    const subdir = typeof source.subdirectory === 'string' && source.subdirectory.trim()
      ? `#${source.subdirectory.trim().replace(/^\/+|\/+$/g, '')}`
      : ''
    return `local:${normalized}${subdir}`
  }
  if (type === 'zip' && manifestId) {
    return `zip:${manifestId}`
  }
  return undefined
}

/** Compute retained / added / removed permissions when upgrading an existing plugin record. */
export function diffPluginPermissions(
  existing: Pick<PluginRecord, 'permissionGrants' | 'permissionRevision' | 'publishedRevision' | 'revision' | 'reviewedRequestedPermissions'>,
  nextRequested: readonly PluginCapabilityId[] = [],
): PluginPermissionDiff {
  const nextSet = new Set(nextRequested)
  const activeRevision = existing.publishedRevision ?? existing.revision
  const currentGrants = existing.permissionRevision === activeRevision || existing.permissionRevision === existing.revision
    ? (existing.permissionGrants ?? [])
    : []
  const reviewed = new Set(existing.reviewedRequestedPermissions ?? currentGrants)
  const retained = currentGrants.filter(cap => nextSet.has(cap))
  const added = nextRequested.filter(cap => !reviewed.has(cap))
  const removed = currentGrants.filter(cap => !nextSet.has(cap))
  return { retained, added, removed }
}

export interface InstallOrUpgradeOptions {
  mode?: 'draft' | 'enable'
  grantedPermissions?: PluginCapabilityId[]
  allowAiAutoInvoke?: boolean
  allowUpgrade?: boolean
  originFingerprint?: string
  /** When true (foreign replacement), do not carry over previous grants unless explicitly in grantedPermissions. */
  resetPreviousGrants?: boolean
}

const allowedExtensions = new Set(['.mjs', '.js', '.cjs', '.ts', '.mts', '.json', '.md', '.txt', '.svg', '.html', '.css', '.yaml', '.yml', '.csv'])
const forbiddenSegments = new Set(['node_modules', '.git', '.staging', '.versions', '__proto__', 'prototype', 'constructor'])
const idRule = '插件 ID 使用 1–48 位小写字母、数字和单连字符（-），首尾为字母或数字；不能使用下划线或连续连字符，例如 currency-converter'
const pluginIdSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/, idRule)
const httpToolConfigSchema = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  urlTemplate: z.string().trim().min(1).max(2000),
  headers: z.record(z.string().max(1000)).optional(),
  bodyTemplate: z.unknown().optional(),
  timeoutMs: z.number().int().min(1000).max(60_000).optional(),
}).strict()
const toolManifestSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/, '本地工具名使用 1–32 位小写字母、数字和下划线（_），首位为字母，例如 convert_currency；不要填写 plugin_ 前缀或连字符'),
  description: z.string().trim().min(1).max(4000),
  inputSchema: z.record(z.unknown()),
  kind: z.enum(['node', 'http']).optional(),
  entry: z.string().max(300).optional(),
  exportName: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/).optional(),
  executionMode: z.enum(['ephemeral', 'persistent']).optional(),
  http: httpToolConfigSchema.optional(),
}).strict()
const manifestSchema = z.object({
  apiVersion: z.literal(1), id: pluginIdSchema,
  name: z.string().trim().min(1).max(120), version: z.string().trim().min(1).max(64),
  description: z.string().trim().min(1).max(2000), runtime: z.literal('node'),
  executionMode: z.enum(['ephemeral', 'persistent']).optional(),
  engines: z.object({ aether: z.string().trim().min(1).max(80).optional() }).strict().optional(),
  network: z.object({ allowHosts: z.array(z.string().trim().min(1).max(255)).max(32).optional() }).strict().optional(),
  tools: z.array(toolManifestSchema),
  contributes: pluginContributionsSchema.optional(),
  settingsSchema: z.record(z.unknown()).optional(),
  permissions: z.object({ requested: z.array(pluginCapabilityIdSchema).max(PLUGIN_CAPABILITIES.length) }).strict().optional(),
}).strict()

export interface PreparedPluginDependencies { directory: string }
export interface PublishedPluginMetadata {
  id: string
  enabled: boolean
  revision: number
  manifest: PluginManifest
}
function fail(code: string, message: string, status = 400): never { throw new PluginError(code, message, status) }
function object(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)) }
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => object(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
}
function digest(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex') }
function issuePath(root: string, parts: Array<string | number>): string {
  return root + parts.map(part => typeof part === 'number' ? `[${part}]` : '.' + part).join('')
}
function manifestIssue(issue: z.ZodIssue): string {
  const field = issuePath('manifest', issue.path)
  if (issue.code === 'unrecognized_keys') return `${field}: 不支持字段 ${issue.keys.join(', ')}；请按 plugin_get_template 返回的清单结构填写`
  if (issue.path.length === 1 && issue.path[0] === 'id') return `${field}: ${idRule}`
  if (issue.path.at(-1) === 'inputSchema') return `${field}: 需要 JSON Schema 对象，例如 {type:"object",properties:{amount:{type:"number"}},required:["amount"]}`
  if (issue.path.at(-1) === 'apiVersion') return `${field}: 当前必须为数字 1`
  if (issue.path.at(-1) === 'runtime') return `${field}: 当前必须为字符串 "node"`
  return `${field}: ${issue.message === 'Required' ? '缺少必填字段，请参考 plugin_get_template 返回的完整清单' : issue.message}`
}
export function validatePluginId(value: unknown, field = 'id'): string {
  const parsed = pluginIdSchema.safeParse(value)
  if (!parsed.success || parsed.data.includes('--')) fail('PLUGIN_ID', `${field}: ${idRule}`)
  return parsed.data
}
export function validatePluginPath(file: string): string {
  if (!file || file.length > 300 || file.includes('\\') || file.includes('\0') || path.posix.isAbsolute(file) || /^[a-z]:/i.test(file) || file.includes(':')) fail('PLUGIN_PATH', '插件文件必须使用安全的相对路径')
  const segments = file.split('/')
  if (segments.some(part => !part || part === '.' || part === '..' || part.endsWith('.') || part.endsWith(' ') || forbiddenSegments.has(part.toLowerCase()) || /[<>"|?*\x00-\x1f]/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) fail('PLUGIN_PATH', '插件文件路径包含保留名称或目录穿越')
  return file
}
export function validatePluginInput(input: CreatePluginInput): CreatePluginInput {
  const parsed = manifestSchema.safeParse(input?.manifest)
  if (!parsed.success) fail('PLUGIN_MANIFEST', parsed.error.issues.slice(0, 5).map(manifestIssue).join('\n'))
  const manifest = parsed.data as PluginManifest
  if (manifest.settingsSchema !== undefined) {
    manifest.settingsSchema = validatePluginSettingsSchema(manifest.settingsSchema)
  }
  if (manifest.permissions) {
    const requested = normalizePluginCapabilityRequests(manifest.permissions)
    manifest.permissions = { requested }
  }
  if (manifest.id.includes('--')) fail('PLUGIN_ID', `manifest.id: ${idRule}`)
  const hasPassiveBundle = Boolean(
    manifest.contributes?.pages?.length
    || manifest.contributes?.skills?.length
    || manifest.contributes?.connectors?.length
    || manifest.contributes?.markdownFences?.length
    || manifest.contributes?.diffAnnotations?.length,
  )
  if (manifest.tools.length === 0 && !hasPassiveBundle) {
    fail('PLUGIN_MANIFEST', 'manifest.tools: 至少需要声明 1 个工具，或在 manifest.contributes 中声明 pages / skills / connectors')
  }
  if (new Set(manifest.tools.map(tool => tool.name)).size !== manifest.tools.length) fail('PLUGIN_MANIFEST', 'manifest.tools: 本地工具名称重复；请为每个工具指定唯一 name')
  if (!object(input.files) || !Object.keys(input.files).length) fail('PLUGIN_FILES', 'files: 需要相对路径到完整 UTF-8 源码的非空映射；已有本地工程可用 plugin_import_preview({type:"local",path}) 导入')
  const names = new Set<string>()
  for (const [file, content] of Object.entries(input.files)) {
    const field = `files[${JSON.stringify(file)}]`
    try { validatePluginPath(file) } catch (error) { if (error instanceof PluginError) fail(error.code, `${field}: ${error.message}；请使用包内相对路径，例如 tools/convert.mjs`); throw error }
    if ((!allowedExtensions.has(path.posix.extname(file).toLowerCase()) && !file.endsWith('.d.ts')) || typeof content !== 'string' || content.includes('\0')) fail('PLUGIN_FILES', `${field}: 需要受支持文件类型的 UTF-8 文本（按扩展名判断），不能传对象、数组或二进制内容`)
    if (names.has(file.toLowerCase())) fail('PLUGIN_FILES', `${field}: 文件路径大小写冲突；请保留一个唯一拼写`)
    names.add(file.toLowerCase())
  }
  const allowedNodeEntryRe = /\.(?:mjs|ts|mts)$/i
  for (const [index, tool] of manifest.tools.entries()) {
    const field = `manifest.tools[${index}]`
    if (`plugin_${manifest.id.replace(/-/g, '_')}_${tool.name}`.length > 64) fail('PLUGIN_MANIFEST', `${field}.name: 全局工具名超过 64 字符；请缩短 manifest.id 或本地工具 name，ID 的连字符会转换为下划线`)
    if (tool.kind === 'http') {
      if (!tool.http) fail('PLUGIN_MANIFEST', `${field}.http: 声明式 HTTP 工具必须提供 http 配置`)
      if (!(manifest.network?.allowHosts?.length)) fail('PLUGIN_MANIFEST', `${field}.http: 声明式 HTTP 工具必须在 manifest.network.allowHosts 中声明允许访问的主机白名单`)
    } else {
      if (!tool.entry) fail('PLUGIN_ENTRY', `${field}.entry: Node 工具必须指向 files 中已有的 .mjs / .ts / .mts 文件`)
      try { validatePluginPath(tool.entry) } catch (error) { if (error instanceof PluginError) fail(error.code, `${field}.entry: ${error.message}；请指向 files 中的相对 .mjs/.ts/.mts 路径`); throw error }
      if (!allowedNodeEntryRe.test(tool.entry) || !Object.hasOwn(input.files, tool.entry)) fail('PLUGIN_ENTRY', `${field}.entry: ${JSON.stringify(tool.entry)} 必须指向 files 中已有的 .mjs / .ts / .mts 文件；请同时提交入口源码`)
    }
    try { compilePluginSchema(tool.inputSchema) } catch (error) { if (error instanceof PluginError) fail(error.code, `${field}.inputSchema: ${error.message}`); throw error }
  }
  const contributions = manifest.contributes
  if (contributions) {
    const pages = new Set((contributions.pages ?? []).map(page => page.id)), tools = new Set(manifest.tools.map(tool => tool.name))
    const commands = new Set((contributions.commands ?? []).map(command => command.id))
    for (const [name, entries] of Object.entries(contributions)) {
      if (new Set(entries.map(entry => entry.id)).size !== entries.length) fail('PLUGIN_MANIFEST', `manifest.contributes.${name}: 标识重复`)
    }
    const assertTool = (name: string | undefined): void => { if (name && !tools.has(name)) fail('PLUGIN_MANIFEST', `manifest.contributes: 工具 ${name} 不存在`) }
    for (const page of contributions.pages ?? []) {
      if (page.kind === 'tool') assertTool(page.tool)
      else {
        validatePluginPath(page.entry)
        const field = `manifest.contributes.pages[${JSON.stringify(page.id)}].entry`
        const extension = page.kind === 'native' ? '.json' : '.html'
        if (!page.entry.endsWith(extension)) fail('PLUGIN_MANIFEST', `${field}: ${JSON.stringify(page.entry)} 必须指向包内 ${extension} 文件`)
        const html = input.files[page.entry]
        if (typeof html !== 'string') fail('PLUGIN_MANIFEST', `${field}: files 中缺少 ${JSON.stringify(page.entry)}；请同时提交该页面的完整 HTML 源码`)
        if (!html.trim()) fail('PLUGIN_MANIFEST', `${field}: ${JSON.stringify(page.entry)} 为空；请提供可运行的自包含 HTML 页面`)
        if (new Set(page.tools ?? []).size !== (page.tools ?? []).length) fail('PLUGIN_MANIFEST', 'manifest.contributes.pages: tools 不可重复')
        page.tools?.forEach(assertTool)
        if (page.kind === 'native') validateNativePluginDocument(html, new Set(page.tools ?? []), commands, new Set(manifest.permissions?.requested ?? []))
      }
    }
    for (const target of [...contributions.navigation ?? [], ...contributions.workspaceTabs ?? [], ...contributions.services ?? [], ...contributions.commands ?? [], ...contributions.views ?? [], ...contributions.settings ?? []]) {
      if (target.page && !pages.has(target.page)) fail('PLUGIN_MANIFEST', `manifest.contributes: 页面 ${target.page} 不存在`)
    }
    for (const target of [...contributions.menus ?? [], ...contributions.statusBar ?? []]) if (!commands.has(target.command)) fail('PLUGIN_MANIFEST', 'manifest.contributes: 命令不存在 ' + target.command)
    for (const entry of [...contributions.commands ?? [], ...contributions.hooks ?? [], ...contributions.background ?? []]) {
      assertTool(entry.tool)
    }
    if (contributions.hooks?.length && !manifest.permissions?.requested.includes('events.subscribe')) fail('PLUGIN_MANIFEST', 'hooks 需要声明 events.subscribe 权限')
    if (contributions.background?.length && !manifest.permissions?.requested.includes('background.run')) fail('PLUGIN_MANIFEST', 'background 需要声明 background.run 权限')
    if (contributions.background?.some(entry => entry.scope === 'session' || entry.when?.session === true || entry.when?.workspace === true)) fail('PLUGIN_MANIFEST', '后台任务独立于会话，不能要求会话或工作区条件')
    for (const entry of contributions.services ?? []) {
      assertTool(entry.tool); assertTool(entry.stopTool); assertTool(entry.statusTool)
    }
    for (const skill of contributions.skills ?? []) {
      validatePluginPath(skill.entry)
      const field = `manifest.contributes.skills[${JSON.stringify(skill.id)}].entry`
      if (!skill.entry.toLowerCase().endsWith('.md')) fail('PLUGIN_MANIFEST', `${field}: 必须指向包内 .md 技能文档`)
      const content = input.files[skill.entry]
      if (typeof content !== 'string' || !content.trim()) fail('PLUGIN_MANIFEST', `${field}: files 中缺少非空技能文档 ${JSON.stringify(skill.entry)}`)
      if (Buffer.byteLength(content, 'utf8') > 128 * 1024) fail('PLUGIN_MANIFEST', `${field}: 技能文档超过 128 KiB 上限`)
    }
    const allowHosts = new Set((manifest.network?.allowHosts ?? []).map(h => h.trim().toLowerCase()))
    for (const conn of contributions.connectors ?? []) {
      const field = `manifest.contributes.connectors[${JSON.stringify(conn.id)}]`
      let parsedUrl: URL
      try { parsedUrl = new URL(conn.url) } catch { fail('PLUGIN_MANIFEST', `${field}.url: 无效的 URL`); throw new Error() }
      const allowLocal = process.env.AETHER_PLUGIN_HTTP_ALLOW_LOCAL === '1'
      if (parsedUrl.protocol !== 'https:' && !(allowLocal && parsedUrl.protocol === 'http:')) {
        fail('PLUGIN_MANIFEST', `${field}.url: 托管连接器必须使用 HTTPS 协议`)
      }
      if (!allowHosts.size || !allowHosts.has(parsedUrl.hostname.toLowerCase())) {
        fail('PLUGIN_MANIFEST', `${field}.url: 主机 ${parsedUrl.hostname} 未在 manifest.network.allowHosts 白名单中声明`)
      }
    }
    const requestedSet = new Set(manifest.permissions?.requested ?? [])
    for (const fence of contributions.markdownFences ?? []) {
      const field = `manifest.contributes.markdownFences[${JSON.stringify(fence.id)}]`
      if (new Set(fence.languages).size !== fence.languages.length) {
        fail('PLUGIN_MANIFEST', `${field}.languages: 语言标识不可重复`)
      }
      if (new Set(fence.tools ?? []).size !== (fence.tools ?? []).length) {
        fail('PLUGIN_MANIFEST', `${field}.tools: 工具白名单不可重复`)
      }
      fence.tools?.forEach(assertTool)
      if (fence.renderer === 'native-template') {
        validatePluginPath(fence.entry!)
        if (!fence.entry!.endsWith('.json')) fail('PLUGIN_MANIFEST', `${field}.entry: 必须指向包内 .json NativeFragment 模板`)
        const source = input.files[fence.entry!]
        if (typeof source !== 'string' || !source.trim()) fail('PLUGIN_MANIFEST', `${field}.entry: files 中缺少非空模板 ${JSON.stringify(fence.entry)}`)
        validateNativeFragment(source, new Set(fence.tools ?? []), commands)
      } else {
        assertTool(fence.tool)
      }
    }
    const renderedTools = new Set<string>()
    for (const renderer of contributions.toolRenderers ?? []) {
      const field = `manifest.contributes.toolRenderers[${JSON.stringify(renderer.id)}]`
      if (!tools.has(renderer.tool)) {
        fail('PLUGIN_MANIFEST', `${field}.tool: 仅允许为本插件 manifest.tools 中已声明的工具配置结果卡片（${renderer.tool} 不存在）`)
      }
      if (renderedTools.has(renderer.tool)) {
        fail('PLUGIN_MANIFEST', `${field}.tool: 工具 ${renderer.tool} 已绑定其他结果卡片`)
      }
      renderedTools.add(renderer.tool)
      if (new Set(renderer.tools ?? []).size !== (renderer.tools ?? []).length) {
        fail('PLUGIN_MANIFEST', `${field}.tools: 工具白名单不可重复`)
      }
      renderer.tools?.forEach(assertTool)
      validatePluginPath(renderer.entry)
      if (!renderer.entry.endsWith('.json')) fail('PLUGIN_MANIFEST', `${field}.entry: 必须指向包内 .json NativeFragment 模板`)
      const source = input.files[renderer.entry]
      if (typeof source !== 'string' || !source.trim()) fail('PLUGIN_MANIFEST', `${field}.entry: files 中缺少非空模板 ${JSON.stringify(renderer.entry)}`)
      validateNativeFragment(source, new Set(renderer.tools ?? []), commands)
    }
    for (const annotation of contributions.diffAnnotations ?? []) {
      const field = `manifest.contributes.diffAnnotations[${JSON.stringify(annotation.id)}]`
      if (annotation.tool) {
        assertTool(annotation.tool)
        if (!requestedSet.has('workspace.read')) {
          fail('PLUGIN_MANIFEST', `${field}: tool 模式 Diff 批注必须声明 workspace.read 权限`)
        }
        if (annotation.trigger === 'on-open' && manifest.executionMode !== 'persistent') {
          fail('PLUGIN_MANIFEST', `${field}: trigger="on-open" 仅允许 executionMode="persistent" 的热进程插件使用`)
        }
      }
      for (const rule of annotation.rules ?? []) {
        if (rule.command && !commands.has(rule.command)) {
          fail('PLUGIN_MANIFEST', `${field}.rules: 引用的命令 ${rule.command} 不存在`)
        }
      }
    }
  }
  // Management APIs edit the validated manifest. Keep its project-file mirror in
  // sync so exporting an edited template cannot silently restore an older one.
  const files = structuredClone(input.files)
  if (Object.hasOwn(files, 'aether-plugin.json')) files['aether-plugin.json'] = JSON.stringify(manifest, null, 2) + '\n'
  if (input.source !== undefined && !object(input.source)) fail('PLUGIN_SOURCE', '无效的插件来源信息')
  return { manifest, files, ...(input.source === undefined ? {} : { source: structuredClone(input.source) }) }
}
function contained(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)
}
function noLinks(file: string): void {
  const absolute = path.resolve(file); const root = path.parse(absolute).root
  let current = root
  for (const part of path.relative(root, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    try { if (fs.lstatSync(current).isSymbolicLink()) fail('PLUGIN_LINK', '插件存储不接受符号链接或目录联接', 403) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
}
function readJson<T>(file: string): T {
  noLinks(file)
  const stat = fs.lstatSync(file)
  if (!stat.isFile()) fail('PLUGIN_STORAGE', '插件记录必须是普通文件')
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T
}
const WINDOWS_RENAME_DELAYS = [20, 40, 80, 160, 320] as const
const WINDOWS_RENAME_TRANSIENT_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES'])
/**
 * Windows scanners can briefly hold a just-written file/directory without
 * FILE_SHARE_DELETE. Keep the atomic rename and mutation lock, yielding for at
 * most 620 ms. Never delete/copy the destination as a fallback. The guard runs
 * again after every wait so a newly appeared revision is never replaced.
 */
async function atomicRename(source: string, target: string, guard: () => void): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    guard()
    try { fs.renameSync(source, target); return }
    catch (error) {
      if (process.platform !== 'win32' || !WINDOWS_RENAME_TRANSIENT_ERRORS.has((error as NodeJS.ErrnoException).code ?? '') || attempt >= WINDOWS_RENAME_DELAYS.length) throw error
      await delay(WINDOWS_RENAME_DELAYS[attempt])
    }
  }
}
async function atomicJson(file: string, value: unknown): Promise<void> {
  noLinks(file)
  const temporary = file + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx' })
    await atomicRename(temporary, file, () => { noLinks(temporary); noLinks(file) })
  }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
}
/** Hash actual executable bytes, including installed dependencies, rather than their package names. */
function tree(directory: string): { hash: string; files: number; bytes: number } {
  noLinks(directory)
  const hash = createHash('sha256'); let files = 0, bytes = 0
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const file = path.join(current, entry.name)
      if (entry.isSymbolicLink()) fail('PLUGIN_LINK', '插件包中不允许符号链接', 403)
      if (entry.isDirectory()) { walk(file); continue }
      if (!entry.isFile()) fail('PLUGIN_FILES', '插件包只接受普通文件')
      const stat = fs.statSync(file); bytes += stat.size; files++
      const relative = path.relative(directory, file).replace(/\\/g, '/')
      hash.update(JSON.stringify([relative, stat.size]))
      // Hash installed assets in fixed buffers; package size does not multiply heap use.
      const fd = fs.openSync(file, 'r'), buffer = Buffer.allocUnsafe(64 * 1024)
      try { let length: number; while ((length = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, length)) }
      finally { fs.closeSync(fd) }
    }
  }
  walk(directory)
  return { hash: `sha256:${hash.digest('hex')}`, files, bytes }
}

const VERIFIED_SNAPSHOT_CACHE_LIMIT = 64
interface VerifiedSnapshotEntry {
  snapshot: PluginSnapshot
  snapshotFile: string
  snapshotSize: number
  snapshotMtimeMs: number
  entryStats: Array<{ file: string; size: number; mtimeMs: number }>
}
function snapshotStillIntact(entry: VerifiedSnapshotEntry): boolean {
  try {
    const metaStat = fs.lstatSync(entry.snapshotFile)
    if (metaStat.isSymbolicLink() || !metaStat.isFile() || metaStat.size !== entry.snapshotSize || metaStat.mtimeMs !== entry.snapshotMtimeMs) return false
    for (const item of entry.entryStats) {
      const stat = fs.lstatSync(item.file)
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== item.size || stat.mtimeMs !== item.mtimeMs) return false
    }
    return true
  } catch {
    return false
  }
}

export class PluginService {
  readonly rootDir: string
  readonly root: string
  private verifiedSnapshots = new Map<string, VerifiedSnapshotEntry>()
  constructor(root?: string) {
    this.rootDir = path.resolve(root ?? path.join(path.dirname(path.resolve(process.env.DATA_DIR ?? './data/agent.db')), 'plugins'))
    this.root = this.rootDir
  }
  private invalidateVerifiedCache(tenantId: string, id: string): void {
    const prefix = `${tenantId}\0${id}\0`
    for (const key of this.verifiedSnapshots.keys()) {
      if (key.startsWith(prefix)) this.verifiedSnapshots.delete(key)
    }
  }
  private tenant(tenantId: string): string {
    if (typeof tenantId !== 'string' || !tenantId.trim() || tenantId.length > 256) fail('PLUGIN_TENANT', '无效租户')
    const directory = path.join(this.rootDir, `tenant-${digest(tenantId)}`)
    noLinks(directory); return directory
  }
  private directory(tenantId: string, id: string): string {
    return path.join(this.tenant(tenantId), validatePluginId(id))
  }
  private record(tenantId: string, id: string): PluginRecord {
    const directory = this.directory(tenantId, id), file = path.join(directory, 'record.json')
    if (!fs.existsSync(file)) fail('PLUGIN_NOT_FOUND', '插件不存在', 404)
    const record = readJson<PluginRecord>(file)
    if (record.id !== id || !Number.isSafeInteger(record.revision) || record.revision < 1) fail('PLUGIN_STORAGE', '插件记录损坏')
    return record
  }
  /** Tenant identity is metadata only, needed to restore authorized background work without a renderer. */
  async listTenantIds(): Promise<string[]> {
    noLinks(this.rootDir)
    if (!fs.existsSync(this.rootDir)) return []
    return fs.readdirSync(this.rootDir, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^tenant-[a-f0-9]{64}$/.test(entry.name)).flatMap(entry => {
      const file = path.join(this.rootDir, entry.name, '.tenant.json')
      if (!fs.existsSync(file)) return []
      try {
        const value = readJson<{ tenantId: string }>(file)
        return typeof value.tenantId === 'string' && this.tenant(value.tenantId) === path.dirname(file) ? [value.tenantId] : []
      } catch { return [] }
    })
  }
  async getBackgroundState(tenantId: string): Promise<unknown> {
    const file = path.join(this.tenant(tenantId), '.background.json')
    return fs.existsSync(file) ? readJson<unknown>(file) : { version: 1, tasks: [] }
  }
  async setBackgroundState(tenantId: string, value: unknown): Promise<void> {
    const directory = this.tenant(tenantId); fs.mkdirSync(directory, { recursive: true })
    await atomicJson(path.join(directory, '.tenant.json'), { tenantId })
    await atomicJson(path.join(directory, '.background.json'), value)
  }
  async list(tenantId: string): Promise<DescribedPluginRecord[]> {
    const directory = this.tenant(tenantId)
    if (!fs.existsSync(directory)) return []
    // A first installation may yield while Windows releases a staging handle.
    // record.json is its commit marker; never expose the incomplete directory.
    return fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && fs.existsSync(path.join(directory, entry.name, 'record.json')))
      .map(entry => describePluginRecord(this.record(tenantId, entry.name))).sort((a, b) => b.updatedAt - a.updatedAt)
  }
  /** Discovery does not authorize execution. Do not hash every installed file just to render a menu. */
  async listPublishedMetadata(tenantId: string): Promise<PublishedPluginMetadata[]> {
    const records = await this.list(tenantId)
    return records.filter(record => record.publishedRevision).map(record => {
      const revision = record.publishedRevision!
      const expected = record.revisions.find(item => item.revision === revision)
      if (!Number.isSafeInteger(revision) || revision < 1 || expected?.publishedAt === undefined)
        fail('PLUGIN_REVISION', '已发布插件版本不存在', 409)
      if (revision === record.revision) return { id: record.id, enabled: record.enabled, revision, manifest: record.manifest }
      // Draft labels/schemas must never replace the still-published tool definitions.
      const file = path.join(this.directory(tenantId, record.id), 'revisions', String(revision), 'snapshot.json')
      const saved = readJson<{ manifest: PluginManifest; hash: string; treeHash: string; revision: number }>(file)
      if (saved.revision !== revision || saved.manifest?.id !== record.id ||
        saved.hash !== expected.hash || `sha256:${digest(canonical({ manifest: saved.manifest, treeHash: saved.treeHash }))}` !== saved.hash)
        fail('PLUGIN_TAMPERED', '插件版本元数据已变化，拒绝加载', 409)
      return { id: record.id, enabled: record.enabled, revision, manifest: saved.manifest }
    })
  }
  async get(tenantId: string, id: string): Promise<DescribedPluginRecord> { return describePluginRecord(this.record(tenantId, id)) }
  private async createRevision(directory: string, input: CreatePluginInput, revision: number, dependencies?: PreparedPluginDependencies): Promise<{ hash: string; createdAt: number }> {
    noLinks(directory)
    const revisions = path.join(directory, 'revisions'), target = path.join(revisions, String(revision))
    fs.mkdirSync(revisions, { recursive: true })
    const staging = path.join(revisions, '.staging-' + randomUUID())
    fs.mkdirSync(staging)
    try {
      const filesDirectory = path.join(staging, 'files'); fs.mkdirSync(filesDirectory)
      for (const [relative, content] of Object.entries(input.files)) {
        const file = path.join(filesDirectory, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content, { flag: 'wx' })
      }
      if (dependencies) {
        const prepared = path.resolve(dependencies.directory)
        noLinks(prepared)
        const modules = path.join(prepared, 'node_modules'), lockfile = path.join(prepared, 'package-lock.json')
        if (!fs.existsSync(modules) || !fs.existsSync(lockfile)) fail('PLUGIN_DEPENDENCIES', '依赖安装目录缺少 node_modules 或 package-lock.json')
        tree(modules); noLinks(lockfile)
        if (!fs.lstatSync(lockfile).isFile()) fail('PLUGIN_DEPENDENCIES', '依赖锁文件无效')
        fs.cpSync(modules, path.join(filesDirectory, 'node_modules'), { recursive: true, dereference: false, errorOnExist: true, force: false })
        if (Object.hasOwn(input.files, 'package-lock.json') && fs.readFileSync(lockfile, 'utf8') !== input.files['package-lock.json']) fail('PLUGIN_DEPENDENCIES', '依赖锁文件与源码记录不一致')
        fs.copyFileSync(lockfile, path.join(filesDirectory, 'package-lock.json'))
      }
      const installed = tree(filesDirectory), createdAt = Date.now()
      const hash = `sha256:${digest(canonical({ manifest: input.manifest, treeHash: installed.hash }))}`
      await atomicJson(path.join(staging, 'snapshot.json'), { manifest: input.manifest, files: input.files, revision, hash, treeHash: installed.hash })
      await atomicRename(staging, target, () => {
        noLinks(staging); noLinks(target)
        if (fs.existsSync(target)) fail('PLUGIN_REVISION', '插件版本已存在', 409)
      })
      return { hash, createdAt }
    } finally {
      if (fs.existsSync(staging)) { if (!contained(revisions, staging)) fail('PLUGIN_PATH', '无效临时目录'); fs.rmSync(staging, { recursive: true, force: true }) }
    }
  }
  async create(tenantId: string, raw: CreatePluginInput, dependencies?: PreparedPluginDependencies): Promise<DescribedPluginRecord> {
    const input = validatePluginInput(raw), directory = this.directory(tenantId, input.manifest.id)
    return withFileLocks([path.join(directory, 'record.json')], async () => {
      noLinks(directory)
      if (fs.existsSync(directory)) fail('PLUGIN_EXISTS', 'manifest.id: 插件 ID 已存在；请先 plugin_get 读取并用 plugin_update 编辑，或选择新的插件 ID', 409)
      fs.mkdirSync(directory, { recursive: true })
      try {
        const installed = await this.createRevision(directory, input, 1, dependencies)
        const record: PluginRecord = { id: input.manifest.id, name: input.manifest.name, description: input.manifest.description,
          enabled: false, revision: 1, manifest: input.manifest, files: input.files, revisions: [{ revision: 1, ...installed }],
          permissionGrants: [],
          ...(input.source === undefined ? {} : { source: input.source }), createdAt: installed.createdAt, updatedAt: installed.createdAt }
        await atomicJson(path.join(directory, 'record.json'), record)
        await atomicJson(path.join(this.tenant(tenantId), '.tenant.json'), { tenantId })
        notifyPluginChanged(this.rootDir, tenantId, record.id)
        return describePluginRecord(record)
      } catch (error) { noLinks(directory); if (contained(this.tenant(tenantId), directory)) fs.rmSync(directory, { recursive: true, force: true }); throw error }
    })
  }
  async update(tenantId: string, id: string, raw: UpdatePluginInput, dependencies?: PreparedPluginDependencies): Promise<DescribedPluginRecord> {
    const input = validatePluginInput(raw)
    if (input.manifest.id !== id) fail('PLUGIN_ID', 'manifest.id: 编辑不能改变插件 ID；请沿用 plugin_get 返回的 id，新插件应使用 plugin_create')
    const directory = this.directory(tenantId, id)
    return withFileLocks([path.join(directory, 'record.json')], async () => {
      const previous = this.record(tenantId, id)
      if (raw.expectedRevision !== previous.revision) fail('PLUGIN_CONFLICT', '插件草稿已更新，请重新读取后编辑', 409)
      const previousSnapshot = this.readSnapshot(tenantId, id, previous.revision)
      if (!dependencies && fs.existsSync(path.join(previousSnapshot.directory, 'node_modules'))) {
        if (input.files['package.json'] !== previous.files['package.json']) fail('PLUGIN_DEPENDENCIES', '依赖配置已变化，请重新导入并安装依赖')
        dependencies = { directory: previousSnapshot.directory }
      }
      const revisions = path.join(directory, 'revisions')
      const revision = Math.max(previous.revision, ...fs.readdirSync(revisions).filter(name => /^\d+$/.test(name)).map(Number)) + 1
      const installed = await this.createRevision(directory, input, revision, dependencies)
      const record: PluginRecord = { ...previous, name: input.manifest.name, description: input.manifest.description,
        manifest: input.manifest, files: input.files, revision, revisions: [...previous.revisions, { revision, ...installed }],
        ...(input.source === undefined ? {} : { source: input.source }), updatedAt: installed.createdAt }
      await atomicJson(path.join(directory, 'record.json'), record); notifyPluginChanged(this.rootDir, tenantId, id); return describePluginRecord(record)
    })
  }
  async publish(tenantId: string, id: string, expectedRevision: number): Promise<DescribedPluginRecord> {
    const result = await this.change(tenantId, id, async record => {
      if (expectedRevision !== record.revision) fail('PLUGIN_CONFLICT', '插件草稿已变化，请重新检查后发布', 409)
      this.readSnapshot(tenantId, id, record.revision, { verifyFull: true })
      return { ...record, publishedRevision: record.revision, enabled: true,
        revisions: record.revisions.map(item => item.revision === record.revision ? { ...item, publishedAt: item.publishedAt ?? Date.now() } : item) }
    })
    revokePluginSessionPermissions(tenantId, id)
    return result
  }
  async setEnabled(tenantId: string, id: string, enabled: boolean, expectedRevision?: number): Promise<DescribedPluginRecord> {
    if (typeof enabled !== 'boolean') fail('PLUGIN_ENABLED', 'enabled 必须为布尔值')
    const result = await this.change(tenantId, id, async record => {
      if (expectedRevision !== undefined && expectedRevision !== record.revision) fail('PLUGIN_CONFLICT', '插件版本已变化，请重新检查后操作', 409)
      if (enabled && !record.publishedRevision) fail('PLUGIN_UNPUBLISHED', '请先发布插件再启用')
      if (enabled) this.readSnapshot(tenantId, id, record.publishedRevision!, { verifyFull: true })
      return { ...record, enabled }
    })
    if (!enabled) revokePluginSessionPermissions(tenantId, id)
    return result
  }
  async setAllowAiAutoInvoke(tenantId: string, id: string, allowAiAutoInvoke: boolean, expectedRevision?: number): Promise<DescribedPluginRecord> {
    if (typeof allowAiAutoInvoke !== 'boolean') fail('PLUGIN_ARGUMENTS', 'allowAiAutoInvoke 必须为布尔值')
    return this.change(tenantId, id, async record => {
      if (expectedRevision !== undefined && expectedRevision !== record.revision) fail('PLUGIN_CONFLICT', '插件版本已变化，请重新检查后操作', 409)
      return { ...record, allowAiAutoInvoke }
    })
  }
  async setPermissionGrants(tenantId: string, id: string, grants: PluginCapabilityId[], expectedRevision?: number): Promise<DescribedPluginRecord> {
    const unique = [...new Set(grants)]
    if (unique.some(value => !pluginCapabilityIdSchema.safeParse(value).success)) fail('PLUGIN_PERMISSION', '包含未知插件权限')
    let revoked: PluginCapabilityId[] = []
    const result = await this.change(tenantId, id, async record => {
      if (expectedRevision !== undefined && expectedRevision !== record.revision) fail('PLUGIN_CONFLICT', '插件版本已变化，请重新检查后操作', 409)
      const requested = new Set(record.manifest.permissions?.requested ?? [])
      if (unique.some(capability => !requested.has(capability))) fail('PLUGIN_PERMISSION', '只能授予清单中已声明的权限；请先更新插件权限请求')
      const nextSet = new Set(unique)
      revoked = [...requested].filter(cap => !nextSet.has(cap))
      return {
        ...record,
        permissionGrants: unique,
        permissionRevision: record.revision,
        reviewedRequestedPermissions: [...requested],
      }
    })
    if (revoked.length) revokePluginSessionPermissions(tenantId, id, revoked)
    return result
  }
  /**
   * Atomically create a new plugin or upgrade an existing same-ID plugin,
   * optionally publishing, enabling, and recording initial/merged permission grants
   * under a single lock with a single change notification.
   */
  async installOrUpgradeAndPublish(
    tenantId: string,
    raw: CreatePluginInput,
    options: InstallOrUpgradeOptions = {},
    dependencies?: PreparedPluginDependencies,
  ): Promise<DescribedPluginRecord> {
    const input = validatePluginInput(raw)
    const id = input.manifest.id
    const mode = options.mode ?? 'draft'
    const requested = input.manifest.permissions?.requested ?? []
    const requestedSet = new Set(requested)
    const uniqueGrants = options.grantedPermissions !== undefined ? [...new Set(options.grantedPermissions)] : undefined
    if (uniqueGrants) {
      if (uniqueGrants.some(value => !pluginCapabilityIdSchema.safeParse(value).success)) {
        fail('PLUGIN_PERMISSION', '包含未知插件权限')
      }
      if (uniqueGrants.some(capability => !requestedSet.has(capability))) {
        fail('PLUGIN_PERMISSION', '只能授予清单中已声明的权限；请先更新插件权限请求')
      }
    }
    const directory = this.directory(tenantId, id)
    return withFileLocks([path.join(directory, 'record.json')], async () => {
      noLinks(directory)
      const exists = fs.existsSync(directory)
      const fingerprint = options.originFingerprint ?? normalizePluginOriginFingerprint(input.source, id)
      if (!exists) {
        fs.mkdirSync(directory, { recursive: true })
        try {
          const installed = await this.createRevision(directory, input, 1, dependencies)
          const grants = uniqueGrants ?? []
          const enable = mode === 'enable'
          const record: PluginRecord = {
            id,
            name: input.manifest.name,
            description: input.manifest.description,
            enabled: enable,
            revision: 1,
            ...(enable ? { publishedRevision: 1 } : {}),
            manifest: input.manifest,
            files: input.files,
            revisions: [{ revision: 1, ...installed, ...(enable ? { publishedAt: installed.createdAt } : {}) }],
            permissionGrants: grants,
            permissionRevision: 1,
            reviewedRequestedPermissions: [...requested],
            ...(options.allowAiAutoInvoke !== undefined ? { allowAiAutoInvoke: options.allowAiAutoInvoke } : {}),
            ...(fingerprint ? { originFingerprint: fingerprint } : {}),
            ...(input.source === undefined ? {} : { source: input.source }),
            createdAt: installed.createdAt,
            updatedAt: installed.createdAt,
          }
          await atomicJson(path.join(directory, 'record.json'), record)
          await atomicJson(path.join(this.tenant(tenantId), '.tenant.json'), { tenantId })
          notifyPluginChanged(this.rootDir, tenantId, record.id)
          return describePluginRecord(record)
        } catch (error) {
          noLinks(directory)
          if (contained(this.tenant(tenantId), directory)) fs.rmSync(directory, { recursive: true, force: true })
          throw error
        }
      }
      if (!options.allowUpgrade) {
        fail('PLUGIN_EXISTS', 'manifest.id: 插件 ID 已存在；请先 plugin_get 读取并用 plugin_update 编辑，或选择新的插件 ID', 409)
      }
      const previous = this.record(tenantId, id)
      const revisionsDir = path.join(directory, 'revisions')
      const revision = Math.max(previous.revision, ...fs.readdirSync(revisionsDir).filter(name => /^\d+$/.test(name)).map(Number)) + 1
      const installed = await this.createRevision(directory, input, revision, dependencies)
      const diff = diffPluginPermissions(previous, requested)
      const nextGrants = uniqueGrants !== undefined
        ? uniqueGrants
        : options.resetPreviousGrants
          ? []
          : diff.retained
      const enable = mode === 'enable'
      const record: PluginRecord = {
        ...previous,
        name: input.manifest.name,
        description: input.manifest.description,
        manifest: input.manifest,
        files: input.files,
        revision,
        ...(enable ? { publishedRevision: revision, enabled: true } : {}),
        revisions: [...previous.revisions, { revision, ...installed, ...(enable ? { publishedAt: installed.createdAt } : {}) }],
        permissionGrants: nextGrants,
        permissionRevision: revision,
        reviewedRequestedPermissions: [...requested],
        ...(options.allowAiAutoInvoke !== undefined ? { allowAiAutoInvoke: options.allowAiAutoInvoke } : {}),
        ...(fingerprint ? { originFingerprint: fingerprint } : {}),
        ...(input.source === undefined ? {} : { source: input.source }),
        updatedAt: installed.createdAt,
      }
      await atomicJson(path.join(directory, 'record.json'), record)
      await atomicJson(path.join(this.tenant(tenantId), '.tenant.json'), { tenantId })
      revokePluginSessionPermissions(tenantId, id)
      notifyPluginChanged(this.rootDir, tenantId, id)
      void this.pruneOldRevisionsLocked(directory, record).catch(() => undefined)
      return describePluginRecord(record)
    })
  }
  /** Roll back publishedRevision to an existing intact historical revision. */
  async rollbackToRevision(
    tenantId: string,
    id: string,
    targetRevision: number,
    expectedRevision?: number,
  ): Promise<DescribedPluginRecord> {
    if (!Number.isInteger(targetRevision) || targetRevision < 1) fail('PLUGIN_REVISION', '目标版本号必须为正整数')
    const result = await this.change(tenantId, id, async record => {
      if (expectedRevision !== undefined && expectedRevision !== record.revision) {
        fail('PLUGIN_CONFLICT', '插件版本已变化，请重新检查后回滚', 409)
      }
      const targetMeta = record.revisions.find(item => item.revision === targetRevision)
      if (!targetMeta) fail('PLUGIN_REVISION', `目标修订 r${targetRevision} 不存在`, 404)
      const snapshot = this.readSnapshot(tenantId, id, targetRevision, { verifyFull: true })
      const now = Date.now()
      return {
        ...record,
        name: snapshot.manifest.name,
        description: snapshot.manifest.description,
        manifest: snapshot.manifest,
        files: snapshot.files,
        publishedRevision: targetRevision,
        enabled: true,
        revisions: record.revisions.map(item => item.revision === targetRevision ? { ...item, publishedAt: item.publishedAt ?? now } : item),
      }
    })
    revokePluginSessionPermissions(tenantId, id)
    return result
  }
  /** Prune superseded revision directories & stale temp spool dirs while preserving latest & published revisions. */
  async prunePluginRevisions(tenantId: string, id: string, keepCount = 3, minAgeMs = 0): Promise<number[]> {
    if (process.env.AETHER_PLUGIN_GC_DISABLED === '1') return []
    const directory = this.directory(tenantId, id)
    return withFileLocks([path.join(directory, 'record.json')], async () => {
      const record = this.record(tenantId, id)
      return this.pruneOldRevisionsLocked(directory, record, keepCount, minAgeMs)
    })
  }
  private async pruneOldRevisionsLocked(directory: string, record: PluginRecord, keepCount = 3, minAgeMs = 10 * 60_000): Promise<number[]> {
    if (process.env.AETHER_PLUGIN_GC_DISABLED === '1') return []
    const revisionsDir = path.join(directory, 'revisions')
    if (!fs.existsSync(revisionsDir)) return []
    const keep = new Set<number>([record.revision])
    if (record.publishedRevision) keep.add(record.publishedRevision)
    const sorted = record.revisions.map(r => r.revision).sort((a, b) => b - a)
    for (const rev of sorted.slice(0, Math.max(1, keepCount))) keep.add(rev)
    const removed: number[] = []
    const now = Date.now()
    for (const entry of fs.readdirSync(revisionsDir, { withFileTypes: true })) {
      const target = path.join(revisionsDir, entry.name)
      if (!contained(revisionsDir, target)) continue
      if (entry.name.startsWith('.plugin-output-')) {
        try {
          const stat = fs.lstatSync(target)
          if (!stat.isSymbolicLink() && now - stat.mtimeMs >= minAgeMs) fs.rmSync(target, { recursive: true, force: true })
        } catch { /* Best-effort temp spool cleanup. */ }
        continue
      }
      if (!/^\d+$/.test(entry.name)) continue
      const revNum = Number(entry.name)
      if (keep.has(revNum)) continue
      try {
        const stat = fs.lstatSync(target)
        if (stat.isSymbolicLink()) continue
        if (minAgeMs > 0 && now - stat.mtimeMs < minAgeMs) continue
        fs.rmSync(target, { recursive: true, force: true })
        removed.push(revNum)
      } catch { /* Concurrent reader may still hold handle on Windows. */ }
    }
    return removed
  }
  private readSettingsMeta(directory: string): { version: number; updatedAt?: number } {
    const metaFile = path.join(directory, '.settings-meta.json')
    if (!fs.existsSync(metaFile)) return { version: 0 }
    try {
      const parsed = readJson<{ version?: number; updatedAt?: number }>(metaFile)
      return { version: typeof parsed.version === 'number' && Number.isInteger(parsed.version) && parsed.version >= 0 ? parsed.version : 0, updatedAt: parsed.updatedAt }
    } catch { return { version: 0 } }
  }
  private readSettingsSecretsStore(directory: string): Record<string, string> {
    const file = path.join(directory, '.settings-secrets.json')
    if (!fs.existsSync(file)) return {}
    try {
      const parsed = readJson<{ version?: number; entries?: Record<string, string> }>(file)
      return parsed && parsed.version === 1 && object(parsed.entries) ? { ...parsed.entries } as Record<string, string> : {}
    } catch { return {} }
  }
  private async writeSettingsSecretsStore(directory: string, entries: Record<string, string>): Promise<void> {
    const file = path.join(directory, '.settings-secrets.json')
    const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 2), { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, file)
  }
  resolveSettingSecret(tenantId: string, id: string, key: string): string | undefined {
    const record = this.record(tenantId, id)
    const secrets = secretSettingKeys(record.manifest.settingsSchema)
    if (!secrets.has(key)) return undefined
    const store = this.readSettingsSecretsStore(this.directory(tenantId, id))
    const encrypted = store[key]
    if (typeof encrypted !== 'string' || !encrypted) return undefined
    try { return decrypt(encrypted) } catch { return undefined }
  }
  async getSettings(tenantId: string, id: string): Promise<Record<string, unknown>> {
    const record = this.record(tenantId, id)
    const file = path.join(this.directory(tenantId, id), 'settings.json')
    const raw = fs.existsSync(file) ? readJson<Record<string, unknown>>(file) : {}
    return applyPluginSettingsDefaults(record.manifest.settingsSchema, raw)
  }
  async getSettingsSnapshot(tenantId: string, id: string): Promise<PluginSettingsSnapshot> {
    const record = this.record(tenantId, id)
    const dir = this.directory(tenantId, id)
    const file = path.join(dir, 'settings.json')
    const raw = fs.existsSync(file) ? readJson<Record<string, unknown>>(file) : {}
    const schema = record.manifest.settingsSchema ?? null
    const meta = this.readSettingsMeta(dir)
    const allowedSecrets = secretSettingKeys(schema)
    const secretStore = this.readSettingsSecretsStore(dir)
    const secretKeysConfigured = Object.keys(secretStore).filter(k => allowedSecrets.has(k) && typeof secretStore[k] === 'string' && secretStore[k].length > 0).sort()
    return {
      pluginId: id,
      revision: record.revision,
      settingsVersion: meta.version,
      schema,
      values: applyPluginSettingsDefaults(schema, raw),
      secretKeysConfigured,
    }
  }
  async updateSettings(tenantId: string, id: string, input: UpdatePluginSettingsInput): Promise<UpdatePluginSettingsResult> {
    const dir = this.directory(tenantId, id)
    const file = path.join(dir, 'settings.json')
    const metaFile = path.join(dir, '.settings-meta.json')
    return withFileLocks([path.join(dir, 'record.json')], async () => {
      const record = this.record(tenantId, id)
      const schema = record.manifest.settingsSchema ?? null
      const meta = this.readSettingsMeta(dir)
      if (input.expectedSettingsVersion !== undefined && input.expectedSettingsVersion !== meta.version) {
        fail('PLUGIN_SETTINGS_CONFLICT', '插件设置已被其他窗口修改，请刷新后重试', 409)
      }
      const prevRaw = fs.existsSync(file) ? readJson<Record<string, unknown>>(file) : {}
      const prevPublic = applyPluginSettingsDefaults(schema, prevRaw)
      const mode = input.mode ?? 'patch'
      let nextToStore: Record<string, unknown> = prevPublic
      if (input.values !== undefined) {
        if (mode === 'replace') {
          nextToStore = validatePluginSettingsValues(schema, input.values, { partial: false })
        } else {
          const patchChecked = validatePluginSettingsValues(schema, input.values, { partial: true })
          nextToStore = validatePluginSettingsValues(schema, { ...prevPublic, ...patchChecked }, { partial: false })
        }
      }
      const allowedSecrets = secretSettingKeys(schema)
      const secretStore = this.readSettingsSecretsStore(dir)
      const touchedSecrets: string[] = []
      if (input.secrets) {
        for (const [key, plaintext] of Object.entries(input.secrets)) {
          if (!allowedSecrets.has(key)) fail('PLUGIN_SECRET_KEY', `敏感配置字段 ${key} 未在 manifest.settingsSchema 中声明为 x-secret`, 400)
          if (typeof plaintext !== 'string' || !plaintext.trim() || plaintext.length > 16_384) {
            fail('PLUGIN_SECRET_VALUE', `敏感配置字段 ${key} 必须为非空字符串（≤16 KiB）`, 400)
          }
          secretStore[key] = encrypt(plaintext)
          touchedSecrets.push(key)
        }
      }
      if (input.clearSecrets) {
        for (const key of input.clearSecrets) {
          if (!allowedSecrets.has(key)) fail('PLUGIN_SECRET_KEY', `敏感配置字段 ${key} 未声明`, 400)
          if (key in secretStore) {
            delete secretStore[key]
            touchedSecrets.push(key)
          }
        }
      }
      const nextPublic = applyPluginSettingsDefaults(schema, nextToStore)
      const diff = computeSettingsDiff(schema, prevPublic, nextPublic, touchedSecrets)
      const nextVersion = (diff.changedKeys.length > 0 || touchedSecrets.length > 0) ? meta.version + 1 : meta.version
      if (input.values !== undefined) await atomicJson(file, nextToStore)
      if (touchedSecrets.length > 0) await this.writeSettingsSecretsStore(dir, secretStore)
      if (nextVersion !== meta.version) {
        await atomicJson(metaFile, { version: nextVersion, updatedAt: Date.now() })
        notifyPluginChanged(this.rootDir, tenantId, id, {
          reason: 'settings',
          settingsVersion: nextVersion,
          changedKeys: diff.changedKeys,
          hotReload: diff.hotReloaded,
        })
      }
      const secretKeysConfigured = Object.keys(secretStore).filter(k => allowedSecrets.has(k) && typeof secretStore[k] === 'string' && secretStore[k].length > 0).sort()
      return {
        pluginId: id,
        revision: record.revision,
        settingsVersion: nextVersion,
        schema,
        values: nextPublic,
        secretKeysConfigured,
        changedKeys: diff.changedKeys,
        hotReloaded: diff.hotReloaded,
        restartedKeys: diff.restartedKeys,
      }
    })
  }
  async setAgentDisabledTools(tenantId: string, id: string, tools: string[], expectedRevision?: number): Promise<DescribedPluginRecord> {
    const parsed = z.array(z.string().min(1)).parse(tools)
    return this.change(tenantId, id, async record => {
      if (expectedRevision !== undefined && expectedRevision !== record.revision) fail('PLUGIN_CONFLICT', '插件版本已变化，请刷新后操作', 409)
      return { ...record, agentDisabledTools: [...new Set(parsed)] }
    })
  }
  async setSettings(tenantId: string, id: string, value: Record<string, unknown>): Promise<Record<string, unknown>> {
    const dir = this.directory(tenantId, id)
    const file = path.join(dir, 'settings.json')
    const metaFile = path.join(dir, '.settings-meta.json')
    return withFileLocks([path.join(dir, 'record.json')], async () => {
      const record = this.record(tenantId, id)
      const schema = record.manifest.settingsSchema ?? null
      const prevRaw = fs.existsSync(file) ? readJson<Record<string, unknown>>(file) : {}
      const prevPublic = applyPluginSettingsDefaults(schema, prevRaw)
      const validated = validatePluginSettingsValues(schema, value, { partial: false })
      await atomicJson(file, validated)
      const nextPublic = applyPluginSettingsDefaults(schema, validated)
      const diff = computeSettingsDiff(schema, prevPublic, nextPublic)
      const nextVersion = this.readSettingsMeta(dir).version + 1
      await atomicJson(metaFile, { version: nextVersion, updatedAt: Date.now() })
      notifyPluginChanged(this.rootDir, tenantId, id, {
        reason: 'settings',
        settingsVersion: nextVersion,
        changedKeys: diff.changedKeys,
        hotReload: diff.hotReloaded,
      })
      return nextPublic
    })
  }
  private async change(tenantId: string, id: string, action: (record: PluginRecord) => Promise<PluginRecord>): Promise<DescribedPluginRecord> {
    const directory = this.directory(tenantId, id)
    return withFileLocks([path.join(directory, 'record.json')], async () => {
      const next = await action(this.record(tenantId, id)); next.updatedAt = Date.now()
      await atomicJson(path.join(directory, 'record.json'), next)
      await atomicJson(path.join(this.tenant(tenantId), '.tenant.json'), { tenantId })
      notifyPluginChanged(this.rootDir, tenantId, id); return describePluginRecord(next)
    })
  }
  async remove(tenantId: string, id: string, expectedRevision?: number): Promise<void> {
    const directory = this.directory(tenantId, id)
    await withFileLocks([path.join(directory, 'record.json')], async () => {
      const record = this.record(tenantId, id)
      if (expectedRevision !== undefined && expectedRevision !== record.revision) fail('PLUGIN_CONFLICT', '插件版本已变化，请重新检查后删除', 409)
      noLinks(directory)
      if (!contained(this.tenant(tenantId), directory)) fail('PLUGIN_PATH', '插件目录越界')
      fs.rmSync(directory, { recursive: true, force: false })
      this.invalidateVerifiedCache(tenantId, id)
      revokePluginSessionPermissions(tenantId, id)
      notifyPluginChanged(this.rootDir, tenantId, id)
    })
  }
  /** Read manifest for a published revision without re-hashing the entire file tree on every capability check. */
  async getPublishedManifest(tenantId: string, id: string, revision: number): Promise<PluginManifest> {
    const record = this.record(tenantId, id)
    const expected = record.revisions.find(item => item.revision === revision)
    if (!Number.isSafeInteger(revision) || revision < 1 || expected?.publishedAt === undefined) {
      fail('PLUGIN_REVISION', '已发布插件版本不存在', 409)
    }
    if (revision === record.revision) return record.manifest
    const cacheKey = `${tenantId}\0${id}\0${revision}\0${expected.hash}`
    const cached = this.verifiedSnapshots.get(cacheKey)
    if (cached && process.env.AETHER_PLUGIN_VERIFY_ALWAYS !== '1' && snapshotStillIntact(cached)) {
      this.verifiedSnapshots.delete(cacheKey)
      this.verifiedSnapshots.set(cacheKey, cached)
      return cached.snapshot.manifest
    }
    const file = path.join(this.directory(tenantId, id), 'revisions', String(revision), 'snapshot.json')
    const saved = readJson<{ manifest: PluginManifest; hash: string; treeHash: string; revision: number }>(file)
    if (saved.revision !== revision || saved.manifest?.id !== id ||
      saved.hash !== expected.hash || `sha256:${digest(canonical({ manifest: saved.manifest, treeHash: saved.treeHash }))}` !== saved.hash) {
      fail('PLUGIN_TAMPERED', '插件版本元数据已变化，拒绝加载', 409)
    }
    return saved.manifest
  }
  private readSnapshot(tenantId: string, id: string, revision: number, options: { verifyFull?: boolean } = {}): PluginSnapshot {
    const record = this.record(tenantId, id)
    const expected = record.revisions.find(item => item.revision === revision)
    if (!Number.isSafeInteger(revision) || revision < 1 || !expected) fail('PLUGIN_REVISION', '插件版本不存在', 404)
    const cacheable = !options.verifyFull && expected.publishedAt !== undefined && process.env.AETHER_PLUGIN_VERIFY_ALWAYS !== '1'
    const cacheKey = `${tenantId}\0${id}\0${revision}\0${expected.hash}`
    if (cacheable) {
      const cached = this.verifiedSnapshots.get(cacheKey)
      if (cached && snapshotStillIntact(cached)) {
        this.verifiedSnapshots.delete(cacheKey)
        this.verifiedSnapshots.set(cacheKey, cached)
        return cached.snapshot
      }
      if (cached) this.verifiedSnapshots.delete(cacheKey)
    }
    const revisionDirectory = path.join(this.directory(tenantId, id), 'revisions', String(revision)), directory = path.join(revisionDirectory, 'files')
    const snapshotFile = path.join(revisionDirectory, 'snapshot.json')
    const saved = readJson<{ manifest: PluginManifest; files: Record<string, string>; hash: string; treeHash: string; revision: number }>(snapshotFile)
    const installed = tree(directory), hash = `sha256:${digest(canonical({ manifest: saved.manifest, treeHash: installed.hash }))}`
    if (saved.revision !== revision || saved.manifest.id !== id || installed.hash !== saved.treeHash || hash !== saved.hash || expected.hash !== hash) fail('PLUGIN_TAMPERED', '插件版本内容已变化，拒绝执行', 409)
    saved.manifest.tools.forEach(tool => compilePluginSchema(tool.inputSchema))
    const snapshot: PluginSnapshot = { id, tenantId, manifest: saved.manifest, files: saved.files, directory, hash, revision }
    if (expected.publishedAt !== undefined && process.env.AETHER_PLUGIN_VERIFY_ALWAYS !== '1') {
      try {
        const metaStat = fs.lstatSync(snapshotFile)
        const trackedFiles = [...new Set([
          ...Object.keys(saved.files).map(rel => path.resolve(directory, rel)),
          ...saved.manifest.tools.flatMap(tool => tool.entry ? [path.resolve(directory, tool.entry)] : []),
        ])]
        const entryStats = trackedFiles.map(file => {
          const stat = fs.lstatSync(file)
          return { file, size: stat.size, mtimeMs: stat.mtimeMs }
        })
        if (this.verifiedSnapshots.size >= VERIFIED_SNAPSHOT_CACHE_LIMIT) {
          const oldest = this.verifiedSnapshots.keys().next().value
          if (oldest !== undefined) this.verifiedSnapshots.delete(oldest)
        }
        this.verifiedSnapshots.set(cacheKey, {
          snapshot,
          snapshotFile,
          snapshotSize: metaStat.size,
          snapshotMtimeMs: metaStat.mtimeMs,
          entryStats,
        })
      } catch {
        // Best-effort cache population; verification already succeeded.
      }
    }
    return snapshot
  }
  async snapshot(tenantId: string, id: string, revision: number, options: { allowDraft?: boolean } = {}): Promise<PluginSnapshot> {
    const record = this.record(tenantId, id)
    if (!options.allowDraft && (!record.enabled || !record.revisions.find(item => item.revision === revision)?.publishedAt)) fail('PLUGIN_DISABLED', '插件未启用或该版本尚未发布', 409)
    return this.readSnapshot(tenantId, id, revision)
  }
}

export const pluginService = new PluginService()
