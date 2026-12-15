import { checkedImageHostModel, ImageHostModelError } from '../model-kind.js'
import { redactGatewayApiKey } from '../model-gateways/contract.js'
import type { ImageMediaConfig } from '../media-models.js'
import { ImageResponsesError, readResponsesImageStream, responsesJsonImage } from './responses.js'
import { MAX_RESULT_ASSET_BYTES } from '../final-result.js'
import { readReturnedImage, ReturnedImageError } from './returned-file.js'
import { verifyGeneratedImage, ImageOutputVerificationError } from './verified-output.js'

export interface ImageConnection {
  model: string
  displayName?: string
  imageHostModel?: string | null
  baseUrl: string
  apiKey?: string
  apiFormat?: string
  extraHeaders?: Record<string, string>
  mediaConfig?: ImageMediaConfig | null
  /** Internal frame index; excludes reference preparation and workspace persistence. */
  frameIndex?: number
  onFrameDuration?: (index: number, durationMs: number) => void
}
export const MAX_IMAGE_REFERENCES = 4
export const MAX_IMAGE_REFERENCE_BYTES = 32 * 1024 * 1024
export interface ImageReference {
  bytes: Buffer
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  name: string
  /** Set only when resolved from an authorized previous publication. */
  sourceImage?: { runId: string; assetId: string }
  /** The exact admitted attachment this snapshot captured, independent of its filename or pixels. */
  sourceAttachment?: { messageId: string; attachmentId: string }
}
export interface GeneratedImage { bytes: Buffer; extension: 'png' | 'jpg' | 'webp' }

export class ImageGenerationError extends Error { readonly code = 'IMAGE_GENERATION_FAILED' }
export class ImageMetadataUnavailableError extends Error {}
const fail = (message: string): never => { throw new ImageGenerationError(message) }
const MAX_BASE64 = 4 * Math.ceil(MAX_RESULT_ASSET_BYTES / 3)
const MAX_RESPONSE = MAX_BASE64 + 256 * 1024

function prefix(connection: ImageConnection): string {
  let url: URL
  try { url = new URL(connection.baseUrl) } catch { return fail('出图服务地址无效，请在模型设置中检查 API 地址。') }
  if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) return fail('请填写不含账号、密码或查询参数的出图 API 地址。')
  // Preserve custom proxy prefixes exactly; a gateway without /v1 is intentional.
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(?:images\/generations|responses|chat\/completions)$/, '')
  return url.toString().replace(/\/+$/, '')
}
function headers(connection: ImageConnection): Record<string, string> {
  // Headers.set 按大小写不敏感去重：用户显式配置的 Authorization 等鉴权头须覆盖 API Key 生成的默认值，
  // 而普通对象展开会把 Authorization/authorization 当成两个键叠加发送。
  const result = new Headers()
  if (connection.apiKey) {
    if (connection.apiFormat === 'anthropic') result.set('x-api-key', connection.apiKey)
    else result.set('authorization', `Bearer ${connection.apiKey}`)
  }
  result.set('content-type', 'application/json')
  for (const [name, value] of Object.entries(connection.extraHeaders ?? {})) result.set(name, value)
  return Object.fromEntries(result)
}
async function boundedJson(response: Response, limit: number): Promise<unknown> {
  if (!response.body || Number(response.headers.get('content-length') ?? 0) > limit) {
    await response.body?.cancel(); return fail('出图服务返回的数据过大或为空。')
  }
  const reader = response.body.getReader(), chunks: Buffer[] = []; let total = 0
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) break
      total += next.value.byteLength
      if (total > limit) { await reader.cancel(); return fail('出图服务返回的数据超过大小上限。') }
      chunks.push(Buffer.from(next.value))
    }
  } finally { reader.releaseLock() }
  try { return JSON.parse(Buffer.concat(chunks, total).toString('utf8')) } catch { return fail('出图服务返回的不是有效的 JSON 图像响应。') }
}
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
export function imageExtension(bytes: Buffer): GeneratedImage['extension'] | undefined {
  // Only select the decoder here. It validates the complete original before publication.
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp'
}
function decodeOriginal(value: unknown): Buffer {
  if (typeof value !== 'string' || !value || value.length > MAX_BASE64 || value.length % 4 !== 0) return fail('返回的图片数据不完整或超过 32 MiB。')
  const bytes = Buffer.from(value, 'base64')
  if (!bytes.length || bytes.length > MAX_RESULT_ASSET_BYTES || bytes.toString('base64') !== value) return fail('返回的图片数据无效或超过 32 MiB。')
  return bytes
}

