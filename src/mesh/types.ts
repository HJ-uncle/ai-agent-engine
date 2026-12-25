import type {
  SessionRevisionWatermark,
  WorkspaceBundleMode,
  WorkspaceResolutionPlan,
} from '../portability/types.js'

export type DeviceClass = 'desktop' | 'server' | 'iot-edge'
export type MeshNodeRole = 'host' | 'client'
export type PeerTrustLevel = 'view' | 'sync' | 'dispatch'
export type MeshWorkspaceSyncMode = 'none' | 'delta' | 'full'
export type MeshSyncDirection = 'pull' | 'push'

export interface NodeCapabilityProfile {
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  platform: NodeJS.Platform
  arch: string
  engineVersion: string
  publicKeyFingerprint: string
  resources: {
    cpuCores: number
    freeMemMB: number
    totalMemMB: number
  }
  capabilities: {
    /** Only explicit support counts: older nodes may only echo the prompt. */
    taskExecution?: boolean
    repoRemotes: string[]
    tags: string[]
  }
  runtime: {
    status: 'idle' | 'busy'
    activeRuns: number
    maxConcurrency: number
  }
}

export interface MeshConfig {
  version: 1
  enabled: boolean
  /** 'host' shares this device to be connected; 'client' connects to remote hosts. */
  role: MeshNodeRole
  displayName: string
  deviceClass: DeviceClass
  listenHost: string
  /** 0 lets OS allocate an ephemeral port (or pick a stable port when user configures one). */
  listenPort: number
  mdnsEnabled: boolean
  tags: string[]
  defaultTrustLevel: PeerTrustLevel
  /** Phase 3C: Optional reverse WSS relay server URL (e.g. wss://relay.example.com/mesh-relay). */
  relayUrl?: string
  relayEnabled?: boolean
  /** Phase 3C: Optional chunked transfer rate limit in bytes/sec (0 = unlimited). */
  maxBandwidthBps?: number
}

export interface PeerWakeupConfig {
  /** Wake-on-LAN MAC address like AA:BB:CC:DD:EE:FF */
  wolMac?: string
  /** Optional broadcast IP (default 255.255.255.255) */
  wolBroadcast?: string
  /** Optional UDP port (default 9) */
  wolPort?: number
  /** Optional HTTP/MQTT-bridge webhook URL triggered on wake */
  webhookUrl?: string
  /** Optional webhook bearer/secret header value */
  webhookToken?: string
}

export interface TrustedPeerRecord {
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  /** Role of the remote peer relative to this device ('host' = target we connect to, 'client' = device connected to us). */
  relation?: MeshNodeRole
  publicKey: string
  publicKeyFingerprint: string
  trustLevel: PeerTrustLevel
  /** Last reachable base URLs like http://192.168.1.25:43120 */
  endpoints: string[]
  tags: string[]
  pairedAt: number
  lastSeenAt: number
  lastProfile?: NodeCapabilityProfile
  /** Phase 3C: Optional wakeup hooks (WOL / Webhook) for sleeping LAN or IoT nodes. */
  wakeup?: PeerWakeupConfig
}

export interface DiscoveredPeerRecord {
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  role?: MeshNodeRole
  publicKeyFingerprint: string
  host: string
  port: number
  endpoint: string
  pairingOpen: boolean
  paired: boolean
  lastSeenAt: number
}

export interface PairingTicket {
  code: string
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  publicKeyFingerprint: string
  endpoint: string
  pairUrl: string
  trustLevel?: PeerTrustLevel
  createdAt: number
  expiresAt: number
}

export interface MeshSessionCatalogItem {
  sessionId: string
  /** Optional tenant namespace on the source node (used for cross-account sync resolution). */
  tenantId?: string
  title: string
  mode: WorkspaceBundleMode
  agentId: string | null
  modelId?: string
  createdAt: number
  updatedAt: number
  turnCount: number
  messageCount: number
  subagentCount: number
  isRunning: boolean
  revision: SessionRevisionWatermark
  workspace?: {
    mode: WorkspaceBundleMode
    originalPath?: string
    normalizedName?: string
    gitRemote?: string
    gitHeadCommit?: string
    fileCount: number
    totalBytes: number
  }
}

