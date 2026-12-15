/**
 * Media provider adapters for fal queue video generation (Veo 3.1 I2V / T2V / FLF)
 * and ElevenLabs speech synthesis, plus OpenAI audio transcription.
 */
import { Readable } from 'node:stream'
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import type { MediaAssetRecord, SessionMediaAssetStore } from '../../storage/media-assets/index.js'
import { isStrictOfficialFalVideoEndpoint } from '../media-models.js'
import {
  MediaJobError,
  type FrozenMediaJobSnapshot,
  type MediaJobUpstreamState,
  type TranscriptSegment,
} from './types.js'

const TRUSTED_FAL_API_HOSTS = [
  '.fal.run',
  '.fal.ai',
  'fal.run',
  'fal.ai',
]

const TRUSTED_FAL_MEDIA_HOSTS = [
  ...TRUSTED_FAL_API_HOSTS,
  '.fal.media',
  'fal.media',
  '.fal-cdn.net',
]

function mergeRequestHeaders(base: Record<string, string>, extra?: Record<string, string>): Record<string, string> {
  // 用 Headers 按大小写不敏感合并，确保小写的自定义 authorization 等头覆盖默认 Authorization。
  const headers = new Headers(base)
  for (const [name, value] of Object.entries(extra ?? {})) headers.set(name, value)
  return Object.fromEntries(headers)
}

function decodeMappedIpv4Hex(tail: string): string | null {
  const parts = tail.split(':')
  if (parts.length !== 2) return null
  const hi = Number.parseInt(parts[0], 16)
  const lo = Number.parseInt(parts[1], 16)
  if (!Number.isInteger(hi) || !Number.isInteger(lo) || hi < 0 || hi > 0xffff || lo < 0 || lo > 0xffff) return null
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

function isPrivateIp(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, '')
  if (ip.startsWith('::ffff:')) {
    const rest = ip.slice(7)
    if (isIP(rest) === 4) return isPrivateIp(rest)
    const decoded = decodeMappedIpv4Hex(rest)
    return decoded ? isPrivateIp(decoded) : true
  }
  if (ip === '::' || ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || /^fe[89ab]/.test(ip)) return true
  if (isIP(ip) !== 4) return false
  const [a, b] = ip.split('.').map(Number)
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

function matchesTrustedHost(hostname: string, allowedOrigin: URL, kind: 'api' | 'media'): boolean {
  const lower = hostname.toLowerCase()
  if (lower === allowedOrigin.hostname.toLowerCase()) return true
  const allowlist = kind === 'api' ? TRUSTED_FAL_API_HOSTS : TRUSTED_FAL_MEDIA_HOSTS
  return allowlist.some(suffix =>
    suffix.startsWith('.') ? lower.endsWith(suffix) : lower === suffix,
  )
}

export async function assertTrustedProviderUrl(
  rawUrl: string,
  baseUrl: string,
  allowSameOriginPrivate = true,
  kind: 'api' | 'media' = 'media',
): Promise<URL> {
  let target: URL
  let origin: URL
  try {
    target = new URL(rawUrl)
    origin = new URL(baseUrl)
  } catch {
    throw new MediaJobError('UNTRUSTED_UPSTREAM_URL', '上游返回了无效的 URL。', 502)
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new MediaJobError('UNTRUSTED_UPSTREAM_URL', '上游返回了不受支持的协议。', 502)
  }
  if (target.username || target.password) {
    throw new MediaJobError('UNTRUSTED_UPSTREAM_URL', '上游 URL 包含凭据片段，已拒绝访问。', 502)
  }
  const sameOrigin = target.origin === origin.origin
  if (!sameOrigin && target.protocol !== 'https:') {
    throw new MediaJobError('UNTRUSTED_UPSTREAM_URL', '跨源结果地址必须使用 HTTPS。', 502)
  }
  if (!sameOrigin && !matchesTrustedHost(target.hostname, origin, kind)) {
    throw new MediaJobError('UNTRUSTED_UPSTREAM_URL', `上游返回了不受信任的结果主机：${target.hostname}`, 502)
  }
  if (!sameOrigin || !allowSameOriginPrivate) {
    const resolved = isIP(target.hostname)
      ? [{ address: target.hostname }]
      : await lookup(target.hostname, { all: true, verbatim: true }).catch(() => [])
    if (!resolved.length || resolved.some(item => isPrivateIp(item.address))) {
      throw new MediaJobError('UNTRUSTED_UPSTREAM_URL', '跨源结果地址解析到私有网络，已拒绝访问。', 502)
    }
  }
  return target
}

function cleanBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '')
}

