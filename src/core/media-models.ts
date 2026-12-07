import { modelKindOf, type ModelKind } from './model-kind.js'

export type VideoProtocol = 'fal-queue'
export type AudioProtocol = 'elevenlabs-tts' | 'openai-audio-transcription' | 'fal-queue'
export type ImageProtocol = 'openai-images' | 'openai-responses'
export type MediaProtocol = VideoProtocol | AudioProtocol | ImageProtocol

export type VideoOperation = 'image-to-video' | 'text-to-video' | 'first-last-frame-to-video'
export type AudioOperation = 'text-to-speech' | 'audio-transcription' | 'text-to-music'
export type MediaOperation = VideoOperation | AudioOperation

export type VideoDuration = string
export type VideoAspectRatio = string
export type VideoResolution = string
export type AudioOutputFormat = string
export type AudioTranscriptionFormat = string
export type ImageSizeOption = string

export interface VideoMediaConfig {
  protocol: VideoProtocol
  operation: VideoOperation
  duration?: VideoDuration
  aspectRatio?: VideoAspectRatio
  resolution?: VideoResolution
  generateAudio?: boolean
  seed?: number
  extraParams?: Record<string, unknown>
}

export interface AudioMediaConfig {
  protocol: AudioProtocol
  operation: AudioOperation
  voiceId?: string
  outputFormat?: AudioOutputFormat
  languageCode?: string
  speed?: number
  responseFormat?: AudioTranscriptionFormat
  timestamps?: boolean
  duration?: VideoDuration
  seed?: number
  extraParams?: Record<string, unknown>
}

export interface ImageMediaConfig {
  aspectRatio?: string
  size?: ImageSizeOption
  quality?: string
  seed?: number
  extraParams?: Record<string, unknown>
}

export interface DeclaredMediaOperationProfile {
  operation: string
  durations?: VideoDuration[]
  aspectRatios?: VideoAspectRatio[]
  resolutions?: VideoResolution[]
  supportsGenerateAudio?: boolean
  supportsSeed?: boolean
  requiredInputs?: string[]
  outputFormats?: AudioOutputFormat[]
  responseFormats?: AudioTranscriptionFormat[]
  supportsTimestamps?: boolean
  imageSizes?: ImageSizeOption[]
  imageQualities?: string[]
  imageAspectRatios?: string[]
}

export interface DeclaredMediaCapabilities {
  kind: ModelKind
  protocol?: string
  operations: DeclaredMediaOperationProfile[]
}

export const VIDEO_OPERATION_CONSTRAINTS: Record<
  VideoOperation,
  {
    durations: VideoDuration[]
    aspectRatios: VideoAspectRatio[]
    resolutions: VideoResolution[]
    supportsGenerateAudio: boolean
    supportsSeed: boolean
    requiredInputs: Array<'first_frame' | 'last_frame'>
  }
> = {
  'image-to-video': {
    durations: ['4s', '6s', '8s'],
    aspectRatios: ['16:9', '9:16', 'auto'],
    resolutions: ['720p', '1080p'],
    supportsGenerateAudio: true,
    supportsSeed: true,
    requiredInputs: ['first_frame'],
  },
  'text-to-video': {
    durations: ['4s', '6s', '8s'],
    aspectRatios: ['16:9', '9:16'],
    resolutions: ['720p', '1080p'],
    supportsGenerateAudio: true,
    supportsSeed: true,
    requiredInputs: [],
  },
  'first-last-frame-to-video': {
    durations: ['4s', '6s', '8s'],
    aspectRatios: ['16:9', '9:16', 'auto'],
    resolutions: ['720p', '1080p'],
    supportsGenerateAudio: true,
    supportsSeed: true,
    requiredInputs: ['first_frame', 'last_frame'],
  },
}

export type MediaModelConfig = VideoMediaConfig | AudioMediaConfig | ImageMediaConfig

export class MediaModelConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MediaModelConfigError'
  }
}

const VIDEO_PROTOCOLS = new Set<VideoProtocol>(['fal-queue'])
const VIDEO_OPERATIONS = new Set<VideoOperation>(['image-to-video', 'text-to-video', 'first-last-frame-to-video'])
const AUDIO_PROTOCOLS = new Set<AudioProtocol>(['elevenlabs-tts', 'openai-audio-transcription', 'fal-queue'])

