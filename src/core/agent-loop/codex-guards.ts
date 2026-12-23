import { CLEARED_TOOL_EVIDENCE_KEY, CLEARED_TOOL_RESULT } from '../utils/tool-evidence.js'

export interface ActiveHistoryToolMessage {
  role: string
  content: unknown
  id?: string
  toolCallId?: string
  metadata?: Record<string, unknown>
}

export interface TurnCodexGuards {
  /** Return a short block message if this call repeats a deterministic capability failure in the current turn. */
  checkDeterministicBlock(toolName: string, args: Record<string, unknown> | undefined): string | undefined
  /** Observe a tool result and return an optional concise reminder to append for the model. */
  observeResult(
    toolName: string,
    args: Record<string, unknown> | undefined,
    result: { success: boolean; output: string; error?: string },
    meta?: { toolCallId?: string; messageId?: string },
  ): string | undefined
  /** Reconcile tracked file reads against currently active (non-cleared) model history messages. */
  syncActiveHistory(messages: ReadonlyArray<ActiveHistoryToolMessage>): void
}

const REDUNDANT_READ_FIELDS = new Set(['columnUnit', 'requestedEndLine'])

function stripReadFileReceipt(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (REDUNDANT_READ_FIELDS.has(key)) continue
    if (key === 'encoding' && value === 'utf-8') continue
    if ((key === 'partialLine' || key === 'utf8Bom' || key === 'hasMore') && value === false) continue
    if ((key === 'nextStartLine' || key === 'nextStartColumn') && value === null) continue
    if ((key === 'rangeIsComplete' || key === 'contentIsComplete') && value === true) continue
    out[key] = value
  }
  return out
}

/**
 * Compact `read_file` JSON receipts for model input by stripping default/redundant metadata
 * while preserving path, expectedHash, line range, pagination cursors, and content.
 */
export function compactReadFileOutputForModel(toolName: string, rawOutput: string): string {
  if (toolName !== 'read_file' || !rawOutput.startsWith('{')) return rawOutput
  try {
    const parsed = JSON.parse(rawOutput) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return rawOutput
    if (parsed.batch === true && Array.isArray(parsed.files)) {
      const files = parsed.files.map(item => {
        if (!item || typeof item !== 'object') return item
        const rec = item as Record<string, unknown>
        if (rec.output && typeof rec.output === 'object' && !Array.isArray(rec.output)) {
          return { ...rec, output: stripReadFileReceipt(rec.output as Record<string, unknown>) }
        }
        return rec
      })
      return JSON.stringify({ ...parsed, files })
    }
    if ('numberedContent' in parsed || 'expectedHash' in parsed || 'content' in parsed) {
      return JSON.stringify(stripReadFileReceipt(parsed))
    }
    return rawOutput
  } catch {
    return rawOutput
  }
}

function extractReadFileVersions(rawOutput: string): Array<{ path: string; hash: string }> {
  if (!rawOutput.startsWith('{')) return []
  try {
    const parsed = JSON.parse(rawOutput) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return []
    const items: Array<{ path: string; hash: string }> = []
    if (parsed.batch === true && Array.isArray(parsed.files)) {
      for (const entry of parsed.files) {
        const rec = entry as { success?: boolean; output?: { path?: unknown; expectedHash?: unknown } }
        if (rec?.success && typeof rec.output?.path === 'string' && typeof rec.output?.expectedHash === 'string') {
          items.push({ path: rec.output.path, hash: rec.output.expectedHash })
        }
      }
    } else if (typeof parsed.path === 'string' && typeof parsed.expectedHash === 'string') {
      items.push({ path: parsed.path, hash: parsed.expectedHash })
    }
    return items
  } catch {
    return []
  }
}

function isVisionUnavailableError(text: string): boolean {
  return text.includes('vision=false') || text.includes('视觉读取不可用')
}

function isClearedToolMessage(msg: ActiveHistoryToolMessage): boolean {
  if (msg.metadata && CLEARED_TOOL_EVIDENCE_KEY in msg.metadata) return true
  if (typeof msg.content !== 'string') return false
  return msg.content === CLEARED_TOOL_RESULT || msg.content.startsWith(`${CLEARED_TOOL_RESULT}\n`)
}

export function createTurnCodexGuards(): TurnCodexGuards {
  const disabledCapabilities = new Set<string>()
  const readCounts = new Map<string, { hash: string; refs: Array<string | undefined> }>()

  return {
    checkDeterministicBlock(toolName, args) {
      if (toolName === 'read_file' && disabledCapabilities.has('read_file:vision')) {
        if (args?.mode === 'vision') {
          return 'Vision mode is unavailable for this model in this turn (already reported). Answer without vision or switch to a vision-capable model.'
        }
      }
      return undefined
    },

    observeResult(toolName, _args, result, meta) {
      if (toolName === 'read_file') {
        const combinedError = `${result.error ?? ''}\n${result.output ?? ''}`
        if (!result.success && isVisionUnavailableError(combinedError)) {
          disabledCapabilities.add('read_file:vision')
          return undefined
        }
        if (result.success) {
          const versions = extractReadFileVersions(result.output)
          const ref = meta?.toolCallId ?? meta?.messageId
          const repeated: string[] = []
          for (const { path, hash } of versions) {
            const prev = readCounts.get(path)
            if (prev && prev.hash === hash) {
              prev.refs.push(ref)
              if (prev.refs.length >= 3) {
                const shortName = path.split(/[\\/]/).pop() ?? path
                repeated.push(`${shortName} (${prev.refs.length}x)`)
              }
            } else {
              readCounts.set(path, { hash, refs: [ref] })
            }
          }
          if (repeated.length > 0) {
            return `\n[System Note: You have already read unchanged file(s) ${repeated.join(', ')} repeatedly in this turn. Do not re-read; act on existing evidence or conclude now.]`
          }
        }
      }
      return undefined
    },

    syncActiveHistory(messages) {
      if (readCounts.size === 0) return
      const liveRefs = new Set<string>()
      for (const msg of messages) {
        if (msg.role !== 'tool') continue
        if (isClearedToolMessage(msg)) continue
        if (msg.id) liveRefs.add(msg.id)
        if (msg.toolCallId) liveRefs.add(msg.toolCallId)
      }
      for (const [path, entry] of readCounts.entries()) {
        const remaining = entry.refs.filter(ref => ref !== undefined && liveRefs.has(ref))
        if (remaining.length === 0) readCounts.delete(path)
        else entry.refs = remaining
      }
    },
  }
}
