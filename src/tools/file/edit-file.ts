import fs from 'node:fs'
import path from 'node:path'
import type { AgentContext, JSONSchema, Tool, ToolResult } from '../../core/agent-context/index.js'
import { workspaceManager } from '../../workspace/index.js'
import { canonicalFilePathSync, readFileVersionSync, withFileLocks, type FileVersion } from '../../shared/file-version.js'
import { throwIfAborted } from '../../core/utils/abort.js'
import { getToolOutputLimit } from '../../core/agent-loop/tool-output-limit.js'
import { MAX_FILE_SIZE } from './constants.js'
import { ChangeRecordingError, commitWriteChangeWithReceipt, decodeEditableText, readOldSnapshot } from './change-recorder.js'
import { describeFileBytes, formatWriteReceipt } from './write-receipt.js'
import { fileBatchSchema, hasFileBatch } from './file-batch.js'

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

interface PreparedEdit {
  before: FileVersion & { content: Buffer }
  original: string
  afterBytes: Buffer
  replacements: number
}

function prepareEdit(canonicalPath: string, args: EditFileArgs, stat: fs.Stats): PreparedEdit | ToolResult {
  if (!stat.isFile()) return failure('EDIT_NOT_TEXT', 'Exact editing requires a regular text file, not a directory or device.')
  if (stat.size > MAX_FILE_SIZE) return failure('EDIT_FILE_TOO_LARGE', `File too large: exact editing supports files up to ${MAX_FILE_SIZE} bytes to keep memory bounded.`)
  const { content, hash } = readFileVersionSync(canonicalPath)
  if (!content) return missingFile()
  if (content.byteLength > MAX_FILE_SIZE) return failure('EDIT_FILE_TOO_LARGE', `File too large: exact editing supports files up to ${MAX_FILE_SIZE} bytes to keep memory bounded.`)
  if (hash !== args.expectedHash) return failure('EDIT_VERSION_CONFLICT', 'File changed after it was read. Read it again before editing.', {
    expectedHash: args.expectedHash, actualHash: hash,
  })
  const original = decodeEditableText(canonicalPath, content)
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
    // Models reading LF-normalized display can still edit CRLF/mixed files safely.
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
  return { before: { content, hash }, original, afterBytes, replacements: matches.length }
}

function missingFile(): ToolResult {
  return failure('EDIT_FILE_MISSING', 'The file does not exist; use write_file to create it.')
}

function editError(error: unknown): ToolResult {
  if (error instanceof ChangeRecordingError) return failure('EDIT_RECORD_FAILED', error.message + (error.receipt ? '\n' + formatWriteReceipt(error.receipt) : ''), { ...error.receipt, actualHash: error.receipt?.expectedHash, fileMutationApplied: true, rollbackAvailable: false })
  return failure('EDIT_FAILED', error instanceof Error ? error.message : String(error))
}

/** The caller holds the canonical path lock through snapshot, write and recording. */
async function executeEdit(canonicalPath: string, args: EditFileArgs, ctx: AgentContext): Promise<ToolResult> {
  try {
    throwIfAborted(ctx.signal)
    workspaceManager.resolveSafePath(ctx, canonicalPath)
    let stat: fs.Stats
    try { stat = fs.statSync(canonicalPath) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missingFile()
      throw error
    }
    const prepared = prepareEdit(canonicalPath, args, stat)
    if ('success' in prepared) return prepared
    const { before, original, afterBytes, replacements } = prepared
    if (before.content.equals(afterBytes)) {
      const receipt = describeFileBytes(canonicalPath, before, original)
      return { success: true, output: `No change: ${canonicalPath}\n${formatWriteReceipt(receipt)}`,
        metadata: { ...receipt, noChange: true, oldHash: before.hash, newHash: before.hash, fileMutationApplied: false } }
    }

    throwIfAborted(ctx.signal)
    // Keep a durable byte snapshot for large files before mutating them.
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
        const { change, receipt } = await commitWriteChangeWithReceipt(ctx, args.path, canonicalPath, snapshot)
        return { success: false, error: 'EDIT_WRITE_FAILED', output: `Write failed after changing the file; its actual bytes were recorded: ${error instanceof Error ? error.message : String(error)}\n${formatWriteReceipt(receipt)}`,
          change, metadata: { ...receipt, code: 'EDIT_WRITE_FAILED', fileMutationApplied: true, rollbackAvailable: !change.truncated } }
      }
      throw error
    }
    const { change, receipt } = await commitWriteChangeWithReceipt(ctx, args.path, canonicalPath, snapshot)
    return { success: true, output: `Edited ${canonicalPath}: ${replacements} replacement(s)\n${formatWriteReceipt(receipt)}`,
      change, metadata: { ...receipt, oldHash: before.hash, newHash: change.newHash, replacements, fileMutationApplied: true, rollbackAvailable: !change.truncated } }
  } catch (error) { return editError(error) }
}

