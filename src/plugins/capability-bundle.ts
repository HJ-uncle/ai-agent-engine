import fs from 'node:fs'
import path from 'node:path'
import { encrypt, decrypt } from '../utils/encryption.js'
import { skillsRegistry } from '../skills/skills-registry.js'
import type { ExternalSkill } from '../skills/external-loader.js'
import { setPluginManagedMcpServers, type McpServerRecord } from '../storage/mcp/mcp-config.js'
import { onPluginChanged } from './change-events.js'
import { assertSafePluginHttpUrl } from './http-tool-runner.js'
import { PluginService, validatePluginPath } from './service.js'
import { PluginError } from './types.js'

const SECRET_PLACEHOLDER_RE = /\$\{secret:([a-zA-Z0-9_.-]{1,64})\}/g
const SAFE_SECRET_KEY_RE = /^[a-zA-Z0-9_.-]{1,64}$/
const MAX_SKILL_MARKDOWN_BYTES = 128 * 1024

interface SecretStoreFile {
  version: 1
  /** Map of "<pluginId>:<connectorId>" -> { [secretKey]: encryptedString } */
  entries: Record<string, Record<string, string>>
}

export interface PluginConnectorSecretStatus {
  pluginId: string
  connectorId: string
  configuredKeys: string[]
  requiredKey?: string
  authStatus: 'ready' | 'needs_auth'
}

export function extractConnectorSecretPlaceholders(headers?: Record<string, string>): string[] {
  if (!headers) return []
  const keys = new Set<string>()
  for (const value of Object.values(headers)) {
    SECRET_PLACEHOLDER_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = SECRET_PLACEHOLDER_RE.exec(value)) !== null) {
      keys.add(match[1])
    }
  }
  return [...keys]
}

export class PluginCapabilityBundleCoordinator {
  private readonly service: PluginService
  private readonly unsubscribe: () => void
  private readonly secretsRoot: string

  constructor(service = new PluginService()) {
    this.service = service
    this.secretsRoot = service.rootDir
    this.unsubscribe = onPluginChanged(event => {
      if (event.root !== this.service.rootDir) return
      if (event.reason === 'settings' && event.hotReload !== false) return
      void this.syncTenant(event.tenantId).catch(() => undefined)
    })
  }

  private secretFilePath(tenantId: string): string {
    const safeTenant = tenantId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'default'
    return path.join(this.secretsRoot, safeTenant, '.connector-secrets.json')
  }

