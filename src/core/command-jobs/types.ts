import type {
  OsSandboxMechanism,
  SandboxFsMode,
  SandboxNetworkMode,
  SandboxProxyEndpoint,
} from '../sandbox/types.js'

export type CommandJobStatus = 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted'

export type CommandSandboxMode = 'none' | 'read-only' | 'restricted' | 'workspace-write'

export interface CommandSandboxConfig {
  mode: CommandSandboxMode
  /** Structured filesystem isolation mode (takes precedence over legacy `mode` when specified). */
  fsMode?: SandboxFsMode
  /** Structured network isolation mode (`none` = offline, `proxy-only` = host proxy, `full` = unrestricted). */
  networkMode?: SandboxNetworkMode
  /** Additional normalized absolute roots allowed for writes under `workspace-write`. */
  writableRoots?: string[]
  /** Additional normalized absolute roots readable inside the OS sandbox. */
  readableRoots?: string[]
  /** Sensitive host paths explicitly denied for read/write inside the OS sandbox. */
  denyReadPaths?: string[]
  /** Optional persistent workspace-scoped cache directory. */
  cacheDir?: string
  /** Allowed local proxy endpoint when networkMode is `proxy-only`. */
  proxyEndpoint?: SandboxProxyEndpoint
  /** When false or omitted, sandbox unavailability fails closed instead of falling back to unsandboxed execution. */
  allowFallback?: boolean
  /** Optional max active processes allowed inside the Job Object (default 64). */
  maxProcesses?: number
  /** Optional Job Object memory limit in MiB. */
  maxMemoryMb?: number
  /** Optional runner-managed scratch temp directory (Low IL labeled, cleaned on exit). */
  sandboxTempDir?: string
}

export interface CommandSandboxStatus {
  requestedMode: CommandSandboxMode
  effectiveMode: CommandSandboxMode
  enforced: boolean
  mechanism: OsSandboxMechanism
  fsMode?: SandboxFsMode
  networkMode?: SandboxNetworkMode
  networkIsolated?: boolean
  integrityLevel?: 'low'
  integritySid?: string
  fallbackReason?: string
}

/** All timestamps are Unix epoch milliseconds. No PID or environment is exposed or persisted. */
export interface CommandJobSnapshot {
  schemaVersion: 1
  jobId: string
  sessionId: string
  ownerSessionId: string
  runId?: string
  ownerRunId?: string
  turnId?: string
  toolCallId?: string
  version: number
  status: CommandJobStatus
  command: string
  args: string[]
  cwd: string
  /** Workspace binding captured before admission; old snapshots may omit it. */
  workspaceRoot?: string
  workspaceBindingEpoch?: string
  background: boolean
  interactive?: boolean
  pty?: boolean
  cols?: number
  rows?: number
  sandbox?: CommandSandboxStatus
  createdAt: number
  updatedAt: number
  finishedAt?: number
  exitCode: number | null
  signal: string | null
  error?: { code: string; message: string }
  /** Last output sequence; zero before any output. */
  cursor: number
  /** Cursor immediately before the first retained entry. Older cursors have a gap. */
  earliestCursor: number
  /** Lightweight receipts; full before/after content lives in the changes API. */
  changes?: Record<string, unknown>[]
  changeTracking?: CommandChangeTracking
}

export interface CommandChangeTracking {
  status: 'observing' | 'complete' | 'partial' | 'unavailable'
  root: string
  note: string
  limits?: { maxFiles: number; maxBytes: number; maxFileBytes: number; maxEntries: number; maxDepth: number; maxScanMs: number; maxChanges: number }
  excludedDirectories?: string[]
  skippedCount?: number
  skippedSamples?: string[]
  skippedReasons?: Record<string, number>
  concurrentChangesExcluded?: number
  recordedCount?: number
  /** Directory receipts are exposed by revert-preview, not as file diffs. */
  recordedDirectoryCount?: number
}

export interface CommandChangeObserver {
  initial: CommandChangeTracking
  finish(): Promise<{ changes: Record<string, unknown>[]; tracking: CommandChangeTracking }>
  dispose(): void
}

export interface CommandOutputEntry { seq: number; stream: 'stdout' | 'stderr'; text: string }

/** Locked cross-repo contract for live command output delta frames. */
export interface CommandOutputDeltaEvent {
  toolCallId?: string
  jobId: string
  stream: 'stdout' | 'stderr' | 'pty'
  delta: string
  offset: number
  seq: number
  droppedBytes?: number
  pty?: boolean
}

export interface CommandOutputSubscriptionOptions {
  /** Batch window in milliseconds (default 75). */
  flushIntervalMs?: number
  /** Flush threshold in UTF-8 bytes (default 4096). */
  flushBytes?: number
  /** Hard per-frame UTF-8 byte cap (default 8192). */
  maxFrameBytes?: number
  /** Per-subscriber cumulative UTF-8 byte budget (default 262144). */
  maxTotalBytes?: number
  /** Per-subscriber cumulative frame budget (default 200). */
  maxTotalFrames?: number
  /** Optional toolCallId attached to emitted delta frames. */
  toolCallId?: string
}

