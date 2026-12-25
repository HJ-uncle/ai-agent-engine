import crypto from 'node:crypto'
import dns from 'node:dns/promises'
import http from 'node:http'
import net from 'node:net'
import { auditLogStore } from '../../security/audit-log.js'
import {
  DEFAULT_NETWORK_POLICY,
  isPrivateIP,
  loadNetworkPolicy,
  parseCidr,
  type NetworkPolicy,
} from '../../security/network-policy.js'
import type { SandboxProxyEndpoint } from './types.js'

const PROXY_USERNAME = 'aether'
const DEFAULT_ALLOWED_PORTS = [80, 443]
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_SOCKET_IDLE_TIMEOUT_MS = 60_000
const DEFAULT_HOST_IDLE_SHUTDOWN_MS = 5 * 60_000

export interface SandboxProxyLookupAddress {
  address: string
  family: number
}

export type SandboxProxyLookupFn = (hostname: string) => Promise<SandboxProxyLookupAddress[]>

export interface SandboxProxyEvaluationInput {
  hostname: string
  port: number
  protocol: 'http:' | 'https:'
  policy: NetworkPolicy
  lookup?: SandboxProxyLookupFn
  /** Optional test-only override; defaults to true (strict SSRF protection). */
  enforcePrivateIpBlock?: boolean
}

export interface SandboxProxyDecision {
  allowed: boolean
  reason: string
  hostname: string
  port: number
  resolvedIp?: string
  resolvedFamily?: number
}

export interface SandboxPolicyProxyOptions {
  /** Override policy loader (defaults to live SQLite loadNetworkPolicy). */
  loadPolicy?: () => Promise<NetworkPolicy>
  /** Override DNS resolver for deterministic offline unit tests. */
  lookup?: SandboxProxyLookupFn
  /** Optional test-only override for private IP blocking (production always true). */
  enforcePrivateIpBlock?: boolean
  /** Optional static proxy auth token (defaults to 24-byte CSPRNG hex). */
  token?: string
  /** Optional audit hook (defaults to auditLogStore.append). */
  onAudit?: (event: SandboxProxyAuditEvent) => void | Promise<void>
  /** Upstream TCP connect timeout in milliseconds. */
  connectTimeoutMs?: number
  /** Tunnel / upstream idle timeout in milliseconds. */
  socketIdleTimeoutMs?: number
}

export interface SandboxProxyAuditEvent {
  method: string
  target: string
  decision: 'allow' | 'deny'
  reason: string
  resolvedIp?: string
  tenantId?: string
  sessionId?: string
}

export interface SandboxProxyLease {
  endpoint: SandboxProxyEndpoint
  proxyUrl: string
  port: number
  token: string
  env: Record<string, string>
}

function v4ToBigInt(ip: string): bigint {
  const parts = ip.split('.').map(n => BigInt(parseInt(n, 10)))
  return (parts[0] << 24n) | (parts[1] << 16n) | (parts[2] << 8n) | parts[3]
}

function v4InCidr(ip: string, cidr: [bigint, number]): boolean {
  const ipN = v4ToBigInt(ip)
  const mask = (0xffffffffn << BigInt(32 - cidr[1])) & 0xffffffffn
  return (ipN & mask) === (cidr[0] & mask)
}

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

function normalizeDomainPattern(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\*\./, '').replace(/^\./, '').replace(/\.$/, '')
}

export function matchesDomainRule(hostname: string, rawRule: string): boolean {
  const host = normalizeHostname(hostname)
  const rule = normalizeDomainPattern(rawRule)
  if (!host || !rule) return false
  return host === rule || host.endsWith('.' + rule)
}

function parseAuthority(authority: string, defaultPort: number): { hostname: string; port: number } | null {
  const trimmed = authority.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']')
    if (closeIdx === -1) return null
    const host = trimmed.slice(1, closeIdx)
    const rest = trimmed.slice(closeIdx + 1)
    if (!rest) return { hostname: host, port: defaultPort }
    if (!rest.startsWith(':')) return null
    const port = Number(rest.slice(1))
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { hostname: host, port }
  }
  const lastColon = trimmed.lastIndexOf(':')
  if (lastColon === -1) {
    return { hostname: trimmed, port: defaultPort }
  }
  const host = trimmed.slice(0, lastColon)
  const port = Number(trimmed.slice(lastColon + 1))
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { hostname: host, port }
}

