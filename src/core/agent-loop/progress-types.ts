export type ProgressKind = 'progress' | 'evidence' | 'verified_wait' | 'unknown' | 'no_progress' | 'regression'

/** For unknown effects, these are comparison targets, not proof of publication. */
export interface FileReconciliation {
  scopeKey: string
  beforeVersion?: string
  afterVersion?: string
}

/** Request-local, compact observations. Never include arguments or tool output. */
export interface ProgressEvidence {
  toolCallId: string
  toolName: string
  scopeKey: string
  operationKey: string
  kind: ProgressKind
  effect: 'readonly' | 'mutation' | 'external' | 'control' | 'unknown'
  outcomeHash?: string
  errorFingerprint?: string
  beforeVersion?: string
  afterVersion?: string
  mutationScopes?: string[]
  reconciliation?: FileReconciliation[]
  /** An authorized single-file read observed ENOENT; deletion intent alone never sets this. */
  verifiedMissing?: boolean
  unknownEffect?: boolean
  blocked?: boolean
  idlePoll?: boolean
}

export interface ProgressObservation {
  runId: string
  decisionRoundId: string
  batchId: string
  revision: number
  phase: 'partial' | 'settled'
  evidence: readonly ProgressEvidence[]
}