export interface CommandResizeResult {
  job: CommandJobSnapshot
  cols: number
  rows: number
}
export interface CommandJobOutput {
  job: CommandJobSnapshot
  entries: CommandOutputEntry[]
  nextCursor: number
  /** UTF-8 bytes consumed in the first entry after nextCursor. Present for partial-entry reads. */
  nextOffset?: number
  earliestCursor: number
  truncated: boolean
  hasMore: boolean
  /** An explicitly requested recent-output window; older durable output still exists. */
  tail?: true
}

export interface CommandOutputOptions {
  /** Read one recent window; mutually exclusive with cursor/cursorOffset. */
  tail?: boolean
  /** Last completely consumed entry. Existing callers retain whole-entry pagination. */
  cursor?: number
  /** UTF-8 bytes already consumed in the first entry after cursor, at a character boundary. */
  cursorOffset?: number
  maxBytes?: number
  /** Enables partial-entry pagination, bounded by UTF-16 output characters. */
  maxChars?: number
  /** Internal model receipt bound, in addition to the text budget. */
  maxEntries?: number
}

/** Every lookup requires tenant and root session; optional selectors can only narrow access. */
export interface CommandJobScope {
  tenantId: string
  sessionId: string
  runId?: string
  ownerSessionId?: string
  ownerRunId?: string
  /** Optional expected binding supplied by an HTTP/CLI caller. */
  workspaceRoot?: string
  workspaceBindingEpoch?: string
}

declare const capturedScopeAuthority: unique symbol
/** Same-manager handle identities, captured before an asynchronous stop can admit a later turn. */
export type CommandScopeCapture = Readonly<{ [capturedScopeAuthority]: 'command-scope' }>

export interface CommandJobLaunch {
  tenantId: string
  sessionId: string
  ownerSessionId: string
  runId?: string
  ownerRunId?: string
  turnId?: string
  toolCallId?: string
  command: string
  args: string[]
  cwd: string
  /** Optional caller-captured binding; the manager always captures/validates it itself. */
  workspaceRoot?: string
  workspaceBindingEpoch?: string
  /** Additional bound workspace roots allowed in safe mode. */
  workspacePaths?: string[]
  background: boolean
  /** Optional interactive stdin pipe. Default false keeps stdio[0]='ignore' with zero overhead. */
  interactive?: boolean
  /** Optional pseudo-terminal (Windows ConPTY / POSIX PTY) mode. Implicitly enables interactive. */
  pty?: boolean
  /** Initial PTY columns (default 120, clamped 20..500). Ignored unless pty is true. */
  cols?: number
  /** Initial PTY rows (default 30, clamped 5..200). Ignored unless pty is true. */
  rows?: number
  /** Optional OS-level lightweight sandbox configuration (mutually exclusive with pty). */
  sandbox?: CommandSandboxConfig
  /** Optional deadline. Omit for a command that runs until it exits or is cancelled. */
  timeoutMs?: number
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
  /** Prepared after admission, before spawn. Never serialized or accepted over HTTP. */
  observeChanges?: (job: CommandJobSnapshot) => Promise<CommandChangeObserver>
}

export type StartCommandJobInput = CommandJobLaunch

export interface CommandStdinWriteOptions {
  /** Close stdin after writing input so the child observes EOF. */
  closeStdin?: boolean
}

export interface CommandStdinWriteResult {
  job: CommandJobSnapshot
  bytesWritten: number
  stdinClosed: boolean
  notice?: string
}

export const COMMAND_PTY_DEFAULT_COLS = 120
export const COMMAND_PTY_DEFAULT_ROWS = 30
export const COMMAND_PTY_MIN_COLS = 20
export const COMMAND_PTY_MAX_COLS = 500
export const COMMAND_PTY_MIN_ROWS = 5
export const COMMAND_PTY_MAX_ROWS = 200

export function clampPtyCols(cols?: number): number {
  if (typeof cols !== 'number' || !Number.isFinite(cols)) return COMMAND_PTY_DEFAULT_COLS
  return Math.max(COMMAND_PTY_MIN_COLS, Math.min(COMMAND_PTY_MAX_COLS, Math.round(cols)))
}

export function clampPtyRows(rows?: number): number {
  if (typeof rows !== 'number' || !Number.isFinite(rows)) return COMMAND_PTY_DEFAULT_ROWS
  return Math.max(COMMAND_PTY_MIN_ROWS, Math.min(COMMAND_PTY_MAX_ROWS, Math.round(rows)))
}

export const COMMAND_OUTPUT_BYTES = 256 * 1024
export const COMMAND_PAGE_BYTES = 64 * 1024
export const COMMAND_STDIN_MAX_BYTES = 64 * 1024
export const commandJobIsTerminal = (status: CommandJobStatus): boolean => status !== 'running' && status !== 'cancelling'
