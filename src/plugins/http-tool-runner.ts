import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { PluginError, type PluginRunOptions, type PluginRunResult, type PluginSnapshot, type PluginToolManifest } from './types.js'
import { validatePluginArguments } from './schema.js'
import { resolveSettingSecretPlaceholders } from './settings-schema.js'

const DEFAULT_HTTP_TOOL_TIMEOUT_MS = 15_000
const MAX_HTTP_TOOL_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_HTTP_REDIRECTS = 3
const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

function isPrivateOrReservedIp(ip: string): boolean {
  const version = net.isIP(ip)
  if (version === 4) {
    const parts = ip.split('.').map(Number)
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
    const [a, b] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true // link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
    if (a >= 224) return true // multicast / reserved
    return false
  }
  if (version === 6) {
    const normalized = ip.toLowerCase()
    if (normalized === '::' || normalized === '::1') return true
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true // unique local
    if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) return true // link-local
    if (normalized.startsWith('::ffff:')) {
      const mapped = normalized.slice('::ffff:'.length)
      if (net.isIP(mapped) === 4) return isPrivateOrReservedIp(mapped)
    }
    return false
  }
  return true
}

function readArgPath(args: Record<string, unknown>, rawPath: string): unknown {
  const segments = rawPath.split('.').map(s => s.trim()).filter(Boolean)
  if (!segments.length || segments.length > 6) {
    throw new PluginError('PLUGIN_HTTP_TEMPLATE', `无效的模板变量路径：${rawPath}`)
  }
  let current: unknown = args
  for (const segment of segments) {
    if (FORBIDDEN_PATH_KEYS.has(segment)) {
      throw new PluginError('PLUGIN_HTTP_TEMPLATE', `模板路径包含保留字段：${segment}`)
    }
    if (!current || typeof current !== 'object' || Array.isArray(current) || !Object.hasOwn(current, segment)) {
      return undefined
    }
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

function renderUrlTemplate(template: string, args: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_match, expr: string) => {
    const val = readArgPath(args, expr)
    if (val === undefined || val === null) return ''
    if (typeof val === 'object') {
      throw new PluginError('PLUGIN_HTTP_TEMPLATE', `URL 模板参数 ${expr} 不能为对象或数组`)
    }
    return encodeURIComponent(String(val))
  })
}

function renderValueTemplate(value: unknown, args: Record<string, unknown>, depth = 0): unknown {
  if (depth > 16) throw new PluginError('PLUGIN_HTTP_TEMPLATE', 'HTTP 请求体模板嵌套过深')
  if (typeof value === 'string') {
    const exact = /^\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}$/.exec(value)
    if (exact) return readArgPath(args, exact[1])
    return value.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, expr: string) => {
      const val = readArgPath(args, expr)
      return val === undefined || val === null ? '' : String(val)
    })
  }
  if (Array.isArray(value)) {
    return value.map(item => renderValueTemplate(item, args, depth + 1))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_PATH_KEYS.has(k)) throw new PluginError('PLUGIN_HTTP_TEMPLATE', `请求体模板包含保留字段：${k}`)
      out[k] = renderValueTemplate(v, args, depth + 1)
    }
    return out
  }
  return value
}

function matchesAllowHosts(hostname: string, allowHosts: readonly string[]): boolean {
  const lower = hostname.toLowerCase()
  return allowHosts.some(pattern => {
    const normalized = pattern.trim().toLowerCase()
    if (!normalized) return false
    if (normalized.startsWith('*.')) {
      const suffix = normalized.slice(1) // ".example.com"
      return lower.endsWith(suffix) && lower.length > suffix.length
    }
    return lower === normalized
  })
}

export interface SafePluginHttpTarget {
  url: URL
  pinnedAddress?: { address: string; family: 4 | 6 }
}

