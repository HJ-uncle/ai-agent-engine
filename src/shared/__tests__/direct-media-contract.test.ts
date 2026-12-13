import { describe, expect, it } from 'vitest'
import {
  DIRECT_MEDIA_INVALID,
  directMediaForChat,
  readDirectMedia,
  sameDirectMedia,
  type DirectMediaRequest,
} from '../direct-media-contract.js'

const route = {
  modelRef: 'media-connection',
  mediaConfig: { operation: 'text-to-video' },
}
const video: DirectMediaRequest<'video'> = {
  version: 1,
  slot: 'video',
  connectionId: 'media-connection',
  operation: 'text-to-video',
  params: { aspectRatio: '16:9', resolution: '1920x1080', duration: '6s' },
}
const tts: DirectMediaRequest<'audioTts'> = {
  version: 1,
  slot: 'audioTts',
  connectionId: 'media-connection',
  operation: 'text-to-speech',
  params: { voiceId: 'voice-zh', speed: 1.15 },
}
const music: DirectMediaRequest<'audioMusic'> = {
  version: 1,
  slot: 'audioMusic',
  connectionId: 'media-connection',
  operation: 'text-to-music',
  params: { duration: '30s', outputFormat: 'mp3' },
}

function mediaConfigFor(request: DirectMediaRequest) {
  return { modelRef: request.connectionId, mediaConfig: { operation: request.operation, voiceId: 'default-voice' } }
}

describe('frozen direct media V1 payloads', () => {
  it.each([
    ['video', video],
    ['audioTts', tts],
    ['audioMusic', music],
  ] as const)('accepts a complete %s request without resolving a provider', (_slot, request) => {
    expect(readDirectMedia(request, mediaConfigFor(request))).toEqual(request)
  })

  it.each([
    [video, { duration: '6s' }],
    [tts, { speed: 0.7 }],
    [music, { outputFormat: 'mp3' }],
  ] as const)('allows defaults or one parameter for each slot', (request, params) => {
    expect(readDirectMedia({ ...request, params })).toEqual({ ...request, params })
    expect(readDirectMedia({ ...request, params: {} })).toEqual({ ...request, params: {} })
  })

  it('accepts null-prototype objects and projects fields in contract order', () => {
    const request = Object.assign(Object.create(null), video) as typeof video
    request.params = Object.assign(Object.create(null), { duration: '6s', resolution: '1280x720', aspectRatio: '16:9' })
    expect(readDirectMedia(request)).toEqual({ ...video, params: { aspectRatio: '16:9', resolution: '1280x720', duration: '6s' } })
    expect(sameDirectMedia(request, { ...video, params: { duration: '6s', resolution: '1280x720', aspectRatio: '16:9' } })).toBe(true)
  })

  it('normalizes full-width separators and ignores numeric overflow when comparing ratios', () => {
    expect(readDirectMedia({ ...video, params: {
      aspectRatio: '9007199254740993：16', resolution: '18014398509481986×32',
    } }).params).toEqual({ aspectRatio: '9007199254740993:16', resolution: '18014398509481986x32' })
  })

  it.each([
    ['null', null],
    ['array', []],
    ['unknown request field', { ...video, extra: true }],
    ['unknown parameter', { ...video, params: { duration: '6s', seed: 1 } }],
    ['wrong version', { ...video, version: 2 }],
    ['wrong slot', { ...video, slot: 'image' }],
    ['wrong operation', { ...video, operation: 'image-to-video' }],
    ['prototype', { ...video, __proto__: { inherited: true } }],
    ['params prototype', { ...video, params: Object.assign(Object.create({ inherited: true }), { duration: '6s' }) }],
    ['params array', { ...video, params: ['6s'] }],

    ['connection control', { ...video, connectionId: 'media\u0000connection' }],
    ['empty connection', { ...video, connectionId: '' }],
    ['long connection', { ...video, connectionId: 'm'.repeat(257) }],
  ])('rejects %s', (_name, request) => {
    expect(() => readDirectMedia(request)).toThrow(DIRECT_MEDIA_INVALID)
  })
})

