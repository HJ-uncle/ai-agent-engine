/**
 * Enterprise-grade session portability types & contracts.
 * Shared across offline `.aether-session` bundles and future LAN/IoT delta sync.
 */

export const BUNDLE_FORMAT = 'aether-session-bundle' as const
export const BUNDLE_SCHEMA_VERSION = 1 as const
export const BUNDLE_EXTENSION = '.aether-session' as const

export type WorkspaceBundleMode = 'managed-scratch' | 'bound-project'
export type ImportWorkspaceMode = 'auto' | 'direct-ref' | 'materialize' | 'skip'
export type WorkspaceResolutionKind = 'local-direct-ref' | 'smart-relink' | 'materialize' | 'scratch-only' | 'skip'

export interface SessionRevisionWatermark {
  historyDbSeq: number
  contentHash: string
  lamportSeq: number
}

export interface WorkspaceReferenceMetadata {
  originalPath: string
  normalizedName: string
  gitRemote?: string
  gitHeadCommit?: string
  directoryDigest?: string
  fileCount: number
  totalBytes: number
  excludedRules: string[]
}

export interface BundleEncryptionKdf {
  algorithm: 'scrypt'
  saltHex: string
  ivHex: string
  authTagHex: string
  n: number
  r: number
  p: number
}

export interface BundleSecurityMetadata {
  sanitized: true
  encrypted: boolean
  payloadCipher: 'aes-256-gcm' | null
  kdf?: BundleEncryptionKdf
}

export interface BundleIntegrityMetadata {
  casCount: number
  filesSha256: Record<string, string>
}

export interface SessionBundleManifest {
  format: typeof BUNDLE_FORMAT
  schemaVersion: typeof BUNDLE_SCHEMA_VERSION
  bundleId: string
  exportedAt: number
  source: {
    engineVersion: string
    clientVersion?: string
    platform: NodeJS.Platform
    machineFingerprint: string
    nodeId: string
  }
  session: {
    sessionId: string
    title?: string
    mode: WorkspaceBundleMode
    agentId: string | null
    modelId?: string
    createdAt: number
    updatedAt: number
    turnCount: number
    messageCount: number
    subagentCount: number
    revision: SessionRevisionWatermark
  }
  workspace: {
    mode: WorkspaceBundleMode
    included: boolean
    scratchIncluded: boolean
    reference?: WorkspaceReferenceMetadata
    scratchFileCount: number
    scratchTotalBytes: number
    projectFileCount: number
    projectTotalBytes: number
  }
  includes: {
    subagents: boolean
    plan: boolean
    deliverables: boolean
    media: boolean
    changes: boolean
    sessionMemory: boolean
    clientMeta: boolean
  }
  security: BundleSecurityMetadata
  integrity: BundleIntegrityMetadata
}

export interface PortabilityProgressEvent {
  phase: 'scanning' | 'collecting' | 'packing' | 'inspecting' | 'staging' | 'backing-up' | 'committing' | 'syncing-workspace' | 'done'
  completed: number
  total: number
  message: string
}

export interface ExportSessionOptions {
  /** Include bound project workspace files (default: false — local zero-copy ref suffices on same machine). */
  includeWorkspace?: boolean
  /** Include session private scratch directory & attachments (default: true). */
  includeScratch?: boolean
  /** Include file_changes & change snapshots (default: true). */
  includeChanges?: boolean
  /** Include session-scoped memory graph nodes (scope='session' only, never global; default: true). */
  includeSessionMemory?: boolean
  /** Optional custom title (e.g. from desktop client). */
  title?: string
  /** Optional opaque client shell metadata (stored in client/meta.json; headless servers ignore it). */
  clientMeta?: Record<string, unknown>
  /** Optional client version string. */
  clientVersion?: string
  /** Optional output file path for zero-copy local disk write. If omitted, returns Buffer. */
  outputPath?: string
  /** Optional AES-256-GCM passphrase encryption. */
  passphrase?: string
  /** Additional workspace exclusion patterns (POSIX-style globs/prefixes). */
  excludePatterns?: string[]
  /** Allow exporting sensitive workspace files like .env / *.key (default: false). */
  includeSensitiveWorkspaceFiles?: boolean
  /** Max total workspace bytes to pack (default: 512 MiB). */
  maxWorkspaceBytes?: number
  onProgress?: (event: PortabilityProgressEvent) => void
  signal?: AbortSignal
}

export interface ExportEstimate {
  sessionId: string
  mode: WorkspaceBundleMode
  contextBytes: number
  casBytes: number
  scratchBytes: number
  scratchFileCount: number
  projectBytes: number
  projectFileCount: number
  boundWorkspacePath: string | null
  excludedRules: string[]
  estimatedContextOnlyBytes: number
  estimatedWithWorkspaceBytes: number
}