  private readSecrets(tenantId: string): SecretStoreFile {
    const file = this.secretFilePath(tenantId)
    if (!fs.existsSync(file)) return { version: 1, entries: {} }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as SecretStoreFile
      if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === 'object') {
        return parsed
      }
    } catch { /* Treat corrupted store as empty; never throw on read. */ }
    return { version: 1, entries: {} }
  }

  private writeSecrets(tenantId: string, store: SecretStoreFile): void {
    const file = this.secretFilePath(tenantId)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, file)
  }

  private bucketKey(pluginId: string, connectorId: string): string {
    return `${pluginId}:${connectorId}`
  }

  setConnectorSecret(tenantId: string, pluginId: string, connectorId: string, secretKey: string, plaintext: string): PluginConnectorSecretStatus {
    if (!SAFE_SECRET_KEY_RE.test(secretKey)) {
      throw new PluginError('PLUGIN_SECRET_KEY', '凭据键名只能包含字母、数字、下划线、点或连字符（1–64 字符）')
    }
    if (typeof plaintext !== 'string' || !plaintext.trim() || plaintext.length > 16_384) {
      throw new PluginError('PLUGIN_SECRET_VALUE', '凭据值不能为空且不超过 16 KiB')
    }
    const store = this.readSecrets(tenantId)
    const bucket = this.bucketKey(pluginId, connectorId)
    store.entries[bucket] = { ...(store.entries[bucket] ?? {}), [secretKey]: encrypt(plaintext) }
    this.writeSecrets(tenantId, store)
    void this.syncTenant(tenantId).catch(() => undefined)
    return {
      pluginId,
      connectorId,
      configuredKeys: Object.keys(store.entries[bucket]),
      authStatus: 'ready',
    }
  }

  deleteConnectorSecret(tenantId: string, pluginId: string, connectorId: string, secretKey?: string): void {
    const store = this.readSecrets(tenantId)
    const bucket = this.bucketKey(pluginId, connectorId)
    if (!store.entries[bucket]) return
    if (secretKey) {
      delete store.entries[bucket][secretKey]
      if (!Object.keys(store.entries[bucket]).length) delete store.entries[bucket]
    } else {
      delete store.entries[bucket]
    }
    this.writeSecrets(tenantId, store)
    void this.syncTenant(tenantId).catch(() => undefined)
  }

  listConnectorSecretKeys(tenantId: string, pluginId: string, connectorId: string): string[] {
    const store = this.readSecrets(tenantId)
    return Object.keys(store.entries[this.bucketKey(pluginId, connectorId)] ?? {})
  }

  /**
   * Resolve `${secret:<key>}` placeholders inside host process right before outbound MCP request.
   * Never expose plaintext secrets back to plugin Node/Webview code or frontend responses.
   */
  resolveConnectorHeaders(
    tenantId: string,
    pluginId: string,
    connectorId: string,
    rawHeaders?: Record<string, string>,
  ): { headers: Record<string, string>; missingKeys: string[] } {
    if (!rawHeaders) return { headers: {}, missingKeys: [] }
    const store = this.readSecrets(tenantId)
    const encryptedBucket = store.entries[this.bucketKey(pluginId, connectorId)] ?? {}
    const missing = new Set<string>()
    const resolved: Record<string, string> = {}
    for (const [headerName, headerValue] of Object.entries(rawHeaders)) {
      resolved[headerName] = headerValue.replace(SECRET_PLACEHOLDER_RE, (_full, key: string) => {
        const cipher = encryptedBucket[key]
        if (!cipher) {
          missing.add(key)
          return ''
        }
        try {
          return decrypt(cipher)
        } catch {
          missing.add(key)
          return ''
        }
      })
    }
    return { headers: resolved, missingKeys: [...missing] }
  }

  async syncTenant(tenantId = 'default'): Promise<{ skills: ExternalSkill[]; connectors: McpServerRecord[] }> {
    if (process.env.AETHER_PLUGIN_BUNDLES_ENABLED === '0') {
      skillsRegistry.setPluginSkillsLayer([])
      setPluginManagedMcpServers([])
      return { skills: [], connectors: [] }
    }

    const plugins = await this.service.list(tenantId)
    const skills: ExternalSkill[] = []
    const connectors: McpServerRecord[] = []

    for (const record of plugins) {
      if (!record.enabled || !record.publishedRevision) continue
      const contributes = record.manifest.contributes
      if (!contributes?.skills?.length && !contributes?.connectors?.length) continue

      let snapshot
      try {
        snapshot = await this.service.snapshot(tenantId, record.id, record.publishedRevision)
      } catch {
        continue
      }

      for (const skillDecl of contributes.skills ?? []) {
        try {
          validatePluginPath(skillDecl.entry)
          const content = snapshot.files[skillDecl.entry]
          if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_SKILL_MARKDOWN_BYTES) continue
          const namespaced = `plugin:${record.id}:${skillDecl.id}`
          skills.push({
            id: namespaced,
            name: namespaced,
            description: `${skillDecl.description} [来自插件：${record.name}]`,
            skillMdPath: path.join(snapshot.directory, skillDecl.entry),
            inlineContent: content,
            order: 900,
            enabled: true,
            scope: 'global',
            version: record.manifest.version,
            managedByPluginId: record.id,
          })
        } catch {
          // Skip invalid single skill entry without disrupting other plugins.
        }
      }

      const allowHosts = record.manifest.network?.allowHosts ?? []
      for (const conn of contributes.connectors ?? []) {
        try {
          await assertSafePluginHttpUrl(conn.url, allowHosts)
        } catch {
          // Refuse connectors failing HTTPS/allowHost/SSRF boundary checks.
          continue
        }
        const configuredKeys = new Set(this.listConnectorSecretKeys(tenantId, record.id, conn.id))
        const requiredKeys = new Set<string>(extractConnectorSecretPlaceholders(conn.headers))
        if (conn.auth?.secretKey) requiredKeys.add(conn.auth.secretKey)
        const needsAuth = (conn.auth && conn.auth.kind !== 'none' && requiredKeys.size === 0)
          || [...requiredKeys].some(key => !configuredKeys.has(key))

        const mcpId = `plugin-${record.id}-${conn.id}`
        connectors.push({
          id: mcpId,
          name: conn.title,
          description: `${conn.description ?? conn.title} [来自插件：${record.name}]`,
          enabled: !needsAuth,
          transportType: conn.transportType,
          url: conn.url,
          // Never expose plaintext secrets in McpServerRecord metadata; retain placeholders only.
          ...(conn.headers ? { headers: { ...conn.headers } } : {}),
          toolLoading: conn.toolLoading ?? 'on-demand',
          isBuiltIn: false,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          scope: 'global',
          managedByPluginId: record.id,
          connectorId: conn.id,
          authStatus: needsAuth ? 'needs_auth' : 'ready',
        })
      }
    }

    skillsRegistry.setPluginSkillsLayer(skills)
    setPluginManagedMcpServers(connectors)
    return { skills, connectors }
  }

  close(): void {
    this.unsubscribe()
  }
}