describe('direct media parameter normalization', () => {
  it.each([0.7, 1, 1.15, 1.2])('accepts speed %s', speed => {
    expect(readDirectMedia({ ...tts, params: { speed } }).params.speed).toBe(speed)
  })

  it.each([0.69, 1.21, 1.001, 0.1, 4, NaN, Infinity, '1', null])('rejects speed %s', speed => {
    expect(() => readDirectMedia({ ...tts, params: { speed } })).toThrow(DIRECT_MEDIA_INVALID)
  })

  it('accepts voiceId at its independent length boundary', () => {
    expect(readDirectMedia({ ...tts, params: { voiceId: 'v'.repeat(128) } }).params.voiceId).toHaveLength(128)
    expect(() => readDirectMedia({ ...tts, params: { voiceId: 'v'.repeat(129) } })).toThrow(DIRECT_MEDIA_INVALID)
    expect(readDirectMedia({ ...music, params: { duration: 'd'.repeat(64) } }).params.duration).toHaveLength(64)
    expect(() => readDirectMedia({ ...music, params: { duration: 'd'.repeat(65) } })).toThrow(DIRECT_MEDIA_INVALID)
  })

  it.each(['', ' 6s', '6s ', '6\ns', '6\u007fs', 6, null])('rejects non-normalized text %j', duration => {
    expect(() => readDirectMedia({ ...video, params: { duration } })).toThrow(DIRECT_MEDIA_INVALID)
  })

  it.each([
    ['auto', '720p'],
    ['16:9', '720p'],
    ['9:16', '720p'],
    ['16：9', '1280x720'],
    ['1920:1080', '1920×1080'],
    ['2:1', undefined],
    [undefined, '720p'],
    [undefined, '3840x2160'],
    ['16:9', '1080p'],
  ])('accepts matching aspect %s and resolution %s', (aspectRatio, resolution) => {
    expect(() => readDirectMedia({ ...video, params: { ...(aspectRatio ? { aspectRatio } : {}), ...(resolution ? { resolution } : {}) } })).not.toThrow()
  })

  it.each([
    ['16:9', '1280x721'],
    ['0:9', '720p'],
    ['-16:9', '720p'],
    ['16:0', undefined],
    ['16.5:9', undefined],
    ['16/9', undefined],
    ['automatic', undefined],
    [undefined, '1080p'],
    [undefined, '0x720'],
    [undefined, '1280x0'],
    [undefined, '1280.5x720'],
    [undefined, '1280*720'],
    [undefined, '4096p'],
  ])('rejects invalid or mismatched aspect %s and resolution %s', (aspectRatio, resolution) => {
    expect(() => readDirectMedia({ ...video, params: { ...(aspectRatio ? { aspectRatio } : {}), ...(resolution ? { resolution } : {}) } })).toThrow(DIRECT_MEDIA_INVALID)
  })
})

