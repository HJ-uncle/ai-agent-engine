import { createHash } from 'node:crypto'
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

export function waitingOnActiveWork(call: Pick<ToolCall, 'name'> & { args?: Record<string, unknown> }, result: ToolResult): boolean {
  if (call.name === 'subagent_wait' && result.success && result.status !== 'failed') {
    // Repeated zero-timeout busy-polls spend model turns without actually waiting.
    if (call.args?.timeoutMs === 0) return false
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

type ObservedCall = Pick<ToolCall, 'name' | 'args'>

function queryFingerprint(call: ObservedCall): string {
  return createHash('sha256').update(JSON.stringify({ name: call.name, args: canonical(call.args) })).digest('hex')
}

/** Track absence of useful progress, rather than repetition of a tool name or arguments. */
export class ToolProgressTracker {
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
      if (isTaskPlanControl(call.name) || waitingOnActiveWork(call, result)) continue
      const query = modes[index] === 'readonly' || call.name === 'office_document' && call.args.operation === 'inspect'
      if (!query) continue
      this.officeResearchReads = Math.min(OFFICE_RESEARCH_REVIEW_INTERVAL, this.officeResearchReads + 1)
      if (this.officeResearchReads >= OFFICE_RESEARCH_REVIEW_INTERVAL && !this.officeReviewIssued) this.officeReviewPending = true
    }
  }

  private observeMutationAdvice(calls: ObservedCall[], results: ToolResult[], modes: Array<ToolExecutionMode | undefined>): void {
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
      const query = queryFingerprint(call)
      const outcome = outcomeFingerprint(call, result)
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
      recent.delete(observation.query)
      recent.set(observation.query, observation.outcome)
      const bound = observation.readonly ? RECENT_READONLY_OUTCOMES : RECENT_MUTATION_OUTCOMES
      while (recent.size > bound) recent.delete(recent.keys().next().value!)
    }
  }

  observe(calls: ObservedCall[], results: ToolResult[]): number {
    this.completedProgress = false
    const operations = calls.filter((call, index) => {
      const result = results[index]
      return result && ['succeeded', 'failed'].includes(result.status ?? '')
        && !isTaskPlanControl(call.name)
        && !waitingOnActiveWork(call, result) && !isTransientToolFailure(result)
    }).length
    this.workflowOperations += operations
    if (this.workflowOperations >= WORKFLOW_REVIEW_INTERVAL) {
      this.workflowReviewPending = true
      this.workflowOperations %= WORKFLOW_REVIEW_INTERVAL
    }
    // A completed write/command/child can change files even if their subsequent
    // read happens to return an earlier value. Do not inherit the old read epoch.
    const modes = calls.map(call => this.executionMode?.(call))
    this.observeOfficeResearch(calls, results, modes)
    // Advice has its own exact-evidence window. The original previous-batch
    // progress bit resets on A/B alternation and must not control this episode.
    this.observeMutationAdvice(calls, results, modes)
    // A completed tool exchange does not prove the requested deliverable is
    // complete. Keep request-local focus for this tracker/turn; the next turn
    // creates a fresh tracker without altering history, permissions or limits.
    const possibleMutation = calls.some((call, index) => results[index]?.status === 'succeeded'
      && modes[index] !== 'readonly' && !waitingOnActiveWork(call, results[index]))
    if (possibleMutation) this.readonlyRecent.clear()

    const current = new Set<string>()
    let progress = false, permanentFailure = false, repeatedSuccess = false, transientFailure = false
    let repeatedReadonly = false
    for (let index = 0; index < calls.length; index++) {
      const result = results[index]
      if (!result) continue
      const fingerprint = outcomeFingerprint(calls[index], result)
      current.add(fingerprint)
      if (isTransientToolFailure(result)) transientFailure = true
      else if (result.status === 'failed') permanentFailure = true
      else if (result.status === 'succeeded') {
        if (waitingOnActiveWork(calls[index], result)) progress = true
        else if (modes[index] === 'readonly') {
          const query = queryFingerprint(calls[index])
          if (this.readonlyRecent.get(query) !== fingerprint) { progress = true; this.completedProgress = true }
          else { repeatedSuccess = true; repeatedReadonly = true }
          // Compare a query's latest outcome, not any old version: concurrent
          // edits can legitimately restore earlier content. Retain only hashes.
          this.readonlyRecent.delete(query)
          this.readonlyRecent.set(query, fingerprint)
          if (this.readonlyRecent.size > RECENT_READONLY_OUTCOMES) {
            this.readonlyRecent.delete(this.readonlyRecent.keys().next().value!)
          }
        } else if (!this.previous.has(fingerprint)) { progress = true; this.completedProgress = true }
        else repeatedSuccess = true
      }
    }
    this.previous = current
    if (progress) this.consecutive = 0
    else if (permanentFailure || (repeatedSuccess && !transientFailure)) this.consecutive++
    this.repeatedReadonlyBatches = !progress && repeatedReadonly && !transientFailure && !possibleMutation
      ? this.repeatedReadonlyBatches + 1 : 0
    return this.consecutive
  }
}
