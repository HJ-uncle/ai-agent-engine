import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import { z } from 'zod'
import { hashFileContent } from '../../shared/file-version.js'
import { normalizeWriteFileArgs } from '../../shared/write-file-args.js'
import type { FileReconciliation, ProgressEvidence, ProgressObservation } from './progress-types.js'
import { isTaskPlanControl } from '../task-plan/control.js'
import type { ToolCall, ToolExecutionMode, ToolResult } from '../agent-context/types.js'

/** Product runs do not stop on repeated failures; positive values remain
 * available for explicit internal probes and focused tests. */
export function toolFailureLimit(value = process.env.MAX_CONSECUTIVE_FAILURES): number {
  const raw = Number(value)
  return value !== undefined && value.trim() !== '' && Number.isFinite(raw) && raw > 0
    ? Math.max(1, Math.floor(raw))
    : Number.POSITIVE_INFINITY
}

/** Temporary infrastructure failures remain retryable without consuming the no-progress allowance. */
export function isTransientToolFailure(result: ToolResult): boolean {
  if (result.status !== 'failed') return false
  if (result.metadata?.retryable === true) return true
  const metadataCode = result.metadata?.code ?? result.metadata?.errorCode ?? result.metadata?.errorType
  const text = `${metadataCode ?? ''} ${result.error ?? ''} ${result.output ?? ''}`.toLowerCase()
  return /(?:timeout|timed out|time\s*out|econnreset|econnrefused|ehostunreach|enetunreach|enetreset|socket hang up|network|temporar|rate.?limit|too many requests|service unavailable|gateway (?:timeout|unavailable)|(?:^|[^a-z])5\d\d(?:[^a-z]|$))/.test(text)
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => [key, canonical(item)]))
  return value
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

/** Only v1 command transport identities are incidental; logs and file versions remain evidence. */
function commandEvidence(output: string): string {
  let value: unknown
  try { value = JSON.parse(output) } catch { return output }
  if (!record(value) || value.type !== 'command_result' || value.version !== 1
    || typeof value.jobId !== 'string' || !value.jobId
    || !['succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted'].includes(String(value.status))
    || !(value.exitCode === null || Number.isSafeInteger(value.exitCode))
    || !(value.signal === null || typeof value.signal === 'string')
    || typeof value.truncated !== 'boolean' || typeof value.hasMore !== 'boolean'
    || !['nextCursor', 'nextOffset', 'earliestCursor'].every(key => Number.isSafeInteger(value[key]) && Number(value[key]) >= 0)
    || !Array.isArray(value.entries) || !value.entries.every(entry => record(entry)
      && Number.isSafeInteger(entry.seq) && Number(entry.seq) >= 0
      && ['stdout', 'stderr'].includes(String(entry.stream)) && typeof entry.text === 'string')) return output
  const normalized = { ...value }
  delete normalized.jobId
  // A complete foreground receipt starts at entry one. Pipe chunk boundaries
  // vary between identical executions; coalesce adjacent chunks while retaining
  // stdout/stderr order. Partial/tail/unknown entries retain their exact cursors.
  if (!value.truncated && !value.hasMore && value.nextOffset === 0 && value.earliestCursor === 0
    && value.tail === undefined && value.nextCursor === value.entries.length
    && value.entries.every((entry, index) => entry.seq === index + 1
      && Object.keys(entry).every(key => ['seq', 'stream', 'text'].includes(key)))) {
    const entries: Array<{ stream: string; text: string }> = []
    for (const entry of value.entries) {
      const previous = entries.at(-1)
      if (previous && previous.stream === entry.stream) previous.text += entry.text
      else entries.push({ stream: entry.stream, text: entry.text })
    }
    normalized.entries = entries
    delete normalized.nextCursor
  }
  if (value.fileChanges !== undefined) {
    const changes = value.fileChanges
    if (!record(changes) || !Array.isArray(changes.changes) || !changes.changes.every(change => record(change)
      && typeof change.path === 'string' && typeof change.kind === 'string'
      && (change.id === undefined || typeof change.id === 'string'))) return output
    normalized.fileChanges = { ...changes, changes: changes.changes.map(change => {
      const evidence = { ...change }
      delete evidence.id
      return evidence
    }) }
  }
  // Never recursively drop fields: programs may print jobId/timing business data,
  // and unknown receipt fields may carry new evidence. The durable receipt is untouched.
  return JSON.stringify(canonical(normalized))
}