export type CatalogDiffStatus =
  | 'remote-only'
  | 'local-only'
  | 'in-sync'
  | 'remote-ahead'
  | 'local-ahead'
  | 'diverged'

export type WorkspaceAffinityKind =
  | 'local-direct-ref'
  | 'same-git-remote'
  | 'needs-copy'
  | 'scratch-only'

export interface CatalogDiffEntry {
  sessionId: string
  title: string
  status: CatalogDiffStatus
  recommendedDirection: 'pull' | 'push' | 'none' | 'conflict'
  workspaceAffinity: WorkspaceAffinityKind
  matchedLocalWorkspacePath?: string
  local?: MeshSessionCatalogItem
  remote?: MeshSessionCatalogItem
}

export interface CatalogDiffSummary {
  peerNodeId: string
  peerDisplayName: string
  peerOnline: boolean
  peerError?: string
  peerErrorCode?: string
  generatedAt: number
  entries: CatalogDiffEntry[]
  counts: {
    total: number
    remoteOnly: number
    localOnly: number
    inSync: number
    remoteAhead: number
    localAhead: number
    diverged: number
  }
}

export interface WorkspaceDeltaFileEntry {
  relativePosixPath: string
  size: number
  mtimeMs: number
  sha256: string
}

export interface WorkspaceDeltaPlan {
  workspacePath: string | null
  gitRemote?: string
  gitHeadCommit?: string
  changedFiles: WorkspaceDeltaFileEntry[]
  deletedRelativePaths: string[]
  unchangedCount: number
  transferBytes: number
}

export interface MeshSyncOptions {
  peerNodeId: string
  sessionIds: string[]
  direction: MeshSyncDirection
  workspaceMode: MeshWorkspaceSyncMode
  targetWorkspaceDir?: string
  overwriteWorkspace?: boolean
  asCopy?: boolean
  knownProjectPaths?: string[]
  /** Optional client shell metadata keyed by sessionId when pushing from desktop UI. */
  clientMetaBySession?: Record<string, Record<string, unknown>>
}

export interface MeshSyncItemResult {
  sessionId: string
  importedSessionId: string
  direction: MeshSyncDirection
  ok: boolean
  txId?: string
  backupAvailable?: boolean
  overwroteExisting?: boolean
  workspaceMode: MeshWorkspaceSyncMode
  workspacePlan?: WorkspaceResolutionPlan
  workspacePath?: string
  restoredMessages?: number
  restoredWorkspaceFiles?: number
  transferredBytes: number
  durationMs: number
  warnings: string[]
  error?: string
  errorCode?: string
}

export interface MeshSyncBatchResult {
  peerNodeId: string
  direction: MeshSyncDirection
  workspaceMode: MeshWorkspaceSyncMode
  succeeded: number
  failed: number
  results: MeshSyncItemResult[]
  totalTransferredBytes: number
  durationMs: number
}

export interface MeshStatusSnapshot {
  enabled: boolean
  running: boolean
  role: MeshNodeRole
  engineProxyAvailable: boolean
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  publicKeyFingerprint: string
  listenHost: string
  listenPort: number
  endpoints: string[]
  mdnsEnabled: boolean
  mdnsActive: boolean
  tags: string[]
  defaultTrustLevel: PeerTrustLevel
  activePairingTicket: PairingTicket | null
  trustedPeerCount: number
  discoveredPeerCount: number
  /** Phase 3B/3C live telemetry */
  activeLeasesCount?: number
  verifiedDispatch?: boolean
  activeDispatchCount?: number
  relayConnected?: boolean
  relayUrl?: string
  queuedTaskCount?: number
}

