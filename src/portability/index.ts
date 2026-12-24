export * from './types.js'
export { getOrCreateNodeIdentity, type NodeIdentity } from './node-identity.js'
export {
  TOKEN_WORKSPACE,
  TOKEN_SCRATCH,
  TOKEN_CHILD_SCRATCH_PREFIX,
  TOKEN_CHILD_SCRATCH_SUFFIX,
  toPortablePath,
  fromPortablePath,
  validateSafeArchiveEntryPath,
  detectCaseCollisions,
  rewriteAttachmentSessionLinks,
  type PathMappingRoots,
} from './path-mapper.js'
export {
  DEFAULT_WORKSPACE_EXCLUDES,
  SENSITIVE_WORKSPACE_EXCLUDES,
  readGitMetadataFast,
  scanWorkspaceDirectory,
  buildWorkspaceReference,
  resolveWorkspaceStrategy,
} from './workspace-fingerprint.js'
export {
  readZipManifestFast,
  buildBundleArchiveBytes,
  unpackBundleArchive,
  type BundleInput,
} from './zip-codec.js'
export { estimateSessionExport, exportSessionBundle } from './exporter.js'
export {
  inspectSessionBundle,
  importSessionBundle,
  rollbackImportedSession,
} from './importer.js'