export function buildFalEndpointUrl(baseUrl: string, modelId: string): string {
  const cleanBase = cleanBaseUrl(baseUrl)
  const cleanEndpoint = modelId.trim().replace(/^\/+/, '')
  if (!cleanEndpoint || /[?#\s]/.test(cleanEndpoint) || cleanEndpoint.split('/').some(seg => !seg || seg === '.' || seg === '..')) {
    throw new MediaJobError('INVALID_ENDPOINT', 'fal 模型端点标识包含无效路径段。', 400)
  }
  return `${cleanBase}/${cleanEndpoint}`
}

export function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed)
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60_000)
  }
  const parsed = Date.parse(trimmed)
  if (Number.isFinite(parsed)) {
    return Math.max(0, Math.min(parsed - Date.now(), 60_000))
  }
  return undefined
}

function withRequestTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function readBoundedJson(res: Response, maxBytes = 2 * 1024 * 1024): Promise<any> {
  const contentLength = Number(res.headers.get('content-length') ?? 0)
  if (contentLength > maxBytes) {
    await res.body?.cancel().catch(() => {})
    throw new MediaJobError('UPSTREAM_RESPONSE_TOO_LARGE', '上游响应体积超出限制。', 502)
  }
  const text = await res.text()
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new MediaJobError('UPSTREAM_RESPONSE_TOO_LARGE', '上游响应体积超出限制。', 502)
  }
  try {
    return JSON.parse(text)
  } catch {
    return { raw: text.slice(0, 500) }
  }
}

export interface FalSubmitReceipt {
  requestId: string
  statusUrl: string
  responseUrl: string
  cancelUrl?: string
  upstreamStatus?: string
}