const FORBIDDEN_EXTRA_PARAM_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'api_key',
  'apikey',
  'authorization',
  'xi-api-key',
  'image_url',
  'first_frame_url',
  'last_frame_url',
  'file',
])
const MAX_EXTRA_PARAMS_KEYS = 32
const MAX_EXTRA_PARAMS_DEPTH = 4
const MAX_EXTRA_PARAMS_BYTES = 16 * 1024

function sanitizeExtraParamValue(value: unknown, depth: number, label: string): unknown {
  if (depth > MAX_EXTRA_PARAMS_DEPTH) {
    throw new MediaModelConfigError(`${label} 嵌套层级不能超过 ${MAX_EXTRA_PARAMS_DEPTH} 层。`)
  }
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new MediaModelConfigError(`${label} 不能包含无效数字。`)
    return value
  }
  if (typeof value === 'string') {
    if (value.length > 4096 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
      throw new MediaModelConfigError(`${label} 字符串过长或包含非法控制字符。`)
    }
    return value
  }
  if (Array.isArray(value)) {
    if (value.length > 64) throw new MediaModelConfigError(`${label} 数组长度不能超过 64。`)
    return value.map((item, idx) => sanitizeExtraParamValue(item, depth + 1, `${label}[${idx}]`))
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
    if (entries.length > MAX_EXTRA_PARAMS_KEYS) {
      throw new MediaModelConfigError(`${label} 字段数量不能超过 ${MAX_EXTRA_PARAMS_KEYS} 个。`)
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of entries) {
      if (!k || k.length > 128 || /[\u0000-\u001f\u007f]/u.test(k)) {
        throw new MediaModelConfigError(`${label} 包含无效键名。`)
      }
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
        throw new MediaModelConfigError(`${label} 不允许使用保留键名 ${k}。`)
      }
      if (v === undefined) continue
      out[k] = sanitizeExtraParamValue(v, depth + 1, `${label}.${k}`)
    }
    return out
  }
  throw new MediaModelConfigError(`${label} 仅支持 JSON 基本类型、数组和普通对象。`)
}

export function checkedExtraParams(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined
  if (!isPlainObject(value)) {
    throw new MediaModelConfigError('自定义额外参数（extraParams）必须是 JSON 对象。')
  }
  const entries = Object.entries(value)
  if (!entries.length) return undefined
  if (entries.length > MAX_EXTRA_PARAMS_KEYS) {
    throw new MediaModelConfigError(`自定义额外参数字段数量不能超过 ${MAX_EXTRA_PARAMS_KEYS} 个。`)
  }
  const out: Record<string, unknown> = {}
  for (const [key, raw] of entries) {
    if (!key || key.length > 128 || /[\u0000-\u001f\u007f]/u.test(key)) {
      throw new MediaModelConfigError('自定义额外参数键名无效。')
    }
    if (FORBIDDEN_EXTRA_PARAM_KEYS.has(key.toLowerCase())) {
      throw new MediaModelConfigError(`自定义额外参数不允许覆盖保留字段：${key}`)
    }
    if (raw === undefined) continue
    out[key] = sanitizeExtraParamValue(raw, 1, `extraParams.${key}`)
  }
  if (!Object.keys(out).length) return undefined
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_EXTRA_PARAMS_BYTES) {
    throw new MediaModelConfigError('自定义额外参数序列化体积不能超过 16 KiB。')
  }
  return out
}

function optionalCleanToken(value: unknown, maxLen: number, label: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new MediaModelConfigError(`${label} 必须是字符串。`)
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (trimmed.length > maxLen || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
    throw new MediaModelConfigError(`${label} 长度须为 1–${maxLen} 个字符且不含控制字符。`)
  }
  return trimmed
}

export function isStrictOfficialFalVideoEndpoint(modelId: string): boolean {
  return /^fal-ai\//i.test(modelId.trim())
}

export function inferVideoOperationFromEndpoint(modelId: string): VideoOperation | null {
  const lower = modelId.trim().toLowerCase()
  if (lower.includes('first-last-frame')) return 'first-last-frame-to-video'
  if (lower.includes('image-to-video')) return 'image-to-video'
  if (lower.includes('text-to-video') || /(?:^|\/)veo3\.1$/.test(lower)) return 'text-to-video'
  return null
}

