import fs from 'node:fs'
import type { AgentContext, Tool, ToolResult } from '../../core/agent-context/index.js'
import { workspaceManager } from '../../workspace/index.js'
import { readFileVersionSync, withFileLocks } from '../../shared/file-version.js'
import { throwIfAborted } from '../../core/utils/abort.js'
import { MAX_FILE_SIZE } from './constants.js'
import { ChangeRecordingError, commitWriteChange, commitWriteChangeWithReceipt, decodeEditableText, readOldSnapshot } from './change-recorder.js'
import { describeFileBytes, formatWriteReceipt } from './write-receipt.js'

interface TextEdit { oldText: string; newText: string }
interface EditFileArgs { path: string; expectedHash: string; edits: TextEdit[] }

interface NormalizedTextIndex {
  normalized: string
  starts: number[]
  ends: number[]
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

function buildNormalizedIndex(text: string): NormalizedTextIndex {
  let normalized = ''
  const starts: number[] = []
  const ends: number[] = []
  for (let i = 0; i < text.length;) {
    if (text[i] === '\r' && text[i + 1] === '\n') {
      normalized += '\n'
      starts.push(i)
      ends.push(i + 2)
      i += 2
    } else {
      normalized += text[i] === '\r' ? '\n' : text[i]
      starts.push(i)
      ends.push(i + 1)
      i += 1
    }
  }
  return { normalized, starts, ends }
}

function detectPreferredLineEnding(text: string): '\r\n' | '\n' | null {
  let crlf = 0
  let lf = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\r' && text[i + 1] === '\n') {
      crlf++
      i++
    } else if (text[i] === '\n') {
      lf++
    }
  }
  if (crlf === 0 && lf === 0) return null
  if (crlf > 0 && lf === 0) return '\r\n'
  if (lf > 0 && crlf === 0) return '\n'
  return crlf >= lf ? '\r\n' : '\n'
}

function applyLineEndingStyle(text: string, lineEnding: '\r\n' | '\n' | null): string {
  if (!lineEnding || !/[\r\n]/.test(text)) return text
  const normalized = normalizeLineEndings(text)
  return lineEnding === '\r\n' ? normalized.replace(/\n/g, '\r\n') : normalized
}

function failure(code: string, message: string, metadata: Record<string, unknown> = {}): ToolResult {
  return { success: false, output: `${code}: ${message}`, error: code,
    metadata: { code, fileMutationApplied: false, ...metadata } }
}

interface NoMatchDiagnostics {
  firstLine: string
  candidateLines: number[]
  whitespaceOnlyDifference: boolean
  lineEndingNormalizedMatch: boolean
}

/** 1-based line number of a character offset in the original text. */
function lineNumberAt(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset; i++) {
    if (text[i] === '\n' || (text[i] === '\r' && text[i + 1] !== '\n')) line++
  }
  return line
}

function collectLineNumbers(haystack: string, needle: string, max = 5): number[] {
  if (!needle) return []
  const lines: number[] = []
  for (let at = haystack.indexOf(needle); at >= 0 && lines.length < max; at = haystack.indexOf(needle, at + 1)) {
    lines.push(lineNumberAt(haystack, at))
  }
  return lines
}

const collapseHorizontalWhitespace = (text: string) =>
  normalizeLineEndings(text).replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n')

/** Lightweight evidence so a model can correct a failed oldText in one retry instead of re-reading everything. */
function diagnoseNoMatch(original: string, oldText: string): { diagnostics: NoMatchDiagnostics; summary: string } {
  const firstLineRaw = oldText.split(/\r\n|\r|\n/).find(line => line.trim().length > 0) ?? ''
  const firstLine = firstLineRaw.trim().slice(0, 120)
  const exactLines = collectLineNumbers(original, firstLineRaw)
  const trimmedLines = exactLines.length ? exactLines : collectLineNumbers(original, firstLine)
  const whitespaceOnlyDifference = Boolean(firstLine) && collapseHorizontalWhitespace(original).includes(collapseHorizontalWhitespace(oldText))
  const lineEndingNormalizedMatch = /[\r\n]/.test(oldText) && normalizeLineEndings(original).includes(normalizeLineEndings(oldText))
  const diagnostics: NoMatchDiagnostics = {
    firstLine,
    candidateLines: (trimmedLines.length ? trimmedLines : exactLines).slice(0, 5),
    whitespaceOnlyDifference,
    lineEndingNormalizedMatch,
  }
  const hints: string[] = []
  if (diagnostics.candidateLines.length) {
    hints.push(`first non-empty line"${firstLine}" occurs at line(s) ${diagnostics.candidateLines.join(', ')}; check the surrounding lines included in oldText`)
  } else if (firstLine) {
    hints.push(`first non-empty line "${firstLine}" does not occur in the original file`)
  }
  if (whitespaceOnlyDifference) hints.push('content matches only after whitespace/indentation normalization; check spaces, tabs or blank lines')
  else if (lineEndingNormalizedMatch) hints.push('content differs only in line endings (CRLF/LF)')
  return { diagnostics, summary: hints.length ? ` (${hints.join('; ')})` : '' }
}