/** Builtin read instrumentation is not new file evidence. Keep the model-visible result untouched. */
function evidenceOutput(call: Pick<ToolCall, 'name'>, result: ToolResult): string {
  if (call.name === 'execute_cmd') return commandEvidence(result.output)
  if (call.name !== 'read_file' || result.status !== 'succeeded') return result.output
  const monitor = /^(\[读取监控\] 耗时: )(\d+(?:\.\d+)?)(ms \| 原始大小: \d+B \| 压缩后: \d+B \| 压缩率: -?\d+(?:\.\d+)?%)\r?\n\[文件版本\] ([^\r\n]+)\r?\n/.exec(result.output)
  if (!monitor) return result.output
  let version: unknown
  try { version = JSON.parse(monitor[4]) } catch { return result.output }
  if (!version || typeof version !== 'object' || Array.isArray(version)
    || !('path' in version) || typeof version.path !== 'string' || !version.path
    || !('expectedHash' in version) || typeof version.expectedHash !== 'string'
    || !/^sha256:[a-f0-9]{64}$/i.test(version.expectedHash)) return result.output
  // Normalize only this header's elapsed number; content, version, diagnostics and errors retain identity.
  return monitor[1] + '[elapsed]' + result.output.slice(monitor[1].length + monitor[2].length)
}

/** Hash all arguments and output; changes after character 200 are real progress too. */
function outcomeFingerprint(call: Pick<ToolCall, 'name' | 'args'>, result: ToolResult): string {
  return createHash('sha256').update(JSON.stringify({ name: call.name, args: canonical(call.args),
    status: result.status, output: evidenceOutput(call, result), error: result.error })).digest('hex')
}

type PollCall = Pick<ToolCall, 'name'> & { args?: Record<string, unknown> }

function activeWork(call: PollCall, result: ToolResult): boolean {
  if (!result.success || (result.status && result.status !== 'succeeded')) return false
  if (call.name === 'subagent_wait') {
    const observation = result.metadata?.subagentObservation as { state?: string } | undefined
    return observation?.state === 'pending'
  }
  if (call.name === 'command_output' || call.name === 'wait_command') {
    const job = result.metadata?.commandJob as { status?: string } | undefined
    return ['pending', 'queued', 'starting', 'running', 'cancelling'].includes(job?.status ?? '')
  }
  if (call.name === 'wait_commands') {
    const jobs = result.metadata?.commandJobs as Array<{ status?: string }> | undefined
    return Array.isArray(jobs) && jobs.some(job => ['running', 'cancelling'].includes(job?.status ?? ''))
  }
  if (call.name === 'task_status') {
    try {
      const job = JSON.parse(result.output) as { status?: string }
      return ['pending', 'queued', 'starting', 'running'].includes(job.status ?? '')
    } catch { return false }
  }
  return false
}

export function waitingOnActiveWork(call: PollCall, result: ToolResult): boolean {
  if (!['subagent_wait', 'wait_command', 'wait_commands'].includes(call.name)) return false
  const duration = call.name === 'subagent_wait' ? call.args?.timeoutMs : call.args?.waitMs
  return (duration === undefined || (typeof duration === 'number' && duration > 0)) && activeWork(call, result)
}

// Compatibility accounting also exempts status checks on a currently active job.
// Unlike a blocking wait, these never freeze the new loop detector.
function legacyActive(call: ObservedCall, result: ToolResult): boolean {
  return ['command_output', 'task_status'].includes(call.name) ? activeWork(call, result) : waitingOnActiveWork(call, result)
}

const RECENT_READONLY_OUTCOMES = 64
const RECENT_MUTATION_OUTCOMES = 128
// Generic serial tools may be queries or remote operations with unknown effects.
// Restrict action advice to the builtin write/edit/exec contracts we can verify.
const MUTATION_ADVICE_TOOLS = new Set(['write_file', 'edit_file', 'office_document', 'execute_cmd'])
// Static engine guidance must never promote paths, arguments or tool output into instructions.
export const READONLY_REPETITION_PROMPT = 'The last two tool batches repeated successful read-only calls with the same arguments and results already observed recently, without obtaining new evidence. Break this query cycle while continuing the original task: use the evidence already collected to take the next unfinished step, or change the query, path, range or approach to obtain genuinely new information. Do not alternate the same exhausted queries or rerun them unchanged. Re-read unchanged inputs only when a relevant change or an active operation justifies it. Continue to obey the existing permissions and safety policy; this notice does not grant additional access or ask you to stop.'

// Exact output identity cannot prove an operation had no effects; advice asks
// for a workflow review, and never replaces execution, permission or stop policy.
export const MUTATION_REPETITION_PROMPT = 'Recent non-read-only operations reused the same arguments and returned the same successful results already observed in this turn. Matching results alone do not prove there were no side effects. Review whether these repeats are needed for the original task, verify their intended effects when appropriate, and use the available evidence to advance the remaining work. Necessary retries, testing and repeated authorized operations may continue. This advisory does not change permissions, grant access, assert completion or stop execution.'