export async function resolveSafePluginHttpTarget(
  rawUrl: string,
  allowHosts: readonly string[],
  options: { allowLoopbackForTests?: boolean } = {},
): Promise<SafePluginHttpTarget> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new PluginError('PLUGIN_HTTP_URL', `无效的 HTTP 工具请求地址：${rawUrl}`)
  }
  const allowLoopback = options.allowLoopbackForTests || process.env.AETHER_PLUGIN_HTTP_ALLOW_LOCAL === '1'
  if (parsed.protocol !== 'https:' && !(allowLoopback && parsed.protocol === 'http:')) {
    throw new PluginError('PLUGIN_HTTP_URL', '声明式 HTTP 工具仅允许使用 https:// 协议', 403)
  }
  if (parsed.username || parsed.password) {
    throw new PluginError('PLUGIN_HTTP_URL', '请求地址不允许携带内嵌账号或密码', 403)
  }
  const hostname = parsed.hostname.toLowerCase()
  if (!allowHosts.length || !matchesAllowHosts(hostname, allowHosts)) {
    throw new PluginError('PLUGIN_HTTP_HOST_DENIED', `目标主机 ${hostname} 未在 manifest.network.allowHosts 白名单中声明`, 403)
  }
  let pinnedAddress: { address: string; family: 4 | 6 } | undefined
  if (!allowLoopback) {
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
      throw new PluginError('PLUGIN_HTTP_SSRF', `拒绝访问本机或局域网主机：${hostname}`, 403)
    }
    const ipVersion = net.isIP(hostname)
    if (ipVersion) {
      if (isPrivateOrReservedIp(hostname)) {
        throw new PluginError('PLUGIN_HTTP_SSRF', `拒绝访问私网或保留 IP：${hostname}`, 403)
      }
      pinnedAddress = { address: hostname, family: ipVersion as 4 | 6 }
    } else {
      let records: Array<{ address: string; family: number }>
      try {
        records = await dns.lookup(hostname, { all: true, verbatim: true })
      } catch {
        throw new PluginError('PLUGIN_HTTP_DNS', `无法解析目标主机：${hostname}`, 502)
      }
      if (!records.length || records.some(rec => isPrivateOrReservedIp(rec.address))) {
        throw new PluginError('PLUGIN_HTTP_SSRF', `目标主机 ${hostname} 解析为受限私网或保留地址，已拦截`, 403)
      }
      const chosen = records[0]
      pinnedAddress = { address: chosen.address, family: chosen.family === 6 ? 6 : 4 }
    }
  }
  return { url: parsed, pinnedAddress }
}

export async function assertSafePluginHttpUrl(
  rawUrl: string,
  allowHosts: readonly string[],
  options: { allowLoopbackForTests?: boolean } = {},
): Promise<URL> {
  return (await resolveSafePluginHttpTarget(rawUrl, allowHosts, options)).url
}

export interface SafeHttpResponse {
  status: number
  ok: boolean
  headers: Record<string, string>
  body: Buffer
}