export async function submitFalVideoJob(options: {
  snapshot: FrozenMediaJobSnapshot
  apiKey: string
  extraHeaders?: Record<string, string>
  assets: SessionMediaAssetStore
  tenantId: string
  sessionId: string
  signal?: AbortSignal
}): Promise<FalSubmitReceipt> {
  const { snapshot, apiKey, extraHeaders, assets, tenantId, sessionId, signal } = options
  const isMusic = snapshot.operation === 'text-to-music'
  const mediaLabel = isMusic ? '音乐' : '视频'
  const hasExtraHeaders = Boolean(extraHeaders && Object.keys(extraHeaders).length > 0)
  if (!apiKey.trim() && !hasExtraHeaders) {
    throw new MediaJobError('MISSING_CREDENTIAL', `${mediaLabel}模型缺少 API 密钥，请在模型设置中补充。`, 400)
  }

  const endpointUrl = buildFalEndpointUrl(snapshot.baseUrl, snapshot.modelId)
  const extraParams = snapshot.params.extraParams && typeof snapshot.params.extraParams === 'object' && !Array.isArray(snapshot.params.extraParams)
    ? snapshot.params.extraParams as Record<string, unknown>
    : undefined
  const payload: Record<string, unknown> = extraParams ? { ...extraParams } : {}

  if (snapshot.prompt?.trim()) payload.prompt = snapshot.prompt.trim()
  if (typeof snapshot.params.duration === 'number' && Number.isFinite(snapshot.params.duration) && snapshot.params.duration > 0) {
    payload.duration = snapshot.params.duration
  } else if (typeof snapshot.params.duration === 'string' && snapshot.params.duration.trim()) {
    const rawDuration = snapshot.params.duration.trim()
    if (isMusic) {
      const numericMatch = /^(\d+(?:\.\d+)?)s?$/i.exec(rawDuration)
      payload.duration = numericMatch ? Number(numericMatch[1]) : rawDuration
    } else {
      payload.duration = rawDuration
    }
  }
  if (!isMusic) {
    if (typeof snapshot.params.aspectRatio === 'string' && snapshot.params.aspectRatio.trim()) payload.aspect_ratio = snapshot.params.aspectRatio.trim()
    if (typeof snapshot.params.resolution === 'string' && snapshot.params.resolution.trim()) payload.resolution = snapshot.params.resolution.trim()
    if (typeof snapshot.params.generateAudio === 'boolean') payload.generate_audio = snapshot.params.generateAudio
  } else {
    if (typeof snapshot.params.lyrics === 'string' && snapshot.params.lyrics.trim()) {
      payload.lyrics = snapshot.params.lyrics.trim()
    }
    if (typeof snapshot.params.outputFormat === 'string' && snapshot.params.outputFormat.trim()) {
      payload.output_format = snapshot.params.outputFormat.trim()
    }
  }
  if (typeof snapshot.params.seed === 'number' && Number.isInteger(snapshot.params.seed)) payload.seed = snapshot.params.seed

  const toDataUri = async (assetId: string): Promise<string> => {
    const { record, bytes } = await assets.readVerifiedBuffer(tenantId, sessionId, assetId)
    return `data:${record.mimeType};base64,${bytes.toString('base64')}`
  }

  if (snapshot.operation === 'image-to-video') {
    const first = snapshot.inputs.find(item => item.port === 'first_frame')
    if (!first) throw new MediaJobError('MISSING_INPUT', '图生视频需要绑定首帧图片。', 400)
    payload.image_url = await toDataUri(first.assetId)
  } else if (snapshot.operation === 'first-last-frame-to-video') {
    const first = snapshot.inputs.find(item => item.port === 'first_frame')
    const last = snapshot.inputs.find(item => item.port === 'last_frame')
    if (!first || !last) throw new MediaJobError('MISSING_INPUT', '首尾帧视频需要同时绑定首帧和尾帧图片。', 400)
    const firstDataUri = await toDataUri(first.assetId)
    payload.first_frame_url = firstDataUri
    payload.last_frame_url = await toDataUri(last.assetId)
    // Custom fal-compatible services often read image_url + last_frame_url for first-last-frame jobs.
    if (!isStrictOfficialFalVideoEndpoint(snapshot.modelId)) {
      payload.image_url = firstDataUri
    }
  } else if (snapshot.operation === 'text-to-video') {
    if (!snapshot.prompt?.trim()) throw new MediaJobError('MISSING_PROMPT', '文生视频需要提供描述词。', 400)
  } else if (snapshot.operation === 'text-to-music') {
    const hasLyrics = typeof snapshot.params.lyrics === 'string' && Boolean(snapshot.params.lyrics.trim())
    if (!snapshot.prompt?.trim() && !hasLyrics) {
      throw new MediaJobError('MISSING_PROMPT', '音乐生成需要提供音乐风格提示词或歌词。', 400)
    }
  }

  let res: Response
  try {
    res = await fetch(endpointUrl, {
      method: 'POST',
      headers: mergeRequestHeaders({
        ...(apiKey.trim() ? { Authorization: `Key ${apiKey}` } : {}),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      }, extraHeaders),
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: withRequestTimeout(signal, 60_000),
    })
  } catch (err) {
    // Submission network/timeout error after request may have left the host: mark ambiguous for reconcile!
    const reason = err instanceof Error ? err.message : String(err)
    throw new MediaJobError(
      'SUBMIT_RECEIPT_LOST',
      `提交${mediaLabel}请求后未收到回执（${reason}），作业已标记为待核对，不会自动重复提交。`,
      504,
    )
  }

  const body = await readBoundedJson(res)
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new MediaJobError('UPSTREAM_AUTH_FAILED', `${mediaLabel}服务拒绝了身份验证，请检查 fal API 密钥。`, 401)
    }
    if (res.status === 429) {
      throw new MediaJobError('UPSTREAM_RATE_LIMITED', `${mediaLabel}服务触发限流，请稍后再试。`, 429)
    }
    if (res.status >= 500) {
      // 5xx on submit could have been accepted upstream on proxy timeout; treat 502/504 as needs_reconcile
      if (res.status === 502 || res.status === 504) {
        throw new MediaJobError(
          'SUBMIT_RECEIPT_LOST',
          `${mediaLabel}服务返回网关异常（HTTP ${res.status}），无法确认是否已扣费入队，已标记为待核对。`,
          504,
        )
      }
      throw new MediaJobError('UPSTREAM_SERVER_ERROR', `${mediaLabel}服务暂时不可用（HTTP ${res.status}）。`, 502)
    }
    const detail = typeof body?.detail === 'string' ? body.detail : typeof body?.message === 'string' ? body.message : ''
    throw new MediaJobError('UPSTREAM_REJECTED', `${mediaLabel}生成请求被拒绝（HTTP ${res.status}）${detail ? `：${detail}` : ''}。`, 400)
  }

  const requestId = typeof body?.request_id === 'string' ? body.request_id.trim() : ''
  if (!requestId) {
    throw new MediaJobError(
      'SUBMIT_RECEIPT_LOST',
      '上游返回成功但缺少 request_id，无法跟踪队列状态，已标记为待核对。',
      502,
    )
  }

  const fallbackStatus = `${endpointUrl}/requests/${encodeURIComponent(requestId)}/status`
  const fallbackResponse = `${endpointUrl}/requests/${encodeURIComponent(requestId)}`
  const fallbackCancel = `${endpointUrl}/requests/${encodeURIComponent(requestId)}/cancel`

  const statusUrl = (await assertTrustedProviderUrl(
    typeof body.status_url === 'string' && body.status_url ? body.status_url : fallbackStatus,
    snapshot.baseUrl,
    true,
    'api',
  )).toString()
  const responseUrl = (await assertTrustedProviderUrl(
    typeof body.response_url === 'string' && body.response_url ? body.response_url : fallbackResponse,
    snapshot.baseUrl,
    true,
    'api',
  )).toString()
  const cancelUrl = (await assertTrustedProviderUrl(
    typeof body.cancel_url === 'string' && body.cancel_url ? body.cancel_url : fallbackCancel,
    snapshot.baseUrl,
    true,
    'api',
  )).toString()

  return {
    requestId,
    statusUrl,
    responseUrl,
    cancelUrl,
    upstreamStatus: typeof body.status === 'string' ? body.status : 'IN_QUEUE',
  }
}

