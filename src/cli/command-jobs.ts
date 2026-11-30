import type { EngineConnection } from './engine.js'

export type CliCommandJobStatus = 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted'

export interface CliCommandJobSnapshot {
  schemaVersion?: number
  jobId: string
  sessionId?: string
  ownerSessionId?: string
  runId?: string
  ownerRunId?: string
  turnId?: string
  toolCallId?: string
  version?: number
  status: CliCommandJobStatus | string
  command?: string
  args?: string[]
  cwd?: string
  background?: boolean
  createdAt?: number
  updatedAt?: number
  finishedAt?: number
  exitCode: number | null
  signal: string | null
  cursor?: number
  earliestCursor?: number
  error?: { code: string; message?: string }
  [key: string]: unknown
}

export interface CliCommandOutputEntry {
  seq: number
  stream: 'stdout' | 'stderr'
  text: string
}

export interface CliCommandJobOutput {
  job: CliCommandJobSnapshot
  entries: CliCommandOutputEntry[]
  nextCursor: number
  nextOffset?: number
  earliestCursor: number
  truncated: boolean
  hasMore: boolean
  tail?: true
}

export interface CliCommandReceipt {
  type: 'command_result'
  version?: number
  jobId: string
  status?: CliCommandJobStatus | string
  exitCode?: number | null
  signal?: string | null
  entries?: CliCommandOutputEntry[]
  nextCursor?: number
  nextOffset?: number
  earliestCursor?: number
  truncated?: boolean
  hasMore?: boolean
  error?: { code: string; message?: string }
  cwd?: string
  command?: string
  args?: string[]
}

interface ApiEnvelope<T> {
  code?: number
  message?: string
  data?: T
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

async function readApi<T>(response: Response): Promise<T> {
  const body = await response.text()
  let parsed: ApiEnvelope<T> | undefined
  try { parsed = JSON.parse(body) as ApiEnvelope<T> } catch { /* handled below */ }
  if (!response.ok || !parsed || parsed.code !== undefined && parsed.code !== 200) {
    const message = parsed?.message || body.slice(0, 500) || `HTTP ${response.status}`
    throw new Error(`引擎请求失败：${message}`)
  }
  if (parsed.data === undefined) throw new Error('引擎返回缺少 data')
  return parsed.data
}

function endpoint(connection: EngineConnection, path: string, query: Record<string, string | number | undefined>): string {
  const url = new URL(`${connection.apiUrl}${path}`)
  for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value))
  return url.href
}

function jobIdFromRecord(value: Record<string, unknown>): string | undefined {
  return typeof value.jobId === 'string' && value.jobId ? value.jobId : undefined
}

function parseJsonReceipt(value: unknown): CliCommandReceipt | undefined {
  if (isRecord(value) && value.type === 'command_result' && jobIdFromRecord(value)) {
    const entries = Array.isArray(value.entries) ? value.entries.filter(isRecord).flatMap(item => {
      if (typeof item.seq !== 'number' || typeof item.text !== 'string' || (item.stream !== 'stdout' && item.stream !== 'stderr')) return []
      return [{ seq: item.seq, stream: item.stream as 'stdout' | 'stderr', text: item.text }]
    }) : undefined
    return {
      type: 'command_result',
      version: typeof value.version === 'number' ? value.version : undefined,
      jobId: value.jobId as string,
      status: typeof value.status === 'string' ? value.status : undefined,
      exitCode: typeof value.exitCode === 'number' || value.exitCode === null ? value.exitCode : undefined,
      signal: typeof value.signal === 'string' || value.signal === null ? value.signal : undefined,
      entries,
      nextCursor: typeof value.nextCursor === 'number' ? value.nextCursor : undefined,
      nextOffset: typeof value.nextOffset === 'number' ? value.nextOffset : undefined,
      earliestCursor: typeof value.earliestCursor === 'number' ? value.earliestCursor : undefined,
      truncated: typeof value.truncated === 'boolean' ? value.truncated : undefined,
      hasMore: typeof value.hasMore === 'boolean' ? value.hasMore : undefined,
      error: isRecord(value.error) && typeof value.error.code === 'string' ? {
        code: value.error.code,
        ...(typeof value.error.message === 'string' ? { message: value.error.message } : {}),
      } : undefined,
    }
  }
  if (typeof value === 'string') {
    try { return parseJsonReceipt(JSON.parse(value)) } catch { return undefined }
  }
  return undefined
}

/** Extract the structured command receipt emitted by execute_cmd/command_output. */
export function commandReceiptFromEnvelope(payload: Record<string, unknown>): CliCommandReceipt | undefined {
  const raw = payload.toolResult ?? payload.toolEnd
  if (!isRecord(raw)) return undefined
  const receipt = parseJsonReceipt(raw.output) ?? parseJsonReceipt(raw.outputPreview)
  if (!receipt) return undefined
  const metadata = isRecord(raw.metadata) ? raw.metadata : undefined
  const job = metadata && isRecord(metadata.commandJob) ? metadata.commandJob : undefined
  return {
    ...receipt,
    ...(typeof job?.cwd === 'string' ? { cwd: job.cwd } : {}),
    ...(typeof job?.command === 'string' ? { command: job.command } : {}),
    ...(Array.isArray(job?.args) ? { args: job.args.filter((item): item is string => typeof item === 'string') } : {}),
  }
}

