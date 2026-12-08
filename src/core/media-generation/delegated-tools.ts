import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AgentContext, Tool, ToolResult } from '../agent-context/types.js'
import type { ChatAttachmentInput } from '../attachment-input.js'
import type { FinalResultItem } from '../final-result.js'
import { assertOwnedDispatch } from '../collaboration/execution-owner.js'
import { throwIfAborted } from '../utils/abort.js'
import { modelKindOf } from '../model-kind.js'
import {
  defaultAudioConfig,
  inferVideoOperationFromEndpoint,
  isStrictOfficialFalVideoEndpoint,
  type AudioMediaConfig,
  type VideoMediaConfig,
  type VideoOperation,
} from '../media-models.js'
import { ModelCredentialError } from '../../utils/encryption.js'
import { ModelGatewayStore, resolveModelGatewayCredential } from '../../storage/models/model-gateways.js'
import { ModelsStore } from '../../storage/sqlite/models.js'
import { sessionMediaAssets, type MediaAssetRecord, type SessionMediaAssetStore } from '../../storage/media-assets/index.js'
import { mediaJobs, type MediaJobManager } from '../media-jobs/manager.js'
import { MediaJobError } from '../media-jobs/types.js'
import { workspaceManager } from '../../workspace/index.js'
import type { WorkspaceBindingSnapshot } from '../../workspace/manager.js'
import { canonicalFilePathSync, withFileLocks } from '../../shared/file-version.js'
import { readOldSnapshot, commitWriteChangeWithReceipt } from '../../tools/file/change-recorder.js'
import { finalResults, type FinalResultStore } from '../../storage/results/index.js'
import { isSupportedImageAttachment, resolveImageInputs } from '../image-generation/references.js'
import { ImageGenerationError, type ImageReference } from '../image-generation/client.js'

const trustedVideo = new WeakSet<Tool>()
const trustedAudioTts = new WeakSet<Tool>()
const trustedAudioTranscription = new WeakSet<Tool>()
const trustedAudioMusic = new WeakSet<Tool>()

export const isDelegatedVideoTool = (tool: Tool): boolean => trustedVideo.has(tool)
export const isDelegatedAudioTtsTool = (tool: Tool): boolean => trustedAudioTts.has(tool)
export const isDelegatedAudioTranscriptionTool = (tool: Tool): boolean => trustedAudioTranscription.has(tool)
export const isDelegatedAudioMusicTool = (tool: Tool): boolean => trustedAudioMusic.has(tool)

export interface DelegatedMediaConnection {
  modelRecordId: string
  modelId: string
  displayName?: string
  provider: string
  baseUrl: string
  apiKey: string
  extraHeaders?: Record<string, string>
  mediaConfig?: VideoMediaConfig | AudioMediaConfig
}

export interface DelegatedMediaDeps {
  jobs?: MediaJobManager
  assets?: SessionMediaAssetStore
  results?: FinalResultStore
}

const VIDEO_WAIT_TIMEOUT_MS = 10 * 60_000
const AUDIO_WAIT_TIMEOUT_MS = 3 * 60_000
const MUSIC_WAIT_TIMEOUT_MS = 6 * 60_000
const MAX_TRANSCRIPTION_BYTES = 25 * 1024 * 1024

const AUDIO_ATTACHMENT_RE = /^audio\//i
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|aac|ogg|flac)$/i

const isSupportedAudioAttachment = (file: ChatAttachmentInput): boolean =>
  AUDIO_ATTACHMENT_RE.test(file.type ?? '') || (!file.type && AUDIO_EXT_RE.test(file.displayName ?? file.name))

const MIME_TO_EXT: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
}