async function defaultLookup(hostname: string): Promise<SandboxProxyLookupAddress[]> {
  const ipVersion = net.isIP(hostname)
  if (ipVersion) {
    return [{ address: hostname, family: ipVersion }]
  }
  const records = await dns.lookup(hostname, { all: true, verbatim: false })
  return records.map(r => ({ address: r.address, family: r.family }))
}

/**
 * Evaluate whether a sandboxed process is permitted to reach `hostname:port` through the host policy proxy.
 *
 * Security invariants:
 * - Always resolves DNS once and returns `resolvedIp` so callers connect directly to the validated IP (defeating DNS rebinding).
 * - Fail-closed when domain allowlist is empty in proxy-only mode: no accidental open proxy.
 * - Always blocks private/loopback/link-local/metadata IPs unless explicitly overridden by a unit test.
 */
export async function evaluateSandboxProxyTarget(
  input: SandboxProxyEvaluationInput,
): Promise<SandboxProxyDecision> {
  const hostname = normalizeHostname(input.hostname)
  const { port, protocol, policy } = input
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { allowed: false, reason: '无效的目标主机或端口', hostname, port }
  }

  const allowedProtocols = Array.isArray(policy.allowedProtocols) && policy.allowedProtocols.length > 0
    ? policy.allowedProtocols
    : DEFAULT_NETWORK_POLICY.allowedProtocols
  if (!allowedProtocols.includes(protocol)) {
    return { allowed: false, reason: `协议 ${protocol} 不被策略允许`, hostname, port }
  }

  const allowedPorts = Array.isArray(policy.sandboxAllowedPorts) && policy.sandboxAllowedPorts.length > 0
    ? policy.sandboxAllowedPorts
    : DEFAULT_ALLOWED_PORTS
  if (!allowedPorts.includes(port)) {
    return { allowed: false, reason: `端口 ${port} 不在沙箱代理允许端口列表中（允许: ${allowedPorts.join(', ')}）`, hostname, port }
  }

  const allowDomains = Array.isArray(policy.allowDomains)
    ? policy.allowDomains.map(d => d.trim()).filter(Boolean)
    : []
  if (allowDomains.length === 0) {
    return {
      allowed: false,
      reason: '沙箱域名白名单为空，默认拒绝所有出网请求（请在安全设置中配置允许访问的域名）',
      hostname,
      port,
    }
  }

  // Deny list always overrides allow list.
  if (policy.denyListEnabled && Array.isArray(policy.denyDomains)) {
    for (const denied of policy.denyDomains) {
      if (matchesDomainRule(hostname, denied)) {
        return { allowed: false, reason: `域名 ${hostname} 命中黑名单规则（${denied}）`, hostname, port }
      }
    }
  }

  const matchedAllow = allowDomains.some(rule => matchesDomainRule(hostname, rule))
  if (!matchedAllow) {
    return { allowed: false, reason: `域名 ${hostname} 不在沙箱出网白名单中`, hostname, port }
  }

  // Resolve DNS once so the tunnel connects directly to the verified IP (anti-DNS-rebinding).
  const lookupFn = input.lookup ?? defaultLookup
  let resolved: SandboxProxyLookupAddress[]
  try {
    resolved = await lookupFn(hostname)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { allowed: false, reason: `DNS 解析失败: ${message}`, hostname, port }
  }
  if (!resolved.length) {
    return { allowed: false, reason: 'DNS 解析未返回有效地址', hostname, port }
  }

  const enforcePrivateBlock = input.enforcePrivateIpBlock !== false
  if (enforcePrivateBlock) {
    for (const entry of resolved) {
      if (isPrivateIP(entry.address)) {
        return {
          allowed: false,
          reason: `目标 IP ${entry.address} 属于私有/回环/保留网段（SSRF 防护）`,
          hostname,
          port,
          resolvedIp: entry.address,
          resolvedFamily: entry.family,
        }
      }
    }
  }

  if (policy.denyListEnabled && Array.isArray(policy.denyCidrs) && policy.denyCidrs.length > 0) {
    for (const entry of resolved) {
      if (!net.isIPv4(entry.address)) continue
      for (const cidrStr of policy.denyCidrs) {
        const cidr = parseCidr(cidrStr)
        if (cidr && v4InCidr(entry.address, cidr)) {
          return {
            allowed: false,
            reason: `目标 IP ${entry.address} 命中黑名单网段 ${cidrStr}`,
            hostname,
            port,
            resolvedIp: entry.address,
            resolvedFamily: entry.family,
          }
        }
      }
    }
  }

  return {
    allowed: true,
    reason: 'sandbox-proxy-policy-passed',
    hostname,
    port,
    resolvedIp: resolved[0].address,
    resolvedFamily: resolved[0].family,
  }
}

