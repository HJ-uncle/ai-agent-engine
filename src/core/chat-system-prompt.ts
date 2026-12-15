import { buildMemoryPolicyGuidance, buildMemoryRequestContext } from './memory-request-context.js'

/** Tightened so absent files are not guessed; injected context needs no second read. */
export const PROJECT_INSTRUCTION_READ_GUIDANCE = '读取 AE.md/AGENTS.md 的规则：不要盲猜路径读取；上下文已注入的项目说明无需重复读；跨仓库或子目录的说明文件须先确认文件存在再读。'

/** Shared assembly prevents the transmitted and measured system text diverging. */
export interface ChatSystemPromptParts {
  base: string
  rag: string
  memory: string
  inlineMemories?: string
  contextWindow?: number
  modelName: string
  memoryScopes?: readonly string[]
  download: string
  codegraph?: string
  mediaTools?: string
  attachments?: string
  mode?: string
  office?: string
}

export function buildChatSystemPrompts(parts: ChatSystemPromptParts): { fullSystemPrompt: string; pureSystemPrompt: string; requestContext: string } {
  const suffix = '\n\n' + [
    '当前模型：' + parts.modelName + '。', buildMemoryPolicyGuidance(parts.memoryScopes), PROJECT_INSTRUCTION_READ_GUIDANCE, parts.download, parts.codegraph, parts.mediaTools, parts.mode, parts.office,
  ].filter(Boolean).join('\n\n')
  const staticSystemPrompt = parts.base + suffix
  const requestContext = [
    buildMemoryRequestContext(parts.memory, parts.inlineMemories, parts.contextWindow),
    parts.rag?.trim(),
    parts.attachments?.trim(),
  ].filter(Boolean).join('\n\n')
  return {
    fullSystemPrompt: staticSystemPrompt,
    pureSystemPrompt: staticSystemPrompt,
    requestContext,
  }
}