function normalizePathKey(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isContainedPath(base: string, target: string): boolean {
  const relative = path.relative(normalizePathKey(base), normalizePathKey(target))
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
}

function audioRoleOf(model: { provider?: string; modelId: string; mediaConfig?: unknown }): 'tts' | 'transcription' | 'music' {
  const cfg = model.mediaConfig && typeof model.mediaConfig === 'object' ? model.mediaConfig as Partial<AudioMediaConfig> : undefined
  if (cfg?.protocol === 'openai-audio-transcription' || cfg?.operation === 'audio-transcription') return 'transcription'
  if (cfg?.protocol === 'fal-queue' || cfg?.operation === 'text-to-music') return 'music'
  if (cfg?.protocol === 'elevenlabs-tts' || cfg?.operation === 'text-to-speech') return 'tts'
  const inferred = defaultAudioConfig(model.provider ?? '', model.modelId).protocol
  if (inferred === 'openai-audio-transcription') return 'transcription'
  if (inferred === 'fal-queue') return 'music'
  return 'tts'
}

async function resolveDelegatedMediaRecord(
  tenantId: string,
  ref: string,
  expectedKind: 'video' | 'audio',
  expectedAudioRole?: 'tts' | 'transcription' | 'music',
): Promise<DelegatedMediaConnection | undefined> {
  const gateways = new ModelGatewayStore()
  try {
    const gateway = await gateways.getModelById(ref, tenantId)
    const manual = gateway ? null : await new ModelsStore().getModelById(ref, tenantId)
    const model = gateway ?? manual
    if (!model || model.id !== ref || !model.isEnabled || modelKindOf(model) !== expectedKind) return undefined
    if (expectedKind === 'audio' && expectedAudioRole && audioRoleOf(model) !== expectedAudioRole) return undefined
    const credential = gateway
      ? await resolveModelGatewayCredential(gateways.store, gateway)
      : { apiKey: model.apiKey, extraHeaders: manual?.extraHeaders }
    if (!credential.apiKey?.trim() && !Object.keys(credential.extraHeaders ?? {}).length) return undefined
    return {
      modelRecordId: model.id,
      modelId: model.modelId,
      ...(model.displayName?.trim() ? { displayName: model.displayName.trim() } : {}),
      provider: model.provider,
      baseUrl: model.baseUrl,
      apiKey: credential.apiKey ?? '',
      ...(credential.extraHeaders ? { extraHeaders: credential.extraHeaders } : {}),
      ...(model.mediaConfig ? { mediaConfig: model.mediaConfig as VideoMediaConfig | AudioMediaConfig } : {}),
    }
  } catch (err) {
    if (err instanceof ModelCredentialError) return undefined
    throw err
  }
}

export const resolveDelegatedVideoConnection = (tenantId: string, ref: string) =>
  resolveDelegatedMediaRecord(tenantId, ref, 'video')

export const resolveDelegatedAudioTtsConnection = (tenantId: string, ref: string) =>
  resolveDelegatedMediaRecord(tenantId, ref, 'audio', 'tts')

export const resolveDelegatedAudioTranscriptionConnection = (tenantId: string, ref: string) =>
  resolveDelegatedMediaRecord(tenantId, ref, 'audio', 'transcription')

export const resolveDelegatedAudioMusicConnection = (tenantId: string, ref: string) =>
  resolveDelegatedMediaRecord(tenantId, ref, 'audio', 'music')

function outputDirectory(ctx: AgentContext, binding: Readonly<WorkspaceBindingSnapshot>, folderName: string): string {
  const target = workspaceManager.resolveSafePathForSnapshot(ctx, binding, folderName)
  const root = path.resolve(binding.root)
  if (path.dirname(target) !== root || path.basename(target) !== folderName) {
    throw new Error(`无法在此工作区安全地保存${folderName}。`)
  }
  try {
    const item = fs.lstatSync(target)
    if (item.isSymbolicLink() || !item.isDirectory()) {
      throw new Error(`工作区内的「${folderName}」必须是普通目录，请改名或移除其占用后重试。`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  return target
}

async function copyMediaAssetToWorkspace(
  ctx: AgentContext,
  binding: Readonly<WorkspaceBindingSnapshot>,
  assets: SessionMediaAssetStore,
  assetRecord: MediaAssetRecord,
  folderName: string,
  filePrefix: string,
): Promise<{ relativePath: string; absolutePath: string; change: Record<string, unknown> }> {
  const check = () => {
    throwIfAborted(ctx.signal)
    assertOwnedDispatch(ctx.executionOwner)
  }
  const guard = workspaceManager.bindingReadGuard(ctx, binding)
  outputDirectory(ctx, guard.snapshot, folderName)
  check()
  const { filePath: blobPath } = await assets.resolveLocalFile(ctx.tenantId, ctx.sessionId, assetRecord.assetId)
  check()
  guard.assertCurrent()

  const ext = MIME_TO_EXT[assetRecord.mimeType.toLowerCase()] || path.extname(assetRecord.name) || (assetRecord.kind === 'video' ? '.mp4' : '.mp3')
  const { change, relativePath, absolutePath } = await workspaceManager.withBindingLease(ctx, guard.snapshot, async lease => {
    lease.assertCurrent()
    check()
    const directory = outputDirectory(ctx, lease.snapshot, folderName)
    fs.mkdirSync(lease.snapshot.root, { recursive: true })
    const name = `${filePrefix}-${new Date().toISOString().slice(0, 10)}-${randomUUID()}${ext}`
    const relative = path.join(folderName, name)
    const file = path.join(directory, name)
    return withFileLocks([file], async () => {
      const snapshot = await readOldSnapshot(file)
      if (snapshot.exists) throw new Error('生成媒体文件名冲突，请重试。')
      check()
      lease.assertCurrent()
      outputDirectory(ctx, lease.snapshot, folderName)
      const created = fs.mkdirSync(directory, { recursive: true })
      outputDirectory(ctx, lease.snapshot, folderName)
      fs.copyFileSync(blobPath, file, fs.constants.COPYFILE_EXCL)
      const identity = fs.lstatSync(file, { bigint: true })
      try {
        const committed = await commitWriteChangeWithReceipt(ctx, relative, file, snapshot)
        return { change: committed.change, relativePath: relative, absolutePath: file }
      } catch (error) {
        try {
          const current = fs.lstatSync(file, { bigint: true })
          if (current.dev === identity.dev && current.ino === identity.ino && !current.isSymbolicLink()) {
            fs.unlinkSync(file)
          }
        } catch { /* retain original failure */ }
        if (created && path.resolve(created) === directory) {
          try { if (!fs.lstatSync(directory).isSymbolicLink()) fs.rmdirSync(directory) } catch { /* preserve */ }
        }
        throw error
      }
    })
  })
  return { relativePath, absolutePath, change }
}

async function ingestWorkspaceAudioFile(
  ctx: AgentContext,
  binding: Readonly<WorkspaceBindingSnapshot>,
  assets: SessionMediaAssetStore,
  rawPath: string,
): Promise<{ asset: MediaAssetRecord; canonicalPath: string }> {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.length > 4096 || /[\u0000-\u001f\u007f]/.test(trimmed) || /^(?:[a-z][a-z0-9+.-]*:\/\/|data:)/i.test(trimmed)) {
    throw new MediaJobError('INVALID_INPUT_PATH', 'audioPath 只允许当前工作区内的本地文件路径。', 400)
  }
  const guard = workspaceManager.bindingReadGuard(ctx, binding)
  const check = () => { throwIfAborted(ctx.signal); guard.assertCurrent() }
  check()
  let safe: string
  try { safe = workspaceManager.resolveSafePathForSnapshot(ctx, guard.snapshot, trimmed) }
  catch { throw new MediaJobError('INVALID_INPUT_PATH', `音频路径不在当前工作区内：${trimmed}`, 400) }
  let canonical: string
  try { canonical = await fsp.realpath(safe) }
  catch { throw new MediaJobError('MISSING_INPUT', `无法读取指定的音频文件：${trimmed}`, 404) }
  const rawRoots = [...new Set([guard.snapshot.root, workspaceManager.getScratchDirectory(ctx), ...workspaceManager.getPaths(ctx)])]
  const allowedRoots = await Promise.all(rawRoots.map(root => fsp.realpath(root).catch(() => canonicalFilePathSync(root))))
  if (!allowedRoots.some(root => isContainedPath(root, canonical))) {
    throw new MediaJobError('INVALID_INPUT_PATH', `音频路径不在当前工作区内：${trimmed}`, 400)
  }
  const stat = await fsp.lstat(safe)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new MediaJobError('INVALID_INPUT_PATH', '音频输入必须是当前工作区内的普通文件。', 400)
  }
  if (stat.size <= 0 || stat.size > MAX_TRANSCRIPTION_BYTES) {
    throw new MediaJobError('MEDIA_TOO_LARGE', '待转写音频必须非空且不超过 25 MiB。', 413)
  }
  check()
  const asset = await assets.ingestFile(safe, {
    tenantId: ctx.tenantId,
    sessionId: ctx.sessionId,
    kind: 'audio',
    role: 'imported',
    name: path.basename(canonical),
  })
  return { asset, canonicalPath: canonical }
}

const optionalTrimmedString = (value: unknown, maxLen: number): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxLen) : undefined
}

