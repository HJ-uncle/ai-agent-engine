import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { AgentContext } from '../agent-context/index.js'
import { workspaceManager } from '../../workspace/index.js'
import { imageToolPayload } from '../utils/multimodal-context.js'

const MAX_SPILL_FILE_BYTES = 16 * 1024 * 1024
const MAX_SESSION_SPILL_BYTES = 64 * 1024 * 1024
const MAX_SESSION_SPILL_FILES = 64
const MAX_SPILL_AGE_MS = 24 * 60 * 60 * 1000

const SPILL_EXEMPT_TOOLS = new Set([
  // Already paginated or backed by dedicated archive/sidecar readers
  'read_file',
  'search_history',
  'subagent_read_result',
  // Command tools already maintain dedicated output sidecar files via commandOutputPresentation
  'execute_cmd',
  'command_output',
  'wait_command',
  'wait_commands',
  'cancel_command',
  // Screenshot tool outputs image payloads handled by multimodal pipeline
  'browser_screenshot',
])

export interface SpillWriteOptions {
  ctx: AgentContext
  toolName: string
  toolCallId: string
  rawOutput: string
  outputLimit: number
}

export interface SpillReceipt {
  path: string
  bytes: number
  chars: number
  lines: number
  sha256: string
  partial: boolean
}

export function isToolSpillEnabled(): boolean {
  const raw = process.env.AETHER_TOOL_SPILL_ENABLED?.trim().toLowerCase()
  return raw !== 'false' && raw !== '0' && raw !== 'off'
}

export function isSpillExemptTool(toolName: string): boolean {
  return SPILL_EXEMPT_TOOLS.has(toolName)
}

function sanitizeToolNameForFile(toolName: string): string {
  const safe = toolName.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 40)
  return safe || 'tool'
}

function detectExtension(rawOutput: string): '.json' | '.txt' {
  const trimmed = rawOutput.trimStart()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return '.txt'
  try {
    JSON.parse(trimmed)
    return '.json'
  } catch {
    return '.txt'
  }
}

function countLines(text: string): number {
  if (!text.length) return 0
  let lines = 1
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++
  }
  return lines
}

function ensureSafeSpillDir(scratchDir: string): string {
  const resolvedScratch = path.resolve(scratchDir)
  fs.mkdirSync(resolvedScratch, { recursive: true })
  const aeDir = path.join(resolvedScratch, '.ae')
  const spillDir = path.join(aeDir, 'spill')
  for (const dir of [aeDir, spillDir]) {
    try {
      const stat = fs.lstatSync(dir)
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new Error(`Refusing unsafe spill directory: ${dir}`)
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        fs.mkdirSync(dir, { mode: 0o700 })
      } else {
        throw err
      }
    }
  }
  return fs.realpathSync(spillDir)
}

function truncateBufferUtf8(buf: Buffer, maxBytes: number): Buffer {
  if (buf.byteLength <= maxBytes) return buf
  // Back off at most 3 bytes to avoid splitting a multi-byte UTF-8 sequence
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return buf.subarray(0, end > 0 ? end : maxBytes)
}

export async function pruneSessionSpillDir(
  spillDir: string,
  maxTotalBytes: number = MAX_SESSION_SPILL_BYTES,
  maxAgeMs: number = MAX_SPILL_AGE_MS,
  maxFiles: number = MAX_SESSION_SPILL_FILES,
): Promise<void> {
  try {
    const entries = await fs.promises.readdir(spillDir, { withFileTypes: true })
    const now = Date.now()
    const files: Array<{ fullPath: string; size: number; mtimeMs: number }> = []
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.tmp.')) continue
      const fullPath = path.join(spillDir, entry.name)
      try {
        const stat = await fs.promises.lstat(fullPath)
        if (stat.isSymbolicLink() || !stat.isFile()) continue
        if (now - stat.mtimeMs > maxAgeMs) {
          await fs.promises.unlink(fullPath).catch(() => {})
          continue
        }
        files.push({ fullPath, size: stat.size, mtimeMs: stat.mtimeMs })
      } catch {
        // Ignore racing deletions
      }
    }
    files.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let totalBytes = files.reduce((sum, item) => sum + item.size, 0)
    let remainingCount = files.length
    for (const item of files) {
      if (totalBytes <= maxTotalBytes && remainingCount <= maxFiles) break
      await fs.promises.unlink(item.fullPath).catch(() => {})
      totalBytes -= item.size
      remainingCount -= 1
    }
  } catch {
    // Best-effort pruning must never fail tool execution
  }
}

