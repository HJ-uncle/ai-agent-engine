import fs from 'node:fs'
import path from 'node:path'
import type { AgentContext } from '../../../core/agent-context/index.js'
import { workspaceManager } from '../../../workspace/index.js'
import { readFileTool } from '../../../tools/file/index.js'
import { describeImageWithVisionProxy, isVisionProxyConfigured } from '../../../tools/file/vision-proxy.js'
import { attachmentDescription, type ChatAttachmentInput } from '../../../core/attachment-input.js'
import { isSupportedImageAttachment } from '../../../core/image-generation/references.js'
import { MAX_IMAGE_REFERENCE_BYTES } from '../../../core/image-generation/client.js'
import { MAX_NATIVE_IMAGE_BYTES } from '../../../core/utils/multimodal-context.js'
import { VisualInput } from './visual-input.js'

interface ImageUrlPart {
  type: 'image_url'
  image_url: { url: string }
}

const MIME_MAP: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.tiff': 'image/tiff', '.svg': 'image/svg+xml',
}

/**
 * File handler — pluggable unit for processing a category of attachments.
 *
 * To add support for a new file format, simply add a new handler to the
 * `FILE_HANDLERS` array with a `match()` predicate and a `process()` function.
 */
interface FileHandler {
  /** Return true if this handler should process the file */
  match: (fileName: string) => boolean
  /** Process the file in the workspace; return processed content (or null to skip) */
  process: (ctx: AgentContext, fileName: string, opts: AutoProcessOptions, attachment?: ChatAttachmentInput, visual?: VisualInput) => Promise<{
    text?: string
    imageParts?: ImageUrlPart[]
  } | null>
}

export interface AutoProcessOptions {
  /** Raw message text extracted from user input */
  messageText: string
  /** Whether the current LLM supports vision natively */
  isVisionModel: boolean
  /** Opt into turn-local pixel selection and budgets. Omitted preserves legacy behavior. */
  autoVisionInput?: boolean
  /** An allowed read_file is available; without autoVisionInput defer all images. */
  deferVisionImageInlining?: boolean
  /** Whether generate_image is available in this request for direct path-based reference binding. */
  hasImageGeneration?: boolean
  /** Defer expensive pixel description only when the model can ask an allowed reader for it later. */
  imageEditing?: 'with-reader' | 'without-reader'
}

export interface AutoProcessResult {
  /** Final prompt to send to the LLM */
  prompt: string | any[]
  /** Paths of files that were successfully processed */
  processedFiles: string[]
  /**
   * 是否真的把图片以内嵌（image_url）形式交给了 LLM。
   *
   * 调用方据此决定 systemPrompt 里该说什么：
   *   - true  → 可以告诉模型「你已经能看到图片，别再调用读图工具」
   *   - false → 绝不能说「已内嵌」，否则模型会陷入「我到底看不看得到」的自我怀疑循环
   *
   * 之前 call-site 无从得知这一点，提示词里一律写「图片已内嵌」，
   * 在非视觉模型上就与实际（走 OCR / 纯文本）矛盾。
   */
  visionInlined: boolean
  initialVisionImages?: Array<{ path: string; expectedHash: string; precision?: 'original' | 'high' | 'standard' | 'overview' }>
}

// ── Built-in handlers ──────────────────────────────────────────────────