function streamText(receipt: CliCommandReceipt, stream: CliCommandOutputEntry['stream']): string {
  return (receipt.entries ?? []).filter(entry => entry.stream === stream).map(entry => entry.text).join('')
}

/** Human-readable, complete-enough terminal view of a structured command receipt. */
export function formatCommandReceipt(receipt: CliCommandReceipt): string {
  const lines = [
    '\n[命令回执]',
    `jobId: ${receipt.jobId}`,
    `status: ${receipt.status ?? 'unknown'}`,
    `exitCode: ${receipt.exitCode === undefined ? 'unknown' : String(receipt.exitCode)}`,
    `signal: ${receipt.signal === undefined ? 'unknown' : String(receipt.signal)}`,
  ]
  if (receipt.cwd) lines.push(`cwd: ${receipt.cwd}`)
  if (receipt.command) lines.push(`command: ${receipt.command}${receipt.args?.length ? ` ${receipt.args.join(' ')}` : ''}`)
  if (receipt.error) lines.push(`error: ${receipt.error.code}${receipt.error.message ? ` ${receipt.error.message}` : ''}`)
  const stdout = streamText(receipt, 'stdout')
  const stderr = streamText(receipt, 'stderr')
  lines.push('stdout:')
  lines.push(stdout || '(empty)')
  lines.push('stderr:')
  lines.push(stderr || '(empty)')
  if (receipt.hasMore) lines.push(`output: more available (cursor=${receipt.nextCursor ?? 0}, offset=${receipt.nextOffset ?? 0})`)
  if (receipt.truncated) lines.push('output: earlier entries were truncated by the engine')
  return `${lines.join('\n')}\n`
}

export class CliCommandJobsClient {
  constructor(
    private readonly connection: EngineConnection,
    private readonly sessionId: string,
    private readonly tenantId: string,
  ) {}

  private headers(): Record<string, string> {
    return { ...this.connection.headers, accept: 'application/json', 'x-aether-tenant-id': this.tenantId }
  }

  async list(): Promise<CliCommandJobSnapshot[]> {
    const data = await readApi<{ jobs: CliCommandJobSnapshot[] }>(await fetch(endpoint(this.connection, '/command-jobs', { sessionId: this.sessionId }), {
      headers: this.headers(),
    }))
    return Array.isArray(data.jobs) ? data.jobs : []
  }

  async get(jobId: string): Promise<CliCommandJobSnapshot> {
    return readApi<CliCommandJobSnapshot>(await fetch(endpoint(this.connection, `/command-jobs/${encodeURIComponent(jobId)}`, { sessionId: this.sessionId }), {
      headers: this.headers(),
    }))
  }

  async output(jobId: string, cursor = 0, cursorOffset = 0, maxBytes = 64 * 1024): Promise<CliCommandJobOutput> {
    return readApi<CliCommandJobOutput>(await fetch(endpoint(this.connection, `/command-jobs/${encodeURIComponent(jobId)}/output`, {
      sessionId: this.sessionId, cursor, cursorOffset, maxBytes,
    }), { headers: this.headers() }))
  }

  async tail(jobId: string, maxBytes = 64 * 1024): Promise<CliCommandJobOutput> {
    return readApi<CliCommandJobOutput>(await fetch(endpoint(this.connection, `/command-jobs/${encodeURIComponent(jobId)}/output`, {
      sessionId: this.sessionId, tail: 'true', maxBytes,
    }), { headers: this.headers() }))
  }

  /** Read every retained page without ever starting or replaying the command. */
  async readAllOutput(jobId: string, maxBytes = 64 * 1024): Promise<CliCommandJobOutput> {
    let cursor = 0
    let cursorOffset = 0
    let page: CliCommandJobOutput | undefined
    const entries: CliCommandOutputEntry[] = []
    for (let attempt = 0; attempt < 512; attempt += 1) {
      page = await this.output(jobId, cursor, cursorOffset, maxBytes)
      entries.push(...page.entries)
      if (!page.hasMore) return { ...page, entries }
      const nextCursor = page.nextCursor
      const nextOffset = page.nextOffset ?? 0
      if (nextCursor === cursor && nextOffset === cursorOffset) throw new Error('命令输出分页没有前进，已停止读取')
      cursor = nextCursor
      cursorOffset = nextOffset
    }
    throw new Error('命令输出分页超过安全上限')
  }

  async cancel(jobId: string): Promise<CliCommandJobSnapshot> {
    return readApi<CliCommandJobSnapshot>(await fetch(`${this.connection.apiUrl}/command-jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: 'POST',
      headers: { ...this.connection.headers, accept: 'application/json', 'content-type': 'application/json', 'x-aether-tenant-id': this.tenantId },
      body: JSON.stringify({ sessionId: this.sessionId }),
    }))
  }
}