// Periodic advice reviews workflow; it does not classify new evidence as a loop.
export const WORKFLOW_REVIEW_PROMPT = 'Periodic workflow review: stay within the original task, role and permissions. Identify the unfinished deliverable and the concrete question each next action resolves. After repeated failures of the same kind, briefly replan before more probes: independently check test premises, expected results and actual state with a minimal counterexample or separate calculation; use new evidence to revise the hypothesis. Do not change correct behavior just to satisfy an invalid test. Implement and verify the requested deliverable when authorized; passing temporary probes are not delivery. For small changes, prefer one targeted check; continue necessary pagination, exhaustive audits or deeper investigation only when requested or justified by an unresolved question. Once delivery and required checks are complete, summarize rather than start another audit. Read-only roles report supported findings without writes or unauthorized commands. This is guidance, not a new limit, permission or automatic stop.'
const WORKFLOW_REVIEW_INTERVAL = 32
const OFFICE_RESEARCH_REVIEW_INTERVAL = 6
export const OFFICE_RESEARCH_REVIEW_PROMPT = '已读取多项资料，请回到当前已授权的办公交付。当前用户只要求项目文档时，不再为额外代码行数或测试项数做统计；马上以已知内容完成 draft 和成品，缺少实测就标注未重跑，必要内容缺口定点补齐。用户明确要求审计、实测或当前角色只读时，继续遵守原范围与权限。本提示不限制工具、不代表任务完成。'

type ObservedCall = Pick<ToolCall, 'name' | 'args'> & Partial<Pick<ToolCall, 'id'>>
type BatchInput = Omit<ProgressObservation, 'evidence'> & {
  calls: readonly ObservedCall[]
  results: readonly ToolResult[]
  persistence: 'confirmed' | 'failed' | 'unknown'
}
type BatchResult = { kind: 'duplicate' } | {
  kind: 'accepted'; observation: ProgressObservation; globalConsecutiveFailures: number
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function remember<T>(map: Map<string, T>, key: string, value: T, bound: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > bound) map.delete(map.keys().next().value!)
}

const FILE_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'delete_file', 'create_dir', 'office_document', 'office_inspect'])

export function operationIdentity(call: ObservedCall): { scopeKey: string; operationKey: string; mutationScopes?: string[]; mutationVersions?: (string | undefined)[] } {
  const operationKey = queryFingerprint(call)
  const { path, paths: rawPaths, files, jobId, runId, taskId } = call.args
  const paths = Array.isArray(files)
    ? files.map(file => record(file) ? file.path : undefined)
    : Array.isArray(rawPaths)
      ? rawPaths
      : [path]
  const maxTrackedPaths = call.name === 'delete_file' ? 200 : 16
  if (FILE_TOOLS.has(call.name) && paths.length && paths.length <= maxTrackedPaths && paths.every(p => typeof p === 'string' && p.trim())) {
    const scopeKey = digest(['files', [...paths].sort()])
    if (effectOf(call) !== 'mutation') return { scopeKey, operationKey }
    const mutationVersions = call.name === 'edit_file' || call.name === 'write_file'
      ? (Array.isArray(files) ? files : [call.args]).map(f => record(f) ? fileHash(f.expectedHash) : undefined)
      : undefined
    return { scopeKey, operationKey, mutationVersions, mutationScopes: paths.length === 1 ? [scopeKey] : paths.map(p => digest(['files', [p]])) }
  }
  const target = jobId ?? runId ?? taskId ?? path
  return { scopeKey: typeof target === 'string' ? digest([call.name, target]) : operationKey, operationKey }
}

function effectOf(call: ObservedCall, mode?: ToolExecutionMode): ProgressEvidence['effect'] {
  if (isTaskPlanControl(call.name)) return 'control'
  if (call.name === 'office_document' && call.args.operation === 'inspect') return 'readonly'
  if (FILE_TOOLS.has(call.name)) return ['read_file', 'office_inspect'].includes(call.name) ? 'readonly' : 'mutation'
  if (call.name === 'execute_cmd' || mode === 'subagent' || call.name === 'http_request') return 'external'
  if (mode === 'readonly' || ['command_output', 'wait_command', 'wait_commands', 'subagent_wait', 'task_status'].includes(call.name)) return 'readonly'
  return 'unknown'
}

function version(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined
  return value.length <= 128 ? value : digest(value)
}

function fileHash(value: unknown): string | undefined {
  return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value) ? value : undefined
}

// Only known UTF-8 text destinations. Never predict bytes for structured formats,
// copy operations, arbitrary extensions, or a partial edit without source bytes.
const TEXT_TARGETS = new Set(['.txt', '.tsv', '.md', '.ts', '.js', '.tsx', '.jsx', '.py', '.go', '.java', '.c', '.cpp',
  '.h', '.hpp', '.rs', '.css', '.html', '.sh', '.yaml', '.yml', '.toml', '.lock', '.svg'])

