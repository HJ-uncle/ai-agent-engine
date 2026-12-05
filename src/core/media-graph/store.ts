/**
 * Session-scoped media execution graph & timeline persistence plus dependency runner.
 * Coordinates MediaJobManager (video/audio generation) and TimelineExporter (FFmpeg MP4 export).
 */
import { createHash, randomUUID } from 'node:crypto'
import type { Client, Row } from '@libsql/client'
import { getDb } from '../../storage/sqlite/db.js'
import { ModelsStore } from '../../storage/sqlite/models.js'
import { ModelGatewayStore, resolveModelGatewayCredential } from '../../storage/models/model-gateways.js'
import { recordModelVerification } from '../../storage/models/verification-state.js'
import { sessionMediaAssets, type MediaAssetRecord, type SessionMediaAssetStore } from '../../storage/media-assets/index.js'
import { createLLMAdapter } from '../llm-adapter/factory.js'
import { generateImage, type ImageConnection, type ImageReference } from '../image-generation/client.js'
import { defaultVideoConfig, type ImageMediaConfig, type VideoMediaConfig } from '../media-models.js'
import { modelKindOf } from '../model-kind.js'
import { mediaJobs, type MediaJobManager, type MediaJobRecord } from '../media-jobs/index.js'
import { timelineExporter, type ExportJobRecord, type TimelineExporter } from '../media-export/index.js'
import {
  MediaGraphError,
  type MediaGraphEdge,
  type MediaGraphNode,
  type MediaTimelineState,
  type SessionMediaGraph,
  type StoryboardSceneItem,
  type StructuredStoryboardOutput,
} from './types.js'
import {
  ancestorExecutionLevels,
  defaultTimelineState,
  downstreamNodes,
  normalizeTimelineState,
  validateMediaGraph,
} from './validator.js'

const schemas = new WeakMap<Client, Promise<void>>()

async function ready(db: Client): Promise<void> {
  let promise = schemas.get(db)
  if (!promise) {
    promise = db.batch([
      `CREATE TABLE IF NOT EXISTS session_media_graphs (
        tenant_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        nodes TEXT NOT NULL,
        edges TEXT NOT NULL,
        timeline TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, session_id)
      )`,
    ], 'write').then(() => {})
    schemas.set(db, promise)
    promise.catch(() => { if (schemas.get(db) === promise) schemas.delete(db) })
  }
  await promise
}

function rowToGraph(row: Row): SessionMediaGraph {
  return {
    tenantId: String(row['tenant_id']),
    sessionId: String(row['session_id']),
    revision: Number(row['revision']),
    nodes: JSON.parse(String(row['nodes'])) as MediaGraphNode[],
    edges: JSON.parse(String(row['edges'])) as MediaGraphEdge[],
    timeline: normalizeTimelineState(JSON.parse(String(row['timeline'])) as MediaTimelineState),
    updatedAt: Number(row['updated_at']),
  }
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key]
      if (item !== undefined) out[key] = canonicalize(item)
    }
    return out
  }
  return value
}

function digestValue(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex').slice(0, 24)
}

export function parseStructuredStoryboard(rawText: string): StructuredStoryboardOutput {
  const trimmed = rawText.trim()
  if (!trimmed) {
    throw new MediaGraphError('STORYBOARD_PARSE_FAILED', '对话模型返回了空的分镜内容，请修改提示后重试。', 422)
  }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = (fenced ? fenced[1] : trimmed).trim()
  let parsed: any
  try {
    parsed = JSON.parse(candidate)
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(candidate.slice(start, end + 1))
      } catch {
        throw new MediaGraphError(
          'STORYBOARD_PARSE_FAILED',
          '分镜输出不是有效的 JSON 对象（需要包含 scenes 数组），已阻止向下游发起付费生成，请订正后重试。',
          422,
        )
      }
    } else {
      throw new MediaGraphError(
        'STORYBOARD_PARSE_FAILED',
        '分镜输出不是有效的 JSON 对象（需要包含 scenes 数组），已阻止向下游发起付费生成，请订正后重试。',
        422,
      )
    }
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.scenes) || parsed.scenes.length === 0) {
    throw new MediaGraphError(
      'STORYBOARD_PARSE_FAILED',
      '结构化分镜缺少非空的 scenes 数组，已阻止向下游发起付费生成，请订正后重试。',
      422,
    )
  }
  const scenes: StoryboardSceneItem[] = []
  for (let i = 0; i < parsed.scenes.length; i++) {
    const item = parsed.scenes[i]
    const prompt = typeof item?.prompt === 'string' ? item.prompt.trim() : typeof item?.visualPrompt === 'string' ? item.visualPrompt.trim() : ''
    if (!prompt) {
      throw new MediaGraphError(
        'STORYBOARD_PARSE_FAILED',
        `结构化分镜第 ${i + 1} 镜缺少有效的画面描述（prompt），请订正后重试。`,
        422,
      )
    }
    const narration = typeof item?.narration === 'string' && item.narration.trim() ? item.narration.trim() : undefined
    const title = typeof item?.title === 'string' && item.title.trim() ? item.title.trim() : undefined
    scenes.push({
      index: i + 1,
      ...(title ? { title } : {}),
      prompt,
      ...(narration ? { narration } : {}),
    })
  }
  const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : undefined
  return { ...(title ? { title } : {}), scenes }
}

