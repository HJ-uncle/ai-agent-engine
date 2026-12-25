import type { PluginContributions } from './contributions.js'
import type { PluginCapabilityId } from './capabilities.js'
import type { PluginHostContext } from './host-context.js'
import type { PluginSettingsSchema } from './settings-schema.js'
import type { ExtensionSandboxConfig } from '../core/sandbox/types.js'
import type { SecurityMode } from '../security/policy-engine.js'
export interface PluginHttpToolConfig {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  urlTemplate: string
  headers?: Record<string, string>
  bodyTemplate?: unknown
  timeoutMs?: number
}

export interface PluginToolManifest {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  /** Execution backend: 'node' (default) or declarative 'http' without spawning a child process. */
  kind?: 'node' | 'http'
  /** A UTF-8 .mjs / .ts / .mts file in this immutable revision (required when kind !== 'http'). */
  entry?: string
  /** Optional handler export key when multiple tools share an entry via $AE.defineTools(). */
  exportName?: string
  /** Override per-tool execution mode ('ephemeral' spawns per call; 'persistent' uses warm worker pool). */
  executionMode?: 'ephemeral' | 'persistent'
  /** Declarative HTTP tool specification when kind === 'http'. */
  http?: PluginHttpToolConfig
}

export interface PluginManifest {
  apiVersion: 1
  id: string
  name: string
  version: string
  description: string
  runtime: 'node'
  /** Default execution mode for Node tools in this plugin ('ephemeral' by default). */
  executionMode?: 'ephemeral' | 'persistent'
  /** Host compatibility requirements (semver range, e.g. ">=1.2.0"). */
  engines?: { aether?: string }
  /** Allowed outbound hostnames for declarative HTTP tools (SSRF-guarded). */
  network?: { allowHosts?: string[] }
  tools: PluginToolManifest[]
  contributes?: PluginContributions
  /** Optional bounded schema for structured host settings UI, secret separation and hot reload. */
  settingsSchema?: PluginSettingsSchema
  /** Requested capabilities are declarations only; grants are stored separately and default to deny. */
  permissions?: { requested: PluginCapabilityId[] }
}

export interface PluginPermissionDiff {
  retained: PluginCapabilityId[]
  added: PluginCapabilityId[]
  removed: PluginCapabilityId[]
}
export interface PluginImportUpgradeInfo {
  existingVersion: string
  existingRevision: number
  sameOrigin: boolean
  diff: PluginPermissionDiff
}
export interface PluginRevision { revision: number; hash: string; createdAt: number; publishedAt?: number }
export interface PluginRecord {
  id: string
  name: string
  description: string
  enabled: boolean
  revision: number
  publishedRevision?: number
  manifest: PluginManifest
  files: Record<string, string>
  revisions: PluginRevision[]
  source?: Record<string, unknown>
  /** User grants, always a subset of manifest.permissions.requested. */
  permissionGrants?: PluginCapabilityId[]
  permissionRevision?: number
  /** Previously reviewed manifest.permissions.requested list used for upgrade permission diffs. */
  reviewedRequestedPermissions?: PluginCapabilityId[]
  /** When true, published plugin tools are discoverable in chat via load_tools("plugin:<id>"). */
  allowAiAutoInvoke?: boolean
  /** Normalized origin fingerprint used to detect same-origin upgrades vs foreign replacements. */
  originFingerprint?: string
  /** User-owned Agent tool deny list, independent of plugin-controlled settings and version. */
  agentDisabledTools?: string[]
  createdAt: number
  updatedAt: number
}

export interface PluginSnapshot {
  id: string
  tenantId: string
  manifest: PluginManifest
  files: Record<string, string>
  directory: string
  hash: string
  revision: number
}

export interface CreatePluginInput {
  manifest: PluginManifest
  files: Record<string, string>
  source?: Record<string, unknown>
}
export interface UpdatePluginInput extends CreatePluginInput { expectedRevision: number }
export interface PluginArtifact { path: string; content: string; encoding?: 'utf8' | 'base64' }
export interface PluginRunResult {
  result: unknown
  artifacts: PluginArtifact[]
  stderr: string
  /** True when stderr is a 64 KiB tail preview; execution itself is not truncated. */
  stderrTruncated?: boolean
  durationMs: number
}
export interface PluginRunOptions {
  signal?: AbortSignal
  cwd?: string
  /** Optional caller policy. Omitted or 0 means no extra plugin-specific ceiling. */
  timeoutMs?: number
  maxInputBytes?: number
  maxOutputBytes?: number
  maxStderrBytes?: number
  /** Optional host policy; omitted or 0 adds no plugin-specific memory ceiling. */
  maxMemoryMb?: number
  /** Service-created snapshots carry a tenant identity only to scope resource limits. */
  tenantId?: string
  /** Host-owned dispatch; child requests cannot choose tenant, plugin, revision or bound session. */
  capability?: (call: { capability: string; method: string; args: Record<string, unknown> }, signal: AbortSignal,
    onEvent?: import('./capability-stream-types.js').PluginStreamListener) => Promise<unknown>
  hostContext?: PluginHostContext & { sessionId?: string | null; workspacePath?: string | null }
  /** Optional OS sandbox, env allowlist, cache reuse and network policy for plugin execution. */
  sandbox?: ExtensionSandboxConfig
  /** Session security mode governing env sanitization and sandbox enforcement. */
  securityMode?: SecurityMode
  /** Override capability transport ('socket' uses one-time-token UDS/Named Pipe to cross OS sandboxes). */
  capabilityTransport?: 'ipc' | 'socket'
  /** Host-side lookup for ${secret:<key>} placeholders in declarative HTTP tools; never exposed to plugin JS. */
  resolveSecret?: (key: string) => string | undefined
}

export class PluginError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'PluginError'
  }
}