const imageHandler: FileHandler = {
  match: (fileName) => {
    const ext = path.extname(fileName).toLowerCase()
    return ext in MIME_MAP
  },
  process: async (ctx, fileName, opts, attachment, visual) => {
    const safePath = workspaceManager.resolveSafePath(ctx, fileName)
    if (!fs.existsSync(safePath)) return null

    const ext = path.extname(safePath).toLowerCase()
    const mime = MIME_MAP[ext] || 'image/png'

    if (opts.isVisionModel) {
      if (opts.deferVisionImageInlining || visual) {
        try {
          const st = fs.lstatSync(safePath)
          if (!st.isFile()) return null
          fs.accessSync(safePath, fs.constants.R_OK)
          const sizeLabel = st.size > 0 ? `，大小 ${st.size} 字节` : ''
          const canBindToImageGen = Boolean(opts.hasImageGeneration) && isSupportedImageAttachment(attachment ?? { name: fileName, type: mime })
          if (visual && st.size <= 0) return null
          if (st.size > MAX_NATIVE_IMAGE_BYTES) {
            const sizeMiB = (st.size / (1024 * 1024)).toFixed(1)
            if (!opts.deferVisionImageInlining) return {
              text: `图片附件（路径：${fileName}，类型：${mime}，约 ${sizeMiB} MiB）超过聊天视觉单图 9 MiB 上限，未内嵌原图像素以避免请求体超限（未做压缩）。请告知用户原因，或换用更小/裁剪后的图片。`,
            }
            const imageGenHint = canBindToImageGen
              ? st.size <= MAX_IMAGE_REFERENCE_BYTES
                ? '若仅需将其作为生图底图/参考图，该图未超过生图 32 MiB 上限，可直接调用 generate_image（本轮附件默认自动附带；后续轮次或连续多帧需持续固定引用时，在 referencePaths 中传入此路径），无需先读图。'
                : '该图同时超过了生图参考图 32 MiB 上限，无法直接传入 generate_image，请提示用户提供不超过 32 MiB 的图片。'
              : ''
            return {
              text: `图片附件已就绪（路径：${fileName}，类型：${mime}${sizeLabel}，约 ${sizeMiB} MiB）。该原图超过聊天视觉单图 9 MiB 上限，无法通过 read_file 直接向聊天模型发送原图像素；未对原图做压缩。若只需提取图内文字，可调用 read_file({ path: ${JSON.stringify(fileName)}, mode: "ocr" })。${imageGenHint}`,
            }
          }
          const generateHint = canBindToImageGen
            ? '若仅需将其作为生图底图/参考图，可直接调用 generate_image（本轮附件默认自动附带；后续轮次或连续多帧需持续固定引用时，在 referencePaths 中传入此路径），无需先读图。'
            : ''
          if (visual) {
            const reference = canBindToImageGen && !!attachment && attachment.content === undefined && attachment.encoding === undefined
            const wanted = visual.wantsPixels(attachment?.referenceLabel ?? '', reference)
            if (wanted) {
              const buffer = fs.readFileSync(safePath)
              if (!buffer.length) return null
              const prepared = await visual.admitPrepared(fileName, mime, buffer)
              if (prepared) {
                const variantNote = prepared.isAnalysisVariant
                  ? `（当前为临时分析图 ${prepared.width}×${prepared.height}，原图未改动；如需像素级核对可调用 read_file({ path: ${JSON.stringify(fileName)} }) 查看原图。）`
                  : ''
                return {
                  imageParts: [{ type: 'image_url', image_url: { url: `data:${prepared.mime};base64,${prepared.buffer.toString('base64')}` } }],
                  ...(variantNote ? { text: variantNote } : {}),
                }
              }
            }
            const reason = wanted ? '超过本轮图片输入预算' : '本轮无需直接查看该图'
            const readHint = wanted && opts.deferVisionImageInlining
              ? `需要查看时可调用 read_file({ path: ${JSON.stringify(fileName)} }) 按需读取。` : ''
            return {
              text: `图片附件已就绪（路径：${fileName}，类型：${mime}${sizeLabel}）。${reason}，未内嵌原图像素。${readHint}${reference ? generateHint : ''}`,
            }
          }
          return {
            text: `图片附件已就绪（路径：${fileName}，类型：${mime}${sizeLabel}）。为避免请求体过大，原图二进制未直接内嵌到消息中。需要查看画面内容时，调用 read_file({ path: ${JSON.stringify(fileName)} }) 按需读取无损原图。${generateHint}`,
          }
        } catch {
          return null
        }
      }
      try {
        const st = fs.lstatSync(safePath)
        if (!st.isFile()) return null
        if (st.size > MAX_NATIVE_IMAGE_BYTES) {
          const sizeMiB = (st.size / (1024 * 1024)).toFixed(1)
          return {
            text: `图片附件（路径：${fileName}，类型：${mime}，约 ${sizeMiB} MiB）超过聊天视觉单图 9 MiB 上限，未内嵌原图像素以避免请求体超限（未做压缩）。请告知用户原因，或换用更小/裁剪后的图片。`,
          }
        }
      } catch {
        return null
      }
      const buffer = fs.readFileSync(safePath)
      const base64 = buffer.toString('base64')
      return {
        imageParts: [{
          type: 'image_url',
          image_url: { url: `data:${mime};base64,${base64}` }
        }]
      }
    }

    // Only explicitly admitted attachments go to the image tool. A filename alone, or an inline payload,
    // is not a reference. Generation rechecks file identity, decoding and byte limits at dispatch.
    let editable = false
    if (opts.imageEditing && attachment && attachment.content === undefined && attachment.encoding === undefined && isSupportedImageAttachment(attachment)) {
      try {
        const st = fs.lstatSync(safePath)
        if (!st.isFile()) return null
        fs.accessSync(safePath, fs.constants.R_OK)
        editable = st.size > 0 && st.size <= MAX_IMAGE_REFERENCE_BYTES
      } catch { return null }
    }
    if (editable && opts.imageEditing === 'with-reader') return {
      text: '当前只提供附件名称，不附像素或文字描述。用户要求编辑或合成时，调用 generate_image 读取并校验原图；需要识图或提取文字时，再用 read_file（auto 或 ocr）。',
    }

    // 主模型无视觉能力：优先请视觉子模型代看（结构化描述），否则退回 OCR。
    // 转录实证：直接走 OCR 只能拿到零散文字，模型无法理解布局，进而反复
    // 怀疑「我到底能不能看到图片」。视觉代理能给出布局/间距/对齐描述。
    if (isVisionProxyConfigured(ctx)) {
      const proxyResult = await describeImageWithVisionProxy(safePath, ctx)
      if (proxyResult.success && proxyResult.output.trim()) {
        return { text: proxyResult.output }
      }
      ctx.logger.warn(`[vision-proxy] 回退到 OCR：${proxyResult.output}`)
    }

    const ocrResult = await readFileTool.execute(
      { path: fileName, mode: 'ocr', language: 'eng+chi_sim' },
      ctx
    )
    if (!ocrResult.success || !ocrResult.output.trim()) return editable
      ? { text: '这张图片没有可用的文字描述。用户要求编辑或合成时，仍可调用 generate_image 读取并校验原图。' } : null
    return { text: ocrResult.output }
  }
}