export interface FalPollResult {
  upstreamStatus: string
  state: 'pending' | 'completed' | 'failed' | 'cancelled'
  errorMessage?: string
  retryAfterMs?: number
}

export async function pollFalVideoStatus(options: {
  snapshot: FrozenMediaJobSnapshot
  upstream: MediaJobUpstreamState
  apiKey: string
  extraHeaders?: Record<string, string>
  signal?: AbortSignal
}): Promise<FalPollResult> {
  const { snapshot, upstream, apiKey, extraHeaders, signal } = options
  if (!upstream.statusUrl) {
    throw new MediaJobError('MISSING_STATUS_URL', '作业缺少上游状态查询地址。', 500)
  }
  const url = await assertTrustedProviderUrl(upstream.statusUrl, snapshot.baseUrl, true, 'api')
  const res = await fetch(url, {
    method: 'GET',
    headers: mergeRequestHeaders({
      ...(apiKey.trim() ? { Authorization: `Key ${apiKey}` } : {}),
      Accept: 'application/json',
    }, extraHeaders),
    redirect: 'error',
    signal: withRequestTimeout(signal, 30_000),
  })

  const mediaLabel = snapshot.operation === 'text-to-music' ? '音乐' : '视频'
  if (res.status === 429) {
    const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'))
    await res.body?.cancel().catch(() => {})
    return { upstreamStatus: 'RATE_LIMITED', state: 'pending', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) }
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => {})
    throw new MediaJobError('UPSTREAM_AUTH_FAILED', `轮询${mediaLabel}状态时身份验证失败。`, 401)
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new MediaJobError('UPSTREAM_POLL_FAILED', `轮询${mediaLabel}状态失败（HTTP ${res.status}）。`, 502)
  }

  const body = await readBoundedJson(res)
  const status = String(body?.status ?? '').toUpperCase()
  if (status === 'COMPLETED') {
    return { upstreamStatus: status, state: 'completed' }
  }
  if (status === 'FAILED' || status === 'ERROR') {
    const err = typeof body?.error === 'string' ? body.error : typeof body?.detail === 'string' ? body.detail : `上游${mediaLabel}任务失败`
    return { upstreamStatus: status, state: 'failed', errorMessage: err }
  }
  if (status === 'CANCELLED' || status === 'CANCELED') {
    return { upstreamStatus: status, state: 'cancelled' }
  }
  return { upstreamStatus: status || 'IN_PROGRESS', state: 'pending' }
}

export async function requestFalVideoCancel(options: {
  snapshot: FrozenMediaJobSnapshot
  upstream: MediaJobUpstreamState
  apiKey: string
  extraHeaders?: Record<string, string>
  signal?: AbortSignal
}): Promise<{ confirmedCancelled: boolean; upstreamStatus?: string }> {
  const { snapshot, upstream, apiKey, extraHeaders, signal } = options
  if (!upstream.cancelUrl) return { confirmedCancelled: false }
  const url = await assertTrustedProviderUrl(upstream.cancelUrl, snapshot.baseUrl, true, 'api')
  const res = await fetch(url, {
    method: 'PUT',
    headers: mergeRequestHeaders({
      ...(apiKey.trim() ? { Authorization: `Key ${apiKey}` } : {}),
      Accept: 'application/json',
    }, extraHeaders),
    redirect: 'error',
    signal: withRequestTimeout(signal, 30_000),
  })
  const body = await readBoundedJson(res).catch(() => ({}))
  const status = typeof body?.status === 'string' ? body.status.toUpperCase() : undefined
  // fal queue cancellation on an already-running job may acknowledge the request without guaranteeing immediate stop.
  if (status === 'CANCELLED' || status === 'CANCELED') {
    return { confirmedCancelled: true, upstreamStatus: status }
  }
  return { confirmedCancelled: false, upstreamStatus: status ?? `HTTP_${res.status}` }
}

