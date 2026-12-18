import { createHash } from 'node:crypto'
import { SUBAGENT_PAYLOAD_MAX_BYTES, type SubagentPayloadReference } from './payload-files.js'
import type { RunError, RunStatus, SubagentToolCall } from './types.js'

export const SUBAGENT_RESULT_SUMMARY_BYTES = 8192
export const SUBAGENT_RESULT_PAGE_BYTES = 64 * 1024
export const SUBAGENT_RESULT_TRUNCATION_NOTICE = '\n[摘要已截断；完整结果可用 subagent_read_result 分页读取]'

/** Small public locator. Readers resolve it from an owned run, never from caller-supplied hashes. */
export interface SubagentResultMetadata {
  resultRef: string
  resultHash: string
  resultBytes: number
  resultTruncated: boolean
  resultKind: 'final' | 'partial'
}
export interface SubagentResultSummaryArtifact {
  path: string
  tool: string
  kind: 'write' | 'edit' | 'delete' | 'artifact'
}

export interface SubagentResultSummaryVerification {
  command: string
  status: 'succeeded' | 'failed' | 'cancelled'
  exitCode?: number | null
}

/** Fact-only structured summary derived strictly from machine state and tool receipts (never free-text). */
export interface SubagentResultSummary {
  version: 1
  status: RunStatus
  stopReason?: string
  resultRef: string
  resultHash: string
  totalBytes: number
  truncated: boolean
  artifacts?: SubagentResultSummaryArtifact[]
  verification?: SubagentResultSummaryVerification[]
  unresolvedItems?: string[]
}

export interface SubagentResultPage {
  runId: string
  resultRef: string
  resultHash: string
  resultKind: 'final' | 'partial'
  encoding: 'utf8'
  offset: number
  totalBytes: number
  hasMore: boolean
  nextOffset?: number
  summary?: SubagentResultSummary
  text: string
}

export function utf8Prefix(text: string, limitBytes: number): string {
  if (Buffer.byteLength(text) <= limitBytes) return text
  let bytes = 0, length = 0
  for (const character of text) {
    const size = Buffer.byteLength(character)
    if (bytes + size > limitBytes) break
    bytes += size; length += character.length
  }
  return text.slice(0, length)
}

/** Reserve the notice inside the same UTF-8 budget used by store and wire projections. */
export function resultPreview(text: string, notice = SUBAGENT_RESULT_TRUNCATION_NOTICE): string {
  if (Buffer.byteLength(text) <= SUBAGENT_RESULT_SUMMARY_BYTES) return text
  return utf8Prefix(text, SUBAGENT_RESULT_SUMMARY_BYTES - Buffer.byteLength(notice)) + notice
}

export function resultMetadata(reference: SubagentPayloadReference, text: string, kind: 'final' | 'partial'): SubagentResultMetadata {
  return { resultRef: `subagent-result:v1:${reference.hash}`, resultHash: reference.hash, resultBytes: reference.bytes,
    resultTruncated: Buffer.byteLength(text) > SUBAGENT_RESULT_SUMMARY_BYTES, resultKind: kind }
}

export function checkedResultMetadata(value: Partial<SubagentResultMetadata>): SubagentResultMetadata | undefined {
  const keys = ['resultRef', 'resultHash', 'resultBytes', 'resultTruncated', 'resultKind'] as const
  if (keys.every(key => value[key] === undefined)) return undefined
  if (typeof value.resultHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.resultHash)
    || value.resultRef !== `subagent-result:v1:${value.resultHash}`
    || !Number.isSafeInteger(value.resultBytes) || value.resultBytes! < 0 || value.resultBytes! > SUBAGENT_PAYLOAD_MAX_BYTES
    || typeof value.resultTruncated !== 'boolean' || !['final', 'partial'].includes(value.resultKind ?? ''))
    throw new Error('SUBAGENT_RECOVERY_REQUIRED: Invalid subagent result metadata')
  return Object.fromEntries(keys.map(key => [key, value[key]])) as unknown as SubagentResultMetadata
}

export function resultStorageReference(tenantId: string, metadata: SubagentResultMetadata): SubagentPayloadReference {
  checkedResultMetadata(metadata)
  return { format: 'aether-subagent-payload', version: 1, codec: 'gzip',
    tenantHash: createHash('sha256').update(tenantId).digest('hex'), hash: metadata.resultHash, bytes: metadata.resultBytes }
}

function extractArtifactPaths(toolName: string, args: unknown): SubagentResultSummaryArtifact[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return []
  const record = args as Record<string, unknown>
  const kind: SubagentResultSummaryArtifact['kind'] | null =
    toolName === 'write_file' || toolName === 'office_document' ? 'write'
      : toolName === 'edit_file' ? 'edit'
        : toolName === 'delete_file' ? 'delete'
          : toolName === 'report_artifacts' ? 'artifact'
            : null
  if (!kind) return []
  const paths: string[] = []
  if (typeof record.path === 'string' && record.path.trim()) paths.push(record.path.trim())
  if (Array.isArray(record.files)) {
    for (const item of record.files) {
      if (item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).path === 'string') {
        const value = ((item as Record<string, unknown>).path as string).trim()
        if (value) paths.push(value)
      }
    }
  }
  if (Array.isArray(record.artifacts)) {
    for (const item of record.artifacts) {
      if (item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).path === 'string') {
        const value = ((item as Record<string, unknown>).path as string).trim()
        if (value) paths.push(value)
      }
    }
  }
  return paths.map(filePath => ({ path: filePath, tool: toolName, kind }))
}