function textTarget(args: Record<string, unknown>): string | undefined {
  const normalized = normalizeWriteFileArgs(args)
  if (!normalized.ok) return
  const { path, data, trailingNewline } = normalized.args
  if (typeof data !== 'string' || !TEXT_TARGETS.has(extname(path).toLowerCase()) || data.includes('\0')
    || Buffer.from(data, 'utf8').toString('utf8') !== data) return
  if (!trailingNewline || trailingNewline === 'preserve') return hashFileContent(data)
  const ending = trailingNewline === 'LF' ? '\n' : trailingNewline === 'CRLF' ? '\r\n' : ''
  return hashFileContent(data.replace(/[\r\n]+$/, '') + ending)
}

function normalizedPathKey(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const normalized = value.trim().replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function hasConfirmedBatchOutcomes(meta: Record<string, unknown> | undefined): boolean {
  if (!meta || meta.batch !== true || meta.batchStatus !== 'partial_success' || !Array.isArray(meta.files) || !meta.files.length) {
    return false
  }
  return meta.files.every(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
    const row = entry as Record<string, unknown>
    if (row.success === true) return true
    const output = row.output && typeof row.output === 'object' && !Array.isArray(row.output)
      ? row.output as Record<string, unknown> : undefined
    return row.fileMutationApplied === false || output?.fileMutationApplied === false
      || row.verifiedAfterError === true || output?.verifiedAfterError === true
  })
}

function reconciliationFor(call: ObservedCall, result: ToolResult | undefined, scopeKey: string, index: number): FileReconciliation {
  const files = Array.isArray(call.args.files) ? call.args.files : undefined
  const rawPaths = !files && Array.isArray(call.args.paths) ? call.args.paths : undefined
  const args: Record<string, unknown> = files ? files[index] as Record<string, unknown> : rawPaths ? { path: rawPaths[index] } : call.args
  const isBatch = Boolean(files || rawPaths)
  const batchLength = files ? files.length : rawPaths ? rawPaths.length : 0
  // Both builtins preserve submitted order in metadata.files. changes, in contrast,
  // is sparse (unchanged/failed siblings are omitted), so match it by path only.
  const rows = result?.metadata?.files
  const row = isBatch ? (Array.isArray(rows) && rows.length === batchLength ? rows[index] : undefined) : result?.metadata
  const details = files && call.name === 'edit_file' ? row?.output : row
  const rowKey = normalizedPathKey(row?.path ?? args.path)
  const argKey = normalizedPathKey(args.path)
  const change = isBatch
    ? result?.changes?.find(c => {
        const changeKey = normalizedPathKey(c.path)
        return Boolean(changeKey && (changeKey === rowKey || changeKey === argKey))
      })
    : result?.change
  const entry: FileReconciliation = { scopeKey }
  const before = change?.oldHash ?? details?.oldHash ?? args.expectedHash ?? (args.createOnly === true ? 'missing' : undefined)
  if (before === 'missing' || fileHash(before)) entry.beforeVersion = before
  const applied = details?.fileMutationApplied === true || (isBatch ? row?.success === true : result?.success)
  const after = change?.newHash ?? details?.newHash ?? (applied ? details?.expectedHash : undefined)
  const target = after === undefined && call.name === 'write_file' && details?.fileMutationApplied !== false
    ? textTarget(args) : fileHash(after)
  if (target) entry.afterVersion = target
  else if (call.name === 'delete_file') entry.afterVersion = 'missing'
  return entry
}

function markUnknownEffect(call: ObservedCall, item: ProgressEvidence, result?: ToolResult): void {
  item.unknownEffect = true
  item.kind = 'unknown'
  if (!item.mutationScopes) return
  if (Array.isArray(call.args.files) || Array.isArray(call.args.paths)) {
    item.reconciliation = item.mutationScopes.map((scope, i) => reconciliationFor(call, result, scope, i))
  } else Object.assign(item, reconciliationFor(call, result, item.scopeKey, 0))
}

/** Caller selects potentially effectful calls that never produced a terminal result. */
export function interruptedEvidence(call: { id: string; name: string; args: Record<string, unknown> }): ProgressEvidence {
  const item: ProgressEvidence = { ...operationIdentity(call), toolCallId: call.id, toolName: call.name,
    effect: effectOf(call), kind: 'unknown' }
  markUnknownEffect(call, item)
  return item
}