export interface ExportSessionResult {
  manifest: SessionBundleManifest
  outputPath?: string
  buffer?: Buffer
  bundleBytes: number
  durationMs: number
}

export interface ExistingSessionConflict {
  exists: boolean
  sessionId: string
  running: boolean
  activeRunIds: string[]
  existingMessageCount: number
  existingBoundWorkspace: string | null
}

export interface WorkspaceResolutionPlan {
  kind: WorkspaceResolutionKind
  reason: string
  targetPath: string | null
  sameMachine: boolean
  canDirectRef: boolean
  canMaterialize: boolean
  willOverwriteWorkspaceFiles: boolean
}

export interface ImportInspectOptions {
  passphrase?: string
  /** Known local project paths (e.g. from desktop client) used for L2 smart-relink by gitRemote. */
  registeredProjectPaths?: string[]
  /** Preferred workspace mode override. */
  workspaceMode?: ImportWorkspaceMode
  /** Explicit destination directory when materializing project workspace. */
  targetWorkspaceDir?: string
  /** Whether to overwrite local bound workspace files when direct-ref hits (default: false unless user requests). */
  overwriteWorkspaceFiles?: boolean
  /** Target session ID override (or asCopy generates a fresh one). */
  targetSessionId?: string
  asCopy?: boolean
  /** Force treating target as remote/cross-machine (disables L1 local direct-ref). */
  isRemoteTarget?: boolean
}

export interface ImportInspectResult {
  manifest: SessionBundleManifest
  encrypted: boolean
  requiresPassphrase: boolean
  targetSessionId: string
  conflict: ExistingSessionConflict
  workspacePlan: WorkspaceResolutionPlan
  warnings: string[]
  caseCollisions: Array<{ lower: string; paths: string[] }>
}

export interface ImportSessionOptions extends ImportInspectOptions {
  /** Overwrite existing same-ID session and its workspace (default: true). */
  overwrite?: boolean
  /** Allow stopping active runs on the target session before overwriting (default: false). */
  stopRunningSession?: boolean
  /** Max uncompressed bundle bytes allowed (default: 2 GiB). */
  maxUncompressedBytes?: number
  onProgress?: (event: PortabilityProgressEvent) => void
  signal?: AbortSignal
}

export interface ImportSessionResult {
  txId: string
  sessionId: string
  originalSessionId: string
  overwritten: boolean
  rollbackAvailable: boolean
  workspaceResolution: WorkspaceResolutionKind
  workspaceRoot: string | null
  bindingEpoch: string | null
  restored: {
    messages: number
    subagents: number
    rootRuns: number
    todos: number
    deliverables: number
    mediaAssets: number
    fileChanges: number
    sessionMemoryNodes: number
    casObjects: number
    scratchFilesWritten: number
    projectFilesWritten: number
    projectFilesRemoved: number
  }
  clientMeta: Record<string, unknown> | null
  warnings: string[]
  durationMs: number
}

export interface RollbackImportResult {
  txId: string
  sessionId: string
  restoredPreviousSession: boolean
  workspaceRoot: string | null
  restoredWorkspaceFiles: number
  removedWorkspaceFiles: number
}

/**
 * Minimal transport abstraction so offline ZIP bundles and future LAN/IoT
 * delta sync share the exact same manifest + CAS serialization model.
 */
export interface BundleEntry {
  name: string
  data: Uint8Array
  /** Set true for already-compressed payloads (.gz, media) to skip deflate. */
  store?: boolean
}

export interface BundleSink {
  writeEntry(entry: BundleEntry): void | Promise<void>
  finalize(): Promise<{ bytes: number; outputPath?: string; buffer?: Buffer }>
}

export interface BundleSource {
  readManifestFast(): Promise<SessionBundleManifest>
  listEntries(): Promise<string[]>
  readEntry(name: string): Promise<Uint8Array | null>
}

export type PortabilityErrorCode =
  | 'INVALID_SESSION_ID'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_RUNNING'
  | 'SESSION_EXISTS'
  | 'INVALID_BUNDLE'
  | 'UNSUPPORTED_SCHEMA'
  | 'PASSPHRASE_REQUIRED'
  | 'DECRYPTION_FAILED'
  | 'INTEGRITY_FAILED'
  | 'UNSAFE_PATH'
  | 'QUOTA_EXCEEDED'
  | 'WORKSPACE_UNAVAILABLE'
  | 'CASE_COLLISION'
  | 'ROLLBACK_NOT_FOUND'
  | 'ABORTED'

export class PortabilityError extends Error {
  constructor(
    readonly code: PortabilityErrorCode,
    message: string,
    readonly statusCode: number = 400,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'PortabilityError'
  }
}