export function getDeclaredMediaCapabilities(model: {
  modelId: string
  modelKind?: unknown
  provider?: string
  imageHostModel?: string | null
  mediaConfig?: MediaModelConfig | null
}): DeclaredMediaCapabilities | null {
  const kind = modelKindOf(model)
  if (kind === 'chat') return null
  if (kind === 'video') {
    const inferred = inferVideoOperationFromEndpoint(model.modelId)
    const ops: VideoOperation[] = inferred && isStrictOfficialFalVideoEndpoint(model.modelId)
      ? [inferred]
      : ['image-to-video', 'text-to-video', 'first-last-frame-to-video']
    return {
      kind: 'video',
      protocol: 'fal-queue',
      operations: ops.map(operation => ({
        operation,
        ...VIDEO_OPERATION_CONSTRAINTS[operation],
      })),
    }
  }
  if (kind === 'audio') {
    const cfg = (model.mediaConfig && 'protocol' in model.mediaConfig
      ? model.mediaConfig
      : defaultAudioConfig(model.provider ?? '', model.modelId)) as AudioMediaConfig
    if (cfg.protocol === 'openai-audio-transcription') {
      return {
        kind: 'audio',
        protocol: 'openai-audio-transcription',
        operations: [{
          operation: 'audio-transcription',
          requiredInputs: ['audio_source'],
          responseFormats: ['json', 'verbose_json', 'srt', 'vtt'],
          supportsTimestamps: true,
        }],
      }
    }
    if (cfg.protocol === 'fal-queue') {
      return {
        kind: 'audio',
        protocol: 'fal-queue',
        operations: [{
          operation: 'text-to-music',
          durations: ['10s', '30s', '60s'],
          outputFormats: ['mp3', 'wav', 'flac'],
          supportsSeed: true,
        }],
      }
    }
    return {
      kind: 'audio',
      protocol: 'elevenlabs-tts',
      operations: [{
        operation: 'text-to-speech',
        outputFormats: ['mp3_44100_128', 'wav_44100'],
      }],
    }
  }
  return {
    kind: 'image',
    protocol: model.imageHostModel ? 'openai-responses' : 'openai-images',
    operations: [
      {
        operation: 'text-to-image',
        imageSizes: ['auto', '1024x1024', '1536x1024', '1024x1536'],
        imageQualities: ['auto', 'low', 'medium', 'high'],
        imageAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
        supportsSeed: false,
      },
      {
        operation: 'image-edit',
        imageSizes: ['auto', '1024x1024', '1536x1024', '1024x1536'],
        imageQualities: ['auto', 'low', 'medium', 'high'],
        imageAspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
        requiredInputs: ['base_image'],
        supportsSeed: false,
      },
    ],
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype)
}

export function defaultVideoConfig(modelId: string): VideoMediaConfig {
  const operation: VideoOperation = inferVideoOperationFromEndpoint(modelId) ?? 'image-to-video'
  return {
    protocol: 'fal-queue',
    operation,
    duration: '4s',
    aspectRatio: '16:9',
    resolution: '720p',
    generateAudio: false,
  }
}

export function defaultAudioConfig(provider: string, modelId: string): AudioMediaConfig {
  const isMusic = provider === 'fal' || /music|ace-step|cassetteai|suno|udio/i.test(modelId)
  if (isMusic) {
    return {
      protocol: 'fal-queue',
      operation: 'text-to-music',
    }
  }
  const isTranscription = provider === 'openai' || /whisper|transcribe/i.test(modelId)
  if (isTranscription) {
    return {
      protocol: 'openai-audio-transcription',
      operation: 'audio-transcription',
      responseFormat: 'verbose_json',
      timestamps: true,
    }
  }
  return {
    protocol: 'elevenlabs-tts',
    operation: 'text-to-speech',
    outputFormat: 'mp3_44100_128',
  }
}