export type MeshErrorCode =
  | 'MESH_DISABLED'
  | 'INVALID_INPUT'
  | 'PEER_NOT_FOUND'
  | 'PEER_UNREACHABLE'
  | 'PAIRING_CLOSED'
  | 'PAIRING_INVALID'
  | 'PAIRING_LOCKED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_TRUST_LEVEL'
  | 'REPLAY_DETECTED'
  | 'SYNC_FAILED'
  | 'LEASE_CONFLICT'
  | 'LEASE_NOT_FOUND'
  | 'DISPATCH_NOT_FOUND'
  | 'DISPATCH_UNAVAILABLE'
  | 'DISPATCH_FAILED'
  | 'APPROVAL_NOT_FOUND'
  | 'TRANSFER_INVALID'
  | 'WAKEUP_FAILED'
  | 'RELAY_UNAVAILABLE'

// ===================== Phase 3B: Execution Lease, Scheduling, Handoff & Dispatch =====================

export interface ExecutionLeaseRecord {
  sessionId: string
  leaseId: string
  ownerNodeId: string
  ownerDisplayName: string
  /** Monotonic fencing epoch preventing split-brain stale writes. */
  epoch: number
  acquiredAt: number
  renewedAt: number
  expiresAt: number
  purpose: 'session-handoff' | 'remote-dispatch' | 'subagent-offload'
}

export interface ScheduleConstraints {
  preferredDeviceClass?: DeviceClass
  requiredTags?: string[]
  preferredTags?: string[]
  minFreeMemMB?: number
  minCpuCores?: number
  gitRemote?: string
  preferIdle?: boolean
  /** Restrict candidates to specific peer nodeIds if specified. */
  candidateNodeIds?: string[]
}

export interface ScoredPeerCandidate {
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  online: boolean
  eligible: boolean
  score: number
  latencyMs?: number
  reasons: string[]
  disqualifyReason?: string
  profile?: NodeCapabilityProfile
}

export interface MeshScheduleResult {
  recommended: ScoredPeerCandidate | null
  candidates: ScoredPeerCandidate[]
  evaluatedAt: number
}

export type MeshDispatchKind = 'session-handoff' | 'remote-turn' | 'subagent-offload'
export type MeshDispatchStatus =
  | 'queued'
  | 'syncing'
  | 'running'
  | 'waiting-approval'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface MeshApprovalRequest {
  approvalId: string
  runId: string
  sessionId: string
  toolName: string
  summary: string
  riskLevel: 'low' | 'medium' | 'high'
  payload?: Record<string, unknown>
  createdAt: number
  status: 'pending' | 'approved' | 'denied' | 'expired'
  decidedByNodeId?: string
  decidedAt?: number
  reason?: string
}

export interface MeshDispatchEvent {
  seq: number
  timestamp: number
  runId: string
  type:
    | 'status'
    | 'delta'
    | 'tool_start'
    | 'tool_end'
    | 'approval_required'
    | 'approval_resolved'
    | 'completed'
    | 'failed'
    | 'cancelled'
  text?: string
  status?: MeshDispatchStatus
  toolName?: string
  approval?: MeshApprovalRequest
  error?: string
  metadata?: Record<string, unknown>
}

export interface MeshDispatchRunRecord {
  runId: string
  kind: MeshDispatchKind
  sessionId: string
  targetSessionId: string
  sourceNodeId: string
  targetNodeId: string
  targetDisplayName: string
  leaseEpoch: number
  prompt: string
  agentRole?: string
  workspaceMode: MeshWorkspaceSyncMode
  status: MeshDispatchStatus
  outputText: string
  error?: string
  pendingApprovals: MeshApprovalRequest[]
  startedAt: number
  updatedAt: number
  finishedAt?: number
  durationMs?: number
}

export interface MeshHandoffOptions {
  peerNodeId: string
  sessionId: string
  workspaceMode: MeshWorkspaceSyncMode
  targetWorkspaceDir?: string
  overwriteWorkspace?: boolean
  /** Optional prompt to immediately continue executing on the remote node after handoff. */
  continuePrompt?: string
  forceLease?: boolean
  knownProjectPaths?: string[]
}

export interface MeshHandoffResult {
  sessionId: string
  targetNodeId: string
  targetDisplayName: string
  lease: ExecutionLeaseRecord
  syncedBytes: number
  dispatchRun?: MeshDispatchRunRecord
  durationMs: number
}