const failTool = (code: string, output: string): ToolResult => ({
  success: false,
  output,
  metadata: { code },
})

export function createDelegatedVideoTool(
  tenantId: string,
  ref: string,
  connection: DelegatedMediaConnection,
  binding: Readonly<WorkspaceBindingSnapshot>,
  attachments: readonly ChatAttachmentInput[] = [],
  deps: DelegatedMediaDeps = {},
): Tool {
  const jobs = deps.jobs ?? mediaJobs
  const assets = deps.assets ?? sessionMediaAssets
  const results = deps.results ?? finalResults
  const imageAttachments = attachments.filter(file => isSupportedImageAttachment(file) || /^image\//i.test(file.type ?? ''))

  const tool: Tool = {
    name: 'generate_video',
    displayName: '生成视频',
    executionMode: 'serial',
    description:
      '用户要求生成视频（文生视频、图生视频、首尾帧生成视频）时调用，使用当前默认视频模型直接生成真实视频并保存到工作区，切勿自行用 ffmpeg/python 拼静态图片幻灯片替代。支持三种模式：1) 仅提供 prompt 时走文生视频（text-to-video）；2) 提供 firstFramePath（工作区图片路径，如 生成图片/xxx.png）或 useLastImage:true（引用本会话最近生成的图）时走图生视频（image-to-video）；3) 同时提供 firstFramePath 和 lastFramePath（或本轮上传了两张图片）时走首尾帧视频（first-last-frame-to-video）。视频生成通常耗时 30 秒至数分钟，调用完成后会自动登记为本轮可播放成果，无需重复调用或再调用 deliver_files。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          maxLength: 32000,
          description: '视频画面、动作、运镜与氛围描述。文生视频必填；图生视频/首尾帧建议填写动作与镜头描述。',
        },
        operation: {
          type: 'string',
          enum: ['image-to-video', 'text-to-video', 'first-last-frame-to-video'],
          description: '可选，不填时按传入的首尾帧图片自动推断。',
        },
        firstFramePath: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description: '可选，工作区内的首帧图片路径（如 生成图片/xxx.png）。',
        },
        lastFramePath: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description: '可选，工作区内的尾帧图片路径（与首帧一起触发首尾帧生成视频）。',
        },
        useLastImage: {
          type: 'boolean',
          description: '可选，true 时自动取本会话最近一次生成的原图作为首帧（未传 firstFramePath 时生效）。',
        },
        duration: {
          type: 'string',
          maxLength: 64,
          description: '可选，视频时长（如 5s、6s、8s）。省略时使用模型默认设置。',
        },
        aspectRatio: {
          type: 'string',
          maxLength: 64,
          description: '可选，视频画幅比例（如 16:9、9:16、1:1）。省略时使用模型默认设置。',
        },
        resolution: {
          type: 'string',
          maxLength: 64,
          description: '可选，视频清晰度（如 720p、1080p）。省略时使用模型默认设置。',
        },
        generateAudio: {
          type: 'boolean',
          description: '可选，是否同时生成原生音轨（取决于上游模型支持）。',
        },
        seed: {
          type: 'integer',
          minimum: 0,
          maximum: 2147483647,
          description: '可选，随机种子。',
        },
      },
    },
    async execute(input: unknown, ctx: AgentContext): Promise<ToolResult> {
      if (
        ctx.tenantId !== tenantId ||
        !ctx.executionOwner ||
        ctx.parentSessionId ||
        !ctx.rootRunId ||
        !ctx.assistantMessageId
      ) {
        return failTool('VIDEO_GENERATION_FAILED', '没有可交付视频的主会话。')
      }
      if (!ctx.currentToolCallId) {
        return failTool('VIDEO_GENERATION_FAILED', '缺少本轮工具调用编号，未提交视频生成请求。')
      }

      const raw = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>
      const prompt = optionalTrimmedString(raw.prompt, 32000)
      const firstFramePath = optionalTrimmedString(raw.firstFramePath, 4096)
      const lastFramePath = optionalTrimmedString(raw.lastFramePath, 4096)
      const useLastImage = raw.useLastImage === true
      const requestedOp = typeof raw.operation === 'string' ? raw.operation as VideoOperation : undefined

      try {
        throwIfAborted(ctx.signal)
        assertOwnedDispatch(ctx.executionOwner)

        const latest = await resolveDelegatedVideoConnection(tenantId, ref)
        if (!latest || latest.modelId !== connection.modelId || latest.baseUrl !== connection.baseUrl) {
          return failTool('VIDEO_GENERATION_FAILED', '当前默认视频模型已停用或发生变更，未发送视频生成请求。')
        }

        // Determine operation based on explicit args, attachments, and endpoint constraints.
        const strictEndpointOp = isStrictOfficialFalVideoEndpoint(latest.modelId)
          ? inferVideoOperationFromEndpoint(latest.modelId)
          : null

        let operation: VideoOperation
        if (requestedOp) {
          operation = requestedOp
        } else if (firstFramePath && lastFramePath) {
          operation = 'first-last-frame-to-video'
        } else if ((firstFramePath || useLastImage) && lastFramePath) {
          operation = 'first-last-frame-to-video'
        } else if (firstFramePath || useLastImage) {
          operation = 'image-to-video'
        } else if (strictEndpointOp) {
          operation = strictEndpointOp
        } else if (imageAttachments.length >= 2) {
          operation = 'first-last-frame-to-video'
        } else if (imageAttachments.length === 1) {
          operation = 'image-to-video'
        } else {
          operation = 'text-to-video'
        }

        const resolveSingleFrame = async (
          explicitPath: string | undefined,
          fallbackAttachmentIndex: number,
          allowLastGenerated: boolean,
        ): Promise<ImageReference | undefined> => {
          if (explicitPath) {
            const list = await resolveImageInputs(ctx, binding, imageAttachments, false, undefined, [explicitPath])
            return list[0]
          }
          if (allowLastGenerated && useLastImage) {
            return results.latestGeneratedImage(ctx)
          }
          const att = imageAttachments[fallbackAttachmentIndex]
          if (att) {
            const list = await resolveImageInputs(ctx, binding, [att], false)
            return list[0]
          }
          if (allowLastGenerated) {
            try {
              return await results.latestGeneratedImage(ctx)
            } catch {
              return undefined
            }
          }
          return undefined
        }

        const jobInputs: Array<{ port: 'first_frame' | 'last_frame'; assetId: string }> = []

        if (operation === 'image-to-video') {
          const first = await resolveSingleFrame(firstFramePath, 0, true)
          if (!first) {
            return failTool('VIDEO_GENERATION_FAILED', '图生视频需要首帧图片：请传入 firstFramePath、设置 useLastImage:true 或附上参考图。')
          }
          const ingested = await assets.ingestBuffer(first.bytes, {
            tenantId,
            sessionId: ctx.sessionId,
            kind: 'image',
            role: 'imported',
            name: first.name,
            mimeType: first.mimeType,
          })
          jobInputs.push({ port: 'first_frame', assetId: ingested.assetId })
        } else if (operation === 'first-last-frame-to-video') {
          const first = await resolveSingleFrame(firstFramePath, 0, useLastImage)
          const secondAttachmentIdx = firstFramePath || useLastImage ? 0 : 1
          const last = await resolveSingleFrame(lastFramePath, secondAttachmentIdx, false)
          if (!first || !last) {
            return failTool('VIDEO_GENERATION_FAILED', '首尾帧视频需要同时提供首帧和尾帧图片（firstFramePath 与 lastFramePath，或上传两张图片）。')
          }
          const ingestedFirst = await assets.ingestBuffer(first.bytes, {
            tenantId,
            sessionId: ctx.sessionId,
            kind: 'image',
            role: 'imported',
            name: first.name,
            mimeType: first.mimeType,
          })
          const ingestedLast = await assets.ingestBuffer(last.bytes, {
            tenantId,
            sessionId: ctx.sessionId,
            kind: 'image',
            role: 'imported',
            name: last.name,
            mimeType: last.mimeType,
          })
          jobInputs.push(
            { port: 'first_frame', assetId: ingestedFirst.assetId },
            { port: 'last_frame', assetId: ingestedLast.assetId },
          )
        } else if (!prompt) {
          return failTool('VIDEO_GENERATION_FAILED', '文生视频必须提供画面描述（prompt）。')
        }

        const params: Partial<VideoMediaConfig> = {}
        const duration = optionalTrimmedString(raw.duration, 64)
        if (duration) params.duration = duration
        const aspectRatio = optionalTrimmedString(raw.aspectRatio, 64)
        if (aspectRatio) params.aspectRatio = aspectRatio
        const resolution = optionalTrimmedString(raw.resolution, 64)
        if (resolution) params.resolution = resolution
        if (typeof raw.generateAudio === 'boolean') params.generateAudio = raw.generateAudio
        if (typeof raw.seed === 'number' && Number.isInteger(raw.seed)) params.seed = raw.seed

        const idempotencyKey = `chat-video:${ctx.rootRunId}:${ctx.currentToolCallId}`
        const job = await jobs.submit({
          tenantId,
          sessionId: ctx.sessionId,
          modelRecordId: latest.modelRecordId,
          operation,
          ...(prompt ? { prompt } : {}),
          ...(Object.keys(params).length ? { params } : {}),
          ...(jobInputs.length ? { inputs: jobInputs } : {}),
          idempotencyKey,
        })

        let finished
        try {
          finished = await jobs.waitForTerminal(tenantId, ctx.sessionId, job.jobId, VIDEO_WAIT_TIMEOUT_MS, ctx.signal)
        } catch (waitErr) {
          if (ctx.signal?.aborted) {
            await jobs.cancel(tenantId, ctx.sessionId, job.jobId).catch(() => {})
            throwIfAborted(ctx.signal)
          }
          throw waitErr
        }

        if (finished.status !== 'succeeded' || !finished.outputAssetId) {
          return failTool(
            finished.errorCode || 'VIDEO_GENERATION_FAILED',
            finished.errorMessage || `视频生成未完成（状态：${finished.status}）。请勿自动重复提交。`,
          )
        }

        const outputAsset = await assets.getById(tenantId, ctx.sessionId, finished.outputAssetId)
        if (!outputAsset) {
          return failTool('VIDEO_GENERATION_FAILED', '视频已生成但无法读取归档资产。')
        }

        const saved = await copyMediaAssetToWorkspace(ctx, binding, assets, outputAsset, '生成视频', '视频')
        const deliverableId = randomUUID()
        const deliverable: FinalResultItem = {
          id: deliverableId,
          assetId: deliverableId,
          name: path.basename(saved.absolutePath),
          path: saved.absolutePath,
          mimeType: outputAsset.mimeType,
          size: outputAsset.sizeBytes,
          sha256: outputAsset.sha256,
          kind: 'file',
          mediaAssetId: outputAsset.assetId,
          mediaJobId: finished.jobId,
          ...(ctx.currentToolCallId ? { toolCallId: ctx.currentToolCallId } : {}),
          ...(outputAsset.durationMs !== undefined ? { durationMs: outputAsset.durationMs } : {}),
          ...(outputAsset.width !== undefined ? { width: outputAsset.width } : {}),
          ...(outputAsset.height !== undefined ? { height: outputAsset.height } : {}),
        }
        const sourceChangeId = typeof saved.change.id === 'string' ? saved.change.id : null
        await results.appendGeneratedMedia(ctx, deliverable, sourceChangeId)
        await ctx.emitImageResult?.(await results.prepareMedia(ctx, ctx.assistantMessageId))

        return {
          success: true,
          output: JSON.stringify({
            path: saved.relativePath,
            absolutePath: saved.absolutePath,
            mediaAssetId: outputAsset.assetId,
            jobId: finished.jobId,
            operation,
            mimeType: outputAsset.mimeType,
            sizeBytes: outputAsset.sizeBytes,
            modelId: latest.modelId,
            message: '视频已生成并保存到工作区，已自动登记为本轮可播放成果，无需重复生成或再调用 deliver_files。',
          }),
          change: saved.change,
        }
      } catch (err) {
        throwIfAborted(ctx.signal)
        if (err instanceof MediaJobError || err instanceof ImageGenerationError) {
          return failTool('VIDEO_GENERATION_FAILED', err.message)
        }
        return failTool(
          'VIDEO_GENERATION_FAILED',
          err instanceof Error ? err.message : '视频生成失败，未自动重试，请检查默认视频模型服务及工作区。',
        )
      }
    },
  }
  trustedVideo.add(tool)
  return tool
}