function resolveUpstreamText(
  sourceNode: MediaGraphNode | undefined,
  consumerNode: MediaGraphNode,
  mode: 'prompt' | 'script',
): string {
  if (!sourceNode) return ''
  if (sourceNode.kind === 'transcription') {
    return (sourceNode.outputText ?? sourceNode.text ?? '').trim()
  }
  const structured = sourceNode.structuredOutput
  if (structured && structured.scenes.length > 0) {
    const rawSceneIndex = consumerNode.params?.sceneIndex
    const sceneIdx = typeof rawSceneIndex === 'number' && Number.isInteger(rawSceneIndex)
      ? rawSceneIndex
      : undefined
    if (sceneIdx !== undefined && sceneIdx >= 1 && sceneIdx <= structured.scenes.length) {
      const scene = structured.scenes[sceneIdx - 1]
      if (mode === 'script') return (scene.narration || scene.prompt).trim()
      return scene.prompt.trim()
    }
    if (mode === 'script') {
      const narrations = structured.scenes.map(s => s.narration).filter((v): v is string => Boolean(v?.trim()))
      if (narrations.length) return narrations.join(' ')
    }
    return structured.scenes.map(s => s.prompt).join('\n')
  }
  return (sourceNode.outputText ?? sourceNode.text ?? '').trim()
}

export interface SaveMediaGraphInput {
  expectedRevision?: number
  nodes: MediaGraphNode[]
  edges: MediaGraphEdge[]
  timeline?: Partial<MediaTimelineState>
}

export interface ExecuteGraphNodeResult {
  graph: SessionMediaGraph
  executedNodeIds: string[]
  skippedNodeIds: string[]
  jobs: MediaJobRecord[]
  exportJob?: ExportJobRecord
  exportAsset?: MediaAssetRecord
}

export interface MediaGraphServiceOptions {
  db?: Client
  assets?: SessionMediaAssetStore
  jobs?: MediaJobManager
  exporter?: TimelineExporter
  modelsStore?: ModelsStore
}

export class MediaGraphService {
  constructor(private readonly options: MediaGraphServiceOptions = {}) {}

  private get db(): Client { return this.options.db ?? getDb() }
  private get assets(): SessionMediaAssetStore { return this.options.assets ?? sessionMediaAssets }
  private get jobs(): MediaJobManager { return this.options.jobs ?? mediaJobs }
  private get exporter(): TimelineExporter { return this.options.exporter ?? timelineExporter }
  private get modelsStore(): ModelsStore { return this.options.modelsStore ?? new ModelsStore() }

  async get(tenantId: string, sessionId: string): Promise<SessionMediaGraph> {
    await ready(this.db)
    const res = await this.db.execute({
      sql: `SELECT * FROM session_media_graphs WHERE tenant_id = ? AND session_id = ?`,
      args: [tenantId, sessionId],
    })
    if (!res.rows.length) {
      return {
        tenantId,
        sessionId,
        revision: 0,
        nodes: [],
        edges: [],
        timeline: defaultTimelineState(),
        updatedAt: 0,
      }
    }
    return rowToGraph(res.rows[0])
  }

  /**
   * Persist validated execution graph and independent timeline.
   * Automatically marks downstream nodes stale when an upstream node's bound asset, text, or incoming edges change.
   */
  async save(tenantId: string, sessionId: string, input: SaveMediaGraphInput): Promise<SessionMediaGraph> {
    await ready(this.db)
    const current = await this.get(tenantId, sessionId)
    if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision) {
      throw new MediaGraphError(
        'GRAPH_REVISION_CONFLICT',
        `执行图版本冲突：预期修订 ${input.expectedRevision}，当前为 ${current.revision}。请刷新后重试。`,
        409,
      )
    }

    const structure = validateMediaGraph(input.nodes, input.edges)
    const timeline = normalizeTimelineState(input.timeline ?? current.timeline)

