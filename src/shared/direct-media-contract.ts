export const DIRECT_MEDIA_CAPABILITY = 'directMediaV1'
export const DIRECT_MEDIA_INVALID = '直接媒体生成请求无效，请检查模型连接、用途和参数。'
export const DIRECT_MEDIA_OPERATIONS = {
  video: 'text-to-video',
  audioTts: 'text-to-speech',
  audioMusic: 'text-to-music'
} as const
export const DIRECT_MEDIA_FIELDS = {
  video: ['aspectRatio', 'resolution', 'duration'],
  audioTts: ['voiceId', 'speed'],
  audioMusic: ['duration', 'outputFormat']
} as const

export type DirectMediaSlot = keyof typeof DIRECT_MEDIA_OPERATIONS
type Params<Slot extends DirectMediaSlot> = {
  [Field in typeof DIRECT_MEDIA_FIELDS[Slot][number]]?: Field extends 'speed' ? number : string
}
export type DirectMediaRequest<Slot extends DirectMediaSlot = DirectMediaSlot> = {
  version: 1
  slot: Slot
  connectionId: string
  operation: typeof DIRECT_MEDIA_OPERATIONS[Slot]
  params: Params<Slot>
}
export interface DirectMediaRoute {
  model?: unknown
  modelRef?: unknown
  expectedModel?: unknown
  expectedModelRef?: unknown
  requiredModelKind?: unknown
  videoGenerationModelRef?: unknown
  audioTtsModelRef?: unknown
  audioMusicModelRef?: unknown
  mediaConfig?: { protocol?: unknown, operation?: unknown, voiceId?: unknown, speed?: unknown }
}

function invalid(): never { throw new Error(DIRECT_MEDIA_INVALID) }

function plain(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Object.keys(value).some(key => !fields.includes(key))) invalid()
  return value as Record<string, unknown>
}

function text(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.length > limit ||
    /[\u0000-\u001f\u007f]/u.test(value)) invalid()
  return value
}

function connectionRef(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 256 || /[\s\u0000-\u001f\u007f]/u.test(value)) invalid()
  return value
}

function positivePair(value: string, separator: RegExp): readonly [bigint, bigint] | undefined {
  const match = separator.exec(value)
  if (!match) return undefined
  const first = BigInt(match[1]), second = BigInt(match[2])
  return first > 0n && second > 0n ? [first, second] : undefined
}

function videoParameters(params: Record<string, string | number>): void {
  const rawAspect = typeof params.aspectRatio === 'string' ? params.aspectRatio : ''
  const rawResolution = typeof params.resolution === 'string' ? params.resolution : ''
  const aspect = rawAspect === 'auto' ? undefined : positivePair(rawAspect, /^(\d+)\s*[:：]\s*(\d+)$/u)
  const resolution = rawResolution === '720p' || rawResolution === '1080p' ? undefined : positivePair(rawResolution, /^(\d+)\s*[x×]\s*(\d+)$/iu)
  if (rawAspect && rawAspect !== 'auto' && !aspect) invalid()
  if (rawResolution && rawResolution !== '720p' && rawResolution !== '1080p' && !resolution) invalid()
  if (aspect) params.aspectRatio = aspect!.join(':')
  if (resolution) params.resolution = resolution.join('x')
  if (rawResolution === '1080p' && !aspect) invalid()
  if (aspect && resolution && aspect[0] * resolution[1] !== aspect[1] * resolution[0]) invalid()
}