export function checkedMediaConfig(
  model: { modelId: string; modelKind?: unknown; provider?: string },
  value: unknown,
): MediaModelConfig | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  const kind: ModelKind = modelKindOf(model)
  if (kind === 'chat') {
    throw new MediaModelConfigError('对话模型不能配置媒体参数（mediaConfig）。')
  }
  if (!isPlainObject(value)) {
    throw new MediaModelConfigError('mediaConfig 必须是对象或 null。')
  }

  if (kind === 'video') {
    const allowed = new Set(['protocol', 'operation', 'duration', 'aspectRatio', 'resolution', 'generateAudio', 'seed', 'extraParams'])
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) throw new MediaModelConfigError(`未知的视频模型配置项：${key}`)
    }
    const protocol = (value.protocol ?? 'fal-queue') as VideoProtocol
    if (!VIDEO_PROTOCOLS.has(protocol)) {
      throw new MediaModelConfigError('视频模型协议当前仅支持 fal-queue。')
    }
    const inferredOp = inferVideoOperationFromEndpoint(model.modelId)
    const operation = (value.operation ?? inferredOp ?? 'image-to-video') as VideoOperation
    if (!VIDEO_OPERATIONS.has(operation)) {
      throw new MediaModelConfigError('视频模型任务类型必须是 image-to-video、text-to-video 或 first-last-frame-to-video。')
    }
    if (inferredOp && inferredOp !== operation && isStrictOfficialFalVideoEndpoint(model.modelId)) {
      throw new MediaModelConfigError(`端点 ${model.modelId} 仅支持 ${inferredOp} 任务，与所选任务 ${operation} 不匹配。`)
    }
    const result: VideoMediaConfig = { protocol, operation }
    const duration = optionalCleanToken(value.duration, 64, '视频时长')
    if (duration !== undefined) result.duration = duration
    const aspectRatio = optionalCleanToken(value.aspectRatio, 64, '视频画幅')
    if (aspectRatio !== undefined) result.aspectRatio = aspectRatio
    const resolution = optionalCleanToken(value.resolution, 64, '视频清晰度')
    if (resolution !== undefined) result.resolution = resolution
    if (value.generateAudio !== undefined && value.generateAudio !== null) {
      if (typeof value.generateAudio !== 'boolean') {
        throw new MediaModelConfigError('generateAudio 必须是布尔值。')
      }
      result.generateAudio = value.generateAudio
    }
    if (value.seed !== undefined && value.seed !== null && value.seed !== '') {
      if (typeof value.seed !== 'number' || !Number.isInteger(value.seed) || value.seed < 0 || value.seed > 2147483647) {
        throw new MediaModelConfigError('视频 seed 必须是 0 至 2147483647 之间的整数。')
      }
      result.seed = value.seed
    }
    const extraParams = checkedExtraParams(value.extraParams)
    if (extraParams) result.extraParams = extraParams
    return result
  }

  if (kind === 'audio') {
    const allowed = new Set([
      'protocol', 'operation', 'voiceId', 'outputFormat', 'languageCode', 'speed',
      'responseFormat', 'timestamps', 'duration', 'seed', 'extraParams',
    ])
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) throw new MediaModelConfigError(`未知的音频模型配置项：${key}`)
    }
    const protocol = (value.protocol ?? defaultAudioConfig(model.provider ?? '', model.modelId).protocol) as AudioProtocol
    if (!AUDIO_PROTOCOLS.has(protocol)) {
      throw new MediaModelConfigError('音频模型协议仅支持 elevenlabs-tts、openai-audio-transcription 或 fal-queue。')
    }
    const expectedOp: AudioOperation =
      protocol === 'elevenlabs-tts'
        ? 'text-to-speech'
        : protocol === 'fal-queue'
          ? 'text-to-music'
          : 'audio-transcription'
    const operation = (value.operation ?? expectedOp) as AudioOperation
    if (operation !== expectedOp) {
      throw new MediaModelConfigError(`协议 ${protocol} 仅支持 ${expectedOp} 任务。`)
    }
    const result: AudioMediaConfig = { protocol, operation }
    if (protocol === 'elevenlabs-tts') {
      const voiceId = optionalCleanToken(value.voiceId, 128, 'voiceId')
      if (voiceId !== undefined) result.voiceId = voiceId
      const outputFormat = optionalCleanToken(value.outputFormat, 64, '音频输出格式')
      if (outputFormat !== undefined) result.outputFormat = outputFormat
      const languageCode = optionalCleanToken(value.languageCode, 32, 'languageCode')
      if (languageCode !== undefined) result.languageCode = languageCode
      if (value.speed !== undefined && value.speed !== null && value.speed !== '') {
        if (typeof value.speed !== 'number' || !Number.isFinite(value.speed) || value.speed < 0.1 || value.speed > 4) {
          throw new MediaModelConfigError('语速须为 0.1 至 4.0 之间的有效数字。')
        }
        result.speed = Math.round(value.speed * 100) / 100
      }
    } else if (protocol === 'fal-queue') {
      const duration = optionalCleanToken(
        typeof value.duration === 'number' && Number.isFinite(value.duration) ? String(value.duration) : value.duration,
        64,
        '音乐时长',
      )
      if (duration !== undefined) result.duration = duration
      const outputFormat = optionalCleanToken(value.outputFormat, 64, '音频输出格式')
      if (outputFormat !== undefined) result.outputFormat = outputFormat
      if (value.seed !== undefined && value.seed !== null && value.seed !== '') {
        if (typeof value.seed !== 'number' || !Number.isInteger(value.seed) || value.seed < 0 || value.seed > 2147483647) {
          throw new MediaModelConfigError('音乐 seed 必须是 0 至 2147483647 之间的整数。')
        }
        result.seed = value.seed
      }
    } else {
      const languageCode = optionalCleanToken(value.languageCode, 32, 'languageCode')
      if (languageCode !== undefined) result.languageCode = languageCode
      const responseFormat = optionalCleanToken(value.responseFormat, 64, '音频转写输出格式')
      if (responseFormat !== undefined) result.responseFormat = responseFormat
      if (value.timestamps !== undefined && value.timestamps !== null) {
        if (typeof value.timestamps !== 'boolean') {
          throw new MediaModelConfigError('timestamps 必须是布尔值。')
        }
        result.timestamps = value.timestamps
      }
    }
    const extraParams = checkedExtraParams(value.extraParams)
    if (extraParams) result.extraParams = extraParams
    return result
  }

  // kind === 'image'
  const allowed = new Set(['aspectRatio', 'size', 'quality', 'seed', 'extraParams'])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new MediaModelConfigError(`未知的图像模型配置项：${key}`)
  }
  const result: ImageMediaConfig = {}
  const aspectRatio = optionalCleanToken(value.aspectRatio, 64, '图像画幅')
  if (aspectRatio !== undefined) result.aspectRatio = aspectRatio
  const size = optionalCleanToken(value.size, 64, '图像尺寸')
  if (size !== undefined) result.size = size
  const quality = optionalCleanToken(value.quality, 64, '图像画质')
  if (quality !== undefined) result.quality = quality
  if (value.seed !== undefined && value.seed !== null && value.seed !== '') {
    if (typeof value.seed !== 'number' || !Number.isInteger(value.seed) || value.seed < 0 || value.seed > 2147483647) {
      throw new MediaModelConfigError('图像 seed 必须是 0 至 2147483647 之间的整数。')
    }
    result.seed = value.seed
  }
  const extraParams = checkedExtraParams(value.extraParams)
  if (extraParams) result.extraParams = extraParams
  return Object.keys(result).length ? result : null
}

