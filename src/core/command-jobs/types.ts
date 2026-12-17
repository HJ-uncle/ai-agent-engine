export type CommandJobStatus = 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted'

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
  /** Optional deadline. Omit for a command that runs until it exits or is cancelled. */
  timeoutMs?: number
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
  /** Prepared after admission, before spawn. Never serialized or accepted over HTTP. */
  observeChanges?: (job: CommandJobSnapshot) => Promise<CommandChangeObserver>
}

export interface CommandStdinWriteOptions {
  /** Close stdin after writing input so the child observes EOF. */
  closeStdin?: boolean
}

export interface CommandStdinWriteResult {
  job: CommandJobSnapshot
  bytesWritten: number
  stdinClosed: boolean
}

export const COMMAND_OUTPUT_BYTES = 256 * 1024
export const COMMAND_PAGE_BYTES = 64 * 1024
export const COMMAND_STDIN_MAX_BYTES = 64 * 1024
export const commandJobIsTerminal = (status: CommandJobStatus): boolean => status !== 'running' && status !== 'cancelling'