export async function fetchAndArchiveFalVideoResult(options: {
  jobId: string
  tenantId: string
  sessionId: string
  snapshot: FrozenMediaJobSnapshot
  upstream: MediaJobUpstreamState
  apiKey: string
  extraHeaders?: Record<string, string>
  assets: SessionMediaAssetStore
  signal?: AbortSignal
}): Promise<{ asset: MediaAssetRecord; outputUrl: string }> {
  const { jobId, tenantId, sessionId, snapshot, upstream, apiKey, extraHeaders, assets, signal } = options
  const isMusic = snapshot.operation === 'text-to-music'
  const mediaLabel = isMusic ? '音乐' : '视频'
  if (!upstream.responseUrl) {
    throw new MediaJobError('MISSING_RESPONSE_URL', '作业缺少上游结果地址。', 500)
  }

  let reportedDurationMs: number | undefined
  const fetchFreshOutputUrl = async (): Promise<string> => {
    const responseUrl = await assertTrustedProviderUrl(upstream.responseUrl!, snapshot.baseUrl, true, 'api')
    const res = await fetch(responseUrl, {
      method: 'GET',
      headers: mergeRequestHeaders({
        ...(apiKey.trim() ? { Authorization: `Key ${apiKey}` } : {}),
        Accept: 'application/json',
      }, extraHeaders),
      redirect: 'error',
      signal: withRequestTimeout(signal, 30_000),
    })
    if (res.status === 404 || res.status === 410) {
      await res.body?.cancel().catch(() => {})
      throw new MediaJobError('UPSTREAM_RESULT_EXPIRED', `${mediaLabel}结果已过期或不可用（HTTP ${res.status}）。`, 410)
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new MediaJobError('UPSTREAM_RESULT_FAILED', `获取${mediaLabel}结果失败（HTTP ${res.status}）。`, 502)
    }
    const body = await readBoundedJson(res)
    const rawDuration =
      typeof body?.duration === 'number' ? body.duration
        : typeof body?.audio?.duration === 'number' ? body.audio.duration
          : typeof body?.audio_file?.duration === 'number' ? body.audio_file.duration
            : typeof body?.data?.duration === 'number' ? body.data.duration
              : typeof body?.video?.duration === 'number' ? body.video.duration
                : undefined
    if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0) {
      reportedDurationMs = Math.round(rawDuration * 1000)
    }
    const candidate = isMusic
      ? (
        body?.audio?.url ??
        body?.audio_file?.url ??
        body?.data?.audio?.url ??
        body?.data?.audio_file?.url ??
        (Array.isArray(body?.audios) ? body.audios[0]?.url : undefined) ??
        (typeof body?.audio_url === 'string' ? body.audio_url : undefined)
      )
      : (
        body?.video?.url ??
        body?.data?.video?.url ??
        (Array.isArray(body?.videos) ? body.videos[0]?.url : undefined)
      )
    if (typeof candidate !== 'string' || !candidate.trim()) {
      throw new MediaJobError('UPSTREAM_RESULT_EMPTY', `上游结果中未包含${mediaLabel}下载地址。`, 502)
    }
    return candidate.trim()
  }

  let outputUrl = upstream.outputUrl
  let refreshedOnce = false
  if (!outputUrl) {
    outputUrl = await fetchFreshOutputUrl()
    refreshedOnce = true
  }

  const downloadFromOutputUrl = async (targetUrl: string): Promise<Response> => {
    // Validate trusted download host and NEVER forward API credentials to CDN result URLs.
    const trustedDownloadUrl = await assertTrustedProviderUrl(targetUrl, snapshot.baseUrl, true, 'media')
    return fetch(trustedDownloadUrl, {
      method: 'GET',
      headers: {
        Accept: isMusic
          ? 'audio/mpeg, audio/wav, audio/*, application/octet-stream'
          : 'video/mp4, video/*, application/octet-stream',
      },
      redirect: 'manual',
      signal: withRequestTimeout(signal, 180_000),
    })
  }

  let downloadRes = await downloadFromOutputUrl(outputUrl)
  // If a previously cached CDN URL expired on resume, re-query responseUrl once for a fresh signed URL.
  if (!refreshedOnce && (downloadRes.status === 403 || downloadRes.status === 404 || downloadRes.status === 410)) {
    await downloadRes.body?.cancel().catch(() => {})
    const refreshedUrl = await fetchFreshOutputUrl()
    if (refreshedUrl !== outputUrl) {
      outputUrl = refreshedUrl
      downloadRes = await downloadFromOutputUrl(outputUrl)
    }
  }

  if (downloadRes.status >= 300 && downloadRes.status < 400) {
    await downloadRes.body?.cancel().catch(() => {})
    throw new MediaJobError('UNTRUSTED_REDIRECT', '结果下载链接发生重定向，已拒绝自动跳转。', 502)
  }
  if (downloadRes.status === 403 || downloadRes.status === 404 || downloadRes.status === 410) {
    await downloadRes.body?.cancel().catch(() => {})
    throw new MediaJobError('UPSTREAM_RESULT_EXPIRED', `${mediaLabel}下载链接已失效（HTTP ${downloadRes.status}）。`, 410)
  }
  if (!downloadRes.ok || !downloadRes.body) {
    await downloadRes.body?.cancel().catch(() => {})
    throw new MediaJobError('DOWNLOAD_FAILED', `下载生成的${mediaLabel}失败（HTTP ${downloadRes.status}）。`, 502)
  }

  const contentLengthHeader = downloadRes.headers.get('content-length')
  const expectedLength = contentLengthHeader && /^\d+$/.test(contentLengthHeader) ? Number(contentLengthHeader) : undefined
  const headerMime = downloadRes.headers.get('content-type')?.split(';', 1)[0]?.trim()
  const inferAudioMimeFromUrl = (urlText: string): string => {
    const pathname = (() => { try { return new URL(urlText).pathname.toLowerCase() } catch { return urlText.toLowerCase() } })()
    if (pathname.endsWith('.wav')) return 'audio/wav'
    if (pathname.endsWith('.flac')) return 'audio/flac'
    if (pathname.endsWith('.ogg')) return 'audio/ogg'
    if (pathname.endsWith('.m4a')) return 'audio/mp4'
    if (pathname.endsWith('.aac')) return 'audio/aac'
    return 'audio/mpeg'
  }
  const mimeType = isMusic
    ? (headerMime && headerMime.startsWith('audio/') ? headerMime : inferAudioMimeFromUrl(outputUrl))
    : (headerMime || 'video/mp4')
  const audioExt = mimeType.includes('wav') ? '.wav'
    : mimeType.includes('flac') ? '.flac'
      : mimeType.includes('ogg') ? '.ogg'
        : mimeType.includes('mp4') ? '.m4a'
          : mimeType.includes('aac') ? '.aac'
            : '.mp3'
  let asset: MediaAssetRecord
  try {
    asset = await assets.ingestStream(downloadRes.body, {
      tenantId,
      sessionId,
      kind: isMusic ? 'audio' : 'video',
      role: 'generated',
      name: isMusic ? `music-${jobId.slice(-8)}${audioExt}` : `video-${jobId.slice(-8)}.mp4`,
      mimeType,
      expectedLength,
      sourceJobId: jobId,
      sourceNodeId: snapshot.nodeId,
      ...(reportedDurationMs !== undefined ? { durationMs: reportedDurationMs } : {}),
      metadata: isMusic
        ? {
            provider: snapshot.provider,
            modelId: snapshot.modelId,
            operation: snapshot.operation,
            upstreamRequestId: upstream.requestId,
            duration: snapshot.params.duration,
            outputFormat: snapshot.params.outputFormat,
          }
        : {
            provider: snapshot.provider,
            modelId: snapshot.modelId,
            operation: snapshot.operation,
            upstreamRequestId: upstream.requestId,
            duration: snapshot.params.duration,
            aspectRatio: snapshot.params.aspectRatio,
            resolution: snapshot.params.resolution,
          },
    })
  } catch (error) {
    // A failed preflight can leave the response body unconsumed; keep that download closed.
    await downloadRes.body?.cancel().catch(() => {})
    throw error
  }

  return { asset, outputUrl }
}