    // Verify all referenced assetIds belong to this tenant + session and match node kind
    const expectedAssetKind: Partial<Record<MediaGraphNode['kind'], MediaAssetRecord['kind']>> = {
      image: 'image',
      video: 'video',
      narration: 'audio',
      film: 'video',
    }
    for (const node of input.nodes) {
      if (node.assetId) {
        const asset = await this.assets.getById(tenantId, sessionId, node.assetId)
        if (!asset) {
          throw new MediaGraphError('UNAUTHORIZED_ASSET_REF', `节点 ${node.label} 引用了无效或不属于当前会话的资产。`, 403)
        }
        const requiredKind = expectedAssetKind[node.kind]
        if (requiredKind && asset.kind !== requiredKind) {
          throw new MediaGraphError('INVALID_ASSET_KIND', `节点 ${node.label} 引用的资产类型不匹配（需要 ${requiredKind}，实际为 ${asset.kind}）。`, 400)
        }
      }
    }
    for (const clip of timeline.clips) {
      if (clip.assetId) {
        const asset = await this.assets.getById(tenantId, sessionId, clip.assetId)
        if (!asset || asset.kind !== 'video') {
          throw new MediaGraphError('UNAUTHORIZED_ASSET_REF', `时间线槽位 ${clip.slotId} 引用的视频资产无效或越权。`, 403)
        }
      } else if (!clip.nodeId || structure.nodeMap.get(clip.nodeId)?.kind !== 'video') {
        throw new MediaGraphError('UNAUTHORIZED_ASSET_REF', `时间线槽位 ${clip.slotId} 必须关联有效的视频节点或已归档视频资产。`, 400)
      }
    }
    for (const track of timeline.audioTracks) {
      if (track.assetId) {
        const asset = await this.assets.getById(tenantId, sessionId, track.assetId)
        if (!asset || asset.kind !== 'audio') {
          throw new MediaGraphError('UNAUTHORIZED_ASSET_REF', `时间线音轨 ${track.trackId} 引用的音频资产无效或越权。`, 403)
        }
      } else if (!track.nodeId || structure.nodeMap.get(track.nodeId)?.kind !== 'narration') {
        throw new MediaGraphError('UNAUTHORIZED_ASSET_REF', `时间线音轨 ${track.trackId} 必须关联有效的旁白节点或已归档音频资产。`, 400)
      }
    }

    // Detect upstream mutations to propagate stale flags to downstream nodes without auto-recharging
    const prevNodeMap = new Map(current.nodes.map(n => [n.id, n]))
    const changedSources = new Set<string>()
    const selfMutatedNodes = new Set<string>()
    for (const node of input.nodes) {
      const prev = prevNodeMap.get(node.id)
      if (!prev) continue
      if (prev.assetId !== node.assetId || prev.text !== node.text) {
        changedSources.add(node.id)
      }
      if (
        prev.text !== node.text ||
        prev.modelRecordId !== node.modelRecordId ||
        prev.operation !== node.operation ||
        digestValue(prev.params ?? {}) !== digestValue(node.params ?? {})
      ) {
        if (
          node.kind === 'video' ||
          node.kind === 'narration' ||
          node.kind === 'transcription' ||
          (node.kind === 'image' && Boolean(node.modelRecordId)) ||
          (node.kind === 'storyboard' && Boolean(node.modelRecordId))
        ) {
          selfMutatedNodes.add(node.id)
        }
      }
    }

    const prevEdgeSet = new Set(current.edges.map(e => `${e.fromNodeId}:${e.fromPort}->${e.toNodeId}:${e.toPort}`))
    const nextEdgeSet = new Set(input.edges.map(e => `${e.fromNodeId}:${e.fromPort}->${e.toNodeId}:${e.toPort}`))
    const edgeAffectedTargets = new Set<string>()
    for (const e of input.edges) {
      if (!prevEdgeSet.has(`${e.fromNodeId}:${e.fromPort}->${e.toNodeId}:${e.toPort}`)) {
        edgeAffectedTargets.add(e.toNodeId)
      }
    }
    for (const e of current.edges) {
      if (!nextEdgeSet.has(`${e.fromNodeId}:${e.fromPort}->${e.toNodeId}:${e.toPort}`)) {
        edgeAffectedTargets.add(e.toNodeId)
      }
    }

    const staleSet = downstreamNodes(structure, [...changedSources, ...edgeAffectedTargets, ...selfMutatedNodes])
    for (const id of edgeAffectedTargets) staleSet.add(id)
    for (const id of selfMutatedNodes) staleSet.add(id)

    const nextNodes: MediaGraphNode[] = input.nodes.map(node => {
      const prev = prevNodeMap.get(node.id)
      const isStale = staleSet.has(node.id) ? true : (node.stale ?? prev?.stale ?? false)
      return {
        ...node,
        ...(isStale ? { stale: true } : { stale: false }),
      }
    })

    const nextRevision = current.revision + 1
    const updatedAt = Date.now()
    if (current.revision === 0) {
      try {
        await this.db.execute({
          sql: `INSERT INTO session_media_graphs (tenant_id, session_id, revision, nodes, edges, timeline, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`,
          args: [
            tenantId,
            sessionId,
            nextRevision,
            JSON.stringify(nextNodes),
            JSON.stringify(input.edges),
            JSON.stringify(timeline),
            updatedAt,
          ],
        })
      } catch (err) {
        if (String(err).includes('UNIQUE') || String(err).includes('PRIMARY KEY')) {
          throw new MediaGraphError('GRAPH_REVISION_CONFLICT', '执行图已被其他操作更新，请刷新后重试。', 409)
        }
        throw err
      }
    } else {
      const res = await this.db.execute({
        sql: `UPDATE session_media_graphs
              SET revision = ?, nodes = ?, edges = ?, timeline = ?, updated_at = ?
              WHERE tenant_id = ? AND session_id = ? AND revision = ?`,
        args: [
          nextRevision,
          JSON.stringify(nextNodes),
          JSON.stringify(input.edges),
          JSON.stringify(timeline),
          updatedAt,
          tenantId,
          sessionId,
          current.revision,
        ],
      })
      if (res.rowsAffected === 0) {
        throw new MediaGraphError('GRAPH_REVISION_CONFLICT', '执行图在保存期间已被更新，请刷新后重试。', 409)
      }
    }