describe('direct media route and chat exclusions', () => {
  it('accepts either exact main-model identity and expected identity', () => {
    expect(readDirectMedia(video, { model: video.connectionId, expectedModel: video.connectionId, mediaConfig: { operation: video.operation } })).toEqual(video)
    expect(readDirectMedia(video, { ...route, expectedModelRef: video.connectionId })).toEqual(video)
  })

  it.each([
    ['missing main model', {}],
    ['different model', { model: 'other' }],
    ['different modelRef', { modelRef: 'other' }],
    ['required model kind', { modelRef: video.connectionId, requiredModelKind: 'image' }],
    ['video delegation', { modelRef: video.connectionId, videoGenerationModelRef: video.connectionId }],
    ['TTS delegation', { modelRef: video.connectionId, audioTtsModelRef: video.connectionId }],
    ['music delegation', { modelRef: video.connectionId, audioMusicModelRef: video.connectionId }],
    ['operation mismatch', { modelRef: video.connectionId, mediaConfig: { operation: 'image-to-video' } }],
    ['conflicting audio protocol', { modelRef: video.connectionId, mediaConfig: { protocol: 'elevenlabs-tts' } }],
    ['changed expected model', { model: video.connectionId, expectedModel: 'other' }],
    ['changed expected modelRef', { ...route, expectedModelRef: 'other' }],
  ])('rejects %s', (_name, mediaRoute) => {
    expect(() => readDirectMedia(video, mediaRoute)).toThrow()
  })

  it('requires a current or configured non-empty TTS voice', () => {
    const withoutVoice = { ...tts, params: { speed: 1 } }
    expect(readDirectMedia(withoutVoice, { modelRef: tts.connectionId, mediaConfig: { operation: tts.operation, voiceId: 'default' } })).toEqual(withoutVoice)
    expect(readDirectMedia(tts, { modelRef: tts.connectionId, mediaConfig: { operation: tts.operation } })).toEqual(tts)
    for (const mediaConfig of [{ operation: tts.operation }, { operation: tts.operation, voiceId: '' }, { operation: tts.operation, voiceId: '  ' }, { operation: tts.operation, voiceId: 1 }]) {
      expect(() => readDirectMedia(withoutVoice, { modelRef: tts.connectionId, mediaConfig })).toThrow('请选择配音音色')
    }
  })

  it('resolves stored TTS defaults only after the model catalog is available', () => {
    const withoutVoice = { ...tts, params: { speed: 1.1 } }
    expect(directMediaForChat({ message: '生成配音', modelRef: tts.connectionId, directMedia: withoutVoice })).toEqual(withoutVoice)
    expect(directMediaForChat({ message: '生成配音', modelRef: tts.connectionId, directMedia: { ...tts, params: {} } })).toEqual({ ...tts, params: {} })
    expect(() => directMediaForChat({ message: '生成配音', modelRef: tts.connectionId, directMedia: withoutVoice, mediaConfig: { operation: tts.operation } })).toThrow('请选择配音音色')
  })

  it('infers a missing operation from protocol but rejects an explicit conflict', () => {
    expect(readDirectMedia(video, { modelRef: video.connectionId, mediaConfig: {} })).toEqual(video)
    expect(readDirectMedia(tts, { modelRef: tts.connectionId, mediaConfig: { protocol: 'elevenlabs-tts' } })).toEqual(tts)
    expect(readDirectMedia(music, { modelRef: music.connectionId, mediaConfig: { protocol: 'fal-queue' } })).toEqual(music)
    expect(() => readDirectMedia(music, { modelRef: music.connectionId, mediaConfig: { protocol: 'fal-queue', operation: 'text-to-speech' } })).toThrow(DIRECT_MEDIA_INVALID)
  })

  it('leaves ordinary chat untouched, including an absent directMedia field', () => {
    expect(directMediaForChat({ message: 'ordinary chat' })).toBeUndefined()
    expect(directMediaForChat(undefined)).toBeUndefined()
  })

  it('accepts only a non-blank plain-text new message', () => {
    expect(directMediaForChat({ message: '生成一段视频', modelRef: video.connectionId, directMedia: video })).toEqual(video)
    expect(directMediaForChat({ message: '生成配音', modelRef: tts.connectionId, directMedia: tts, mediaConfig: { operation: tts.operation, voiceId: 'default' } })).toEqual(tts)
    for (const message of ['', ' ', '\n', null, [], undefined]) {
      expect(() => directMediaForChat({ message, modelRef: video.connectionId, directMedia: video })).toThrow(DIRECT_MEDIA_INVALID)
    }
  })

  it.each([
    ['tool response', { toolResponse: { output: 'done' } }],
    ['continuation', { continuation: {} }],
    ['runId', { runId: 'run' }],
    ['knowledge bases', { knowledgeBases: [] }],
    ['skills', { skills: [] }],
    ['MCP', { mcpServers: [] }],
    ['toolkits', { toolkits: [] }],
    ['image edit base', { imageEditBase: {} }],
    ['media overrides', { mediaTurnOverrides: undefined }],
    ['attachments', { attachments: [] }],
    ['image generation connection', { imageGenerationModelRef: 'image-connection' }],
    ['Agent', { agentId: 'agent-1' }],
    ['collaborators', { collaborators: [] }],
  ])('rejects direct media mixed with %s', (_name, extra) => {
    expect(() => directMediaForChat({ message: 'generate', modelRef: video.connectionId, directMedia: video, ...extra })).toThrow(DIRECT_MEDIA_INVALID)
  })

  it('allows only the inherited toolkit marker, never an actual toolkit selection', () => {
    expect(directMediaForChat({ message: 'generate', modelRef: video.connectionId, directMedia: video, toolkits: { kind: 'inherit' } })).toEqual(video)
    for (const toolkits of [{ kind: 'inherit', tools: [] }, { kind: 'tools', tools: [] }, { kind: 'custom' }, [], { kind: 'inherit', extra: true }]) {
      expect(() => directMediaForChat({ message: 'generate', modelRef: video.connectionId, directMedia: video, toolkits })).toThrow(DIRECT_MEDIA_INVALID)
    }
  })

  it('treats an own undefined directMedia property as an invalid explicit request', () => {
    expect(() => directMediaForChat({ message: 'generate', directMedia: undefined })).toThrow(DIRECT_MEDIA_INVALID)
    expect(sameDirectMedia(video, { ...video, params: { duration: '8s' } })).toBe(false)
    expect(sameDirectMedia(video, undefined)).toBe(false)
    expect(sameDirectMedia(undefined, undefined)).toBe(true)
  })
})