export async function runElevenLabsSpeechJob(options: {
  jobId: string
  tenantId: string
  sessionId: string
  snapshot: FrozenMediaJobSnapshot
  apiKey: string
  extraHeaders?: Record<string, string>
  assets: SessionMediaAssetStore
  signal?: AbortSignal
}): Promise<MediaAssetRecord> {
  const { jobId, tenantId, sessionId, snapshot, apiKey, extraHeaders, assets, signal } = options
  const hasExtraHeaders = Boolean(extraHeaders && Object.keys(extraHeaders).length > 0)
  if (!apiKey.trim() && !hasExtraHeaders) {
    throw new MediaJobError('MISSING_CREDENTIAL', '音频模型缺少 ElevenLabs API 密钥。', 400)
  }
  const text = snapshot.prompt?.trim()
  if (!text) {
    throw new MediaJobError('MISSING_PROMPT', '配音需要提供要朗读的文本内容。', 400)
  }
  const voiceId = typeof snapshot.params.voiceId === 'string' ? snapshot.params.voiceId.trim() : ''
  if (!voiceId) {
    throw new MediaJobError('MISSING_VOICE_ID', '配音模型需要指定音色 ID（voiceId），请先点击「测试连接」拉取音色或在配置中填写。', 400)
  }

  const outputFormat = typeof snapshot.params.outputFormat === 'string' ? snapshot.params.outputFormat.trim() : ''
  const base = cleanBaseUrl(snapshot.baseUrl)
  const url = outputFormat
    ? `${base}/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${encodeURIComponent(outputFormat)}`
    : `${base}/text-to-speech/${encodeURIComponent(voiceId)}`

  const extraParams = snapshot.params.extraParams && typeof snapshot.params.extraParams === 'object' && !Array.isArray(snapshot.params.extraParams)
    ? snapshot.params.extraParams as Record<string, unknown>
    : undefined
  const body: Record<string, unknown> = extraParams ? { ...extraParams } : {}
  body.text = text
  body.model_id = snapshot.modelId
  if (typeof snapshot.params.languageCode === 'string' && snapshot.params.languageCode.trim()) {
    body.language_code = snapshot.params.languageCode.trim()
  }
  if (typeof snapshot.params.speed === 'number' && Number.isFinite(snapshot.params.speed)) {
    const existingVoiceSettings = body.voice_settings && typeof body.voice_settings === 'object' && !Array.isArray(body.voice_settings)
      ? body.voice_settings as Record<string, unknown>
      : {}
    body.voice_settings = { ...existingVoiceSettings, speed: snapshot.params.speed }
  }

  const lowerFmt = outputFormat.toLowerCase()
  const acceptHeader = lowerFmt.startsWith('wav') || lowerFmt.startsWith('pcm')
    ? 'audio/wav'
    : lowerFmt.startsWith('ogg') || lowerFmt.startsWith('opus')
      ? 'audio/ogg'
      : lowerFmt.startsWith('flac')
        ? 'audio/flac'
        : lowerFmt.startsWith('aac') || lowerFmt.startsWith('m4a')
          ? 'audio/mp4'
          : 'audio/mpeg'

  const res = await fetch(url, {
    method: 'POST',
    headers: mergeRequestHeaders({
      ...(apiKey.trim() ? { 'xi-api-key': apiKey } : {}),
      'Content-Type': 'application/json',
      Accept: acceptHeader,
    }, extraHeaders),
    body: JSON.stringify(body),
    redirect: 'error',
    signal: withRequestTimeout(signal, 120_000),
  })

  if (!res.ok || !res.body) {
    const errBody = await readBoundedJson(res).catch(() => ({}))
    if (res.status === 401 || res.status === 403) {
      throw new MediaJobError('UPSTREAM_AUTH_FAILED', 'ElevenLabs 拒绝了身份验证，请检查 API 密钥。', 401)
    }
    if (res.status === 429) {
      throw new MediaJobError('UPSTREAM_RATE_LIMITED', 'ElevenLabs 触发额度或速率限制。', 429)
    }
    const detail = typeof errBody?.detail?.message === 'string'
      ? errBody.detail.message
      : typeof errBody?.detail === 'string'
        ? errBody.detail
        : ''
    throw new MediaJobError('UPSTREAM_REJECTED', `配音请求失败（HTTP ${res.status}）${detail ? `：${detail}` : ''}。`, res.status >= 500 ? 502 : 400)
  }

  const contentLengthHeader = res.headers.get('content-length')
  const expectedLength = contentLengthHeader && /^\d+$/.test(contentLengthHeader) ? Number(contentLengthHeader) : undefined
  const mimeType = res.headers.get('content-type')?.split(';', 1)[0]?.trim() || acceptHeader
  const ext = mimeType.includes('wav') || lowerFmt.startsWith('wav') || lowerFmt.startsWith('pcm')
    ? '.wav'
    : mimeType.includes('ogg') || mimeType.includes('opus') || lowerFmt.startsWith('ogg') || lowerFmt.startsWith('opus')
      ? '.ogg'
      : mimeType.includes('flac') || lowerFmt.startsWith('flac')
        ? '.flac'
        : mimeType.includes('mp4') || mimeType.includes('aac') || lowerFmt.startsWith('aac')
          ? '.m4a'
          : '.mp3'
  const stream = Readable.fromWeb(res.body as any)

  return assets.ingestStream(stream, {
    tenantId,
    sessionId,
    kind: 'audio',
    role: 'generated',
    name: `narration-${jobId.slice(-8)}${ext}`,
    mimeType,
    expectedLength,
    sourceJobId: jobId,
    sourceNodeId: snapshot.nodeId,
    metadata: {
      provider: snapshot.provider,
      modelId: snapshot.modelId,
      operation: snapshot.operation,
      voiceId,
      outputFormat,
      languageCode: snapshot.params.languageCode,
      speed: snapshot.params.speed,
    },
  })
}