function classify(call: ObservedCall, result: ToolResult, item: ProgressEvidence,
  persistence: BatchInput['persistence'], repeated: boolean): void {
  const meta = result.metadata
  if (meta?.governanceBlocked === true) { item.blocked = true; return }
  if (result.status === 'failed') {
    item.errorFingerprint = digest(meta?.code ?? meta?.errorCode ?? result.error ?? result.output)
    if (!isTransientToolFailure(result)) item.kind = 'no_progress'
    if (call.name === 'read_file' && !result.success && result.error === 'FILE_NOT_FOUND'
      && typeof call.args.path === 'string' && call.args.path.trim() && call.args.files === undefined
      && meta?.verifiedMissing === true && !meta.batch && meta.code === 'FILE_NOT_FOUND'
      && meta.requestedPath === call.args.path && meta.expectedHash === undefined) {
      item.verifiedMissing = true
      item.afterVersion = 'missing'
    }
  }
  if (item.effect === 'control') {
    if (result.status === 'succeeded') item.kind = 'no_progress'
    return
  }
  if (activeWork(call, result)) {
    if (waitingOnActiveWork(call, result)) item.kind = 'verified_wait'
    else if (repeated) { item.kind = 'no_progress'; item.idlePoll = true }
    else item.kind = 'evidence'
    return
  }
  if (item.effect !== 'readonly') {
    const change = result.change ?? (result.changes?.length === 1 ? result.changes[0] : undefined)
    const applied = meta?.fileMutationApplied === true || !!change || !!result.changes?.length
    const before = version(change?.oldHash ?? meta?.beforeVersion ?? call.args.expectedHash)
    const after = version(change?.newHash ?? meta?.afterVersion ?? (applied ? meta?.expectedHash : undefined))
    const confirmedPartialBatch = persistence === 'confirmed' && meta?.unknownEffect !== true && hasConfirmedBatchOutcomes(meta)
    if (meta?.unknownEffect === true || (applied && !result.success && !confirmedPartialBatch)
      || (persistence !== 'confirmed' && (applied || result.success && meta?.fileMutationApplied !== false))) {
      markUnknownEffect(call, item, result)
      return
    }
    if (!Array.isArray(call.args.files) && !Array.isArray(call.args.paths)) {
      if (before) item.beforeVersion = before
      if (after) item.afterVersion = after
    }
    if (applied || (result.success && before && after && meta?.fileMutationApplied !== false)) {
      item.kind = before && before === after ? 'no_progress' : 'progress'
      return
    }
    if (result.status === 'succeeded' && (meta?.fileMutationApplied === false || meta?.noChange === true)) item.kind = 'no_progress'
    return
  }
  if (result.status === 'succeeded') {
    item.kind = repeated ? 'no_progress' : 'evidence'
    if (call.name === 'read_file' && result.success && typeof call.args.path === 'string' && call.args.path.trim()
      && call.args.files === undefined && !meta?.batch) {
      const hash = fileHash(meta?.expectedHash)
      if (hash) item.afterVersion = hash
    }
  }
}

function queryFingerprint(call: ObservedCall): string {
  return createHash('sha256').update(JSON.stringify({ name: call.name, args: canonical(call.args) })).digest('hex')
}

const checkpointHash = z.string().length(64).regex(/^[a-f0-9]+$/)
const count = z.number().int().nonnegative().safe()
const hashes = (limit: number) => checkpointHash.array().max(limit).refine(keys => new Set(keys).size === keys.length)
const outcomes = (limit: number) => z.tuple([checkpointHash, checkpointHash]).array().max(limit)
  .refine(rows => new Set(rows.map(([key]) => key)).size === rows.length)
const progressState = z.object({
  version: z.literal(1), legacySequence: count, consecutive: count,
  previous: hashes(RECENT_MUTATION_OUTCOMES), observed: outcomes(RECENT_READONLY_OUTCOMES),
  readonlyRecent: outcomes(RECENT_READONLY_OUTCOMES), advisoryReadonlyRecent: outcomes(RECENT_READONLY_OUTCOMES),
  mutationRecent: outcomes(RECENT_MUTATION_OUTCOMES),
  transitions: z.tuple([checkpointHash, checkpointHash, checkpointHash.nullable()]).array().max(RECENT_MUTATION_OUTCOMES)
    .refine(rows => new Set(rows.map(([key]) => key)).size === rows.length),
  batches: z.object({ key: checkpointHash, revision: count, settled: z.boolean(), emitted: hashes(256) }).strict()
    .refine(row => !row.settled || !row.emitted.length).array().max(256)
    .refine(rows => new Set(rows.map(row => row.key)).size === rows.length),
  repeatedMutationBatches: count, repeatedReadonlyBatches: count, completedProgress: z.boolean(),
  workflowOperations: count.lt(WORKFLOW_REVIEW_INTERVAL), workflowReviewPending: z.boolean(), workflowReviewActive: z.boolean(),
  officeSkillLoaded: z.boolean(), officeResearchReads: count.max(OFFICE_RESEARCH_REVIEW_INTERVAL),
  officeReviewPending: z.boolean(), officeReviewActive: z.boolean(), officeReviewIssued: z.boolean(),
}).strict()