const pathKey = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value
const fileIdentity = (file: string, stat: fs.Stats) => stat.ino ? `${stat.dev}:${stat.ino}` : pathKey(file)
const duplicateTarget = () => failure('FILE_BATCH_TARGET_CONFLICT', 'Batch targets must be distinct files without aliases or ancestor/descendant conflicts.')
const notExecuted = () => failure('EDIT_BATCH_NOT_EXECUTED', 'Not executed because another item failed batch preflight.')

function batchStat(file: string): fs.Stats | ToolResult {
  try { return fs.statSync(file) }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? missingFile() : editError(error) }
}

function batchRow(args: EditFileArgs, file: string, result: ToolResult) {
  const details = result.metadata
  // An input version is not an observed version. Missing or unobserved bytes
  // must not be presented as a new hash that the caller can use for a retry.
  const observed = result.success ? details?.expectedHash : details?.actualHash ?? result.change?.newHash
  const expectedHash = typeof observed === 'string' ? observed : null
  let message = result.success ? '' : result.output.slice(0, 160)
  while (JSON.stringify(message).length > 162) message = message.slice(0, -1)
  return { path: file, success: result.success, error: result.error ?? null,
    output: { expectedHash, sha256: expectedHash?.startsWith('sha256:') ? expectedHash.slice(7) : null,
      requestedHash: args.expectedHash, fileMutationApplied: details?.fileMutationApplied === true,
      ...(message ? { message } : {}) } }
}

type BatchRow = ReturnType<typeof batchRow>
function batchEnvelope(files: BatchRow[], preflightFailed: boolean) {
  const succeededCount = files.filter(file => file.success).length
  return { batch: true, batchStatus: succeededCount === files.length ? 'all_succeeded' : succeededCount ? 'partial_success' : 'all_failed',
    succeededCount, failedCount: files.length - succeededCount, preflightFailed, files }
}