export function createDelegatedAudioTtsTool(
  tenantId: string,
  ref: string,
  connection: DelegatedMediaConnection,
  binding: Readonly<WorkspaceBindingSnapshot>,
  deps: DelegatedMediaDeps = {},
): Tool {
  const jobs = deps.jobs ?? mediaJobs
  const assets = deps.assets ?? sessionMediaAssets
  const results = deps.results ?? finalResults

  const tool: Tool = {
    name: 'generate_audio',
    displayName: '生成配音',
    executionMode: 'serial',
    description:
      '用户要求将文字转为语音、生成配音或旁白音频时调用，使用当前默认配音模型直接合成音频并保存到工作区。调用完成后会自动登记为本轮可播放音频成果，无需再调用 deliver_files。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: {
          type: 'string',
          minLength: 1,
          maxLength: 20000,
          description: '需要朗读合成语音的文本内容。',
        },
        voiceId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description: '可选，覆盖模型默认配置的音色 ID。',
        },
        languageCode: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          description: '可选，语言代码（如 zh、en）。',
        },
        speed: {
          type: 'number',
          minimum: 0.1,
          maximum: 4,
          description: '可选，语速倍率（0.1 至 4.0）。',
        },
        outputFormat: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: '可选，音频输出格式（如 mp3_44100_128）。',
        },
      },
    },
    async execute(input: unknown, ctx: AgentContext): Promise<ToolResult> {
      if (
        ctx.tenantId !== tenantId ||
        !ctx.executionOwner ||
        ctx.parentSessionId ||
        !ctx.rootRunId ||
        !ctx.assistantMessageId
      ) {
        return failTool('AUDIO_GENERATION_FAILED', '没有可交付音频的主会话。')
      }
      if (!ctx.currentToolCallId) {
        return failTool('AUDIO_GENERATION_FAILED', '缺少本轮工具调用编号，未提交配音请求。')
      }
      const raw = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>
      const text = optionalTrimmedString(raw.text, 20000)
      if (!text) return failTool('AUDIO_GENERATION_FAILED', '请提供要合成配音的文本内容（text）。')

      try {
        throwIfAborted(ctx.signal)
        assertOwnedDispatch(ctx.executionOwner)

        const latest = await resolveDelegatedAudioTtsConnection(tenantId, ref)
        if (!latest || latest.modelId !== connection.modelId || latest.baseUrl !== connection.baseUrl) {
          return failTool('AUDIO_GENERATION_FAILED', '当前默认配音模型已停用或发生变更，未发送配音请求。')
        }

        const params: Partial<AudioMediaConfig> = {}
        const voiceId = optionalTrimmedString(raw.voiceId, 128)
        if (voiceId) params.voiceId = voiceId
        const languageCode = optionalTrimmedString(raw.languageCode, 32)
        if (languageCode) params.languageCode = languageCode
        const outputFormat = optionalTrimmedString(raw.outputFormat, 64)
        if (outputFormat) params.outputFormat = outputFormat
        if (typeof raw.speed === 'number' && Number.isFinite(raw.speed)) params.speed = raw.speed

        const idempotencyKey = `chat-audio-tts:${ctx.rootRunId}:${ctx.currentToolCallId}`
        const job = await jobs.submit({
          tenantId,
          sessionId: ctx.sessionId,
          modelRecordId: latest.modelRecordId,
          operation: 'text-to-speech',
          prompt: text,
          ...(Object.keys(params).length ? { params } : {}),
          idempotencyKey,
        })

        let finished
        try {
          finished = await jobs.waitForTerminal(tenantId, ctx.sessionId, job.jobId, AUDIO_WAIT_TIMEOUT_MS, ctx.signal)
        } catch (waitErr) {
          if (ctx.signal?.aborted) {
            await jobs.cancel(tenantId, ctx.sessionId, job.jobId).catch(() => {})
            throwIfAborted(ctx.signal)
          }
          throw waitErr
        }

        if (finished.status !== 'succeeded' || !finished.outputAssetId) {
          return failTool(
            finished.errorCode || 'AUDIO_GENERATION_FAILED',
            finished.errorMessage || `配音生成未完成（状态：${finished.status}）。`,
          )
        }

        const outputAsset = await assets.getById(tenantId, ctx.sessionId, finished.outputAssetId)
        if (!outputAsset) {
          return failTool('AUDIO_GENERATION_FAILED', '配音已生成但无法读取归档资产。')
        }

        const saved = await copyMediaAssetToWorkspace(ctx, binding, assets, outputAsset, '生成音频', '配音')
        const deliverableId = randomUUID()
        const deliverable: FinalResultItem = {
          id: deliverableId,
          assetId: deliverableId,
          name: path.basename(saved.absolutePath),
          path: saved.absolutePath,
          mimeType: outputAsset.mimeType,
          size: outputAsset.sizeBytes,
          sha256: outputAsset.sha256,
          kind: 'file',
          mediaAssetId: outputAsset.assetId,
          mediaJobId: finished.jobId,
          ...(ctx.currentToolCallId ? { toolCallId: ctx.currentToolCallId } : {}),
          ...(outputAsset.durationMs !== undefined ? { durationMs: outputAsset.durationMs } : {}),
        }
        const sourceChangeId = typeof saved.change.id === 'string' ? saved.change.id : null
        await results.appendGeneratedMedia(ctx, deliverable, sourceChangeId)
        await ctx.emitImageResult?.(await results.prepareMedia(ctx, ctx.assistantMessageId))

        return {
          success: true,
          output: JSON.stringify({
            path: saved.relativePath,
            absolutePath: saved.absolutePath,
            mediaAssetId: outputAsset.assetId,
            jobId: finished.jobId,
            mimeType: outputAsset.mimeType,
            sizeBytes: outputAsset.sizeBytes,
            modelId: latest.modelId,
            message: '配音音频已生成并保存到工作区，已自动登记为本轮可播放成果，无需再调用 deliver_files。',
          }),
          change: saved.change,
        }
      } catch (err) {
        throwIfAborted(ctx.signal)
        if (err instanceof MediaJobError) {
          return failTool('AUDIO_GENERATION_FAILED', err.message)
        }
        return failTool(
          'AUDIO_GENERATION_FAILED',
          err instanceof Error ? err.message : '配音生成失败，请检查默认配音模型配置及工作区。',
        )
      }
    },
  }
  trustedAudioTts.add(tool)
  return tool
}

