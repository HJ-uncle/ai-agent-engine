import { PluginService } from './service.js'
import { validatePluginArguments } from './schema.js'
import { runPlugin } from './runtime.js'
import { getDefaultSecurityMode } from '../security/policy-engine.js'
import { workspaceManager } from '../workspace/index.js'
import { publishedCapabilityDispatcher, type PluginExecutionContext } from './capability-runtime.js'
import { PluginError, type PluginManifest, type PluginRunOptions, type PluginRunResult, type PluginSnapshot } from './types.js'
import type { PluginHostContext } from './host-context.js'

export interface PluginApplicationExample { name: string; tool: string; args: Record<string, unknown> }
export interface PluginApplication {
  id: string
  name: string
  description: string
  revision: number
  hash: string
  manifest: PluginManifest
  examples: PluginApplicationExample[]
  execution: { allowed: boolean; reason?: string }
  uiDocuments?: Record<string, string>
}

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

export function pluginApplicationExecutionPolicy(): { allowed: boolean; reason?: string } {
  // Application execution has no chat session. A guessed/shared session key
  // would let an unrelated chat override the engine default used by this API.
  return getDefaultSecurityMode() === 'safe'
    ? { allowed: false, reason: '安全模式无法约束此扩展的文件、命令或网络副作用，因此当前不可执行。' }
    : { allowed: true }
}

export function pluginApplicationExamples(snapshot: Pick<PluginSnapshot, 'files' | 'manifest'>): PluginApplicationExample[] {
  const source = snapshot.files['examples/cases.json']
  if (!source) return []
  let parsed: unknown
  try { parsed = JSON.parse(source) } catch { return [] }
  if (!object(parsed) || !Array.isArray(parsed.cases)) return []
  const result: PluginApplicationExample[] = []
  const seen = new Set<string>()
  for (const item of parsed.cases) {
    if (!object(item) || typeof item.tool !== 'string' || !object(item.args) || seen.has(item.tool)) continue
    const tool = snapshot.manifest.tools.find(tool => tool.name === item.tool)
    if (!tool) continue
    try { validatePluginArguments(tool.inputSchema, item.args) } catch { continue }
    const example = { name: typeof item.name === 'string' ? item.name.slice(0, 200) : tool.name, tool: tool.name, args: item.args }
    seen.add(tool.name); result.push(example)
  }
  return result
}

export const PLUGIN_FENCE_DOCUMENT_PREFIX = 'fence--'
export const PLUGIN_TOOL_RENDERER_DOCUMENT_PREFIX = 'tool-renderer--'

function collectUiDocumentEntries(manifest: PluginManifest): Array<{ id: string; kind: 'webview' | 'native'; entry: string }> {
  const result: Array<{ id: string; kind: 'webview' | 'native'; entry: string }> = []
  for (const page of manifest.contributes?.pages ?? []) {
    if (page.kind !== 'tool') result.push({ id: page.id, kind: page.kind, entry: page.entry })
  }
  for (const fence of manifest.contributes?.markdownFences ?? []) {
    if (fence.renderer === 'native-template' && fence.entry) {
      result.push({ id: `${PLUGIN_FENCE_DOCUMENT_PREFIX}${fence.id}`, kind: 'native', entry: fence.entry })
    }
  }
  for (const renderer of manifest.contributes?.toolRenderers ?? []) {
    result.push({ id: `${PLUGIN_TOOL_RENDERER_DOCUMENT_PREFIX}${renderer.id}`, kind: 'native', entry: renderer.entry })
  }
  return result
}

/** Only sealed published metadata and explicitly declared HTML documents reach the UI, without host paths or executable Node source. */
export async function getPluginApplication(
  service: PluginService,
  tenantId: string,
  id: string,
  revision?: number,
  options: { includeDocuments?: boolean } = {},
): Promise<PluginApplication> {
  const record = await service.get(tenantId, id)
  const pinned = revision ?? record.publishedRevision
  if (!pinned) throw new PluginError('PLUGIN_UNPUBLISHED', '请先发布并启用插件后再打开使用', 409)
  const snapshot = await service.snapshot(tenantId, id, pinned)
  const includeDocuments = options.includeDocuments !== false
  const documents = includeDocuments
    ? Object.fromEntries(collectUiDocumentEntries(snapshot.manifest).map(item => [item.id, snapshot.files[item.entry]]))
    : {}
  return { id, name: snapshot.manifest.name, description: snapshot.manifest.description, revision: snapshot.revision,
    hash: snapshot.hash, manifest: snapshot.manifest, examples: pluginApplicationExamples(snapshot), execution: pluginApplicationExecutionPolicy(),
    ...(Object.keys(documents).length ? { uiDocuments: documents } : {}) }
}

/** On-demand single-page or compact slot UI document read for a pinned published revision. */
export async function getPluginUiDocument(
  service: PluginService,
  tenantId: string,
  id: string,
  revision: number,
  pageId: string,
): Promise<{ pluginId: string; revision: number; hash: string; pageId: string; kind: 'webview' | 'native'; document: string }> {
  const snapshot = await service.snapshot(tenantId, id, revision)
  const target = collectUiDocumentEntries(snapshot.manifest).find(item => item.id === pageId)
  if (!target) throw new PluginError('PLUGIN_PAGE_NOT_FOUND', `插件页面不存在或不含界面文档：${pageId}`, 404)
  const document = snapshot.files[target.entry]
  if (typeof document !== 'string') throw new PluginError('PLUGIN_PAGE_NOT_FOUND', `插件页面文件缺失：${pageId}`, 404)
  return { pluginId: id, revision: snapshot.revision, hash: snapshot.hash, pageId: target.id, kind: target.kind, document }
}

/** User-operated execution stays pinned; it does not register tools in any agent session or write returned artifacts. */
export async function invokePluginApplication(service: PluginService, tenantId: string, id: string, revision: number,
  tool: string, args: Record<string, unknown>, signal?: AbortSignal, sessionId?: string, hostContext?: PluginHostContext, parentExecution?: PluginExecutionContext,
  runLimits?: Pick<PluginRunOptions, 'timeoutMs' | 'maxInputBytes' | 'maxOutputBytes' | 'maxStderrBytes' | 'maxMemoryMb'>): Promise<PluginRunResult & { plugin: { id: string; revision: number; hash: string } }> {
  const policy = pluginApplicationExecutionPolicy()
  if (!policy.allowed) throw new PluginError('PLUGIN_FORBIDDEN', policy.reason!, 403)
  const snapshot = await service.snapshot(tenantId, id, revision)
  const execution = sessionId ? { ...parentExecution, workspaceContext: { tenantId, sessionId }, workspaceBinding: workspaceManager.getBindingSnapshot({ tenantId, sessionId }) } : parentExecution
  const output = await runPlugin(snapshot, tool, args, { ...runLimits, signal, tenantId, hostContext: { ...hostContext, sessionId, workspacePath: execution?.workspaceBinding?.root },
    resolveSecret: key => service.resolveSettingSecret(tenantId, id, key),
    capability: publishedCapabilityDispatcher(service, tenantId, id, revision, sessionId, execution) })
  return { ...output, plugin: { id, revision: snapshot.revision, hash: snapshot.hash } }
}