function formatSrtTimestamp(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0)
  const totalMs = Math.round(safe * 1000)
  const hours = Math.floor(totalMs / 3_600_000)
  const minutes = Math.floor((totalMs % 3_600_000) / 60_000)
  const seconds = Math.floor((totalMs % 60_000) / 1000)
  const ms = totalMs % 1000
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(ms).padStart(3, '0')}`
}

export function segmentsToSrt(segments: readonly TranscriptSegment[]): string {
  return segments
    .map((seg, idx) => `${idx + 1}\n${formatSrtTimestamp(seg.startSec)} --> ${formatSrtTimestamp(seg.endSec)}\n${seg.text.trim()}`)
    .join('\n\n')
}

export async function runOpenAIAudioTranscriptionJob(options: {
  tenantId: string
  sessionId: string
  snapshot: FrozenMediaJobSnapshot
  apiKey: string
  extraHeaders?: Record<string, string>
  assets: SessionMediaAssetStore
  signal?: AbortSignal
}): Promise<{ text: string; segments?: TranscriptSegment[]; subtitles?: string }> {
  const { tenantId, sessionId, snapshot, apiKey, extraHeaders, assets, signal } = options
  const hasExtraHeaders = Boolean(extraHeaders && Object.keys(extraHeaders).length > 0)
  if (!apiKey.trim() && !hasExtraHeaders) {
    throw new MediaJobError('MISSING_CREDENTIAL', '转写模型缺少 API 密钥。', 400)
  }
  const source = snapshot.inputs.find(item => item.port === 'audio_source')
  if (!source) {
    throw new MediaJobError('MISSING_INPUT', '音频转写需要绑定输入音轨资产。', 400)
  }
  const { record, bytes } = await assets.readVerifiedBuffer(tenantId, sessionId, source.assetId, 25 * 1024 * 1024)
  const form = new FormData()
  form.append('model', snapshot.modelId)
  form.append('file', new Blob([new Uint8Array(bytes)], { type: record.mimeType }), record.name)
  if (typeof snapshot.params.languageCode === 'string' && snapshot.params.languageCode.trim()) {
    form.append('language', snapshot.params.languageCode.trim())
  }
  const wantsTimestamps = snapshot.params.timestamps === true
  const requestedFormat = typeof snapshot.params.responseFormat === 'string' && snapshot.params.responseFormat.trim()
    ? snapshot.params.responseFormat.trim()
    : wantsTimestamps
      ? 'verbose_json'
      : 'json'
  form.append('response_format', requestedFormat)
  if (requestedFormat === 'verbose_json' && wantsTimestamps) {
    form.append('timestamp_granularities[]', 'segment')
  }
  const extraParams = snapshot.params.extraParams && typeof snapshot.params.extraParams === 'object' && !Array.isArray(snapshot.params.extraParams)
    ? snapshot.params.extraParams as Record<string, unknown>
    : undefined
  if (extraParams) {
    for (const [k, v] of Object.entries(extraParams)) {
      if (k === 'model' || k === 'file' || v === undefined || v === null) continue
      if (Array.isArray(v)) {
        for (const item of v) {
          if (item !== undefined && item !== null) form.append(k, typeof item === 'object' ? JSON.stringify(item) : String(item))
        }
      } else {
        form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v))
      }
    }
  }

  const url = `${cleanBaseUrl(snapshot.baseUrl)}/audio/transcriptions`
  const res = await fetch(url, {
    method: 'POST',
    headers: mergeRequestHeaders({
      ...(apiKey.trim() ? { Authorization: `Bearer ${apiKey}` } : {}),
    }, extraHeaders),
    body: form,
    redirect: 'error',
    signal: withRequestTimeout(signal, 120_000),
  })
  if (!res.ok) {
    const errBody = await readBoundedJson(res).catch(() => ({}))
    if (res.status === 401 || res.status === 403) {
      throw new MediaJobError('UPSTREAM_AUTH_FAILED', '音频转写服务拒绝了身份验证，请检查 API 密钥。', 401)
    }
    if (res.status === 429) {
      throw new MediaJobError('UPSTREAM_RATE_LIMITED', '音频转写服务触发限流，请稍后再试。', 429)
    }
    const detail = typeof errBody?.error?.message === 'string'
      ? errBody.error.message
      : typeof errBody?.message === 'string'
        ? errBody.message
        : ''
    throw new MediaJobError('UPSTREAM_REJECTED', `音频转写失败（HTTP ${res.status}）${detail ? `：${detail}` : ''}。`, res.status >= 500 ? 502 : 400)
  }

  const respContentType = res.headers.get('content-type')?.toLowerCase() ?? ''
  if (requestedFormat === 'srt' || requestedFormat === 'vtt') {
    const rawSubtitles = await res.text()
    if (Buffer.byteLength(rawSubtitles, 'utf8') > 2 * 1024 * 1024) {
      throw new MediaJobError('UPSTREAM_RESPONSE_TOO_LARGE', '上游字幕响应体积超出限制。', 502)
    }
    return { text: rawSubtitles.trim(), subtitles: rawSubtitles.trim() }
  }
  if (requestedFormat === 'text' || respContentType.startsWith('text/plain')) {
    const rawText = await res.text()
    if (Buffer.byteLength(rawText, 'utf8') > 2 * 1024 * 1024) {
      throw new MediaJobError('UPSTREAM_RESPONSE_TOO_LARGE', '上游转写响应体积超出限制。', 502)
    }
    return { text: rawText.trim() }
  }

  const body = await readBoundedJson(res)
  const text = typeof body?.text === 'string' ? body.text : ''
  const rawSegments = Array.isArray(body?.segments) ? body.segments : []
  const segments: TranscriptSegment[] = rawSegments
    .filter((seg: any) => seg && typeof seg.text === 'string' && Number.isFinite(Number(seg.start)) && Number.isFinite(Number(seg.end)))
    .map((seg: any, idx: number) => ({
      id: typeof seg.id === 'number' ? seg.id : idx,
      startSec: Number(seg.start),
      endSec: Number(seg.end),
      text: String(seg.text).trim(),
    }))
    .filter((seg: TranscriptSegment) => Boolean(seg.text))
  const subtitles = segments.length ? segmentsToSrt(segments) : undefined
  return {
    text,
    ...(segments.length ? { segments } : {}),
    ...(subtitles ? { subtitles } : {}),
  }
}