function validArgs(value: unknown): value is EditFileArgs {
  if (!value || typeof value !== 'object') return false
  const args = value as EditFileArgs
  return typeof args.path === 'string' && args.path.trim().length > 0 &&
    typeof args.expectedHash === 'string' && /^sha256:[a-f0-9]{64}$/.test(args.expectedHash) &&
    Array.isArray(args.edits) && args.edits.length > 0 && args.edits.every(edit => edit &&
      typeof edit.oldText === 'string' && edit.oldText.length > 0 && typeof edit.newText === 'string')
}

export const editFileTool: Tool = {
  name: 'edit_file', displayName: '精确编辑文件',
  description: '对已有 UTF-8 文本文件做精确替换。使用同一文件最近一次 read_file / write_file / edit_file 成功返回的 expectedHash；已经掌握原文时无需重复读取，不要计算或猜测 hash。原文不确定时先 read_file mode="exact" 获取无行号 content；正文必须逐字匹配，保留 CRLF、Unicode 和 BOM，不自动格式化。所有 edits 都匹配同一原文件：每个 oldText 必须非空且唯一，多项不可重叠。版本不一致、匹配不存在或不唯一时整次修改失败，不猜位置。大文件的改动快照保存到磁盘并可安全撤回。原地修改须改源文件；如还需副本，修改后另复制，保留尾部换行；源与副本最新 expectedHash 必须一致，不一致先纠正，不能声称完成。回执 sha256 即实际完整文件 SHA-256，无需另运行命令。',
  parameters: {
    type: 'object', additionalProperties: false,
    properties: {
      path: { type: 'string', minLength: 1, description: '目标文件路径，使用同一文件最近一次 read_file / write_file / edit_file 返回的 path。' },
      expectedHash: { type: 'string', pattern: '^sha256:[a-f0-9]{64}$', description: '同一文件最近一次 read_file / write_file / edit_file 成功返回的完整文件字节 SHA-256 版本；不是片段 hash，不要自行猜测。' },
      edits: { type: 'array', minItems: 1, description: '在同一原文件上同时定位；不使用前一个替换产生的内容定位后一个。', items: {
        type: 'object', additionalProperties: false,
        properties: {
          oldText: { type: 'string', minLength: 1, description: '无行号的精确原文。必须在原文件中仅出现一次，换行和空白也必须相同。' },
          newText: { type: 'string', description: '替换后的原文，可为空以删除该片段；需要保留的 CRLF/BOM 请原样保留。' },
        }, required: ['oldText', 'newText'],
      } },
    }, required: ['path', 'expectedHash', 'edits'],
  },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    if (!validArgs(rawArgs)) return failure('EDIT_INVALID_ARGUMENTS', 'Expected path, a sha256 expectedHash, and one or more non-empty oldText/newText pairs.')
    const args = rawArgs
    try {
      const target = workspaceManager.resolveSafePath(ctx, args.path)
      return await withFileLocks([target], async ([canonicalPath]) => {
        throwIfAborted(ctx.signal)
        workspaceManager.resolveSafePath(ctx, canonicalPath)
        let stat: fs.Stats
        try { stat = fs.statSync(canonicalPath) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return failure('EDIT_FILE_MISSING', 'The file does not exist; use write_file to create it.')
          throw error
        }
        if (!stat.isFile()) return failure('EDIT_NOT_TEXT', 'Exact editing requires a regular text file, not a directory or device.')
        if (stat.size > MAX_FILE_SIZE) return failure('EDIT_FILE_TOO_LARGE', `File too large: exact editing supports files up to ${MAX_FILE_SIZE} bytes to keep memory bounded.`)
        const before = readFileVersionSync(canonicalPath)
        if (!before.content) return failure('EDIT_FILE_MISSING', 'The file does not exist; use write_file to create it.')
        if (before.content.byteLength > MAX_FILE_SIZE) return failure('EDIT_FILE_TOO_LARGE', `File too large: exact editing supports files up to ${MAX_FILE_SIZE} bytes to keep memory bounded.`)
        if (before.hash !== args.expectedHash) return failure('EDIT_VERSION_CONFLICT', 'File changed after it was read. Read it again before editing.', {
          expectedHash: args.expectedHash, actualHash: before.hash,
        })
        const original = decodeEditableText(canonicalPath, before.content)
        if (original === null) return failure('EDIT_NOT_TEXT', 'The file must be valid UTF-8 text, without binary content.')

        const matches: Array<{ start: number; end: number; newText: string; index: number }> = []
        let normalizedIndex: NormalizedTextIndex | null = null
        for (const [index, edit] of args.edits.entries()) {
          const start = original.indexOf(edit.oldText)
          if (start >= 0) {
            // Search from the next character, not the end, so overlapping duplicate matches are ambiguous too.
            if (original.indexOf(edit.oldText, start + 1) >= 0) return failure('EDIT_AMBIGUOUS_MATCH', `edits[${index}].oldText occurs more than once; supply a larger unique context.`, { editIndex: index })
            matches.push({ start, end: start + edit.oldText.length, newText: edit.newText, index })
            continue
          }
          // Fallback: normalize CRLF/LF when exact matching fails on multiline edits so
          // models reading LF-normalized numbered display can still edit CRLF/mixed files safely.
          if (/[\r\n]/.test(edit.oldText)) {
            normalizedIndex ??= buildNormalizedIndex(original)
            const normOldText = normalizeLineEndings(edit.oldText)
            const normStart = normalizedIndex.normalized.indexOf(normOldText)
            if (normStart >= 0) {
              if (normalizedIndex.normalized.indexOf(normOldText, normStart + 1) >= 0) {
                return failure(
                  'EDIT_AMBIGUOUS_MATCH',
                  `edits[${index}].oldText only matches when line endings (CRLF/LF) are normalized, and occurs more than once; supply a larger unique context or exact line endings.`,
                  { editIndex: index, lineEndingMismatch: true },
                )
              }
              const origStart = normalizedIndex.starts[normStart]
              const origEnd = normalizedIndex.ends[normStart + normOldText.length - 1]
              const matchedOriginal = original.slice(origStart, origEnd)
              const adaptedNewText = applyLineEndingStyle(edit.newText, detectPreferredLineEnding(matchedOriginal))
              matches.push({ start: origStart, end: origEnd, newText: adaptedNewText, index })
              continue
            }
          }
          const { diagnostics, summary } = diagnoseNoMatch(original, edit.oldText)
          return failure('EDIT_NO_MATCH', `edits[${index}].oldText does not occur in the original file.${summary}`, {
            editIndex: index, diagnostics,
          })
        }
        matches.sort((a, b) => a.start - b.start)
        for (let index = 1; index < matches.length; index++) {
          if (matches[index].start < matches[index - 1].end) return failure('EDIT_OVERLAPPING_MATCHES', 'Two edits refer to overlapping original text; combine them into one replacement.', {
            editIndices: [matches[index - 1].index, matches[index].index],
          })
        }
        let updated = original
        for (const match of [...matches].reverse()) updated = updated.slice(0, match.start) + match.newText + updated.slice(match.end)
        const afterBytes = Buffer.from(updated, 'utf8')
        if (afterBytes.toString('utf8') !== updated || afterBytes.includes(0)) return failure('EDIT_NOT_TEXT', 'Replacement must remain valid UTF-8 text without binary content.')
        if (before.content.equals(afterBytes)) {
          const receipt = describeFileBytes(canonicalPath, before, original)
          return { success: true, output: `No change: ${canonicalPath}\n${formatWriteReceipt(receipt)}`,
            metadata: { ...receipt, noChange: true, oldHash: before.hash, newHash: before.hash, fileMutationApplied: false } }
        }

        // No await from the full-byte version read above through this write. In-process
        // editor writes, agent writes and reverts also hold this canonical path lock.
        throwIfAborted(ctx.signal)
        // Keep a durable byte snapshot for large files before mutating them. The
        // text used for matching is already in memory, but the rollback record
        // must survive the process and database lifecycle as well.
        const snapshot = await readOldSnapshot(canonicalPath)
        if (snapshot.oldHash !== before.hash || !snapshot.exists) {
          return failure('EDIT_VERSION_CONFLICT', 'File changed while preparing its rollback snapshot. Read it again before editing.', {
            expectedHash: args.expectedHash, actualHash: snapshot.oldHash,
          })
        }
        try { fs.writeFileSync(canonicalPath, afterBytes) }
        catch (error) {
          const actual = readFileVersionSync(canonicalPath)
          if (actual.hash !== before.hash) {
            const change = await commitWriteChange(ctx, args.path, canonicalPath, snapshot)
            return { success: false, error: 'EDIT_WRITE_FAILED', output: `Write failed after changing the file; its actual bytes were recorded: ${error instanceof Error ? error.message : String(error)}`,
              change, metadata: { code: 'EDIT_WRITE_FAILED', fileMutationApplied: true, rollbackAvailable: !change.truncated } }
          }
          throw error
        }
        const { change, receipt } = await commitWriteChangeWithReceipt(ctx, args.path, canonicalPath, snapshot)
        return { success: true, output: `Edited ${canonicalPath}: ${matches.length} replacement(s)\n${formatWriteReceipt(receipt)}`,
          change, metadata: { ...receipt, oldHash: before.hash, newHash: change.newHash, replacements: matches.length, fileMutationApplied: true, rollbackAvailable: !change.truncated } }
      })
    } catch (error) {
      if (error instanceof ChangeRecordingError) return failure('EDIT_RECORD_FAILED', error.message, { fileMutationApplied: true, rollbackAvailable: false })
      return failure('EDIT_FAILED', error instanceof Error ? error.message : String(error))
    }
  },
}