/** Track absence of useful progress, rather than repetition of a tool name or arguments. */
export class ToolProgressTracker {
  private legacySequence = 0
  private batches = new Map<string, { revision: number; settled: boolean; emitted: Map<string, boolean> }>()
  private observed = new Map<string, string>()
  private transitions = new Map<string, { reverse?: string; latest: string }>()
  private previous = new Set<string>()
  private consecutive = 0
  private readonlyRecent = new Map<string, string>()
  /** Exact query -> outcome hashes only; bounded so long turns cannot retain raw data. */
  private mutationRecent = new Map<string, string>()
  /** Separate evidence prevents the base mutation epoch from erasing advice. */
  private advisoryReadonlyRecent = new Map<string, string>()
  private repeatedMutationBatches = 0
  private repeatedReadonlyBatches = 0
  private completedProgress = false
  private workflowOperations = 0
  private workflowReviewPending = false
  private workflowReviewActive = false
  private officeSkillLoaded = false
  private officeResearchReads = 0
  private officeReviewPending = false
  private officeReviewActive = false
  private officeReviewIssued = false

  constructor(private readonly executionMode?: (call: ObservedCall) => ToolExecutionMode | undefined) {}

  checkpoint(): z.infer<typeof progressState> {
    return {
      version: 1, legacySequence: this.legacySequence, consecutive: this.consecutive,
      previous: [...this.previous], observed: [...this.observed], readonlyRecent: [...this.readonlyRecent],
      advisoryReadonlyRecent: [...this.advisoryReadonlyRecent], mutationRecent: [...this.mutationRecent],
      transitions: Array.from(this.transitions, ([key, row]) => [key, row.latest, row.reverse ?? null] as [string, string, string | null]),
      batches: Array.from(this.batches, ([key, row]) => ({ key, revision: row.revision, settled: row.settled, emitted: [...row.emitted.keys()] })),
      repeatedMutationBatches: this.repeatedMutationBatches, repeatedReadonlyBatches: this.repeatedReadonlyBatches,
      completedProgress: this.completedProgress, workflowOperations: this.workflowOperations,
      workflowReviewPending: this.workflowReviewPending, workflowReviewActive: this.workflowReviewActive,
      officeSkillLoaded: this.officeSkillLoaded, officeResearchReads: this.officeResearchReads,
      officeReviewPending: this.officeReviewPending, officeReviewActive: this.officeReviewActive, officeReviewIssued: this.officeReviewIssued,
    }
  }

  restore(value: unknown): void {
    const parsed = progressState.safeParse(value)
    if (!parsed.success) throw new TypeError('Invalid tool progress checkpoint')
    const { version: _version, previous, observed, readonlyRecent, advisoryReadonlyRecent, mutationRecent,
      transitions, batches, ...counters } = parsed.data
    // Apply only validated fields; the execution-mode resolver belongs to the live instance.
    Object.assign(this, counters)
    this.previous = new Set(previous)
    this.observed = new Map(observed)
    this.readonlyRecent = new Map(readonlyRecent)
    this.advisoryReadonlyRecent = new Map(advisoryReadonlyRecent)
    this.mutationRecent = new Map(mutationRecent)
    this.transitions = new Map(transitions.map(([key, latest, reverse]) => [key, { latest, reverse: reverse ?? undefined }]))
    this.batches = new Map(batches.map(({ key, revision, settled, emitted }) => [key, {
      revision, settled, emitted: new Map(emitted.map(hash => [hash, true])),
    }]))
  }

  /** Request-local advice disappears after progress; it is never a stored user/plan message. */
  recoveryPrompt(): string | undefined {
    const prompts: string[] = []
    if (this.repeatedReadonlyBatches >= 2) prompts.push(READONLY_REPETITION_PROMPT)
    if (this.repeatedMutationBatches >= 2) prompts.push(MUTATION_REPETITION_PROMPT)
    return prompts.length ? prompts.join('\n\n') : undefined
  }

  /** Focus persists for this turn once due, without classifying useful exploration as stalled. */
  workflowReviewPrompt(): string | undefined {
    const prompts = [this.workflowReviewPending || this.workflowReviewActive ? WORKFLOW_REVIEW_PROMPT : '',
      this.officeReviewPending || this.officeReviewActive ? OFFICE_RESEARCH_REVIEW_PROMPT : ''].filter(Boolean)
    return prompts.length ? prompts.join('\n\n') : undefined
  }
  markWorkflowReviewDispatched(): void {
    if (this.workflowReviewPending) this.workflowReviewActive = true
    this.workflowReviewPending = false
    if (this.officeReviewPending) {
      this.officeReviewIssued = true
      this.officeReviewActive = true
    }
    this.officeReviewPending = false
  }

  /** Only new completed evidence may reopen a reasoning-output recovery episode. */
  failureBudgetReached(): boolean { return this.consecutive >= toolFailureLimit() }
  hasCompletedProgress(): boolean { return this.completedProgress }