function parseCommandExitCode(output: string | undefined): number | null | undefined {
  if (!output) return undefined
  try {
    const parsed = JSON.parse(output) as Record<string, unknown>
    if (parsed && typeof parsed === 'object' && parsed.type === 'command_result') {
      if (typeof parsed.exitCode === 'number' && Number.isInteger(parsed.exitCode)) return parsed.exitCode
      if (parsed.exitCode === null) return null
    }
  } catch { /* non-JSON or truncated preview; never guess from free text */ }
  return undefined
}

export function buildResultSummary(input: {
  status: RunStatus
  stopReason?: string
  error?: RunError
  waitingFor?: 'root'
  metadata: SubagentResultMetadata
  toolCalls?: readonly Pick<SubagentToolCall, 'name' | 'status' | 'args' | 'output' | 'error'>[]
}): SubagentResultSummary {
  const artifacts: SubagentResultSummaryArtifact[] = []
  const seenArtifacts = new Set<string>()
  const verification: SubagentResultSummaryVerification[] = []
  const unresolved: string[] = []
  const seenUnresolved = new Set<string>()
  const addUnresolved = (item: string) => {
    if (!seenUnresolved.has(item) && unresolved.length < 8) { seenUnresolved.add(item); unresolved.push(item) }
  }

  if (input.status === 'failed' || input.status === 'cancelled' || input.status === 'blocked' || input.status === 'interrupted') {
    const detail = input.error?.code ?? input.stopReason
    addUnresolved(detail ? `${input.status}:${detail}` : input.status)
  }
  if (input.waitingFor) addUnresolved(`waiting_for:${input.waitingFor}`)

  for (const call of input.toolCalls ?? []) {
    if (call.status === 'succeeded') {
      for (const item of extractArtifactPaths(call.name, call.args)) {
        const key = `${item.kind}:${item.path}`
        if (!seenArtifacts.has(key) && artifacts.length < 16) { seenArtifacts.add(key); artifacts.push(item) }
      }
    }
    if (call.name === 'execute_cmd' && call.status !== 'running' && verification.length < 8) {
      const argsObj = call.args && typeof call.args === 'object' && !Array.isArray(call.args) ? call.args as Record<string, unknown> : null
      const cmd = typeof argsObj?.command === 'string' && argsObj.command.trim() ? argsObj.command.trim() : null
      if (cmd) {
        const argv = Array.isArray(argsObj?.args) ? (argsObj!.args as unknown[]).filter((v): v is string => typeof v === 'string').slice(0, 4) : []
        const label = [cmd, ...argv].join(' ').slice(0, 120)
        const exitCode = parseCommandExitCode(call.output)
        verification.push({ command: label, status: call.status, ...(exitCode !== undefined ? { exitCode } : {}) })
      }
    }
    if (call.status === 'failed') {
      addUnresolved(call.error?.code ? `tool_failed:${call.name}:${call.error.code}` : `tool_failed:${call.name}`)
    }
  }

  return {
    version: 1,
    status: input.status,
    ...(input.stopReason ? { stopReason: input.stopReason } : {}),
    resultRef: input.metadata.resultRef,
    resultHash: input.metadata.resultHash,
    totalBytes: input.metadata.resultBytes,
    truncated: input.metadata.resultTruncated,
    ...(artifacts.length ? { artifacts } : {}),
    ...(verification.length ? { verification } : {}),
    ...(unresolved.length ? { unresolvedItems: unresolved } : {}),
  }
}

/** Keep the complete JSON receipt below ReAct's per-tool cap, including escaped control characters. */
export function fitResultPage(page: SubagentResultPage, maxChars: number): SubagentResultPage {
  if (JSON.stringify(page).length <= maxChars) return page
  let source = page
  const makeWithText = (base: SubagentResultPage) => (text: string): SubagentResultPage => {
    const next = base.offset + Buffer.byteLength(text), { nextOffset: _old, text: _text, ...header } = base
    return { ...header, hasMore: next < base.totalBytes, ...(next < base.totalBytes ? { nextOffset: next } : {}), text }
  }
  let withText = makeWithText(source)
  if (source.summary && JSON.stringify(withText('')).length + 8 > maxChars) {
    const { summary: _omitted, ...withoutSummary } = source
    source = withoutSummary
    withText = makeWithText(source)
    if (JSON.stringify(source).length <= maxChars) return source
  }
  if (JSON.stringify(withText('')).length + 8 > maxChars) throw new RangeError('Tool output allowance is too small for a result page receipt')
  let low = 0, high = Buffer.byteLength(source.text)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (JSON.stringify(withText(utf8Prefix(source.text, mid))).length <= maxChars) low = mid
    else high = mid - 1
  }
  const fitted = withText(utf8Prefix(source.text, low))
  if (source.text && !fitted.text) throw new RangeError('Tool output allowance cannot carry a UTF-8 result character')
  return fitted
}
