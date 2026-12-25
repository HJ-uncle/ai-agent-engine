import type { ToolResult } from '../../core/agent-context/index.js'
import { FULL_READ_RANGE_CONFLICT, FULL_READ_RANGE_MESSAGE, hasFullReadRangeConflict } from './read-mode.js'

interface TextPageOptions {
  text: string
  version: Record<string, unknown>
  maxChars: number
  mode: 'auto' | 'full'
  startLine?: number
  endLine?: number
  /** One-based UTF-16 column; offsets inside a surrogate pair are invalid. */
  startColumn?: number
}

function splitsSurrogatePair(text: string, offset: number): boolean {
  return offset > 0 && offset < text.length
    && text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff
    && text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff
}

export interface NormalizedLineRange {
  startLine: number
  endLine: number
  rangeAdjusted: boolean
  resetStart: boolean
  swapped: boolean
  clampedStartZero: boolean
  adjustment?: string
}

/** Normalize reversed or out-of-range line bounds so callers receive valid content instead of failing. */
export function normalizeLineRange(
  totalLines: number,
  requestedStartLine?: number,
  requestedEndLine?: number,
  options?: { defaultEndLine?: (startLine: number) => number }
): NormalizedLineRange {
  const maxLine = Math.max(1, totalLines)
  const clampedStartZero = requestedStartLine === 0
  const rawStart = Math.max(1, requestedStartLine ?? 1)
  const hasExplicitEnd = requestedEndLine !== undefined
  let startLine = rawStart
  let endLine = hasExplicitEnd ? Math.max(1, requestedEndLine) : (options?.defaultEndLine?.(rawStart) ?? maxLine)
  let swapped = false
  let resetStart = false
  if (hasExplicitEnd && endLine < startLine) {
    ;[startLine, endLine] = [endLine, startLine]
    swapped = true
  }
  if (totalLines > 0 && startLine > totalLines) {
    startLine = 1
    endLine = options?.defaultEndLine ? options.defaultEndLine(1) : maxLine
    resetStart = true
  }
  endLine = Math.min(endLine, totalLines)
  const reasons: string[] = []
  if (clampedStartZero) reasons.push('start_zero_clamped')
  if (swapped && resetStart) reasons.push('swapped_and_start_beyond_file')
  else if (swapped) reasons.push('swapped')
  else if (resetStart) reasons.push('start_beyond_file')
  const adjustment = reasons.length ? reasons.join('+') : undefined
  return { startLine, endLine, rangeAdjusted: reasons.length > 0, resetStart, swapped, clampedStartZero, ...(adjustment ? { adjustment } : {}) }
}