/** Validate the frozen request without resolving models or invoking generation. */
export function readDirectMedia(value: unknown, route?: DirectMediaRoute): DirectMediaRequest {
  const input = plain(value, ['version', 'slot', 'connectionId', 'operation', 'params'])
  if (input.version !== 1 || typeof input.slot !== 'string' || !Object.hasOwn(DIRECT_MEDIA_OPERATIONS, input.slot)) invalid()
  const slot = input.slot as DirectMediaSlot
  const connectionId = connectionRef(input.connectionId)
  if (input.operation !== DIRECT_MEDIA_OPERATIONS[slot]) invalid()
  const raw = plain(input.params, DIRECT_MEDIA_FIELDS[slot])
  const params: Record<string, string | number> = {}
  for (const field of DIRECT_MEDIA_FIELDS[slot]) {
    if (!Object.hasOwn(raw, field)) continue
    if (field === 'speed') {
      const speed = raw[field]
      if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.7 || speed > 1.2 || Number(speed.toFixed(2)) !== speed) invalid()
      params[field] = speed
    } else {
      params[field] = text(raw[field], field === 'voiceId' ? 128 : 64)
    }
  }
  if (slot === 'video') videoParameters(params)
  if (route) {
    if (route.requiredModelKind !== undefined || route.videoGenerationModelRef !== undefined ||
      route.audioTtsModelRef !== undefined || route.audioMusicModelRef !== undefined) invalid()
    if (route.model !== connectionId && route.modelRef !== connectionId) {
      throw new Error('直接媒体模型连接与主模型不一致，请重新选择。')
    }
    if (route.expectedModel !== undefined && route.model !== route.expectedModel ||
      route.expectedModelRef !== undefined && route.modelRef !== route.expectedModelRef) {
      throw new Error('直接媒体模型连接与主模型不一致，请重新选择。')
    }
    if (route.mediaConfig) {
      const protocol = route.mediaConfig.protocol
      const inferred = slot === 'video' ? 'fal-queue'
        : protocol === undefined ? undefined
          : slot === 'audioTts' ? 'elevenlabs-tts' : 'fal-queue'
      if (route.mediaConfig.operation !== undefined && route.mediaConfig.operation !== input.operation ||
        protocol !== undefined && inferred !== protocol) invalid()
    }
    if (slot === 'audioTts' && route.mediaConfig) {
      if (typeof params.voiceId !== 'string' &&
        (typeof route.mediaConfig.voiceId !== 'string' || !route.mediaConfig.voiceId.trim())) {
        throw new Error('请选择配音音色，或在模型设置中配置默认音色。')
      }
      const speed = params.speed ?? route.mediaConfig.speed
      if (typeof speed === 'number' && (!Number.isFinite(speed) || speed < 0.7 || speed > 1.2 || Number(speed.toFixed(2)) !== speed)) {
        throw new Error('直接配音语速须为 0.7 至 1.2 倍，请调整本轮参数或模型默认语速。')
      }
    }
  }
  return { version: 1, slot, connectionId, operation: DIRECT_MEDIA_OPERATIONS[slot], params } as DirectMediaRequest
}

export function directMediaForChat(body: unknown): DirectMediaRequest | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'directMedia')) return undefined
  const input = body as Record<string, unknown>
  if (typeof input.message !== 'string' || !input.message.trim() ||
    ['toolResponse', 'continuation', 'runId', 'imageGenerationModelRef', 'imageEditBase', 'mediaTurnOverrides',
      'attachments', 'knowledgeBases', 'skills', 'mcpServers', 'agentId', 'collaborators'].some(field => Object.hasOwn(input, field))) invalid()
  if (input.toolkits !== undefined) {
    plain(input.toolkits, ['kind'])
    if ((input.toolkits as Record<string, unknown>).kind !== 'inherit') invalid()
  }
  // A wire body has no model catalog. Resolve stored defaults only when the
  // selected record is available, otherwise empty TTS params are misread as missing a voice.
  return readDirectMedia(input.directMedia, {
    model: input.model, modelRef: input.modelRef,
    expectedModel: input.expectedModel, expectedModelRef: input.expectedModelRef,
    requiredModelKind: input.requiredModelKind,
    videoGenerationModelRef: input.videoGenerationModelRef,
    audioTtsModelRef: input.audioTtsModelRef, audioMusicModelRef: input.audioMusicModelRef,
    mediaConfig: input.mediaConfig
  } as DirectMediaRoute)
}

export function sameDirectMedia(left: unknown, right: unknown): boolean {
  if (left === undefined || right === undefined) return left === right
  try { return JSON.stringify(readDirectMedia(left)) === JSON.stringify(readDirectMedia(right)) }
  catch { return false }
}