/** Issues an HTTP(S) request pinned to the validated DNS IP to eliminate DNS rebinding (TOCTOU). */
export async function safePluginHttpRequest(
  target: SafePluginHttpTarget,
  options: {
    method?: string
    headers?: Record<string, string>
    body?: string | Buffer
    maxResponseBytes: number
    signal?: AbortSignal
    limitErrorCode?: string
    limitErrorMessage?: string
  },
): Promise<SafeHttpResponse> {
  const { url, pinnedAddress } = target
  const isHttps = url.protocol === 'https:'
  const transport = isHttps ? https : http
  return await new Promise<SafeHttpResponse>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('Request aborted'))
      return
    }
    const reqOptions: https.RequestOptions = {
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: options.method ?? 'GET',
      headers: options.headers,
      ...(isHttps ? { servername: net.isIP(url.hostname) ? undefined : url.hostname } : {}),
      ...(pinnedAddress ? {
        lookup: (_hostname: string, lookupOptions: unknown, cb?: unknown) => {
          const callback = (typeof lookupOptions === 'function' ? lookupOptions : cb) as (
            err: NodeJS.ErrnoException | null,
            address: string | Array<{ address: string; family: number }>,
            family?: number,
          ) => void
          const wantsAll = typeof lookupOptions === 'object' && lookupOptions !== null && (lookupOptions as { all?: boolean }).all === true
          if (wantsAll) callback(null, [{ address: pinnedAddress.address, family: pinnedAddress.family }])
          else callback(null, pinnedAddress.address, pinnedAddress.family)
        },
      } : {}),
    }
    let settled = false
    const finish = (err?: unknown, value?: SafeHttpResponse) => {
      if (settled) return
      settled = true
      options.signal?.removeEventListener('abort', onAbort)
      if (err !== undefined) reject(err)
      else resolve(value!)
    }
    const req = transport.request(reqOptions, res => {
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (chunk: Buffer) => {
        total += chunk.byteLength
        if (total > options.maxResponseBytes) {
          res.destroy()
          req.destroy()
          finish(new PluginError(
            options.limitErrorCode ?? 'PLUGIN_OUTPUT_LIMIT',
            options.limitErrorMessage ?? `HTTP 工具响应超过大小上限（${options.maxResponseBytes} 字节）`,
            502,
          ))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        const headers: Record<string, string> = {}
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(', ')
          else if (typeof v === 'string') headers[k.toLowerCase()] = v
        }
        const status = res.statusCode ?? 0
        finish(undefined, { status, ok: status >= 200 && status < 300, headers, body: Buffer.concat(chunks) })
      })
      res.on('error', err => finish(err))
    })
    const onAbort = () => {
      req.destroy(new Error('Request aborted'))
      finish(new Error('Request aborted'))
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', err => finish(err))
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

export async function runDeclarativeHttpTool(
  snapshot: PluginSnapshot,
  tool: PluginToolManifest,
  args: unknown,
  options: PluginRunOptions = {},
): Promise<PluginRunResult> {
  if (!tool.http) throw new PluginError('PLUGIN_MANIFEST', `工具 ${tool.name} 缺少 http 配置`)
  if (options.signal?.aborted) throw new PluginError('PLUGIN_CANCELLED', '插件运行已取消', 409)
  const parsedArgs = (args && typeof args === 'object' && !Array.isArray(args)) ? args as Record<string, unknown> : {}
  validatePluginArguments(tool.inputSchema, parsedArgs)

  const allowHosts = snapshot.manifest.network?.allowHosts ?? []
  const startedAt = Date.now()
  const timeoutMs = Math.min(Math.max(1000, tool.http.timeoutMs ?? options.timeoutMs ?? DEFAULT_HTTP_TOOL_TIMEOUT_MS), 60_000)
  const maxResponseBytes = options.maxOutputBytes && options.maxOutputBytes > 0
    ? Math.min(options.maxOutputBytes, MAX_HTTP_TOOL_RESPONSE_BYTES)
    : MAX_HTTP_TOOL_RESPONSE_BYTES

  const resolveSecrets = (text: string): string => options.resolveSecret
    ? resolveSettingSecretPlaceholders(text, options.resolveSecret)
    : text
  const initialUrl = resolveSecrets(renderUrlTemplate(tool.http.urlTemplate, parsedArgs))
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(tool.http.headers ?? {})) {
    const rendered = resolveSecrets(String(renderValueTemplate(v, parsedArgs) ?? ''))
    if (/[\r\n]/.test(k) || /[\r\n]/.test(rendered)) {
      throw new PluginError('PLUGIN_HTTP_HEADER', 'HTTP 请求头包含非法换行符')
    }
    headers[k] = rendered
  }

  let body: string | undefined
  if (tool.http.bodyTemplate !== undefined && !['GET', 'HEAD'].includes(tool.http.method)) {
    const renderedBody = renderValueTemplate(tool.http.bodyTemplate, parsedArgs)
    body = typeof renderedBody === 'string' ? renderedBody : JSON.stringify(renderedBody)
    if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json; charset=utf-8'
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onCallerAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onCallerAbort, { once: true })

  try {
    let currentUrl = initialUrl
    let response: SafeHttpResponse | undefined
    for (let redirectCount = 0; redirectCount <= MAX_HTTP_REDIRECTS; redirectCount++) {
      const target = await resolveSafePluginHttpTarget(currentUrl, allowHosts)
      response = await safePluginHttpRequest(target, {
        method: tool.http.method,
        headers,
        body,
        maxResponseBytes,
        signal: controller.signal,
      })
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers['location']
        if (!location || redirectCount === MAX_HTTP_REDIRECTS) {
          throw new PluginError('PLUGIN_HTTP_REDIRECT', 'HTTP 工具重定向次数过多或缺少目标地址', 502)
        }
        currentUrl = new URL(location, target.url).toString()
        continue
      }
      break
    }

    if (!response) throw new PluginError('PLUGIN_HTTP_FAILED', 'HTTP 工具未收到响应', 502)
    const rawText = response.body.toString('utf8')
    const contentType = response.headers['content-type'] ?? ''
    let parsedBody: unknown = rawText
    if (contentType.includes('application/json') || rawText.trim().startsWith('{') || rawText.trim().startsWith('[')) {
      try { parsedBody = JSON.parse(rawText) } catch { parsedBody = rawText }
    }
    if (!response.ok) {
      throw new PluginError(
        'PLUGIN_HTTP_STATUS',
        `HTTP 请求失败（状态码 ${response.status}）`,
        response.status >= 400 && response.status < 600 ? response.status : 502,
        { status: response.status, body: typeof parsedBody === 'string' ? parsedBody.slice(0, 1000) : parsedBody },
      )
    }
    return {
      result: {
        status: response.status,
        ok: response.ok,
        contentType,
        data: parsedBody,
      },
      artifacts: [],
      stderr: '',
      durationMs: Date.now() - startedAt,
    }
  } catch (error) {
    if (error instanceof PluginError) throw error
    if (options.signal?.aborted) throw new PluginError('PLUGIN_CANCELLED', '插件运行已取消', 409)
    if (controller.signal.aborted) throw new PluginError('PLUGIN_TIMEOUT', `HTTP 工具请求超时（${timeoutMs}ms）`, 408)
    throw new PluginError('PLUGIN_HTTP_FAILED', `HTTP 工具请求失败：${error instanceof Error ? error.message : String(error)}`, 502)
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onCallerAbort)
  }
}