  private observeOfficeResearch(calls: ObservedCall[], results: ToolResult[], modes: Array<ToolExecutionMode | undefined>): void {
    for (const [index, call] of calls.entries()) {
      const result = results[index]
      if (!result?.success || result.status !== 'succeeded') continue
      if (call.name === 'get_skill' && call.args.name === 'aether-office') {
        this.officeSkillLoaded = true
        continue
      }
      if (!this.officeSkillLoaded) continue
      // The builtin receipt proves publication. A successful inspection,
      // no-change edit or a failed write is not a produced document.
      if (call.name === 'office_document' && ['create', 'edit', 'append_sheets', 'recalculate'].includes(String(call.args.operation))
        && result.metadata?.fileMutationApplied === true) {
        this.officeResearchReads = 0
        this.officeReviewPending = false
        this.officeReviewActive = false
        this.officeReviewIssued = false
        continue
      }
      if (isTaskPlanControl(call.name) || legacyActive(call, result)) continue
      const query = modes[index] === 'readonly' || call.name === 'office_document' && call.args.operation === 'inspect'
      if (!query) continue
      this.officeResearchReads = Math.min(OFFICE_RESEARCH_REVIEW_INTERVAL, this.officeResearchReads + 1)
      if (this.officeResearchReads >= OFFICE_RESEARCH_REVIEW_INTERVAL && !this.officeReviewIssued) this.officeReviewPending = true
    }
  }

  private observeMutationAdvice(calls: ObservedCall[], results: ToolResult[], modes: Array<ToolExecutionMode | undefined>, items: ProgressEvidence[]): void {
    let resetAdvice = false
    let newEvidence = false
    let repeatedMutation = false
    const observations: Array<{ readonly: boolean; query: string; outcome: string }> = []
    for (let index = 0; index < calls.length; index++) {
      const call = calls[index]
      const result = results[index]
      // Plans and job queries form control flow, not evidence of a write/exec
      // cycle. They clear the episode without changing the original counters.
      if (isTaskPlanControl(call.name) || ['command_output', 'wait_command', 'wait_commands', 'task_list', 'task_status'].includes(call.name)
        || !result || result.status !== 'succeeded' || waitingOnActiveWork(call, result)) {
        resetAdvice = true
        continue
      }
      const readonly = modes[index] === 'readonly'
      if (!readonly && (modes[index] !== 'serial' || !MUTATION_ADVICE_TOOLS.has(call.name))) {
        resetAdvice = true
        continue
      }
      const query = items[index].operationKey
      const outcome = items[index].outcomeHash!
      const recent = readonly ? this.advisoryReadonlyRecent : this.mutationRecent
      if (recent.get(query) !== outcome) newEvidence = true
      else if (!readonly) repeatedMutation = true
      observations.push({ readonly, query, outcome })
    }
    if (resetAdvice || newEvidence) this.repeatedMutationBatches = 0
    else if (repeatedMutation) this.repeatedMutationBatches++
    // Compare the whole batch against its prior window before storing outcomes:
    // two identical siblings in their first batch must not manufacture a repeat.
    for (const observation of observations) {
      const recent = observation.readonly ? this.advisoryReadonlyRecent : this.mutationRecent
      remember(recent, observation.query, observation.outcome,
        observation.readonly ? RECENT_READONLY_OUTCOMES : RECENT_MUTATION_OUTCOMES)
    }
  }

  observe(calls: ObservedCall[], results: ToolResult[]): number {
    const id = String(++this.legacySequence)
    this.observeBatch({ runId: 'legacy', decisionRoundId: id, batchId: id, revision: 0,
      phase: 'settled', persistence: 'confirmed', calls, results })
    return this.consecutive
  }

