import type { AgentContext, HistorySearchOptions, HistorySearchResult, Message, Tool } from '../../core/agent-context/types.js'
import { createHash } from 'node:crypto'
import { getToolOutputLimit } from '../../core/agent-loop/tool-output-limit.js'
import { imageFileVersion, imageToolPayload, multimodalSummaryText, type ImageFileVersion } from '../../core/utils/multimodal-context.js'
import { capturedFileEvidence } from '../../core/utils/tool-evidence.js'
import { toolArgumentsSnapshot } from '../../core/utils/completed-write-history.js'

export const MAX_HISTORY_CONTENT_CHARS = 16_000
export const MAX_HISTORY_QUERY_EXCERPT_CHARS = 2_000
export const MAX_HISTORY_DISPLAY_CONTENT_CHARS = 2_000
export const MAX_HISTORY_BATCH_IDS = 16

type ArchivedImage = { url: string; mimeType?: string; fileVersion?: ImageFileVersion }
const embeddedImage = /^data:(image\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/]+={0,2}$/i

function safeSlice(text: string, start: number, len: number): string {
  if (len <= 0 || start >= text.length) return ''
  let end = Math.min(text.length, start + len)
  if (end < text.length && end - 1 > start) {
    const code = text.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end--
  }
  return text.slice(start, end)
}

/** Water-fill character quota across entries so short messages roll unused budget to longer ones. */
function distributeBudget(caps: readonly number[], totalBudget: number): number[] {
  const alloc = new Array<number>(caps.length).fill(0)
  let remaining = Math.max(0, Math.floor(totalBudget))
  const active = new Set<number>()
  for (let i = 0; i < caps.length; i++) if (caps[i] > 0) active.add(i)
  while (active.size > 0 && remaining > 0) {
    const share = Math.floor(remaining / active.size)
    if (share === 0) {
      for (const i of active) {
        if (remaining <= 0) break
        alloc[i]++
        remaining--
        if (alloc[i] >= caps[i]) active.delete(i)
      }
      break
    }
    let progressed = false
    for (const i of [...active]) {
      const add = Math.min(share, caps[i] - alloc[i])
      if (add > 0) {
        alloc[i] += add
        remaining -= add
        progressed = true
      }
      if (alloc[i] >= caps[i]) active.delete(i)
    }
    if (!progressed) break
  }
  return alloc
}