export interface MeshRemoteDispatchOptions {
  /** Omit peerNodeId to let the capability scheduler pick the optimal node automatically. */
  peerNodeId?: string
  constraints?: ScheduleConstraints
  kind?: MeshDispatchKind
  sessionId: string
  prompt: string
  agentRole?: string
  workspaceMode?: MeshWorkspaceSyncMode
  targetWorkspaceDir?: string
  /** If target is offline and enqueueIfOffline is true, store in Phase 3C offline queue. */
  enqueueIfOffline?: boolean
  /** If target is offline and wakeIfOffline is true, attempt WOL/Webhook wake before failing/enqueuing. */
  wakeIfOffline?: boolean
  knownProjectPaths?: string[]
}

// ===================== Phase 3C: Reverse WSS E2EE Relay, Chunked Resume, Offline Queue & Wakeup =====================

export interface ChunkedTransferSession {
  transferId: string
  sessionId: string
  kind: 'session-bundle' | 'workspace-delta'
  totalBytes: number
  chunkSize: number
  totalChunks: number
  wholeSha256: string
  receivedChunks: number[]
  createdAt: number
  updatedAt: number
}

export interface ChunkedTransferResult {
  transferId: string
  totalBytes: number
  totalChunks: number
  resumedChunks: number
  uploadedChunks: number
  durationMs: number
  wholeSha256: string
}

export type OfflineQueueTaskType = 'sync' | 'handoff' | 'dispatch'
export type OfflineQueueTaskStatus = 'pending' | 'retrying' | 'delivered' | 'failed' | 'cancelled'

export interface OfflineQueueTask {
  taskId: string
  type: OfflineQueueTaskType
  peerNodeId: string
  peerDisplayName: string
  payload: Record<string, unknown>
  status: OfflineQueueTaskStatus
  attempts: number
  maxAttempts: number
  createdAt: number
  updatedAt: number
  nextRetryAt: number
  lastError?: string
}

export interface PeerWakeupResult {
  peerNodeId: string
  triggered: Array<'wol' | 'webhook'>
  wolSent?: boolean
  webhookStatus?: number
  onlineAfterWake?: boolean
  message: string
}

export interface RelayStatusSnapshot {
  enabled: boolean
  url?: string
  connected: boolean
  connectedAt?: number
  reconnectAttempts: number
  onlinePeersViaRelay: string[]
  lastError?: string
}

export class MeshError extends Error {
  readonly code: MeshErrorCode
  readonly statusCode: number
  readonly details?: Record<string, unknown>

  constructor(code: MeshErrorCode, message: string, statusCode = 400, details?: Record<string, unknown>) {
    super(message)
    this.name = 'MeshError'
    this.code = code
    this.statusCode = statusCode
    this.details = details
  }
}

export interface DiscoveryTransport {
  readonly name: string
  start(announcement: DiscoveryAnnouncement): Promise<void>
  updateAnnouncement(announcement: DiscoveryAnnouncement): void
  stop(): Promise<void>
  getDiscovered(): DiscoveredPeerRecord[]
  isActive(): boolean
}

export interface DiscoveryAnnouncement {
  nodeId: string
  displayName: string
  deviceClass: DeviceClass
  role?: MeshNodeRole
  publicKeyFingerprint: string
  port: number
  pairingOpen: boolean
}

export type MeshLocalEventKind =
  | 'snapshot'
  | 'status_changed'
  | 'pairing_changed'
  | 'peer_paired'
  | 'peer_updated'
  | 'peer_removed'
  | 'discovery_changed'
  | 'session_synced'

export interface MeshLocalEvent {
  kind: MeshLocalEventKind
  timestamp: number
  status?: MeshStatusSnapshot
  trusted?: TrustedPeerRecord[]
  discovered?: DiscoveredPeerRecord[]
  peer?: TrustedPeerRecord
  peerNodeId?: string
  peerDisplayName?: string
  role?: 'initiator' | 'responder'
  direction?: MeshSyncDirection
  sessionIds?: string[]
  reason?: string
}