async function executeBatch(raw: Record<string, unknown>, ctx: AgentContext): Promise<ToolResult> {
  const batchFailure = (code: string, message: string) => failure(code, message, { batch: true, preflightFailed: true })
  const files = raw.files
  if (Object.keys(raw).some(key => key !== 'files') || !Array.isArray(files) || files.length < 1 || files.length > 16
    || !Array.from(files as unknown[]).every(item => validArgs(item) && !Array.isArray(item)
      && Object.keys(item).every(key => key === 'path' || key === 'expectedHash' || key === 'edits'))) {
    return batchFailure('EDIT_INVALID_ARGUMENTS', 'Use only files:[{path, expectedHash, edits}], with 1 to 16 items.')
  }
  const argsList = files as EditFileArgs[]
  const targets = argsList.map(args => ({ args, file: args.path, problem: undefined as ToolResult | undefined }))
  const finish = (results: ToolResult[], preflightFailed: boolean): ToolResult => {
    const envelope = batchEnvelope(targets.map(({ args, file }, index) => batchRow(args, file, results[index])), preflightFailed)
    const changes = results.flatMap(result => result.change ? [result.change] : [])
    const success = envelope.failedCount === 0
    return { success, ...(!success ? { error: preflightFailed ? 'EDIT_BATCH_PREFLIGHT_FAILED' : 'EDIT_BATCH_FAILED' } : {}),
      output: JSON.stringify(envelope), ...(changes.length ? { changes } : {}),
      metadata: { ...envelope, fileMutationApplied: results.some(result => result.metadata?.fileMutationApplied === true) } }
  }
  const abortPreflight = () => finish(targets.map(({ problem }) => problem ?? notExecuted()), true)
  for (const target of targets) {
    try {
      throwIfAborted(ctx.signal)
      target.file = canonicalFilePathSync(workspaceManager.resolveSafePath(ctx, target.args.path))
      workspaceManager.resolveSafePath(ctx, target.file)
    } catch (error) { target.problem = editError(error) }
  }
  // Ensure the structured receipts fit before any write; errors are bounded and
  // full file previews are omitted so each measured version stays visible.
  const largestRows = targets.map(({ args, file }) => batchRow(args, file, failure('E'.repeat(64), 'x'.repeat(160), {
    actualHash: 'sha256:' + 'f'.repeat(64),
  })))
  if (JSON.stringify(batchEnvelope(largestRows, false)).length + 24 > getToolOutputLimit(ctx.toolProfile, ctx)) {
    return batchFailure('FILE_BATCH_OUTPUT_BUDGET', 'Batch receipts exceed the output budget. Split the batch; no files were modified.')
  }
  if (targets.some(target => target.problem)) return abortPreflight()
  try {
    return await withFileLocks(targets.map(target => target.file), async canonicalPaths => {
      const stats = targets.map((target, index) => {
        try {
          throwIfAborted(ctx.signal)
          const file = canonicalPaths[index]
          if (pathKey(canonicalFilePathSync(workspaceManager.resolveSafePath(ctx, target.args.path))) !== pathKey(file)
            || pathKey(target.file) !== pathKey(file)) {
            return failure('FILE_BATCH_PATH_CHANGED', 'The target changed while waiting for batch locks.')
          }
          workspaceManager.resolveSafePath(ctx, file)
          return batchStat(file)
        } catch (error) { return editError(error) }
      })
      const paths = canonicalPaths.map(pathKey)
      const identities = stats.map((stat, index) => 'success' in stat ? null : fileIdentity(canonicalPaths[index], stat))
      for (const [index, target] of targets.entries()) {
        const stat = stats[index]
        if (paths.some((other, j) => j !== index && (paths[index] === other || paths[index].startsWith(other + path.sep)
          || other.startsWith(paths[index] + path.sep) || (identities[index] !== null && identities[index] === identities[j])))) {
          target.problem = duplicateTarget()
        } else if ('success' in stat) {
          target.problem = stat
        } else {
          try {
            // Drop prepared buffers after each preflight; don't retain 16 files
            // worth of text. Each version and match is rechecked before writing.
            const prepared = prepareEdit(canonicalPaths[index], target.args, stat)
            if ('success' in prepared) target.problem = prepared
          } catch (error) { target.problem = editError(error) }
        }
      }
      if (targets.some(target => target.problem)) return abortPreflight()
      const results: ToolResult[] = []
      for (const [index, target] of targets.entries()) {
        const file = canonicalPaths[index]
        try {
          throwIfAborted(ctx.signal)
          if (pathKey(canonicalFilePathSync(workspaceManager.resolveSafePath(ctx, target.args.path))) !== paths[index]) {
            results.push(failure('FILE_BATCH_PATH_CHANGED', 'The target changed after batch preflight.'))
            continue
          }
          const stat = batchStat(file)
          results.push('success' in stat ? stat : fileIdentity(file, stat) !== identities[index]
            ? failure('FILE_BATCH_PATH_CHANGED', 'The file identity changed after batch preflight.')
            : await executeEdit(file, target.args, ctx))
        } catch (error) { results.push(editError(error)) }
      }
      return finish(results, false)
    })
  } catch (error) {
    return batchFailure('EDIT_BATCH_PREFLIGHT_FAILED', editError(error).output)
  }
}

const singleSchema: JSONSchema = {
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
}

export const editFileTool: Tool = {
  name: 'edit_file', displayName: '精确编辑文件',
  description: '对已有 UTF-8 文本文件做精确替换。使用同一文件最近一次 read_file / write_file / edit_file 成功返回的 expectedHash；已经掌握原文时无需重复读取，不要计算或猜测 hash。原文不确定时先 read_file mode="exact" 获取无行号 content；正文必须逐字匹配，保留 CRLF、Unicode 和 BOM，不自动格式化。所有 edits 都匹配同一原文件：每个 oldText 必须非空且唯一，多项不可重叠。版本不一致、匹配不存在或不唯一时整次修改失败，不猜位置。大文件的改动快照保存到磁盘并可安全撤回。原地修改须改源文件；如还需副本，修改后另复制，保留尾部换行；源与副本最新 expectedHash 必须一致，不一致先纠正，不能声称完成。回执 sha256 即实际完整文件 SHA-256，无需另运行命令。批量使用 files（1–16 项），先全部预检，再顺序编辑；执行中失败不会自动回退已经完成的项目。',
  parameters: { ...fileBatchSchema(singleSchema), additionalProperties: false },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    if (hasFileBatch(rawArgs)) return executeBatch(rawArgs as Record<string, unknown>, ctx)
    if (!validArgs(rawArgs)) return failure('EDIT_INVALID_ARGUMENTS', 'Expected path, a sha256 expectedHash, and one or more non-empty oldText/newText pairs.')
    try {
      const target = workspaceManager.resolveSafePath(ctx, rawArgs.path)
      return await withFileLocks([target], async ([canonicalPath]) => executeEdit(canonicalPath, rawArgs, ctx))
    } catch (error) { return editError(error) }
  },
}
