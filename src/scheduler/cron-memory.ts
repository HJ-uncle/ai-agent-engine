import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Tool, ToolResult } from '../core/agent-context/index.js'

export const CRON_MEMORY_MAX_BYTES = 32 * 1024

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

function assertSafeId(value: string, label: string): string {
  const trimmed = value.trim()
  if (!SAFE_ID_RE.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid ${label} for automation memory`)
  }
  return trimmed
}

function cronMemoryRoot(): string {
  const dataDir = process.env.DATA_DIR?.trim()
  if (dataDir) {
    const base = dataDir.endsWith('.db') ? path.dirname(dataDir) : dataDir
    return path.join(base, 'cron-memory')
  }
  return path.join(process.cwd(), 'data', 'cron-memory')
}

export function cronMemoryFilePath(tenantId: string, jobId: string): string {
  const safeTenant = assertSafeId(tenantId, 'tenantId')
  const safeJob = assertSafeId(jobId, 'jobId')
  return path.join(cronMemoryRoot(), safeTenant, `${safeJob}.md`)
}

function truncateUtf8(content: string, maxBytes: number): { text: string; truncated: boolean } {
  const total = Buffer.byteLength(content, 'utf8')
  if (total <= maxBytes) return { text: content, truncated: false }
  const buf = Buffer.from(content, 'utf8')
  let end = maxBytes
  // Step back across any UTF-8 continuation bytes (10xxxxxx) so we never split a code point.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true }
}

export interface CronMemorySnapshot {
  exists: boolean
  content: string
  byteLength: number
  maxBytes: number
  truncated: boolean
  updatedAt?: number
}

export function readCronMemory(tenantId: string, jobId: string): CronMemorySnapshot {
  const filePath = cronMemoryFilePath(tenantId, jobId)
  let stat: fs.Stats
  try { stat = fs.statSync(filePath) } catch {
    return { exists: false, content: '', byteLength: 0, maxBytes: CRON_MEMORY_MAX_BYTES, truncated: false }
  }
  if (!stat.isFile()) {
    return { exists: false, content: '', byteLength: 0, maxBytes: CRON_MEMORY_MAX_BYTES, truncated: false }
  }
  const raw = fs.readFileSync(filePath, 'utf8')
  const byteLength = Buffer.byteLength(raw, 'utf8')
  const { text, truncated } = truncateUtf8(raw, CRON_MEMORY_MAX_BYTES)
  return {
    exists: true,
    content: text,
    byteLength,
    maxBytes: CRON_MEMORY_MAX_BYTES,
    truncated,
    updatedAt: Math.floor(stat.mtimeMs),
  }
}

export function writeCronMemory(tenantId: string, jobId: string, content: string): { byteLength: number; updatedAt: number } {
  if (typeof content !== 'string') throw new Error('Automation memory content must be a string')
  const byteLength = Buffer.byteLength(content, 'utf8')
  if (byteLength > CRON_MEMORY_MAX_BYTES) {
    throw new Error(
      `Automation memory exceeds the ${CRON_MEMORY_MAX_BYTES}-byte limit (${byteLength} bytes). Condense older entries before saving.`,
    )
  }
  const filePath = cronMemoryFilePath(tenantId, jobId)
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`)
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmpPath, filePath)
  } catch (error) {
    try { fs.rmSync(tmpPath, { force: true }) } catch { /* ignore */ }
    throw error
  }
  const updatedAt = Math.floor(fs.statSync(filePath).mtimeMs)
  return { byteLength, updatedAt }
}

export function deleteCronMemory(tenantId: string, jobId: string): boolean {
  try {
    const filePath = cronMemoryFilePath(tenantId, jobId)
    if (!fs.existsSync(filePath)) return false
    fs.rmSync(filePath, { force: true })
    return true
  } catch {
    return false
  }
}

export function buildCronMemorySystemPrompt(tenantId: string, jobId: string): string {
  const snapshot = readCronMemory(tenantId, jobId)
  const header = [
    '## 自动化跨运行记忆（任务私有 memory.md）',
    '以下是本自动化计划在历史运行中沉淀的任务记忆（仅属于当前计划，与用户个人长期记忆无关）。',
    '请优先参考其中记录的已知问题、上次检查游标与已汇报项以避免重复告警；本轮如有值得下次运行延续的结论或状态变化，请在结束前调用 `cron_memory_write` 以精简 Markdown 重写更新（单文件硬上限 32KB，请保持条理简洁、定期清理过时条目）。',
  ]
  if (!snapshot.exists || !snapshot.content.trim()) {
    header.push('<automation-memory status="empty">（尚无历史记录）</automation-memory>')
  } else {
    const warn = snapshot.truncated
      ? `\n注意：原记忆文件共 ${snapshot.byteLength} 字节已超过 32KB 护栏，上方仅展示前 32KB，请本轮精简压缩后调用 cron_memory_write 保存。`
      : ''
    header.push(`<automation-memory bytes="${snapshot.byteLength}" maxBytes="${snapshot.maxBytes}">\n${snapshot.content}\n</automation-memory>${warn}`)
  }
  return header.join('\n')
}

export function createCronMemoryWriteTool(tenantId: string, jobId: string): Tool {
  return {
    name: 'cron_memory_write',
    displayName: '更新自动化记忆',
    description: '重写当前自动化任务的跨运行记忆（memory.md，用于去重、记录检查游标与持续状态）。仅作用于当前计划私有文件，硬上限 32KB UTF-8。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        content: {
          type: 'string',
          description: '完整精简后的 Markdown 记忆正文（UTF-8 不超过 32768 字节；传入空字符串可清空）。',
        },
      },
      required: ['content'],
    },
    execute: async (args): Promise<ToolResult> => {
      const record = args && typeof args === 'object' ? (args as Record<string, unknown>) : null
      const content = typeof record?.content === 'string' ? record.content : null
      if (content === null) return { success: false, output: 'content must be a string' }
      try {
        const result = writeCronMemory(tenantId, jobId, content)
        return {
          success: true,
          status: 'succeeded',
          output: JSON.stringify({ saved: true, byteLength: result.byteLength, maxBytes: CRON_MEMORY_MAX_BYTES }),
        }
      } catch (error) {
        return { success: false, output: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}