export function createDelegatedAudioMusicTool(
  tenantId: string,
  ref: string,
  connection: DelegatedMediaConnection,
  binding: Readonly<WorkspaceBindingSnapshot>,
  deps: DelegatedMediaDeps = {},
): Tool {
  const jobs = deps.jobs ?? mediaJobs
  const assets = deps.assets ?? sessionMediaAssets
  const results = deps.results ?? finalResults

  const tool: Tool = {
    name: 'generate_music',
    displayName: '生成音乐',
    executionMode: 'serial',
    description:
      '用户要求生成音乐、歌曲、配乐或 BGM 音频时调用，使用当前默认音乐模型生成纯音频文件并保存到工作区。调用完成后会自动登记为本轮可播放音频成果，无需再调用 deliver_files。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['prompt'],
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          maxLength: 8000,
          description: '音乐风格提示词（曲风、BPM、调性、乐器配器、人声音色、氛围与情绪等）。',
        },
        lyrics: {
          type: 'string',
          maxLength: 16000,
          description: '可选，带段落标签（如 [Verse]、[Chorus]）的歌词；纯器乐可省略或按模型需要传入 [Instrumental]。',
        },
        duration: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: '可选，目标时长（如 "10s"、"30s"、"60s" 或秒数字符串 "10"）。',
        },
        outputFormat: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: '可选，音频输出格式（如 mp3、wav、flac）。',
        },
        seed: {
          type: 'integer',
          minimum: 0,
          maximum: 2147483647,
          description: '可选，随机种子。',
        },
      },
    },
    async execute(input: unknown, ctx: AgentContext): Promise<ToolResult> {
      if (
        ctx.tenantId !== tenantId ||
        !ctx.executionOwner ||
        ctx.parentSessionId ||
        !ctx.rootRunId ||
        !ctx.assistantMessageId
      ) {
        return failTool('MUSIC_GENERATION_FAILED', '没有可交付音乐的主会话。')
      }
      if (!ctx.currentToolCallId) {
        return failTool('MUSIC_GENERATION_FAILED', '缺少本轮工具调用编号，未提交音乐生成请求。')
      }
      const raw = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>
      const prompt = optionalTrimmedString(raw.prompt, 8000)
      const lyrics = optionalTrimmedString(raw.lyrics, 16000)
      if (!prompt && !lyrics) {
        return failTool('MUSIC_GENERATION_FAILED', '请提供音乐风格提示词（prompt）或歌词（lyrics）。')
      }

      try {
        throwIfAborted(ctx.signal)
        assertOwnedDispatch(ctx.executionOwner)

        const latest = await resolveDelegatedAudioMusicConnection(tenantId, ref)
        if (!latest || latest.modelId !== connection.modelId || latest.baseUrl !== connection.baseUrl) {
          return failTool('MUSIC_GENERATION_FAILED', '当前默认音乐模型已停用或发生变更，未发送音乐生成请求。')
        }

        const params: Partial<AudioMediaConfig> & { lyrics?: string } = {}
        if (lyrics) params.lyrics = lyrics
        const duration = typeof raw.duration === 'number' && Number.isFinite(raw.duration) && raw.duration > 0
          ? String(raw.duration)
          : optionalTrimmedString(raw.duration, 64)
        if (duration) params.duration = duration
        const outputFormat = optionalTrimmedString(raw.outputFormat, 64)
        if (outputFormat) params.outputFormat = outputFormat
        if (typeof raw.seed === 'number' && Number.isInteger(raw.seed) && raw.seed >= 0 && raw.seed <= 2147483647) {
          params.seed = raw.seed
        }

        const idempotencyKey = `chat-audio-music:${ctx.rootRunId}:${ctx.currentToolCallId}`
        const job = await jobs.submit({
          tenantId,
          sessionId: ctx.sessionId,
          modelRecordId: latest.modelRecordId,
          operation: 'text-to-music',
          ...(prompt ? { prompt } : {}),
          ...(Object.keys(params).length ? { params } : {}),
          idempotencyKey,
        })

        let finished
        try {
          finished = await jobs.waitForTerminal(tenantId, ctx.sessionId, job.jobId, MUSIC_WAIT_TIMEOUT_MS, ctx.signal)
        } catch (waitErr) {
          if (ctx.signal?.aborted) {
            await jobs.cancel(tenantId, ctx.sessionId, job.jobId).catch(() => {})
            throwIfAborted(ctx.signal)
          }
          throw waitErr
        }

        if (finished.status !== 'succeeded' || !finished.outputAssetId) {
          return failTool(
            finished.errorCode || 'MUSIC_GENERATION_FAILED',
            finished.errorMessage || `音乐生成未完成（状态：${finished.status}）。`,
          )
        }

        const outputAsset = await assets.getById(tenantId, ctx.sessionId, finished.outputAssetId)
        if (!outputAsset) {
          return failTool('MUSIC_GENERATION_FAILED', '音乐已生成但无法读取归档资产。')
        }

        const saved = await copyMediaAssetToWorkspace(ctx, binding, assets, outputAsset, '生成音频', '音乐')
        const deliverableId = randomUUID()
        const deliverable: FinalResultItem = {
          id: deliverableId,
          assetId: deliverableId,
          name: path.basename(saved.absolutePath),
          path: saved.absolutePath,
          mimeType: outputAsset.mimeType,
          size: outputAsset.sizeBytes,
          sha256: outputAsset.sha256,
          kind: 'file',
          mediaAssetId: outputAsset.assetId,
          mediaJobId: finished.jobId,
          ...(ctx.currentToolCallId ? { toolCallId: ctx.currentToolCallId } : {}),
          ...(outputAsset.durationMs !== undefined ? { durationMs: outputAsset.durationMs } : {}),
        }
        const sourceChangeId = typeof saved.change.id === 'string' ? saved.change.id : null
        await results.appendGeneratedMedia(ctx, deliverable, sourceChangeId)
        await ctx.emitImageResult?.(await results.prepareMedia(ctx, ctx.assistantMessageId))

        return {
          success: true,
          output: JSON.stringify({
            path: saved.relativePath,
            absolutePath: saved.absolutePath,
            mediaAssetId: outputAsset.assetId,
            jobId: finished.jobId,
            mimeType: outputAsset.mimeType,
            sizeBytes: outputAsset.sizeBytes,
            ...(outputAsset.durationMs !== undefined ? { durationMs: outputAsset.durationMs } : {}),
            modelId: latest.modelId,
            message: '音乐音频已生成并保存到工作区，已自动登记为本轮可播放成果，无需再调用 deliver_files。',
          }),
          change: saved.change,
        }
      } catch (err) {
        throwIfAborted(ctx.signal)
        if (err instanceof MediaJobError) {
          return failTool('MUSIC_GENERATION_FAILED', err.message)
        }
        return failTool(
          'MUSIC_GENERATION_FAILED',
          err instanceof Error ? err.message : '音乐生成失败，请检查默认音乐模型配置及工作区。',
        )
      }
    },
  }
  trustedAudioMusic.add(tool)
  return tool
}