const smartReadHandler: FileHandler = {
  match: () => true,
  process: async (ctx, fileName) => {
    const result = await readFileTool.execute({ path: fileName, mode: 'auto' }, ctx)
    if (!result.success) return null
    const cleanOutput = result.output.replace(/^\[读取监控\][^\n]*\n\n?/gm, '')
    return { text: cleanOutput }
  }
}

/** Handlers are tried in order; first match wins. Add new handlers here. */
const FILE_HANDLERS: FileHandler[] = [
  imageHandler,
  smartReadHandler,
]

// ── Orchestrator ────────────────────────────────────────────────────────

/**
 * Auto-process all attachments before the prompt reaches the LLM.
 *
 * Collects files from both the `attachments` array and the `message` multimodal
 * parts, deduplicates, runs them through matching handlers, and returns a
 * unified prompt with all content injected.
 */
export async function autoProcessAttachments(
  ctx: AgentContext,
  message: string | any[] | undefined,
  messageText: string,
  attachments: ChatAttachmentInput[] | undefined,
  opts: AutoProcessOptions,
): Promise<AutoProcessResult> {
  const fileNames: string[] = []

  if (attachments) {
    for (const a of attachments) fileNames.push(a.name)
  }

  if (Array.isArray(message)) {
    for (const part of message) {
      if (typeof part?.name === 'string' && part.name && (part.type === 'workspace_image' || part.type === 'workspace_file')) {
        fileNames.push(part.name)
      }
    }
  }

  const uniqueNames = [...new Set(fileNames)]
  const metadata = new Map((attachments ?? []).map(file => [file.name, file]))
  if (uniqueNames.length === 0) {
    return { prompt: messageText || null as any, processedFiles: [], visionInlined: false }
  }

  const imageParts: Array<ImageUrlPart | { type: 'text'; text: string }> = []
  const textBlocks: string[] = []
  const processed: string[] = []
  const visual = opts.autoVisionInput && opts.isVisionModel
    ? new VisualInput(messageText, !!opts.deferVisionImageInlining, ctx.modelCaps?.contextWindow) : undefined

  for (const name of uniqueNames) {
    const file = metadata.get(name) ?? { name }
    // Reserve the ordinal before checking the file, even if it turns out to be missing.
    const position = visual && imageHandler.match(name) ? ++visual.position : undefined
    const description = attachmentDescription(position && !file.referenceLabel ? { ...file, referenceLabel: `图${position}` } : file)
    for (const handler of FILE_HANDLERS) {
      if (!handler.match(name)) continue
      const result = await handler.process(ctx, name, opts, metadata.get(name), visual)
      if (!result) {
        textBlocks.push(`\n\n【${description}】\n附件读取失败，此编号没有对应的图片或文件内容。`)
        break
      }

      // Keep each label adjacent to its actual image. Missing files must never
      // shift the association between the remaining images and authored labels.
      if (result.imageParts?.length) imageParts.push({ type: 'text', text: `【${description}】` }, ...result.imageParts)
      if (result.text) textBlocks.push(`\n\n【${description} 内容】\n${result.text}`)
      processed.push(name)
      break
    }
  }

  if (imageParts.length > 0) {
    const inlineNote = visual
      ? '\n\n[仅下方紧邻图像的标签对应已内嵌原图，请直接使用画面，不要重复读取；其他附件以各自的说明为准。]'
      : `\n\n[系统提示：以上图片已通过视觉通道直接内嵌到本消息中，你确实能看到图片内容。请直接基于画面作答，不要再调用 read_file / smart_read 等工具重复读取。]`
    const multimodal: any[] = [
      { type: 'text', text: (messageText || '') + inlineNote },
      ...imageParts,
    ]
    if (textBlocks.length > 0) {
      multimodal.push({ type: 'text', text: textBlocks.join('') })
    }
    return { prompt: multimodal, processedFiles: processed, visionInlined: true,
      ...(visual ? { initialVisionImages: visual.images } : {}) }
  }

  return {
    prompt: (messageText || '') + textBlocks.join(''),
    processedFiles: processed,
    visionInlined: false,
  }
}
