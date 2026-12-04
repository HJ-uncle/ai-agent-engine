import { modelKindOf } from '../model-kind.js'

export class ImageRequestHeaderError extends Error {}

const reserved = new Set([
  'authorization', 'x-api-key', 'cookie', 'cookie2', 'host', 'content-type', 'content-length',
  'content-encoding', 'transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade', 'expect',
])
export const imageHeaderLimit = 16
export type ImageHeaderPatch = Record<string, string | null>

export function requestHeaderName(name: unknown): string {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(name)) {
    throw new ImageRequestHeaderError('请求头名称只能包含英文字母、数字和连字符，最长 64 字符。')
  }
  const lower = name.toLowerCase()
  if (reserved.has(lower) || /^(?:forwarded|x-forwarded-|x-aether-|proxy-|sec-)/.test(lower)) {
    throw new ImageRequestHeaderError('不能用自定义请求头覆盖标准鉴权、连接或转发字段。')
  }
  return lower
}

export function requestHeaderValue(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[^\x20-\x7e\xa0-\xff]/.test(value)) {
    throw new ImageRequestHeaderError('请求头值须为 1–4096 个字符，不能包含控制字符或非 HTTP 字符。')
  }
  return value.trim()
}

export function readImageHeaderPatch(value: unknown, allowRemoval: false): Record<string, string> | undefined
export function readImageHeaderPatch(value: unknown, allowRemoval: true): ImageHeaderPatch | undefined
export function readImageHeaderPatch(value: unknown, allowRemoval: boolean): ImageHeaderPatch | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ImageRequestHeaderError('自定义请求头格式无效。')
  const entries = Object.entries(value)
  if (entries.length > imageHeaderLimit * (allowRemoval ? 2 : 1)) throw new ImageRequestHeaderError('最多配置 16 个自定义请求头。')
  const result = new Map<string, string | null>()
  for (const [name, value] of entries) {
    const key = requestHeaderName(name)
    if (result.has(key)) throw new ImageRequestHeaderError('请求头名称不能重复（不区分大小写）。')
    result.set(key, value === null && allowRemoval ? null : requestHeaderValue(value))
  }
  return Object.fromEntries(result)
}

type HeaderTarget = { modelId: string; modelKind?: unknown; imageHostModel?: string | null; baseUrl: string }
export const normalizeImageHeaderEndpoint = (url: string): string => url.trim().replace(/\/+$/, '')

export function resolveImageHeaders(target: HeaderTarget, apiKey: string, patch?: ImageHeaderPatch,
  previous?: { target: HeaderTarget; headers?: Record<string, string>; reusesKey: boolean }): Record<string, string> {
  const next = new Map(Object.entries(previous?.headers ?? {}))
  const endpointChanged = previous && normalizeImageHeaderEndpoint(target.baseUrl) !== normalizeImageHeaderEndpoint(previous.target.baseUrl)
  const hadHeaders = next.size > 0
  if (endpointChanged && [...next.keys()].some(name => !Object.hasOwn(patch ?? {}, name))) {
    throw new ImageRequestHeaderError('接口地址已变更，请重新填写或移除原有请求头。')
  }
  for (const [name, value] of Object.entries(patch ?? {})) {
    if (value === null) next.delete(name)
    else next.set(name, value)
  }
  if (endpointChanged && previous?.reusesKey && (hadHeaders || next.size)) {
    throw new ImageRequestHeaderError('接口地址已变更，请重新填写 API Key，或改为仅使用自定义请求头。')
  }
  if (next.size > imageHeaderLimit) throw new ImageRequestHeaderError('最多配置 16 个自定义请求头。')
  if (next.size && (modelKindOf(target) !== 'image' || target.imageHostModel)) {
    throw new ImageRequestHeaderError('自定义请求头仅用于图像接口（Images API）。')
  }
  if (next.size) {
    let endpoint: URL | undefined
    try { endpoint = new URL(target.baseUrl) } catch { /* The validation error below must not include the URL. */ }
    if (!endpoint || endpoint.search || endpoint.hash || endpoint.username || endpoint.password ||
      !(endpoint.protocol === 'https:' || endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname))) {
      throw new ImageRequestHeaderError('自定义请求头需要不含凭据或查询参数的 HTTPS 地址，或本机回环 HTTP 地址。')
    }
  }
  if (!next.size && !apiKey) throw new ImageRequestHeaderError('请填写 API Key 或至少一个自定义请求头。')
  return Object.fromEntries(next)
}
