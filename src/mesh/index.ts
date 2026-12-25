export * from './types.js'
export { MeshPeerStore, defaultMeshConfig } from './peer-store.js'
export { createMeshAuthHeader, hasRequiredTrust, MeshAuthVerifier } from './auth.js'
export {
  buildHandshakeRequest,
  buildPairUrl,
  PairingManager,
  parsePairUrl,
  verifyHandshakeResponse,
} from './pairing.js'
export { LanMulticastDiscovery, listLocalLanIPv4Addresses } from './mdns-discovery.js'
export {
  buildLocalSessionCatalog,
  buildLocalSessionCatalogForPeer,
  collectLocalGitRemotes,
  diffSessionCatalogs,
  resolveLocalSessionTenantId,
  resolvePeerImportTenantId,
} from './catalog.js'
export {
  applyWorkspaceDeltaArchive,
  assertSafeRelativePosixPath,
  buildWorkspaceFileManifest,
  computeWorkspaceDeltaPlan,
  packWorkspaceDeltaFiles,
} from './workspace-delta.js'
export { ExecutionLeaseManager } from './lease.js'
export { scorePeerCandidates, type PeerScheduleProbeInput } from './scheduler.js'
export { MeshDispatchManager, type MeshTaskExecutor, type RemoteExecutionContext } from './dispatch.js'
export {
  ChunkedTransferStore,
  DEFAULT_CHUNK_SIZE,
  sendChunkedBufferWithResume,
  sliceBufferToChunks,
} from './chunked-transfer.js'
export { OfflineQueueStore } from './offline-queue.js'
export { buildWolMagicPacket, sendWolMagicPacket, triggerPeerWakeup } from './wakeup.js'
export {
  generateEphemeralX25519,
  MeshRelayClient,
  MeshRelayHub,
  openRelayEnvelope,
  sealRelayEnvelope,
  type RelayE2EEEnvelope,
  type RelayPlainPayload,
  type RelayTunnelRequest,
  type RelayTunnelResponse,
} from './relay.js'
export { MeshService, meshService, type MeshServiceOptions } from './mesh-service.js'