export function createDelegatedAudioTranscriptionTool(
  tenantId: string,
  ref: string,
  connection: DelegatedMediaConnection,
  binding: Readonly<WorkspaceBindingSnapshot>,
  attachments: readonly ChatAttachmentInput[] = [],
  deps: DelegatedMediaDeps = {},
): Tool {
  const jobs = deps.jobs ?? mediaJobs
  const assets = deps.assets ?? sessionMediaAssets
  const audioAttachments = attachments.filter(isSupportedAudioAttachment)

  const tool: Tool = {
    name: 'transcribe_audio',
    displayName: '音频转写',
    executionMode: 'serial',
    description:
      '用户要求将音频文件转为文字或字幕（SRT/时间戳）时调用，使用当前默认转写模型处理工作区内的音频文件或本轮上传的音频附件。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        audioPath: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          description: '工作区内的音频文件路径（支持 mp3/wav/m4a/aac/ogg/flac，不超过 25 MiB）。省略时默认取本轮上传的第一个音频附件。',
        },
        languageCode: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          description: '可选，音频语言代码（如 zh、en）。',
        },
        timestamps: {
          type: 'boolean',
          description: '可选，是否返回分段时间戳与 SRT 字幕（默认 true）。',
        },
        responseFormat: {
          type: 'string',
          enum: ['json', 'verbose_json', 'srt', 'vtt'],
          description: '可选，上游返回格式。',
        },
      },
    },
    async execute(input: unknown, ctx: AgentContext): Promise<ToolResult> {
      if (
        ctx.tenantId !== tenantId ||
        !ctx.executionOwner ||
        ctx.parentSessionId ||
        !ctx.rootRunId ||
        !ctx.assistantMessageId
      ) {
        return failTool('AUDIO_TRANSCRIPTION_FAILED', '没有可执行音频转写的主会话。')
      }
      if (!ctx.currentToolCallId) {
        return failTool('AUDIO_TRANSCRIPTION_FAILED', '缺少本轮工具调用编号，未提交转写请求。')
      }
      const raw = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>
      const requestedPath = optionalTrimmedString(raw.audioPath, 4096) ?? audioAttachments[0]?.name?.trim()
      if (!requestedPath) {
        return failTool('AUDIO_TRANSCRIPTION_FAILED', '请提供要转写的音频文件路径（audioPath），或在本轮消息中附上音频文件。')
      }

      try {
        throwIfAborted(ctx.signal)
        assertOwnedDispatch(ctx.executionOwner)

        const latest = await resolveDelegatedAudioTranscriptionConnection(tenantId, ref)
        if (!latest || latest.modelId !== connection.modelId || latest.baseUrl !== connection.baseUrl) {
          return failTool('AUDIO_TRANSCRIPTION_FAILED', '当前默认转写模型已停用或发生变更，未发送转写请求。')
        }

        const { asset: inputAsset, canonicalPath } = await ingestWorkspaceAudioFile(ctx, binding, assets, requestedPath)

        const params: Partial<AudioMediaConfig> = {}
        const languageCode = optionalTrimmedString(raw.languageCode, 32)
        if (languageCode) params.languageCode = languageCode
        if (typeof raw.timestamps === 'boolean') params.timestamps = raw.timestamps
        const responseFormat = optionalTrimmedString(raw.responseFormat, 64)
        if (responseFormat) params.responseFormat = responseFormat

        const idempotencyKey = `chat-audio-stt:${ctx.rootRunId}:${ctx.currentToolCallId}`
        const job = await jobs.submit({
          tenantId,
          sessionId: ctx.sessionId,
          modelRecordId: latest.modelRecordId,
          operation: 'audio-transcription',
          inputs: [{ port: 'audio_source', assetId: inputAsset.assetId }],
          ...(Object.keys(params).length ? { params } : {}),
          idempotencyKey,
        })

        let finished
        try {
          finished = await jobs.waitForTerminal(tenantId, ctx.sessionId, job.jobId, AUDIO_WAIT_TIMEOUT_MS, ctx.signal)
        } catch (waitErr) {
          if (ctx.signal?.aborted) {
            await jobs.cancel(tenantId, ctx.sessionId, job.jobId).catch(() => {})
            throwIfAborted(ctx.signal)
          }
          throw waitErr
        }

        if (finished.status !== 'succeeded') {
          return failTool(
            finished.errorCode || 'AUDIO_TRANSCRIPTION_FAILED',
            finished.errorMessage || `音频转写未完成（状态：${finished.status}）。`,
          )
        }

        return {
          success: true,
          output: JSON.stringify({
            text: finished.outputText ?? '',
            ...(finished.outputSegments?.length ? { segments: finished.outputSegments } : {}),
            ...(finished.outputSubtitles ? { subtitles: finished.outputSubtitles } : {}),
            jobId: finished.jobId,
            sourcePath: canonicalPath,
            modelId: latest.modelId,
          }),
        }
      } catch (err) {
        throwIfAborted(ctx.signal)
        if (err instanceof MediaJobError) {
          return failTool('AUDIO_TRANSCRIPTION_FAILED', err.message)
        }
        return failTool(
          'AUDIO_TRANSCRIPTION_FAILED',
          err instanceof Error ? err.message : '音频转写失败，请检查默认转写模型配置及音频文件。',
        )
      }
    },
  }
  trustedAudioTranscription.add(tool)
  return tool
}
