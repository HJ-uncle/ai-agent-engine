import http from 'node:http'
import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_NETWORK_POLICY, type NetworkPolicy } from '../../../security/network-policy.js'
import {
  SandboxPolicyProxy,
  buildSandboxProxyEnv,
  evaluateSandboxProxyTarget,
  matchesDomainRule,
  shouldAutoEnableSandboxProxy,
  type SandboxProxyAuditEvent,
} from '../policy-proxy.js'

const activeProxies: SandboxPolicyProxy[] = []
const activeServers: Array<http.Server | net.Server> = []

afterEach(async () => {
  while (activeProxies.length > 0) {
    await activeProxies.pop()!.close()
  }
  while (activeServers.length > 0) {
    const server = activeServers.pop()!
    await new Promise<void>(resolve => {
      try {
        server.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }
})

function startHttpEchoServer(): Promise<{ server: http.Server; port: number; receivedHeaders: http.IncomingHttpHeaders[] }> {
  const receivedHeaders: http.IncomingHttpHeaders[] = []
  const server = http.createServer((req, res) => {
    receivedHeaders.push({ ...req.headers })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, url: req.url, host: req.headers.host }))
  })
  activeServers.push(server)
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo
      resolve({ server, port: addr.port, receivedHeaders })
    })
  })
}

function startTcpEchoServer(): Promise<{ server: net.Server; port: number }> {
  const server = net.createServer(socket => {
    socket.on('data', chunk => {
      socket.write(Buffer.concat([Buffer.from('echo:'), chunk]))
    })
  })
  activeServers.push(server)
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo
      resolve({ server, port: addr.port })
    })
  })
}

function basicProxyAuth(token: string, user = 'aether'): string {
  return `Basic ${Buffer.from(`${user}:${token}`, 'utf8').toString('base64')}`
}

function sendRawConnect(
  proxyPort: number,
  target: string,
  authHeader?: string,
  payloadAfterConnect?: string,
): Promise<{ statusLine: string; body: string; tunnelReply: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: proxyPort })
    let raw = ''
    let headerParsed = false
    let statusLine = ''
    let body = ''
    let tunnelReply = ''

    socket.once('connect', () => {
      const lines = [
        `CONNECT ${target} HTTP/1.1`,
        `Host: ${target}`,
        ...(authHeader ? [`Proxy-Authorization: ${authHeader}`] : []),
        '',
        '',
      ]
      socket.write(lines.join('\r\n'))
    })

    socket.on('data', chunk => {
      const text = chunk.toString('utf8')
      if (!headerParsed) {
        raw += text
        const idx = raw.indexOf('\r\n\r\n')
        if (idx === -1) return
        headerParsed = true
        const headerBlock = raw.slice(0, idx)
        const remainder = raw.slice(idx + 4)
        statusLine = headerBlock.split('\r\n')[0] ?? ''
        if (statusLine.includes('200') && payloadAfterConnect) {
          if (remainder) tunnelReply += remainder
          socket.write(payloadAfterConnect)
          if (tunnelReply.includes(`echo:${payloadAfterConnect}`)) {
            socket.end()
          }
          return
        }
        body += remainder
      } else if (statusLine.includes('200') && payloadAfterConnect) {
        tunnelReply += text
        if (tunnelReply.includes(`echo:${payloadAfterConnect}`)) {
          socket.end()
        }
      } else {
        body += text
      }
    })

    socket.once('end', () => resolve({ statusLine, body, tunnelReply }))
    socket.once('close', () => resolve({ statusLine, body, tunnelReply }))
    socket.once('error', reject)
  })
}

function sendProxiedHttpRequest(
  proxyPort: number,
  targetUrl: string,
  authHeader?: string,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: targetUrl,
        headers: {
          ...(authHeader ? { 'Proxy-Authorization': authHeader } : {}),
        },
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', c => chunks.push(Buffer.from(c)))
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.once('error', reject)
    req.end()
  })
}