/** Keep a whole receipt inside the runtime cap: head/tail trimming loses source lines. */
export function readTextPage(options: TextPageOptions): ToolResult {
  const { text, version, maxChars, mode } = options
  const fail = (code: string, message: string): ToolResult => {
    const full = JSON.stringify({ code, message })
    const short = JSON.stringify({ code })
    return { success: false, error: code, output: full.length <= maxChars ? full : short.length <= maxChars ? short : maxChars >= 2 ? '{}' : '0',
      metadata: { ...version, code, fileMutationApplied: false } }
  }
  if (hasFullReadRangeConflict(mode, options.startLine, options.endLine, options.startColumn))
    return fail(FULL_READ_RANGE_CONFLICT, FULL_READ_RANGE_MESSAGE)
  if (
    (options.startLine !== undefined && (!Number.isSafeInteger(options.startLine) || options.startLine < 0))
    || (options.endLine !== undefined && (!Number.isSafeInteger(options.endLine) || options.endLine < 1))
    || (options.startColumn !== undefined && (!Number.isSafeInteger(options.startColumn) || options.startColumn < 0))
  ) {
    return fail('INVALID_READ_RANGE', 'start_line and start_column must be non-negative safe integers (0 clamps to 1); end_line must be a positive safe integer.')
  }
  const lines = text.split(/\r\n|\r|\n/)
  const totalLines = lines.length
  const range = mode === 'full'
    ? { startLine: 1, endLine: totalLines, rangeAdjusted: false, resetStart: false, swapped: false, clampedStartZero: false }
    : normalizeLineRange(totalLines, options.startLine, options.endLine)
  const startLine = range.startLine
  const requestedEndLine = range.endLine
  // A column cursor belongs to the original start line; discard it if line normalization moved to another line.
  const lineMoved = mode !== 'full' && startLine !== (options.startLine ?? 1)
  let startColumn = mode === 'full' || lineMoved ? 1 : (options.startColumn ?? 1)
  const adjustmentReasons: string[] = range.adjustment ? [range.adjustment] : []
  let columnAdjusted = false
  if (!lineMoved && options.startColumn === 0) {
    startColumn = 1
    adjustmentReasons.push('column_zero_clamped')
    columnAdjusted = true
  }
  const firstLine = lines[startLine - 1]
  if (startColumn > firstLine.length + 1) {
    const nextHint = startLine < totalLines ? ` Use start_line=${startLine + 1}, start_column=1 for the next line.` : ''
    return fail(
      'INVALID_READ_RANGE',
      `start_column ${startColumn} exceeds line ${startLine} length (${firstLine.length} UTF-16 code units; valid range is 1..${firstLine.length + 1}).${nextHint}`
    )
  }
  if (splitsSurrogatePair(firstLine, startColumn - 1)) {
    startColumn -= 1
    adjustmentReasons.push('column_surrogate_aligned')
    columnAdjusted = true
  }
  const rangeAdjusted = adjustmentReasons.length > 0
  const rangeAdjustment = rangeAdjusted ? adjustmentReasons.join('+') : undefined

  const receipt = (endLine: number, endColumn: number, endIsPartial: boolean) => {
    const hasMore = endIsPartial || endLine < requestedEndLine
    return { ...version, totalLines, requestedEndLine, startLine, startColumn, endLine, endColumn,
      columnUnit: 'utf16', partialLine: startColumn > 1 || endIsPartial,
      hasMore, nextStartLine: hasMore ? endIsPartial ? endLine : endLine + 1 : null,
      nextStartColumn: hasMore ? endIsPartial ? endColumn + 1 : 1 : null,
      rangeIsComplete: !hasMore, contentIsComplete: startLine === 1 && startColumn === 1 && endLine === totalLines && !endIsPartial,
      ...(rangeAdjusted ? {
        rangeAdjusted: true,
        rangeAdjustment,
        requestedStartLine: options.startLine ?? 1,
        ...(options.endLine !== undefined ? { originalEndLine: options.endLine } : {}),
        ...(columnAdjusted && options.startColumn !== undefined ? { requestedStartColumn: options.startColumn } : {})
      } : {}) }
  }
  let selected: ReturnType<typeof receipt> | undefined
  const displayLines: string[] = []
  let escapedContentLength = 0
  for (let lineNumber = startLine; lineNumber <= requestedEndLine; lineNumber++) {
    const line = lines[lineNumber - 1]
    const column = lineNumber === startLine ? startColumn : 1
    const display = `${lineNumber} | ${line.slice(column - 1)}`
    const candidate = receipt(lineNumber, line.length, false)
    const escapedLength = JSON.stringify(display).length - 2
    const nextLength = escapedContentLength + (displayLines.length ? 2 : 0) + escapedLength
    if (JSON.stringify({ ...candidate, numberedContent: '' }).length + nextLength > maxChars) break
    displayLines.push(display)
    escapedContentLength = nextLength
    selected = candidate
  }
  if (selected) {
    return { success: true, output: JSON.stringify({ ...selected, numberedContent: displayLines.join('\n') }), metadata: selected }
  }

  // A single long source line remains readable. Columns count UTF-16 code units,
  // while every returned boundary stays outside surrogate pairs.
  const startOffset = startColumn - 1
  let low = startOffset, high = firstLine.length, best = startOffset
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const endOffset = splitsSurrogatePair(firstLine, middle) ? middle - 1 : middle
    const candidate = receipt(startLine, endOffset, endOffset < firstLine.length)
    const output = JSON.stringify({ ...candidate, numberedContent: `${startLine} | ${firstLine.slice(startOffset, endOffset)}` })
    if (output.length <= maxChars) { best = Math.max(best, endOffset); low = middle + 1 }
    else high = middle - 1
  }
  if (best <= startOffset) return fail('OUTPUT_BUDGET_TOO_SMALL', 'The output budget cannot fit file identity and one source character. Increase TOOL_OUTPUT_MAX_CHARS; retrying the same page cannot make progress.')
  const page = receipt(startLine, best, best < firstLine.length)
  return { success: true, output: JSON.stringify({ ...page, numberedContent: `${startLine} | ${firstLine.slice(startOffset, best)}` }), metadata: page }
}
