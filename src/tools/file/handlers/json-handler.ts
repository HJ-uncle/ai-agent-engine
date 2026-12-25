import fs from 'node:fs'
import type { AgentContext } from '../../../core/agent-context/index.js'
import type { FileHandler, ReadOptions, ReadResult } from './interface.js'
import { assertFullReadRange } from '../read-mode.js'
import { normalizeLineRange } from '../text-page.js'

export class JsonHandler implements FileHandler {
  extensions = ['.json']

  async read(filePath: string, _ctx: AgentContext, options?: ReadOptions): Promise<ReadResult> {
    assertFullReadRange(options?.mode, options?.startLine, options?.endLine)
    const raw = fs.readFileSync(filePath, 'utf-8')
    const mode = options?.mode || 'auto'
    // Ranges describe the source; full without a range retains formatted JSON.
    if (mode !== 'full' && (options?.startLine !== undefined || options?.endLine !== undefined)) {
      if ((options.startLine !== undefined && (!Number.isSafeInteger(options.startLine) || options.startLine < 0))
        || (options.endLine !== undefined && (!Number.isSafeInteger(options.endLine) || options.endLine < 1)))
        throw new Error('start_line must be a non-negative safe integer (0 clamps to 1) and end_line must be a positive safe integer.')
      // Formatting/minifying JSON changes line identities. Explicit pages must
      // refer to the source even when a page is not independently valid JSON.
      const lines = raw.split(/\r\n|\r|\n/), totalLines = lines.length
      const range = normalizeLineRange(totalLines, options.startLine, options.endLine, {
        defaultEndLine: start => start + 299
      })
      const { startLine, endLine } = range
      const adjustedNote = range.rangeAdjusted ? '；已自动调整为有效范围' : ''
      const selected = lines.slice(startLine - 1, endLine)
      return {
        type: 'text',
        data: selected.join('\n'),
        content: `[源文件第 ${startLine}-${endLine} 行，共 ${totalLines} 行${adjustedNote}；以下为原文行号展示，分页片段不一定是完整 JSON]\n`
          + selected.map((line, index) => `${startLine + index} | ${line}`).join('\n'),
      }
    }
    try {
      const data = JSON.parse(raw)
      let displayContent = ''

      if (mode === 'full') {
        // full 模式下返回完整的格式化内容，方便 AI 阅读长 JSON
        displayContent = JSON.stringify(data, null, 2)
      } else {
        // 其他模式（auto/summary）默认返回压缩后的内容以节省 Token
        displayContent = JSON.stringify(data)

        // 如果压缩后依然超过 30KB，且不是 full 模式，则进行截断保护
        if (displayContent.length > 30000) {
          displayContent = displayContent.substring(0, 30000) + '\n... (JSON内容过长已截断。如需全文请使用 mode="full")'
        }
      }

      return {
        type: 'json',
        data: data,
        content: displayContent
      }
    } catch (e) {
      return {
        type: 'text',
        data: raw,
        content: raw
      }
    }
  }

  async write(filePath: string, data: any, _ctx: AgentContext): Promise<void> {
    const content = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
    fs.writeFileSync(filePath, content, 'utf-8')
  }
}