  observeBatch(input: BatchInput): BatchResult {
    const { runId, decisionRoundId, batchId, revision, phase, persistence } = input
    const key = digest([runId, batchId])
    const last = this.batches.get(key)
    if (last && (last.settled || revision <= last.revision)) return { kind: 'duplicate' }
    const emitted = last?.emitted ?? new Map<string, boolean>()
    const evidence: ProgressEvidence[] = []
    const calls: ObservedCall[] = [], results: ToolResult[] = [], items: ProgressEvidence[] = []
    const modes: Array<ToolExecutionMode | undefined> = []
    for (const [index, call] of input.calls.entries()) {
      const result = input.results[index]
      if (!result || result.metadata?.notExecuted || result.metadata?.deferred || result.status === 'waiting') continue
      const mode = this.executionMode?.(call)
      const item: ProgressEvidence = { ...operationIdentity(call), toolName: call.name, toolCallId: call.id ?? String(index),
        kind: 'unknown', effect: effectOf(call, mode), outcomeHash: outcomeFingerprint(call, result) }
      const callKey = digest(item.toolCallId)
      // A snapshot can repeat completed siblings. Only emit their first terminal result,
      // but account for the entire final snapshot once in the compatibility counters.
      if (!emitted.has(callKey)) {
        classify(call, result, item, persistence, this.observed.get(item.operationKey) === item.outcomeHash)
        if (item.kind === 'progress') {
          const prior = this.transitions.get(item.scopeKey)
          const { beforeVersion, afterVersion } = item
          const latest = afterVersion ? digest(afterVersion) : item.outcomeHash!
          if (prior?.latest === latest) {
            item.kind = 'no_progress'
            // Do not re-assert a stale transition from a replayed receipt.
            delete item.beforeVersion
          } else {
            if (beforeVersion && afterVersion && prior?.reverse === digest([beforeVersion, afterVersion])) item.kind = 'regression'
            const reverse = beforeVersion && afterVersion ? digest([afterVersion, beforeVersion]) : undefined
            remember(this.transitions, item.scopeKey, { latest, reverse }, RECENT_MUTATION_OUTCOMES)
          }
        }
        evidence.push(item)
        if (phase === 'partial' && ['succeeded', 'failed'].includes(result.status ?? '')) remember(emitted, callKey, true, 256)
      }
      if (result.metadata?.governanceBlocked !== true) {
        calls.push(call); results.push(result); items.push(item); modes.push(mode)
      }
    }
    for (const item of evidence) {
      if (item.kind === 'evidence' || item.kind === 'no_progress' && !item.errorFingerprint) {
        remember(this.observed, item.operationKey, item.outcomeHash!, RECENT_READONLY_OUTCOMES)
      }
    }
    if (phase === 'settled') {
      emitted.clear()
      this.completedProgress = false
      if (calls.length) this.accountSettled(calls, results, modes, items)
    }
    remember(this.batches, key, { revision, settled: phase === 'settled', emitted }, 256)
    return { kind: 'accepted', observation: { runId, decisionRoundId, batchId, revision, phase, evidence },
      globalConsecutiveFailures: this.consecutive }
  }

  private accountSettled(calls: ObservedCall[], results: ToolResult[], modes: Array<ToolExecutionMode | undefined>, items: ProgressEvidence[]): void {
    const operations = calls.filter((call, index) => {
      const result = results[index]
      return result && ['succeeded', 'failed'].includes(result.status ?? '')
        && !isTaskPlanControl(call.name)
        && !legacyActive(call, result) && !isTransientToolFailure(result)
    }).length
    this.workflowOperations += operations
    if (this.workflowOperations >= WORKFLOW_REVIEW_INTERVAL) {
      this.workflowReviewPending = true
      this.workflowOperations %= WORKFLOW_REVIEW_INTERVAL
    }
    // A completed write/command/child can change files even if their subsequent
    // read happens to return an earlier value. Do not inherit the old read epoch.
    this.observeOfficeResearch(calls, results, modes)
    // Advice has its own exact-evidence window. The original previous-batch
    // progress bit resets on A/B alternation and must not control this episode.
    this.observeMutationAdvice(calls, results, modes, items)
    // A completed tool exchange does not prove the requested deliverable is
    // complete. Keep request-local focus for this tracker/turn; the next turn
    // creates a fresh tracker without altering history, permissions or limits.
    const possibleMutation = calls.some((call, index) => results[index]?.status === 'succeeded'
      && modes[index] !== 'readonly' && !legacyActive(call, results[index]))
    if (possibleMutation) this.readonlyRecent.clear()

    const current = new Set<string>()
    let progress = false, permanentFailure = false, repeatedSuccess = false, transientFailure = false
    let repeatedReadonly = false
    for (let index = 0; index < calls.length; index++) {
      const result = results[index]
      if (!result) continue
      const fingerprint = items[index].outcomeHash!
      if (current.size < RECENT_MUTATION_OUTCOMES) current.add(fingerprint)
      if (isTransientToolFailure(result)) transientFailure = true
      else if (result.status === 'failed') permanentFailure = true
      else if (result.status === 'succeeded') {
        if (legacyActive(calls[index], result)) progress = true
        else if (modes[index] === 'readonly') {
          const query = items[index].operationKey
          if (this.readonlyRecent.get(query) !== fingerprint) { progress = true; this.completedProgress = true }
          else { repeatedSuccess = true; repeatedReadonly = true }
          // Compare a query's latest outcome, not any old version: concurrent
          // edits can legitimately restore earlier content. Retain only hashes.
          remember(this.readonlyRecent, query, fingerprint, RECENT_READONLY_OUTCOMES)
        } else if (!this.previous.has(fingerprint)) { progress = true; this.completedProgress = true }
        else repeatedSuccess = true
      }
    }
    this.previous = current
    if (progress) this.consecutive = 0
    else if (permanentFailure || (repeatedSuccess && !transientFailure)) this.consecutive++
    this.repeatedReadonlyBatches = !progress && repeatedReadonly && !transientFailure && !possibleMutation
      ? this.repeatedReadonlyBatches + 1 : 0
  }
}