export function buildSandboxProxyEnv(port: number, token: string): Record<string, string> {
  const proxyUrl = `http://${PROXY_USERNAME}:${token}@127.0.0.1:${port}`
  const noProxy = 'localhost,127.0.0.1,::1'
  return {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NODE_USE_ENV_PROXY: '1',
  }
}

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function verifyProxyAuthHeader(headerValue: string | string[] | undefined, expectedToken: string): boolean {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue
  if (!raw || typeof raw !== 'string') return false
  const match = raw.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i)
  if (!match) return false
  let decoded: string
  try {
    decoded = Buffer.from(match[1], 'base64').toString('utf8')
  } catch {
    return false
  }
  const sep = decoded.indexOf(':')
  if (sep === -1) return false
  const user = decoded.slice(0, sep)
  const pass = decoded.slice(sep + 1)
  return timingSafeEquals(user, PROXY_USERNAME) && timingSafeEquals(pass, expectedToken)
}

function stripHopByHopProxyHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const cleaned: http.OutgoingHttpHeaders = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (lower === 'proxy-authorization' || lower === 'proxy-connection' || lower === 'keep-alive') {
      continue
    }
    cleaned[key] = value
  }
  return cleaned
}

/**
 * Localhost HTTP + HTTPS CONNECT policy proxy for OS-sandboxed processes (`networkMode: 'proxy-only'`).
 *
 * - Never performs TLS MITM: HTTPS uses standard CONNECT tunneling to the pre-validated IP.
 * - Requires per-instance random Basic `Proxy-Authorization` token so unrelated local processes cannot reuse it.
 * - Enforces domain allowlist/denylist, port allowlist, CIDR denylist, and strict private-IP SSRF blocking.
 * - Records every allow/deny decision to `auditLogStore`.
 */
export class SandboxPolicyProxy {
  private readonly server: http.Server
  private readonly token: string
  private readonly loadPolicyFn: () => Promise<NetworkPolicy>
  private readonly lookupFn?: SandboxProxyLookupFn
  private readonly enforcePrivateIpBlock: boolean
  private readonly onAudit?: (event: SandboxProxyAuditEvent) => void | Promise<void>
  private readonly connectTimeoutMs: number
  private readonly socketIdleTimeoutMs: number
  private readonly activeSockets = new Set<net.Socket>()
  private port = 0
  private started = false
  private closed = false
  private lastActivityAt = Date.now()