    return {
      tenantId,
      sessionId,
      revision: nextRevision,
      nodes: nextNodes,
      edges: input.edges,
      timeline,
      updatedAt,
    }
  }

  private async resolveModelById(tenantId: string, modelRecordId: string) {
    const gatewayStore = new ModelGatewayStore()
    const gateway = await gatewayStore.getModelById(modelRecordId, tenantId)
    const manual = gateway ? null : await this.modelsStore.getModelById(modelRecordId, tenantId)
    const model = gateway ?? manual
    if (!model) {
      throw new MediaGraphError('MODEL_NOT_FOUND', '所选模型记录不存在或无权访问。', 404)
    }
    if (!model.isEnabled) {
      throw new MediaGraphError('MODEL_DISABLED', `模型「${model.displayName || model.modelId}」未启用。`, 400)
    }
    const credential = gateway
      ? await resolveModelGatewayCredential(gatewayStore.store, gateway)
      : { apiKey: model.apiKey, extraHeaders: manual?.extraHeaders }
    return { model, credential }
  }

  /**
   * Execute dependencies leading to `targetNodeId` in topological levels.
   * Independent nodes at the same dependency level execute concurrently.
   * Only nodes that lack outputs or are marked stale (or when `force: true` on targetNodeId) trigger paid jobs.
   */
  async executeNode(
    tenantId: string,
    sessionId: string,
    targetNodeId: string,
    options: { force?: boolean; runKey?: string; waitForCompletion?: boolean } = {},
  ): Promise<ExecuteGraphNodeResult> {
    const graph = await this.get(tenantId, sessionId)
    const structure = validateMediaGraph(graph.nodes, graph.edges)
    const levels = ancestorExecutionLevels(structure, targetNodeId)

    // Work on a frozen snapshot of nodes/edges bound to this revision
    const workingNodes = new Map<string, MediaGraphNode>(graph.nodes.map(n => [n.id, { ...n }]))
    const touchedNodeIds = new Set<string>()
    const executedNodeIds: string[] = []
    const skippedNodeIds: string[] = []
    const createdJobs: MediaJobRecord[] = []
    let exportJob: ExportJobRecord | undefined
    let exportAsset: MediaAssetRecord | undefined

    const runKey = options.runKey?.trim() || (options.force ? `force-${randomUUID().slice(0, 12)}` : `rev${graph.revision}`)
    const targetNode = workingNodes.get(targetNodeId)
    if (options.waitForCompletion === false && targetNode?.kind === 'film') {
      throw new MediaGraphError('INVALID_EXECUTION_OPTION', '导出成片节点（film）必须等待上游镜头与音轨完成后执行。', 400)
    }

    const executeSingleNode = async (nodeId: string): Promise<void> => {
      const node = workingNodes.get(nodeId)!
      const incoming = structure.incomingByNode.get(nodeId) ?? []
      const isTarget = nodeId === targetNodeId
      const shouldForce = isTarget && options.force === true

      if (node.kind === 'storyboard') {
        if (!node.modelRecordId) {
          if (!node.text?.trim()) {
            throw new MediaGraphError('MISSING_STORYBOARD_TEXT', `分镜节点「${node.label}」尚未填写分镜文本。`, 400)
          }
          skippedNodeIds.push(nodeId)
          return
        }
        const topic = node.text?.trim() ?? ''
        if (!topic) {
          throw new MediaGraphError('MISSING_STORYBOARD_TEXT', `分镜节点「${node.label}」需要填写故事主题或分镜要求。`, 400)
        }
        const inputDigest = digestValue({
          modelRecordId: node.modelRecordId,
          topic,
          params: node.params ?? {},
        })
        if (!shouldForce && node.structuredOutput && !node.stale && node.lastInputDigest === inputDigest) {
          skippedNodeIds.push(nodeId)
          return
        }
        const { model, credential } = await this.resolveModelById(tenantId, node.modelRecordId)
        if (modelKindOf(model) !== 'chat') {
          throw new MediaGraphError('INVALID_MODEL_KIND', `分镜节点「${node.label}」必须选择对话模型。`, 400)
        }
        const sceneCount = typeof node.params?.sceneCount === 'number' && Number.isInteger(node.params.sceneCount)
          ? Math.max(1, Math.min(8, node.params.sceneCount))
          : 2
        const adapter = createLLMAdapter({
          provider: model.provider,
          model: model.modelId,
          apiKey: credential.apiKey ?? '',
          baseUrl: model.baseUrl,
          apiFormat: model.apiFormat,
          extraHeaders: credential.extraHeaders,
        })
        try {
          const response = await adapter.complete([
            {
              role: 'system',
              content: `你是一位专业短片分镜导演。请只返回严格 JSON，不要包含解释文字，格式为：{"title":"片名","scenes":[{"title":"镜1标题","prompt":"画面视觉提示词","narration":"旁白台词"}]}，共 ${sceneCount} 个镜头。`,
            },
            { role: 'user', content: topic },
          ])
          const structured = parseStructuredStoryboard(response.content ?? '')
          await recordModelVerification(tenantId, model.id, 'live_tested', 'storyboard-json', this.db)
          executedNodeIds.push(nodeId)
          touchedNodeIds.add(nodeId)
          workingNodes.set(nodeId, {
            ...node,
            structuredOutput: structured,
            outputText: response.content ?? '',
            lastInputDigest: inputDigest,
            stale: false,
            status: 'succeeded',
            errorMessage: undefined,
          })
          return
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          touchedNodeIds.add(nodeId)
          workingNodes.set(nodeId, {
            ...node,
            status: 'failed',
            errorMessage: msg,
          })
          await this.persistNodeRuntimeUpdates(tenantId, sessionId, workingNodes, touchedNodeIds)
          throw err instanceof MediaGraphError
            ? err
            : new MediaGraphError('STORYBOARD_GENERATION_FAILED', `分镜生成失败：${msg}`, 502)
        }
      }

      if (node.kind === 'image') {
        if (!node.modelRecordId) {
          if (!node.assetId) {
            throw new MediaGraphError('MISSING_IMAGE_ASSET', `图像节点「${node.label}」尚未绑定静帧图片或选择图像模型，请先生成或选取原图。`, 400)
          }
          await this.assets.resolveLocalFile(tenantId, sessionId, node.assetId)
          skippedNodeIds.push(nodeId)
          return
        }
        const promptEdge = incoming.find(e => e.toPort === 'prompt')
        const baseEdge = incoming.find(e => e.toPort === 'base_image')
        const refEdges = incoming.filter(e => e.toPort === 'reference_images')

        const promptText = (node.text?.trim() || (promptEdge ? resolveUpstreamText(workingNodes.get(promptEdge.fromNodeId), node, 'prompt') : '')) ?? ''
        const baseAssetId = baseEdge ? workingNodes.get(baseEdge.fromNodeId)?.assetId : undefined
        const refAssetIds = refEdges
          .map(e => workingNodes.get(e.fromNodeId)?.assetId)
          .filter((id): id is string => Boolean(id))

        const inputDigest = digestValue({
          modelRecordId: node.modelRecordId,
          promptText,
          baseAssetId: baseAssetId ?? null,
          refAssetIds,
          params: node.params ?? {},
        })
        if (!shouldForce && node.assetId && !node.stale && node.lastInputDigest === inputDigest) {
          await this.assets.resolveLocalFile(tenantId, sessionId, node.assetId)
          skippedNodeIds.push(nodeId)
          return
        }
        if (!promptText) {
          throw new MediaGraphError('MISSING_PROMPT', `图像节点「${node.label}」需要填写画面描述或连接上游分镜文本。`, 400)
        }

        const { model, credential } = await this.resolveModelById(tenantId, node.modelRecordId)
        if (modelKindOf(model) !== 'image') {
          throw new MediaGraphError('INVALID_MODEL_KIND', `图像节点「${node.label}」必须选择图像模型。`, 400)
        }
        const references: ImageReference[] = []
        const orderedRefIds = [
          ...(baseAssetId ? [baseAssetId] : []),
          ...refAssetIds,
        ]
        for (const assetId of orderedRefIds) {
          const { record, bytes } = await this.assets.readVerifiedBuffer(tenantId, sessionId, assetId)
          if (record.kind !== 'image') {
            throw new MediaGraphError('PORT_TYPE_MISMATCH', `图像节点「${node.label}」的参考输入必须是图像资产。`, 400)
          }
          const mime = record.mimeType === 'image/jpeg' || record.mimeType === 'image/webp' ? record.mimeType : 'image/png'
          references.push({ bytes, mimeType: mime, name: record.name })
        }

        const storedImgCfg = (model.mediaConfig ?? {}) as ImageMediaConfig
        const nodeParams = (node.params ?? {}) as Partial<ImageMediaConfig>
        const mergedImgExtra = (storedImgCfg.extraParams || nodeParams.extraParams)
          ? { ...(storedImgCfg.extraParams ?? {}), ...(nodeParams.extraParams ?? {}) }
          : undefined
        const mergedImgCfg: ImageMediaConfig = {
          ...(storedImgCfg.aspectRatio ? { aspectRatio: storedImgCfg.aspectRatio } : {}),
          ...(storedImgCfg.size ? { size: storedImgCfg.size } : {}),
          ...(storedImgCfg.quality ? { quality: storedImgCfg.quality } : {}),
          ...(storedImgCfg.seed !== undefined ? { seed: storedImgCfg.seed } : {}),
          ...(nodeParams.aspectRatio ? { aspectRatio: nodeParams.aspectRatio } : {}),
          ...(nodeParams.size ? { size: nodeParams.size } : {}),
          ...(nodeParams.quality ? { quality: nodeParams.quality } : {}),
          ...(nodeParams.seed !== undefined ? { seed: nodeParams.seed } : {}),
          ...(mergedImgExtra && Object.keys(mergedImgExtra).length ? { extraParams: mergedImgExtra } : {}),
        }
        const connection: ImageConnection = {
          model: model.modelId,
          imageHostModel: model.imageHostModel,
          baseUrl: model.baseUrl,
          apiFormat: model.apiFormat,
          mediaConfig: Object.keys(mergedImgCfg).length ? mergedImgCfg : undefined,
          apiKey: credential.apiKey,
          extraHeaders: credential.extraHeaders,
        }

        try {
          const generated = await generateImage(connection, promptText, undefined, references)
          const mimeType = generated.extension === 'jpg' ? 'image/jpeg' : generated.extension === 'webp' ? 'image/webp' : 'image/png'
          const asset = await this.assets.ingestBuffer(generated.bytes, {
            tenantId,
            sessionId,
            kind: 'image',
            role: 'generated',
            name: `still-${nodeId.slice(-6)}-${randomUUID().slice(0, 6)}.${generated.extension}`,
            mimeType,
            sourceNodeId: nodeId,
            metadata: {
              provider: model.provider,
              modelId: model.modelId,
              operation: references.length ? 'image-edit' : 'text-to-image',
              referenceCount: references.length,
            },
          })
          await recordModelVerification(tenantId, model.id, 'live_tested', references.length ? 'image-edit' : 'text-to-image', this.db)
          executedNodeIds.push(nodeId)
          touchedNodeIds.add(nodeId)
          workingNodes.set(nodeId, {
            ...node,
            assetId: asset.assetId,
            lastInputDigest: inputDigest,
            stale: false,
            status: 'succeeded',
            errorMessage: undefined,
          })
          return
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          touchedNodeIds.add(nodeId)
          workingNodes.set(nodeId, {
            ...node,
            status: 'failed',
            errorMessage: msg,
          })
          await this.persistNodeRuntimeUpdates(tenantId, sessionId, workingNodes, touchedNodeIds)
          throw new MediaGraphError('IMAGE_GENERATION_FAILED', `图像节点「${node.label}」生成失败：${msg}`, 502)
        }
      }

      if (node.kind === 'video') {
        const promptEdge = incoming.find(e => e.toPort === 'prompt')
        const firstFrameEdge = incoming.find(e => e.toPort === 'first_frame')
        const lastFrameEdge = incoming.find(e => e.toPort === 'last_frame')

        const promptText = (node.text?.trim() || (promptEdge ? resolveUpstreamText(workingNodes.get(promptEdge.fromNodeId), node, 'prompt') : '')) ?? ''
        const firstFrameAssetId = firstFrameEdge ? workingNodes.get(firstFrameEdge.fromNodeId)?.assetId : undefined
        const lastFrameAssetId = lastFrameEdge ? workingNodes.get(lastFrameEdge.fromNodeId)?.assetId : undefined

        if (!node.modelRecordId) {
          throw new MediaGraphError('MISSING_MODEL', `视频节点「${node.label}」尚未选择视频模型。`, 400)
        }
        const videoModel = await this.modelsStore.getModelById(node.modelRecordId, tenantId)
        const storedVideoCfg = (videoModel?.mediaConfig ?? undefined) as Partial<VideoMediaConfig> | undefined
        const resolvedOperation = node.operation ?? storedVideoCfg?.operation ?? (videoModel ? defaultVideoConfig(videoModel.modelId).operation : 'image-to-video')

        const inputs: Array<{ port: 'first_frame' | 'last_frame'; assetId: string }> = []
        if (firstFrameAssetId) inputs.push({ port: 'first_frame', assetId: firstFrameAssetId })
        if (lastFrameAssetId) inputs.push({ port: 'last_frame', assetId: lastFrameAssetId })

        const inputDigest = digestValue({
          modelRecordId: node.modelRecordId,
          operation: resolvedOperation,
          promptText,
          params: node.params ?? {},
          inputs,
        })

        if (!shouldForce && node.assetId && !node.stale && node.lastInputDigest === inputDigest) {
          skippedNodeIds.push(nodeId)
          return
        }

        const job = await this.jobs.submit({
          tenantId,
          sessionId,
          modelRecordId: node.modelRecordId,
          operation: resolvedOperation,
          idempotencyKey: `graph:${nodeId}:${runKey}:${inputDigest}`,
          prompt: promptText,
          inputs,
          params: node.params as any,
          graphRevision: graph.revision,
          nodeId,
        })
        const finalJob = options.waitForCompletion !== false
          ? await this.jobs.waitForTerminal(tenantId, sessionId, job.jobId)
          : job
        createdJobs.push(finalJob)
        executedNodeIds.push(nodeId)
        touchedNodeIds.add(nodeId)

        if (finalJob.status === 'succeeded' && finalJob.outputAssetId) {
          workingNodes.set(nodeId, {
            ...node,
            operation: resolvedOperation,
            assetId: finalJob.outputAssetId,
            lastJobId: finalJob.jobId,
            lastInputDigest: inputDigest,
            stale: false,
            status: 'succeeded',
            errorMessage: undefined,
          })
        } else {
          workingNodes.set(nodeId, {
            ...node,
            lastJobId: finalJob.jobId,
            status: finalJob.status === 'needs_reconcile' ? 'needs_reconcile' : finalJob.status === 'cancelled' ? 'cancelled' : finalJob.status === 'failed' ? 'failed' : 'running',
            errorMessage: finalJob.errorMessage,
          })
          if (options.waitForCompletion !== false) {
            throw new MediaGraphError(
              finalJob.errorCode || 'NODE_EXECUTION_FAILED',
              `视频节点「${node.label}」执行未成功：${finalJob.errorMessage || finalJob.status}`,
              502,
            )
          }
        }
        return
      }

      if (node.kind === 'narration') {
        const scriptEdge = incoming.find(e => e.toPort === 'script')
        const scriptText = (node.text?.trim() || (scriptEdge ? resolveUpstreamText(workingNodes.get(scriptEdge.fromNodeId), node, 'script') : '')) ?? ''

        const inputDigest = digestValue({
          modelRecordId: node.modelRecordId,
          operation: node.operation ?? 'text-to-speech',
          scriptText,
          params: node.params ?? {},
        })

        if (!shouldForce && node.assetId && !node.stale && node.lastInputDigest === inputDigest) {
          skippedNodeIds.push(nodeId)
          return
        }
        if (!node.modelRecordId) {
          throw new MediaGraphError('MISSING_MODEL', `旁白节点「${node.label}」尚未选择音频模型。`, 400)
        }

        const job = await this.jobs.submit({
          tenantId,
          sessionId,
          modelRecordId: node.modelRecordId,
          operation: node.operation ?? 'text-to-speech',
          idempotencyKey: `graph:${nodeId}:${runKey}:${inputDigest}`,
          prompt: scriptText,
          params: node.params as any,
          graphRevision: graph.revision,
          nodeId,
        })
        const finalJob = options.waitForCompletion !== false
          ? await this.jobs.waitForTerminal(tenantId, sessionId, job.jobId)
          : job
        createdJobs.push(finalJob)
        executedNodeIds.push(nodeId)
        touchedNodeIds.add(nodeId)

        if (finalJob.status === 'succeeded' && finalJob.outputAssetId) {
          workingNodes.set(nodeId, {
            ...node,
            assetId: finalJob.outputAssetId,
            lastJobId: finalJob.jobId,
            lastInputDigest: inputDigest,
            stale: false,
            status: 'succeeded',
            errorMessage: undefined,
          })
        } else {
          workingNodes.set(nodeId, {
            ...node,
            lastJobId: finalJob.jobId,
            status: finalJob.status === 'needs_reconcile' ? 'needs_reconcile' : finalJob.status === 'cancelled' ? 'cancelled' : finalJob.status === 'failed' ? 'failed' : 'running',
            errorMessage: finalJob.errorMessage,
          })
          if (options.waitForCompletion !== false) {
            throw new MediaGraphError(
              finalJob.errorCode || 'NODE_EXECUTION_FAILED',
              `旁白节点「${node.label}」执行未成功：${finalJob.errorMessage || finalJob.status}`,
              502,
            )
          }
        }
        return
      }

      if (node.kind === 'transcription') {
        const audioEdge = incoming.find(e => e.toPort === 'audio_source')
        const sourceAudioAssetId = audioEdge ? workingNodes.get(audioEdge.fromNodeId)?.assetId : node.assetId
        if (!sourceAudioAssetId) {
          throw new MediaGraphError('MISSING_INPUT', `转写节点「${node.label}」尚未连接上游音轨或绑定音频资产。`, 400)
        }
        const inputDigest = digestValue({
          modelRecordId: node.modelRecordId,
          operation: 'audio-transcription',
          sourceAudioAssetId,
          params: node.params ?? {},
        })
        if (!shouldForce && node.outputText && !node.stale && node.lastInputDigest === inputDigest) {
          skippedNodeIds.push(nodeId)
          return
        }
        if (!node.modelRecordId) {
          throw new MediaGraphError('MISSING_MODEL', `转写节点「${node.label}」尚未选择音频转写模型。`, 400)
        }

        const job = await this.jobs.submit({
          tenantId,
          sessionId,
          modelRecordId: node.modelRecordId,
          operation: 'audio-transcription',
          idempotencyKey: `graph:${nodeId}:${runKey}:${inputDigest}`,
          inputs: [{ port: 'audio_source', assetId: sourceAudioAssetId }],
          params: node.params as any,
          graphRevision: graph.revision,
          nodeId,
        })
        const finalJob = options.waitForCompletion !== false
          ? await this.jobs.waitForTerminal(tenantId, sessionId, job.jobId)
          : job
        createdJobs.push(finalJob)
        executedNodeIds.push(nodeId)
        touchedNodeIds.add(nodeId)

        if (finalJob.status === 'succeeded') {
          workingNodes.set(nodeId, {
            ...node,
            outputText: finalJob.outputText ?? '',
            outputSegments: finalJob.outputSegments,
            outputSubtitles: finalJob.outputSubtitles,
            lastJobId: finalJob.jobId,
            lastInputDigest: inputDigest,
            stale: false,
            status: 'succeeded',
            errorMessage: undefined,
          })
        } else {
          workingNodes.set(nodeId, {
            ...node,
            lastJobId: finalJob.jobId,
            status: finalJob.status === 'needs_reconcile' ? 'needs_reconcile' : finalJob.status === 'cancelled' ? 'cancelled' : finalJob.status === 'failed' ? 'failed' : 'running',
            errorMessage: finalJob.errorMessage,
          })
          if (options.waitForCompletion !== false) {
            throw new MediaGraphError(
              finalJob.errorCode || 'NODE_EXECUTION_FAILED',
              `转写节点「${node.label}」执行未成功：${finalJob.errorMessage || finalJob.status}`,
              502,
            )
          }
        }
        return
      }

      if (node.kind === 'film') {
        // Timeline order is ALWAYS driven by explicit timeline slots, never canvas coordinates or completion order.
        const clips = graph.timeline.clips.map(slot => {
          const fromNode = slot.nodeId ? workingNodes.get(slot.nodeId) : undefined
          return {
            ...slot,
            assetId: fromNode?.assetId || slot.assetId,
          }
        })
        const audioTracks = graph.timeline.audioTracks.map(track => {
          const fromNode = track.nodeId ? workingNodes.get(track.nodeId) : undefined
          return {
            ...track,
            assetId: fromNode?.assetId || track.assetId,
          }
        })

        const exported = await this.exporter.exportTimeline(tenantId, sessionId, {
          width: graph.timeline.width,
          height: graph.timeline.height,
          fps: graph.timeline.fps,
          includeClipAudio: graph.timeline.includeClipAudio,
          outputName: graph.timeline.outputName,
          clips,
          audioTracks,
        })
        exportJob = exported.job
        exportAsset = exported.asset
        executedNodeIds.push(nodeId)
        touchedNodeIds.add(nodeId)
        workingNodes.set(nodeId, {
          ...node,
          assetId: exported.asset.assetId,
          lastJobId: exported.job.exportId,
          stale: false,
          status: 'succeeded',
          errorMessage: undefined,
        })
      }
    }

    for (const level of levels) {
      const results = await Promise.allSettled(level.map(nodeId => executeSingleNode(nodeId)))
      const firstError = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
      if (firstError) {
        if (touchedNodeIds.size) {
          await this.persistNodeRuntimeUpdates(tenantId, sessionId, workingNodes, touchedNodeIds)
        }
        throw firstError.reason
      }
    }

    const updatedGraph = touchedNodeIds.size
      ? await this.persistNodeRuntimeUpdates(tenantId, sessionId, workingNodes, touchedNodeIds)
      : await this.get(tenantId, sessionId)
    return {
      graph: updatedGraph,
      executedNodeIds,
      skippedNodeIds,
      jobs: createdJobs,
      ...(exportJob ? { exportJob } : {}),
      ...(exportAsset ? { exportAsset } : {}),
    }
  }

  /**
   * Merge runtime outputs (assetId/status/lastJobId/structuredOutput/outputText) back into the latest saved graph
   * using optimistic concurrency retry so concurrent layout/edge edits are never overwritten.
   */
  private async persistNodeRuntimeUpdates(
    tenantId: string,
    sessionId: string,
    executedMap: Map<string, MediaGraphNode>,
    touchedNodeIds: Set<string>,
  ): Promise<SessionMediaGraph> {
    if (!touchedNodeIds.size) return this.get(tenantId, sessionId)
    for (let attempt = 0; attempt < 4; attempt++) {
      const latest = await this.get(tenantId, sessionId)
      const mergedNodes = latest.nodes.map(node => {
        if (!touchedNodeIds.has(node.id)) return node
        const updated = executedMap.get(node.id)
        if (!updated) return node
        return {
          ...node,
          ...(updated.operation ? { operation: updated.operation } : {}),
          ...(updated.assetId ? { assetId: updated.assetId } : {}),
          ...(updated.structuredOutput ? { structuredOutput: updated.structuredOutput } : {}),
          ...(updated.outputText !== undefined ? { outputText: updated.outputText } : {}),
          ...(updated.outputSegments ? { outputSegments: updated.outputSegments } : {}),
          ...(updated.outputSubtitles !== undefined ? { outputSubtitles: updated.outputSubtitles } : {}),
          ...(updated.lastJobId ? { lastJobId: updated.lastJobId } : {}),
          ...(updated.lastInputDigest ? { lastInputDigest: updated.lastInputDigest } : {}),
          stale: updated.stale ?? node.stale,
          status: updated.status ?? node.status,
          errorMessage: updated.errorMessage,
        }
      })
      const nextRevision = latest.revision + 1
      const updatedAt = Date.now()
      const res = await this.db.execute({
        sql: `UPDATE session_media_graphs
              SET revision = ?, nodes = ?, updated_at = ?
              WHERE tenant_id = ? AND session_id = ? AND revision = ?`,
        args: [nextRevision, JSON.stringify(mergedNodes), updatedAt, tenantId, sessionId, latest.revision],
      })
      if (res.rowsAffected > 0) {
        return {
          ...latest,
          revision: nextRevision,
          nodes: mergedNodes,
          updatedAt,
        }
      }
    }
    return this.get(tenantId, sessionId)
  }
}

export const mediaGraphService = new MediaGraphService()