export function spillToolOutput(opts: SpillWriteOptions): SpillReceipt | undefined {
  if (!isToolSpillEnabled()) return undefined
  if (isSpillExemptTool(opts.toolName)) return undefined
  if (opts.rawOutput.length <= opts.outputLimit) return undefined
  if (imageToolPayload(opts.rawOutput) !== undefined) return undefined

  try {
    const scratchDir = workspaceManager.getScratchDirectory(opts.ctx)
    const spillDir = ensureSafeSpillDir(scratchDir)
    const idHash = createHash('sha256')
      .update(`${opts.toolName}\0${opts.toolCallId || randomUUID()}`)
      .digest('hex')
      .slice(0, 12)
    const ext = detectExtension(opts.rawOutput)
    const fileName = `${sanitizeToolNameForFile(opts.toolName)}-${idHash}${ext}`
    const targetPath = path.join(spillDir, fileName)

    const rawBuf = Buffer.from(opts.rawOutput, 'utf8')
    const partial = rawBuf.byteLength > MAX_SPILL_FILE_BYTES
    const writeBuf = partial ? truncateBufferUtf8(rawBuf, MAX_SPILL_FILE_BYTES) : rawBuf
    const sha256 = createHash('sha256').update(writeBuf).digest('hex')
    const lines = countLines(partial ? writeBuf.toString('utf8') : opts.rawOutput)

    let alreadyExists = false
    try {
      const existing = fs.lstatSync(targetPath)
      if (existing.isFile() && !existing.isSymbolicLink()) {
        alreadyExists = true
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }

    if (!alreadyExists) {
      const tmpPath = path.join(spillDir, `.tmp.${randomUUID()}`)
      let fd: number | undefined
      try {
        fd = fs.openSync(tmpPath, 'wx', 0o600)
        fs.writeFileSync(fd, writeBuf)
        fs.fsyncSync(fd)
        fs.closeSync(fd)
        fd = undefined
        fs.renameSync(tmpPath, targetPath)
      } catch (writeErr) {
        if (fd !== undefined) {
          try { fs.closeSync(fd) } catch { /* ignore */ }
        }
        try { fs.unlinkSync(tmpPath) } catch { /* ignore */ }
        throw writeErr
      }
    }

    void pruneSessionSpillDir(spillDir)

    return {
      path: targetPath,
      bytes: writeBuf.byteLength,
      chars: partial ? writeBuf.toString('utf8').length : opts.rawOutput.length,
      lines,
      sha256,
      partial,
    }
  } catch (err) {
    opts.ctx.logger?.warn?.(
      { toolName: opts.toolName, toolCallId: opts.toolCallId, err: String(err) },
      'Failed to spill oversized tool output; falling back to inline truncation',
    )
    return undefined
  }
}

export function attachSpillNotice(
  rawOutput: string,
  truncatedOutput: string,
  receipt: SpillReceipt,
  maxChars: number,
  truncateFn: (output: string, limit: number) => string,
): string {
  const spillMeta = {
    path: receipt.path,
    bytes: receipt.bytes,
    lines: receipt.lines,
    ...(receipt.partial ? { partial: true } : {}),
    hint: 'Use read_file(path, start_line, end_line) to inspect omitted parts.',
  }

  // Prefer structured JSON attachment when the truncated output is a JSON object
  if (truncatedOutput.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(truncatedOutput) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const direct = JSON.stringify({ ...(parsed as Record<string, unknown>), _spill: spillMeta })
        if (direct.length <= maxChars) return direct

        const overhead = JSON.stringify({ _spill: spillMeta }).length + 16
        if (maxChars > overhead + 128) {
          const smaller = truncateFn(rawOutput, maxChars - overhead)
          if (smaller.trimStart().startsWith('{')) {
            const smallerParsed = JSON.parse(smaller) as unknown
            if (smallerParsed && typeof smallerParsed === 'object' && !Array.isArray(smallerParsed)) {
              const attached = JSON.stringify({ ...(smallerParsed as Record<string, unknown>), _spill: spillMeta })
              if (attached.length <= maxChars) return attached
            }
          }
        }
      }
    } catch {
      // Fall through to plain text notice
    }
  }

  const partialSuffix = receipt.partial ? ', capped at 16 MiB' : ''
  const notice = `\n[Full output spilled: ${receipt.path} (${receipt.bytes} bytes, ${receipt.lines} lines${partialSuffix}). Use read_file with start_line/end_line to inspect omitted sections.]`
  if (maxChars <= notice.length + 32) {
    return truncatedOutput
  }
  const bodyBudget = maxChars - notice.length
  const body = truncatedOutput.length <= bodyBudget
    ? truncatedOutput
    : truncateFn(rawOutput, bodyBudget)
  return `${body}${notice}`
}