  constructor(options: SandboxPolicyProxyOptions = {}) {
    this.token = options.token ?? crypto.randomBytes(24).toString('hex')
    this.loadPolicyFn = options.loadPolicy ?? loadNetworkPolicy
    this.lookupFn = options.lookup
    this.enforcePrivateIpBlock = options.enforcePrivateIpBlock !== false
    this.onAudit = options.onAudit
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.socketIdleTimeoutMs = options.socketIdleTimeoutMs ?? DEFAULT_SOCKET_IDLE_TIMEOUT_MS

    this.server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res)
    })
    this.server.on('connect', (req, clientSocket, head) => {
      void this.handleConnectRequest(req, clientSocket as net.Socket, head)
    })
    this.server.on('connection', socket => {
      this.activeSockets.add(socket)
      this.lastActivityAt = Date.now()
      socket.once('close', () => {
        this.activeSockets.delete(socket)
        this.lastActivityAt = Date.now()
      })
    })
    this.server.on('clientError', (_err, socket) => {
      if (socket.writable) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      }
    })
  }

  async start(): Promise<SandboxProxyLease> {
    if (this.closed) {
      throw new Error('SandboxPolicyProxy has already been closed')
    }
    if (!this.started) {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          this.server.off('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          this.server.off('error', onError)
          const addr = this.server.address()
          if (!addr || typeof addr === 'string') {
            reject(new Error('SandboxPolicyProxy failed to resolve loopback port'))
            return
          }
          this.port = addr.port
          this.started = true
          // Never block graceful engine shutdown on an idle proxy socket.
          this.server.unref()
          resolve()
        }
        this.server.once('error', onError)
        this.server.once('listening', onListening)
        this.server.listen(0, '127.0.0.1')
      })
    }
    return this.getLease()
  }

  getLease(): SandboxProxyLease {
    if (!this.started || !this.port) {
      throw new Error('SandboxPolicyProxy is not listening')
    }
    const env = buildSandboxProxyEnv(this.port, this.token)
    return {
      endpoint: { kind: 'loopback', port: this.port },
      proxyUrl: env.HTTP_PROXY,
      port: this.port,
      token: this.token,
      env,
    }
  }

  isRunning(): boolean {
    return this.started && !this.closed
  }

  getActiveConnectionCount(): number {
    return this.activeSockets.size
  }

  getLastActivityAt(): number {
    return this.lastActivityAt
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.started = false
    for (const socket of this.activeSockets) {
      try {
        socket.destroy()
      } catch { /* ignore */ }
    }
    this.activeSockets.clear()
    await new Promise<void>(resolve => {
      try {
        this.server.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }

  private async recordAudit(event: SandboxProxyAuditEvent): Promise<void> {
    if (this.onAudit) {
      try {
        await this.onAudit(event)
      } catch { /* audit failure must not crash proxy */ }
      return
    }
    try {
      await auditLogStore.append({
        tenantId: event.tenantId,
        sessionId: event.sessionId,
        category: 'network',
        target: event.target,
        decision: event.decision,
        reason: event.reason,
        details: {
          source: 'sandbox-proxy',
          method: event.method,
          resolvedIp: event.resolvedIp,
        },
      })
    } catch { /* ignore audit storage errors when db is closed */ }
  }

  private async handleConnectRequest(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): Promise<void> {
    this.lastActivityAt = Date.now()
    const target = req.url ?? ''
    if (!verifyProxyAuthHeader(req.headers['proxy-authorization'], this.token)) {
      await this.recordAudit({
        method: 'CONNECT',
        target,
        decision: 'deny',
        reason: '代理认证失败（缺少或无效的 Proxy-Authorization 凭据）',
      })
      if (clientSocket.writable) {
        clientSocket.end(
          'HTTP/1.1 407 Proxy Authentication Required\r\n'
          + 'Proxy-Authenticate: Basic realm="Aether Sandbox Proxy"\r\n'
          + 'Connection: close\r\n\r\n',
        )
      }
      return
    }

    const parsed = parseAuthority(target, 443)
    if (!parsed) {
      await this.recordAudit({
        method: 'CONNECT',
        target,
        decision: 'deny',
        reason: '无效的 CONNECT 目标地址',
      })
      if (clientSocket.writable) {
        clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      }
      return
    }

    let policy: NetworkPolicy
    try {
      policy = await this.loadPolicyFn()
    } catch {
      policy = { ...DEFAULT_NETWORK_POLICY }
    }

    const decision = await evaluateSandboxProxyTarget({
      hostname: parsed.hostname,
      port: parsed.port,
      protocol: 'https:',
      policy,
      lookup: this.lookupFn,
      enforcePrivateIpBlock: this.enforcePrivateIpBlock,
    })

    await this.recordAudit({
      method: 'CONNECT',
      target: `https://${parsed.hostname}:${parsed.port}`,
      decision: decision.allowed ? 'allow' : 'deny',
      reason: decision.reason,
      resolvedIp: decision.resolvedIp,
    })

    if (!decision.allowed || !decision.resolvedIp) {
      if (clientSocket.writable) {
        const body = `Blocked by Aether sandbox network policy: ${decision.reason}\n`
        clientSocket.end(
          'HTTP/1.1 403 Forbidden\r\n'
          + 'Content-Type: text/plain; charset=utf-8\r\n'
          + `Content-Length: ${Buffer.byteLength(body)}\r\n`
          + 'Connection: close\r\n\r\n'
          + body,
        )
      }
      return
    }

    // Connect directly to the pre-validated IP to prevent DNS rebinding.
    const upstream = net.connect({
      host: decision.resolvedIp,
      port: parsed.port,
      ...(decision.resolvedFamily === 4 || decision.resolvedFamily === 6
        ? { family: decision.resolvedFamily }
        : {}),
    })
    this.activeSockets.add(upstream)
    upstream.once('close', () => {
      this.activeSockets.delete(upstream)
    })

    let established = false
    const connectTimer = setTimeout(() => {
      if (!established) {
        upstream.destroy(new Error('Upstream connect timeout'))
      }
    }, this.connectTimeoutMs)
    connectTimer.unref()

    upstream.once('connect', () => {
      established = true
      clearTimeout(connectTimer)
      upstream.setTimeout(this.socketIdleTimeoutMs, () => upstream.destroy())
      clientSocket.setTimeout(this.socketIdleTimeoutMs, () => clientSocket.destroy())
      if (!clientSocket.writable) {
        upstream.destroy()
        return
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.length > 0) {
        upstream.write(head)
      }
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })

    upstream.once('error', () => {
      clearTimeout(connectTimer)
      if (!established && clientSocket.writable) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      } else {
        clientSocket.destroy()
      }
    })

    clientSocket.once('error', () => {
      clearTimeout(connectTimer)
      upstream.destroy()
    })
    clientSocket.once('close', () => {
      clearTimeout(connectTimer)
      if (!upstream.destroyed) upstream.destroy()
    })
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    this.lastActivityAt = Date.now()
    const method = req.method ?? 'GET'
    const rawUrl = req.url ?? ''

    if (!verifyProxyAuthHeader(req.headers['proxy-authorization'], this.token)) {
      await this.recordAudit({
        method,
        target: rawUrl,
        decision: 'deny',
        reason: '代理认证失败（缺少或无效的 Proxy-Authorization 凭据）',
      })
      res.writeHead(407, {
        'Proxy-Authenticate': 'Basic realm="Aether Sandbox Proxy"',
        'Content-Type': 'text/plain; charset=utf-8',
      })
      res.end('Proxy authentication required\n')
      return
    }

    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl)
    } catch {
      await this.recordAudit({
        method,
        target: rawUrl,
        decision: 'deny',
        reason: '无效的代理请求 URL（需要完整 http:// 目标地址）',
      })
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Invalid absolute proxy URL\n')
      return
    }

    if (parsedUrl.protocol !== 'http:') {
      await this.recordAudit({
        method,
        target: rawUrl,
        decision: 'deny',
        reason: `明文代理仅支持 http: 协议（HTTPS 请使用 CONNECT 隧道）`,
      })
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Only http: requests are supported on plain proxy forwarding; use CONNECT for https:\n')
      return
    }

    const port = parsedUrl.port ? Number(parsedUrl.port) : 80
    let policy: NetworkPolicy
    try {
      policy = await this.loadPolicyFn()
    } catch {
      policy = { ...DEFAULT_NETWORK_POLICY }
    }

    const decision = await evaluateSandboxProxyTarget({
      hostname: parsedUrl.hostname,
      port,
      protocol: 'http:',
      policy,
      lookup: this.lookupFn,
      enforcePrivateIpBlock: this.enforcePrivateIpBlock,
    })

    await this.recordAudit({
      method,
      target: parsedUrl.toString(),
      decision: decision.allowed ? 'allow' : 'deny',
      reason: decision.reason,
      resolvedIp: decision.resolvedIp,
    })

    if (!decision.allowed || !decision.resolvedIp) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(`Blocked by Aether sandbox network policy: ${decision.reason}\n`)
      return
    }

    const outgoingHeaders = stripHopByHopProxyHeaders(req.headers)
    outgoingHeaders.host = parsedUrl.host

    const upstreamReq = http.request(
      {
        host: decision.resolvedIp,
        port,
        ...(decision.resolvedFamily === 4 || decision.resolvedFamily === 6
          ? { family: decision.resolvedFamily }
          : {}),
        method,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        headers: outgoingHeaders,
        timeout: policy.timeoutMs > 0 ? policy.timeoutMs : this.connectTimeoutMs,
      },
      upstreamRes => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      },
    )

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error('Upstream HTTP request timed out'))
    })
    upstreamReq.on('error', err => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(`Upstream proxy error: ${err.message}\n`)
      } else {
        res.destroy()
      }
    })
    req.on('aborted', () => {
      upstreamReq.destroy()
    })
    req.pipe(upstreamReq)
  }
}