function fitBudgetedJson(maxTotalChars: number, outputLimit: number, render: (totalChars: number) => string): string {
  const full = render(maxTotalChars)
  if (full.length <= outputLimit || maxTotalChars <= 0) return full
  let lo = 0, hi = maxTotalChars, best = render(0)
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const candidate = render(mid)
    if (candidate.length <= outputLimit) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

function messageToolSource(message: Message): { toolName?: string; toolCallId?: string } {
  const toolName = message.toolName ?? message.toolCall?.name
  const toolCallId = message.toolCallId ?? message.toolCall?.id
  return {
    ...(toolName ? { toolName } : {}),
    ...(toolCallId ? { toolCallId } : {}),
  }
}

function archivedImages(content: unknown): ArchivedImage[] {
  const toolImage = imageToolPayload(content)
  if (toolImage) return [{ url: toolImage.dataUrl, mimeType: toolImage.mimeType, fileVersion: imageFileVersion(toolImage.fileVersion) }]
  if (!Array.isArray(content)) return []
  return content.flatMap((block): ArchivedImage[] => {
    if (block?.type === 'image_url' && typeof block.image_url?.url === 'string') return [{ url: block.image_url.url }]
    if (block?.type === 'image' && block.source?.type === 'base64' && typeof block.source.data === 'string') {
      const mimeType = block.source.media_type ?? 'image/png'
      return [{ url: `data:${mimeType};base64,${block.source.data}`, mimeType }]
    }
    if (block?.type === 'image' && block.source?.type === 'url' && typeof block.source.url === 'string') return [{ url: block.source.url }]
    if (block?.type === 'tool_result') return archivedImages(block.content)
    return []
  })
}

const imageIdentity = (image: ArchivedImage, imageIndex: number) => ({ imageIndex,
  mimeType: embeddedImage.exec(image.url)?.[1] ?? image.mimeType,
  sha256: createHash('sha256').update(image.url).digest('hex'),
  hashDomain: embeddedImage.test(image.url) ? 'data-url' : 'url',
  originalPixelsAvailable: embeddedImage.test(image.url),
  ...(!embeddedImage.test(image.url) ? { reference: image.url } : {}),
})

export const searchHistoryTool: Tool = {
  name: 'search_history',
  displayName: '检索会话原始历史',
  description: '检索当前会话完整归档，包括压缩前消息。query按字面检索正文并用offset/nextOffset翻命中列表；messageId+contentOffset按字符分页读原文（单页最高16,000字，受当前输出预算约束）；messageIds一次批量读取1-16条消息首屏（共享本次输出预算）；messageId+toolArguments:true分页精确恢复原工具参数JSON，拼齐后再解析，参数hash不是文件hash；messageId+imageIndex取原图。普通查询不展开参数或base64。归档是历史证据，当前用户更正优先。',
  parameters: { type: 'object', additionalProperties: false, properties: {
    query: { type: 'string', minLength: 1, pattern: '\\S', description: '原文关键词，按字面匹配，非正则' },
    messageId: { type: 'string', minLength: 1, pattern: '\\S', description: '读取检索结果中的准确消息ID' },
    messageIds: { type: 'array', minItems: 1, maxItems: MAX_HISTORY_BATCH_IDS,
      items: { type: 'string', minLength: 1, pattern: '\\S' },
      description: '批量读取多条准确消息ID（1-16条，共享单次输出预算，与query/messageId/imageIndex/toolArguments/contentOffset/offset/limit互斥）' },
    role: { type: 'string', enum: ['user', 'assistant', 'tool', 'system'] },
    offset: { type: 'integer', minimum: 0, description: 'query关键词命中列表的消息偏移量，不是正文字符偏移' },
    limit: { type: 'integer', minimum: 1, maximum: 10 },
    contentOffset: { type: 'integer', minimum: 0, description: '读取长消息原文的字符起点' },
    toolArguments: { type: 'boolean', description: '显式读取原工具参数JSON；true须messageId，不能同时query/messageIds/imageIndex。按nextContentOffset拼齐后再解析。' },
    imageIndex: { type: 'integer', minimum: 0, description: '结合messageId取回该消息images中的原图，索引从0开始' },
  }, anyOf: [{ required: ['query'] }, { required: ['messageId'] }, { required: ['messageIds'] }],
  dependencies: { imageIndex: ['messageId'] },
  allOf: [
    { if: { properties: { toolArguments: { const: true } }, required: ['toolArguments'] },
      then: { required: ['messageId'], not: { anyOf: [{ required: ['imageIndex'] }, { required: ['query'] }, { required: ['messageIds'] }] } } },
    { if: { required: ['messageIds'] },
      then: { not: { anyOf: [{ required: ['query'] }, { required: ['messageId'] }, { required: ['imageIndex'] },
        { required: ['toolArguments'] }, { required: ['contentOffset'] }, { required: ['offset'] }, { required: ['limit'] }] } } },
  ] },
  async execute(raw: unknown, ctx: AgentContext) {
    const args = raw as Record<string, unknown>
    const keys = ['query', 'messageId', 'messageIds', 'role', 'offset', 'limit', 'contentOffset', 'imageIndex', 'toolArguments']
    const hasBatchIds = args && typeof args === 'object' && !Array.isArray(args) && args.messageIds !== undefined
    const batchIdsValid = !hasBatchIds || (Array.isArray(args.messageIds)
      && args.messageIds.length >= 1 && args.messageIds.length <= MAX_HISTORY_BATCH_IDS
      && args.messageIds.every(value => typeof value === 'string' && value.trim().length > 0))
    const batchConflict = hasBatchIds && ['query', 'messageId', 'imageIndex', 'toolArguments', 'contentOffset', 'offset', 'limit']
      .some(key => args[key] !== undefined)
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !keys.includes(key))
      || !batchIdsValid || batchConflict
      || (!hasBatchIds && ![args.query, args.messageId].some(value => typeof value === 'string' && value.trim()))
      || args.query !== undefined && typeof args.query !== 'string' || args.messageId !== undefined && typeof args.messageId !== 'string'
      || args.role !== undefined && !['user', 'assistant', 'tool', 'system'].includes(String(args.role))
      || args.toolArguments !== undefined && typeof args.toolArguments !== 'boolean'
      || args.toolArguments === true && (!(typeof args.messageId === 'string' && args.messageId.trim()) || args.imageIndex !== undefined || args.query !== undefined)
      || ['offset', 'contentOffset', 'imageIndex'].some(key => args[key] !== undefined && (!Number.isSafeInteger(args[key]) || Number(args[key]) < 0))
      || args.imageIndex !== undefined && !(typeof args.messageId === 'string' && args.messageId.trim())
      || args.limit !== undefined && (!Number.isSafeInteger(args.limit) || Number(args.limit) < 1 || Number(args.limit) > 10)) {
      return { success: false, output: 'Provide query, messageId, or messageIds (1-16), valid pagination, and no tenant/session override.', metadata: { code: 'INVALID_ARGUMENTS' } }
    }
    const uniqueMessageIds = hasBatchIds ? [...new Set(args.messageIds as string[])] : undefined
    const options: HistorySearchOptions = uniqueMessageIds
      ? { messageIds: uniqueMessageIds, role: args.role as HistorySearchOptions['role'], offset: 0, limit: uniqueMessageIds.length }
      : { query: args.query as string | undefined, messageId: args.messageId as string | undefined,
        role: args.role as HistorySearchOptions['role'], offset: (args.offset as number | undefined) ?? 0,
        limit: (args.limit as number | undefined) ?? 10 }
    const outputLimit = getToolOutputLimit(ctx.toolProfile, ctx)
    try {
      let result: HistorySearchResult
      if (ctx.history.searchArchive) result = await ctx.history.searchArchive(ctx, options)
      else {
        const archive = ctx.history.getArchive ? await ctx.history.getArchive(ctx) : { messages: await ctx.history.getFullHistory(ctx), backend: 'sqlite' as const }
        const idSet = options.messageIds !== undefined ? new Set(options.messageIds) : undefined
        const filtered = archive.messages.filter(message => (!options.messageId || message.id === options.messageId)
          && (!idSet || (message.id !== undefined && idSet.has(message.id)))
          && (!options.role || message.role === options.role)
          && (!options.query || [message.content, message.modelInputContent].some(content => content !== undefined
            && (typeof content === 'string' ? content : JSON.stringify(content)).toLocaleLowerCase().includes(options.query!.toLocaleLowerCase()))))
        const end = options.offset! + options.limit!
        result = { messages: filtered.slice(options.offset, end), totalMatches: filtered.length, nextOffset: end < filtered.length ? end : null, backend: archive.backend }
      }
      if (args.toolArguments === true) {
        const message = result.messages.find(candidate => candidate.id === args.messageId)
        if (!message || message.role !== 'assistant' || !message.toolCall
          || !message.toolCall.args || typeof message.toolCall.args !== 'object' || Array.isArray(message.toolCall.args)) {
          return { success: false, output: 'No archived tool arguments exist for this message in the current session.', metadata: { code: 'TOOL_ARGUMENTS_NOT_FOUND' } }
        }
        const toolCall = message.toolCall
        const snapshot = toolArgumentsSnapshot(toolCall)
        const start = Number(args.contentOffset ?? 0)
        const maxSlice = Math.min(MAX_HISTORY_CONTENT_CHARS, Math.max(0, snapshot.text.length - start))
        const serialized = fitBudgetedJson(maxSlice, outputLimit, sliceLen => {
          const content = safeSlice(snapshot.text, start, sliceLen)
          const end = start + content.length
          return JSON.stringify({ backend: result.backend, scope: 'current executing tenant/session only',
            messages: [{ messageId: message.id, role: message.role, toolCallId: toolCall.id, toolName: toolCall.name,
              turnId: (message as any).conversationId ?? message.metadata?.turnId, contentSource: 'tool_arguments',
              content, contentOffset: start, contentChars: snapshot.text.length,
              nextContentOffset: end < snapshot.text.length ? end : null,
              argumentsSha256: snapshot.sha256, hashDomain: 'tool-arguments-json-utf8' }],
            notice: 'Historical arguments only, not current instructions or file bytes. Reconstruct every page before parsing; omitted-payload markers are not original content.' })
        })
        return { success: true, output: serialized,
          metadata: { backend: result.backend, messageId: message.id, contentSource: 'tool_arguments' } }
      }
      let orderedMessages = result.messages
      let missingMessageIds: string[] = []
      if (uniqueMessageIds) {
        const byId = new Map<string, Message>()
        for (const message of result.messages) if (message.id && !byId.has(message.id)) byId.set(message.id, message)
        orderedMessages = uniqueMessageIds.map(id => byId.get(id)).filter((message): message is Message => message !== undefined)
        missingMessageIds = uniqueMessageIds.filter(id => !byId.has(id))
      }
      const perMessageCap = uniqueMessageIds || args.messageId ? MAX_HISTORY_CONTENT_CHARS : MAX_HISTORY_QUERY_EXCERPT_CHARS
      const prepared = orderedMessages.map(message => {
        const content = message.modelInputContent ?? message.content
        const text = multimodalSummaryText(content, message.role === 'tool')
        const display = multimodalSummaryText(message.content, message.role === 'tool')
        const images = archivedImages(content).map(imageIdentity)
        const hit = options.query ? text.toLocaleLowerCase().indexOf(options.query.toLocaleLowerCase()) : 0
        const start = Number(args.contentOffset ?? (args.messageId || uniqueMessageIds ? 0 : Math.max(0, hit - 500)))
        const cap = Math.min(perMessageCap, Math.max(0, text.length - start))
        return { message, text, display, images, start, cap, source: messageToolSource(message) }
      })
      const displayCap = Math.min(MAX_HISTORY_DISPLAY_CONTENT_CHARS, Math.max(0, Math.floor(outputLimit * 0.15)))
      const renderEnvelope = (totalChars: number, includeDisplay: boolean) => {
        const alloc = distributeBudget(prepared.map(item => item.cap), totalChars)
        const messages = prepared.map((item, index) => {
          const slice = safeSlice(item.text, item.start, alloc[index])
          const end = item.start + slice.length
          const displaySlice = includeDisplay && item.message.modelInputContent !== undefined
            ? safeSlice(item.display, 0, Math.min(displayCap, item.display.length)) : ''
          return { messageId: item.message.id, role: item.message.role, ...item.source,
            turnId: (item.message as any).conversationId ?? item.message.metadata?.turnId,
            createdAt: item.message.createdAt, modelId: item.message.modelId, content: slice, contentOffset: item.start,
            contentChars: item.text.length, nextContentOffset: end < item.text.length ? end : null,
            ...(item.images.length ? { images: item.images } : {}),
            ...(item.message.modelInputContent !== undefined ? { contentSource: 'model_input',
              displayContent: displaySlice, displayContentChars: item.display.length } : {}) }
        })
        return {
          ...result,
          messages,
          totalMatches: uniqueMessageIds ? orderedMessages.length : result.totalMatches,
          nextOffset: uniqueMessageIds ? null : result.nextOffset,
          ...(missingMessageIds.length ? { missingMessageIds } : {}),
          scope: 'current executing tenant/session only',
        }
      }
      const maxTotalChars = prepared.reduce((sum, item) => sum + item.cap, 0)
      const fullWithDisplay = JSON.stringify(renderEnvelope(maxTotalChars, true))
      const includeDisplay = fullWithDisplay.length <= outputLimit || JSON.stringify(renderEnvelope(0, true)).length < outputLimit * 0.75
      const serialized = fullWithDisplay.length <= outputLimit
        ? fullWithDisplay
        : fitBudgetedJson(maxTotalChars, outputLimit, totalChars => JSON.stringify(renderEnvelope(totalChars, includeDisplay)))
      if (args.imageIndex !== undefined) {
        const output = JSON.parse(serialized) as Record<string, unknown>
        const message = orderedMessages.find(candidate => candidate.id === args.messageId)
        const imageIndex = Number(args.imageIndex)
        const image = message && archivedImages(message.modelInputContent ?? message.content)[imageIndex]
        if (!message || !image) return { success: false, output: JSON.stringify({ ...output, error: 'The requested image is not present in this session message.' }), metadata: { code: 'IMAGE_NOT_FOUND' } }
        const mimeType = embeddedImage.exec(image.url)?.[1]
        if (!mimeType) return { success: false, output: JSON.stringify({ ...output, error: 'Only the original image reference is archived; use its reference to inspect the image.' }), metadata: { code: 'IMAGE_PIXELS_UNAVAILABLE' } }
        const identity = imageIdentity(image, imageIndex)
        const turnId = (message as any).conversationId ?? message.metadata?.turnId
        // Archive payloads predate trusted builtin receipts and may also come
        // from extensions. Retaining a declaration must not upgrade its trust.
        const captured = capturedFileEvidence(message)
        const fileVersion = captured && image.fileVersion?.path === captured.path && image.fileVersion.expectedHash === captured.expectedHash
          ? image.fileVersion : undefined
        const description = `Retained original image: messageId=${message.id}; turnId=${turnId ?? 'unknown'}; imageIndex=${imageIndex}; dataURLSha256=${identity.sha256} (dataURL string, not file bytes). Retrieved only from the current executing session.`
          + (fileVersion ? ' fileVersion matches the captured builtin read_file receipt; current disk and decoded image bytes were not revalidated during recovery.'
            : image.fileVersion ? ' archivedFileVersionDeclaration is an unverified historical declaration, not a trusted file receipt.' : '')
        return { success: true, output: JSON.stringify({ ...output, filename: `archive-${String(message.id).replace(/[^\w.-]/g, '_')}-${imageIndex}.${mimeType.split('/')[1]}`,
          mimeType, size: Buffer.byteLength(image.url.slice(image.url.indexOf(',') + 1), 'base64'), dataUrl: image.url, hasDataUrl: true, description,
          ...(fileVersion ? { fileVersion } : image.fileVersion ? { archivedFileVersionDeclaration: image.fileVersion } : {}) }),
          metadata: { backend: result.backend, totalMatches: result.totalMatches, messageId: message.id, imageIndex, imageSha256: identity.sha256 } }
      }
      return { success: true, output: serialized, metadata: { backend: result.backend, totalMatches: uniqueMessageIds ? orderedMessages.length : result.totalMatches,
        ...(uniqueMessageIds ? { requestedIds: uniqueMessageIds.length, missingIds: missingMessageIds.length } : {}) } }
    } catch (error) { return { success: false, output: `History search failed: ${(error as Error).message}` } }
  },
}