const formatMiB = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`

interface UpstreamFailureContext {
  referenceCount?: number
  referenceBytes?: number
  wireBytes?: number
  detail?: string
}

async function boundedErrorText(response: Response, apiKey?: string): Promise<string> {
  const limit = 2048
  if (!response.body) return ''
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  if (contentType.includes('text/html')) {
    await response.body.cancel().catch(() => undefined)
    return ''
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      const remaining = limit - total
      if (remaining <= 0) {
        await reader.cancel().catch(() => undefined)
        break
      }
      const slice = next.value.byteLength > remaining ? next.value.subarray(0, remaining) : next.value
      chunks.push(Buffer.from(slice))
      total += slice.byteLength
      if (total >= limit) {
        await reader.cancel().catch(() => undefined)
        break
      }
    }
  } catch {
    return ''
  } finally {
    reader.releaseLock()
  }
  const raw = Buffer.concat(chunks, total).toString('utf8').trim()
  if (!raw) return ''
  let extracted = raw
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, any>
      const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.detail
      if (typeof msg === 'string' && msg.trim()) extracted = msg
    } catch { /* keep raw bounded snippet */ }
  }
  return redactGatewayApiKey(extracted, apiKey)
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, '[image-data-omitted]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

function upstreamFailure(status: number, responses = false, editing = false, context?: UpstreamFailureContext): never {
  if (status === 401 || status === 403) return fail('出图服务拒绝了身份验证，请检查该模型的密钥和图像权限。')
  if (status === 413) {
    const detailSuffix = context?.detail ? `（网关返回：${context.detail}）` : ''
    if (editing && (context?.referenceCount ?? 0) > 0) {
      const rawBytes = context?.referenceBytes ?? 0
      const wireBytes = context?.wireBytes ?? (responses ? Math.ceil(rawBytes * 4 / 3) : rawBytes)
      const transport = responses
        ? `Responses JSON（base64 约 ${formatMiB(wireBytes)}）`
        : `multipart 二进制（约 ${formatMiB(wireBytes)}）`
      const channelHint = responses ? '，或改用支持 multipart /images/edits 的通道' : ''
      return fail(`出图请求体超出网关大小上限（HTTP 413）：本次附带 ${context?.referenceCount} 张参考图（原图合计 ${formatMiB(rawBytes)}，通过 ${transport} 发送）。请减少同时绑定的参考图数量、换用请求体上限更高的网关${channelHint}；未自动压缩或丢弃参考图。${detailSuffix}`)
    }
    return fail(`出图请求体超出网关大小上限（HTTP 413），请缩短提示词或检查网关请求体限制。${detailSuffix}`)
  }
  if (editing && [400, 404, 405, 415, 422, 501].includes(status)) return fail(`所选网关未接受参考图编辑（HTTP ${status}）。请确认该模型支持${responses ? ' Responses 图片输入和出图工具' : ' /images/edits'}；没有改为重新生图。`)
  if (status === 404 || status === 405 || status === 501) return fail(responses
    ? '网关没有提供这个 Responses 出图工具或模型，请核对调用模型、图像模型、网关地址和工具权限。'
    : '网关未提供该图像模型或 /images/generations 接口。若仅支持 Responses，请在模型设置或再次导入时选择「Responses 出图工具」并填写调用模型。')
  if (status === 429) return fail('出图服务的额度已用完或请求过多，请稍后再试。')
  if (responses && status >= 400 && status < 500) return fail(`Responses 出图请求未被接受（HTTP ${status}），请核对调用模型、图像模型和网关的出图工具权限。`)
  if (status >= 400 && status < 500) return fail(`出图请求被网关拒绝（HTTP ${status}），请检查描述和该网关支持的图像模型。`)
  return fail(`出图服务暂时不可用（HTTP ${status}）。`)
}

function resolveImageSize(cfg?: ImageMediaConfig | null): string | undefined {
  if (!cfg) return undefined
  if (cfg.size && cfg.size !== 'auto') return cfg.size
  if (!cfg.aspectRatio) return undefined
  switch (cfg.aspectRatio) {
    case '1:1': return '1024x1024'
    case '16:9':
    case '3:2':
    case '4:3': return '1536x1024'
    case '9:16':
    case '2:3':
    case '3:4': return '1024x1536'
    default: return undefined
  }
}

/** One model-bound request. A retry after an ambiguous upstream result may bill twice. */
export async function generateImage(connection: ImageConnection, prompt: string, signal?: AbortSignal, references: readonly ImageReference[] = []): Promise<GeneratedImage> {
  if (!prompt.trim() || prompt.length > 32000) return fail('请提供 1 至 32000 字的图片描述。')
  let host: string | null | undefined
  try { host = checkedImageHostModel({ modelId: connection.model, modelKind: 'image' }, connection.imageHostModel) }
  catch (error) { return fail(error instanceof ImageHostModelError ? error.message : 'Responses 调用模型无效。') }
  const editing = references.length > 0
  const totalReferenceBytes = references.reduce((n, ref) => n + ref.bytes.length, 0)
  if (references.length > MAX_IMAGE_REFERENCES || totalReferenceBytes > MAX_IMAGE_REFERENCE_BYTES) return fail('最多使用 4 张参考图，合计不能超过 32 MiB。')
  const target = prefix(connection) + (host ? '/responses' : editing ? '/images/edits' : '/images/generations')
  const size = resolveImageSize(connection.mediaConfig)
  const quality = connection.mediaConfig?.quality && connection.mediaConfig.quality !== 'auto' ? connection.mediaConfig.quality : undefined
  const seed = typeof connection.mediaConfig?.seed === 'number' && Number.isInteger(connection.mediaConfig.seed) ? connection.mediaConfig.seed : undefined
  const extraParams = connection.mediaConfig?.extraParams && typeof connection.mediaConfig.extraParams === 'object' && !Array.isArray(connection.mediaConfig.extraParams)
    ? connection.mediaConfig.extraParams as Record<string, unknown>
    : undefined
  const customAspectRatio = !size && connection.mediaConfig?.aspectRatio ? connection.mediaConfig.aspectRatio : undefined
  const timeout = AbortSignal.timeout(5 * 60_000)
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    const requestHeaders = new Headers(headers(connection))
    let body: string | FormData
    if (host) body = JSON.stringify({
      model: host, instructions: editing ? 'Edit the supplied image(s) according to the user request, preserving unrelated details. The first image is the base; subsequent images are references.' : 'Use the selected image generation tool to generate one image from the user description.',
      input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }, ...references.map(ref => ({ type: 'input_image', image_url: `data:${ref.mimeType};base64,${ref.bytes.toString('base64')}` }))] }],
      tools: [{
        ...(extraParams ?? {}),
        type: 'image_generation',
        model: connection.model,
        ...(editing ? { action: 'edit' } : {}),
        ...(size ? { size } : {}),
        ...(customAspectRatio ? { aspect_ratio: customAspectRatio } : {}),
        ...(quality ? { quality } : {}),
        ...(seed !== undefined ? { seed } : {}),
      }],
      tool_choice: { type: 'image_generation' }, store: false, stream: true,
    })
    else if (editing) {
      const form = new FormData(); form.set('model', connection.model); form.set('prompt', prompt); form.set('n', '1')
      if (size) form.set('size', size)
      if (customAspectRatio) form.set('aspect_ratio', customAspectRatio)
      if (quality && connection.model.toLowerCase() !== 'dall-e-2') form.set('quality', quality)
      if (seed !== undefined) form.set('seed', String(seed))
      if (connection.model.toLowerCase() === 'dall-e-2') form.set('response_format', 'b64_json')
      if (extraParams) {
        for (const [k, v] of Object.entries(extraParams)) {
          if (k === 'model' || k === 'prompt' || k === 'image' || k === 'image[]' || v === undefined || v === null) continue
          if (Array.isArray(v)) {
            for (const item of v) {
              if (item !== undefined && item !== null) form.append(k, typeof item === 'object' ? JSON.stringify(item) : String(item))
            }
          } else {
            form.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v))
          }
        }
      }
      for (const [index, ref] of references.entries()) {
        const ext = ref.mimeType === 'image/jpeg' ? 'jpg' : ref.mimeType.slice(6)
        form.append(references.length === 1 ? 'image' : 'image[]', new Blob([new Uint8Array(ref.bytes)], { type: ref.mimeType }), `reference-${index + 1}.${ext}`)
      }
      // The native encoder must own the multipart boundary, even for gateways with custom headers.
      requestHeaders.delete('content-type'); body = form
    } else body = JSON.stringify({
      ...(extraParams ?? {}),
      model: connection.model,
      prompt,
      n: 1,
      ...(size ? { size } : {}),
      ...(customAspectRatio ? { aspect_ratio: customAspectRatio } : {}),
      ...(quality && !/^dall-e-2$/i.test(connection.model) ? { quality } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(/^dall-e-(2|3)$/i.test(connection.model) ? { response_format: 'b64_json' } : {}),
    })
    const requestStartedAt = Date.now()
    const response = await fetch(target, { method: 'POST', headers: requestHeaders, redirect: 'error', signal: deadline, body })
    if (!response.ok) {
      if (response.status === 413) {
        const detail = await boundedErrorText(response, connection.apiKey)
        const wireBytes = typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : totalReferenceBytes
        return upstreamFailure(response.status, !!host, editing, {
          referenceCount: references.length,
          referenceBytes: totalReferenceBytes,
          wireBytes,
          detail,
        })
      }
      await response.body?.cancel()
      return upstreamFailure(response.status, !!host, editing)
    }
    let bytes: Buffer
    if (host) {
      const stream = /^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')
      bytes = decodeOriginal(stream ? await readResponsesImageStream(response) : responsesJsonImage(await boundedJson(response, MAX_RESPONSE)))
    } else {
      const data = await boundedJson(response, MAX_RESPONSE)
      if (!record(data) || !Array.isArray(data.data) || data.data.length !== 1 || !record(data.data[0])) return fail('出图服务没有返回一张图片，请检查网关的 Images API 配置。')
      const original = data.data[0]
      bytes = original.b64_json != null ? decodeOriginal(original.b64_json)
        : original.url ? await readReturnedImage(original.url, target, deadline, MAX_RESULT_ASSET_BYTES) : fail('出图服务没有返回图片数据。')
    }
    const extension = imageExtension(bytes)
    if (!extension) return fail('出图服务返回的文件不是受支持的 PNG、JPEG 或 WebP 图片。')
    await verifyGeneratedImage(bytes, extension)
    deadline.throwIfAborted()
    if (connection.frameIndex !== undefined) connection.onFrameDuration?.(connection.frameIndex, Math.max(1, Date.now() - requestStartedAt))
    return { bytes, extension }
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    if (error instanceof ImageGenerationError) throw error
    if (error instanceof ReturnedImageError || error instanceof ImageOutputVerificationError || error instanceof ImageResponsesError) return fail(error.message)
    return fail(timeout.aborted ? '等待出图服务超时，未自动重复生成。' : '连接出图服务失败，请检查网关地址与网络。')
  }
}

/** An ordinary connection check must not start a billable image generation. */
export async function probeImageConnection(connection: ImageConnection): Promise<void> {
  const target = prefix(connection) + '/models/' + encodeURIComponent(connection.model)
  let response: Response
  try { response = await fetch(target, { headers: headers(connection), redirect: 'error', signal: AbortSignal.timeout(12_000) }) }
  catch { return fail('无法连接出图网关，请检查 API 地址与网络。') }
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    await response.body?.cancel()
    throw new ImageMetadataUnavailableError('模型查询未返回资料，无法通过连接测试验证。请核对模型 ID，或在 Work 中尝试生成一张图片。')
  }
  if (!response.ok) { await response.body?.cancel(); return upstreamFailure(response.status) }
  const metadata = await boundedJson(response, 256 * 1024)
  if (!record(metadata) || metadata.id !== connection.model) return fail('网关没有返回所选图像模型的资料，请检查模型 ID。')
}