// ─── Lazy singleton lifecycle for engine-wide sandbox proxy ──────────────────

let defaultProxy: SandboxPolicyProxy | null = null
let defaultProxyStarting: Promise<SandboxProxyLease> | null = null
let defaultProxyIdleTimer: NodeJS.Timeout | undefined

function scheduleDefaultProxyIdleCheck(): void {
  if (defaultProxyIdleTimer) clearInterval(defaultProxyIdleTimer)
  defaultProxyIdleTimer = setInterval(() => {
    if (!defaultProxy) {
      if (defaultProxyIdleTimer) {
        clearInterval(defaultProxyIdleTimer)
        defaultProxyIdleTimer = undefined
      }
      return
    }
    if (
      defaultProxy.getActiveConnectionCount() === 0
      && Date.now() - defaultProxy.getLastActivityAt() >= DEFAULT_HOST_IDLE_SHUTDOWN_MS
    ) {
      void closeDefaultSandboxPolicyProxy()
    }
  }, 60_000)
  defaultProxyIdleTimer.unref()
}

export async function ensureDefaultSandboxPolicyProxy(): Promise<SandboxProxyLease> {
  if (defaultProxy?.isRunning()) {
    return defaultProxy.getLease()
  }
  if (defaultProxyStarting) {
    return defaultProxyStarting
  }
  const instance = new SandboxPolicyProxy()
  defaultProxy = instance
  defaultProxyStarting = instance
    .start()
    .then(lease => {
      scheduleDefaultProxyIdleCheck()
      return lease
    })
    .catch(err => {
      if (defaultProxy === instance) defaultProxy = null
      throw err
    })
    .finally(() => {
      defaultProxyStarting = null
    })
  return defaultProxyStarting
}

export async function closeDefaultSandboxPolicyProxy(): Promise<void> {
  if (defaultProxyIdleTimer) {
    clearInterval(defaultProxyIdleTimer)
    defaultProxyIdleTimer = undefined
  }
  const instance = defaultProxy
  defaultProxy = null
  defaultProxyStarting = null
  if (instance) {
    await instance.close()
  }
}

/**
 * Determine whether the current persisted NetworkPolicy enables sandbox domain-level proxy-only egress.
 * Requires both `sandboxProxyEnabled === true` AND at least one non-empty domain in `allowDomains`
 * so an empty allowlist stays strictly offline (`networkMode: 'none'`).
 */
export async function shouldAutoEnableSandboxProxy(
  loadPolicyFn: () => Promise<NetworkPolicy> = loadNetworkPolicy,
): Promise<boolean> {
  try {
    const policy = await loadPolicyFn()
    if (!policy.sandboxProxyEnabled) return false
    return Array.isArray(policy.allowDomains) && policy.allowDomains.some(d => d.trim().length > 0)
  } catch {
    return false
  }
}