describe('SandboxPolicyProxy & evaluateSandboxProxyTarget', () => {
  it('matches exact and subdomain rules while rejecting look-alike suffixes', () => {
    expect(matchesDomainRule('registry.npmjs.org', 'registry.npmjs.org')).toBe(true)
    expect(matchesDomainRule('api.github.com', '*.github.com')).toBe(true)
    expect(matchesDomainRule('github.com', '.github.com')).toBe(true)
    expect(matchesDomainRule('evilgithub.com', 'github.com')).toBe(false)
  })

  it('fails closed when allowDomains is empty, blocks private IPs (SSRF), denylists, and non-allowed ports', async () => {
    const basePolicy: NetworkPolicy = {
      ...DEFAULT_NETWORK_POLICY,
      sandboxProxyEnabled: true,
      allowListEnabled: true,
      allowDomains: [],
      denyDomains: ['metadata.google.internal', 'blocked.example.com'],
      denyCidrs: ['198.51.100.0/24'],
      sandboxAllowedPorts: [80, 443],
    }

    // 1. Empty allowlist -> fail-closed
    const emptyRes = await evaluateSandboxProxyTarget({
      hostname: 'registry.npmjs.org',
      port: 443,
      protocol: 'https:',
      policy: basePolicy,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    expect(emptyRes.allowed).toBe(false)

    const configuredPolicy: NetworkPolicy = {
      ...basePolicy,
      allowDomains: ['example.com', '*.npmjs.org'],
    }

    // 2. Allowed domain + public IP -> allowed with pinned resolvedIp
    const okRes = await evaluateSandboxProxyTarget({
      hostname: 'registry.npmjs.org',
      port: 443,
      protocol: 'https:',
      policy: configuredPolicy,
      lookup: async () => [{ address: '104.16.25.34', family: 4 }],
    })
    expect(okRes.allowed).toBe(true)
    expect(okRes.resolvedIp).toBe('104.16.25.34')

    // 3. Denylist overrides allowlist subdomain
    const denyRes = await evaluateSandboxProxyTarget({
      hostname: 'blocked.example.com',
      port: 443,
      protocol: 'https:',
      policy: configuredPolicy,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    expect(denyRes.allowed).toBe(false)

    // 4. SSRF private/loopback/cloud-metadata IP blocked even when domain is allowlisted
    for (const privateIp of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '::1', '::ffff:127.0.0.1']) {
      const ssrfRes = await evaluateSandboxProxyTarget({
        hostname: 'api.example.com',
        port: 443,
        protocol: 'https:',
        policy: configuredPolicy,
        lookup: async () => [{ address: privateIp, family: privateIp.includes(':') ? 6 : 4 }],
      })
      expect(ssrfRes.allowed).toBe(false)
      expect(ssrfRes.reason).toContain('SSRF')
    }

    // 5. CIDR denylist blocks matching public IP
    const cidrRes = await evaluateSandboxProxyTarget({
      hostname: 'api.example.com',
      port: 443,
      protocol: 'https:',
      policy: configuredPolicy,
      lookup: async () => [{ address: '198.51.100.42', family: 4 }],
    })
    expect(cidrRes.allowed).toBe(false)

    // 6. Disallowed port blocked
    const portRes = await evaluateSandboxProxyTarget({
      hostname: 'api.example.com',
      port: 22,
      protocol: 'https:',
      policy: configuredPolicy,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    expect(portRes.allowed).toBe(false)
  })

  it('enforces Proxy-Authorization (407), audits denied requests, strips Proxy-Authorization on HTTP forwarding, and tunnels HTTPS CONNECT to the pre-resolved IP', async () => {
    const httpEcho = await startHttpEchoServer()
    const tcpEcho = await startTcpEchoServer()
    const audits: SandboxProxyAuditEvent[] = []
    let lookupCalls = 0

    const policy: NetworkPolicy = {
      ...DEFAULT_NETWORK_POLICY,
      sandboxProxyEnabled: true,
      allowListEnabled: true,
      allowDomains: ['allowed.test'],
      sandboxAllowedPorts: [httpEcho.port, tcpEcho.port, 80, 443],
    }

    const proxy = new SandboxPolicyProxy({
      loadPolicy: async () => policy,
      lookup: async hostname => {
        lookupCalls++
        if (hostname === 'allowed.test') {
          return [{ address: '127.0.0.1', family: 4 }]
        }
        return [{ address: '93.184.216.34', family: 4 }]
      },
      // Disabled ONLY here so the offline test can connect to our local loopback echo servers.
      enforcePrivateIpBlock: false,
      onAudit: event => {
        audits.push(event)
      },
    })
    activeProxies.push(proxy)

    const lease = await proxy.start()
    expect(lease.endpoint).toEqual({ kind: 'loopback', port: lease.port })
    expect(buildSandboxProxyEnv(lease.port, lease.token).HTTPS_PROXY).toContain(`aether:${lease.token}@127.0.0.1:${lease.port}`)

    // 1. Missing / wrong auth -> 407 on both HTTP and CONNECT
    const unauthHttp = await sendProxiedHttpRequest(lease.port, `http://allowed.test:${httpEcho.port}/ping`)
    expect(unauthHttp.statusCode).toBe(407)
    const wrongAuthConnect = await sendRawConnect(lease.port, `allowed.test:${tcpEcho.port}`, basicProxyAuth('wrong-token'))
    expect(wrongAuthConnect.statusLine).toContain('407')

    // 2. Authenticated non-allowlisted domain -> 403
    const deniedHttp = await sendProxiedHttpRequest(
      lease.port,
      `http://blocked.test:${httpEcho.port}/secret`,
      basicProxyAuth(lease.token),
    )
    expect(deniedHttp.statusCode).toBe(403)

    // 3. Authenticated allowlisted HTTP -> 200 and Proxy-Authorization stripped before reaching upstream
    const okHttp = await sendProxiedHttpRequest(
      lease.port,
      `http://allowed.test:${httpEcho.port}/hello?x=1`,
      basicProxyAuth(lease.token),
    )
    expect(okHttp.statusCode).toBe(200)
    expect(JSON.parse(okHttp.body)).toMatchObject({
      ok: true,
      url: '/hello?x=1',
      host: `allowed.test:${httpEcho.port}`,
    })
    expect(httpEcho.receivedHeaders.at(-1)?.['proxy-authorization']).toBeUndefined()

    // 4. Authenticated allowlisted CONNECT -> 200 tunnel, single DNS resolution (no rebinding window)
    const lookupsBeforeConnect = lookupCalls
    const okConnect = await sendRawConnect(
      lease.port,
      `allowed.test:${tcpEcho.port}`,
      basicProxyAuth(lease.token),
      'tls-client-hello',
    )
    expect(okConnect.statusLine).toContain('200')
    expect(okConnect.tunnelReply).toContain('echo:tls-client-hello')
    expect(lookupCalls - lookupsBeforeConnect).toBe(1)

    // 5. Audit log recorded both denies and allows
    expect(audits.some(a => a.decision === 'deny' && a.method === 'CONNECT')).toBe(true)
    expect(audits.some(a => a.decision === 'deny' && a.target.includes('blocked.test'))).toBe(true)
    expect(audits.some(a => a.decision === 'allow' && a.method === 'CONNECT' && a.resolvedIp === '127.0.0.1')).toBe(true)
  })

  it('auto-enables sandbox proxy only when sandboxProxyEnabled=true and allowDomains is non-empty', async () => {
    expect(
      await shouldAutoEnableSandboxProxy(async () => ({
        ...DEFAULT_NETWORK_POLICY,
        sandboxProxyEnabled: false,
        allowDomains: ['registry.npmjs.org'],
      })),
    ).toBe(false)

    expect(
      await shouldAutoEnableSandboxProxy(async () => ({
        ...DEFAULT_NETWORK_POLICY,
        sandboxProxyEnabled: true,
        allowDomains: [],
      })),
    ).toBe(false)

    expect(
      await shouldAutoEnableSandboxProxy(async () => ({
        ...DEFAULT_NETWORK_POLICY,
        sandboxProxyEnabled: true,
        allowDomains: ['registry.npmjs.org'],
      })),
    ).toBe(true)
  })
})