export interface MediaVoiceOption {
  voiceId: string
  name: string
  category?: string
}

export interface MediaProbeResult {
  success: boolean
  verification: 'media-metadata' | 'voices-list' | 'unverified'
  latency?: number
  voices?: MediaVoiceOption[]
  error?: string
}

function stripTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

async function boundedJson(response: Response, limit: number): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) return JSON.parse(await response.text())
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel()
      throw new Error('上游响应体积超出探测限制。')
    }
    chunks.push(value)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? JSON.parse(raw) : {}
}

/**
 * Read-only connection probe for video and audio connections.
 * Never triggers billable video or speech generation.
 */
export async function probeMediaConnection(input: {
  modelKind: 'video' | 'audio'
  modelId: string
  provider: string
  baseUrl: string
  apiKey?: string
  mediaConfig?: MediaModelConfig | null
}): Promise<MediaProbeResult> {
  const start = Date.now()
  const base = stripTrailingSlash(input.baseUrl)
  const signal = AbortSignal.timeout(12_000)

  if (input.modelKind === 'audio') {
    const cfg = (input.mediaConfig && 'protocol' in input.mediaConfig
      ? input.mediaConfig
      : defaultAudioConfig(input.provider, input.modelId)) as AudioMediaConfig

    if (cfg.protocol === 'elevenlabs-tts') {
      const target = `${base}/voices`
      let response: Response
      try {
        response = await fetch(target, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...(input.apiKey ? { 'xi-api-key': input.apiKey } : {}),
          },
          redirect: 'error',
          signal,
        })
      } catch {
        return { success: false, verification: 'unverified', error: '无法连接 ElevenLabs 语音服务，请检查接口地址与网络。' }
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel()
        return { success: false, verification: 'unverified', error: 'ElevenLabs 凭据被拒绝，请检查 API Key 权限。' }
      }
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        await response.body?.cancel()
        return {
          success: false,
          verification: 'unverified',
          error: '服务未提供只读音色列表接口，未发起付费语音生成。可在任务执行时验证。',
        }
      }
      if (!response.ok) {
        await response.body?.cancel()
        return { success: false, verification: 'unverified', error: `语音服务返回状态 ${response.status}，请检查接口地址和凭据。` }
      }
      try {
        const body = (await boundedJson(response, 512 * 1024)) as { voices?: Array<{ voice_id?: unknown; name?: unknown; category?: unknown }> }
        const voices: MediaVoiceOption[] = Array.isArray(body?.voices)
          ? body.voices
              .filter((v): v is { voice_id: string; name: string; category?: string } =>
                Boolean(v && typeof v.voice_id === 'string' && v.voice_id.trim() && typeof v.name === 'string'))
              .slice(0, 100)
              .map(v => ({ voiceId: v.voice_id, name: v.name, ...(typeof v.category === 'string' ? { category: v.category } : {}) }))
          : []
        return {
          success: true,
          verification: 'voices-list',
          latency: Date.now() - start,
          voices,
        }
      } catch {
        return { success: false, verification: 'unverified', error: '语音服务返回的音色列表格式无法解析。' }
      }
    }

    if (cfg.protocol === 'openai-audio-transcription') {
      // openai-audio-transcription: read-only GET /models/{modelId}
      const target = `${base}/models/${encodeURIComponent(input.modelId)}`
      let response: Response
      try {
        response = await fetch(target, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            ...(input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {}),
          },
          redirect: 'error',
          signal,
        })
      } catch {
        return { success: false, verification: 'unverified', error: '无法连接音频转写网关，请检查接口地址与网络。' }
      }
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel()
        return { success: false, verification: 'unverified', error: '转写服务凭据无效或无权访问该模型。' }
      }
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        await response.body?.cancel()
        return {
          success: false,
          verification: 'unverified',
          error: '网关未返回转写模型资料，未发起付费转写。请核对模型 ID 后在实际任务中验证。',
        }
      }
      if (!response.ok) {
        await response.body?.cancel()
        return { success: false, verification: 'unverified', error: `音频转写网关返回状态 ${response.status}。` }
      }
      try {
        const metadata = (await boundedJson(response, 256 * 1024)) as { id?: unknown }
        if (!metadata || metadata.id !== input.modelId) {
          return { success: false, verification: 'unverified', error: '网关返回的模型资料与所填模型 ID 不一致。' }
        }
        return { success: true, verification: 'media-metadata', latency: Date.now() - start }
      } catch {
        return { success: false, verification: 'unverified', error: '转写模型资料解析失败。' }
      }
    }
  }

  // Video or audio music: fal-queue read-only metadata check (never POST to queue!)
  const isMusic = input.modelKind === 'audio'
  const serviceLabel = isMusic ? '音乐' : '视频'
  const target = `${base}/models/${encodeURIComponent(input.modelId)}`
  let response: Response
  try {
    response = await fetch(target, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...(input.apiKey ? { Authorization: `Key ${input.apiKey}` } : {}),
      },
      redirect: 'error',
      signal,
    })
  } catch {
    return { success: false, verification: 'unverified', error: `无法连接${serviceLabel}服务，请检查接口地址与网络。` }
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel()
    return { success: false, verification: 'unverified', error: `${serviceLabel}服务凭据被拒绝，请检查 API Key。` }
  }
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    await response.body?.cancel()
    return {
      success: false,
      verification: 'unverified',
      error: `该${serviceLabel}端点无只读模型探测接口，为避免计费未发起${serviceLabel}生成；连接地址可达，实际权限将在首次生成时核验。`,
    }
  }
  if (!response.ok) {
    await response.body?.cancel()
    return { success: false, verification: 'unverified', error: `${serviceLabel}服务返回状态 ${response.status}，请检查端点与凭据。` }
  }
  try {
    const metadata = (await boundedJson(response, 256 * 1024)) as { id?: unknown; endpoint_id?: unknown }
    if (metadata && (metadata.id === input.modelId || metadata.endpoint_id === input.modelId)) {
      return { success: true, verification: 'media-metadata', latency: Date.now() - start }
    }
    return {
      success: false,
      verification: 'unverified',
      error: `服务返回的信息未确认此${serviceLabel}端点 ID，请核对端点 ID 后在实际生成中验证。`,
    }
  } catch {
    return {
      success: false,
      verification: 'unverified',
      error: `该${serviceLabel}端点未返回结构化模型资料，未发起付费生成。`,
    }
  }
}
