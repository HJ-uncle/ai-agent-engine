import fs from 'node:fs'
import path from 'node:path'
import type { AgentContext } from '../../../core/agent-context/index.js'
import type { FileHandler, ReadOptions, ReadResult } from './interface.js'
import { IMAGE_MIME_TYPES } from '../constants.js'
import { isVisionModelAvailable } from '../utils.js'
import { describeImageWithVisionProxy, isVisionProxyConfigured } from '../vision-proxy.js'
import { imageDimensionsFromHeader, MAX_NATIVE_IMAGE_BYTES } from '../../../core/utils/multimodal-context.js'
import { stableImages } from '../../../core/utils/image-policy.js'
import { prepareImageForAnalysis } from '../../../core/utils/image-preparation.js'
import { MAX_IMAGE_REFERENCE_BYTES } from '../../../core/image-generation/client.js'

export class ImageHandler implements FileHandler {
  extensions = Object.keys(IMAGE_MIME_TYPES)

  async read(filePath: string, ctx: AgentContext, options?: ReadOptions): Promise<ReadResult> {
    const mode = options?.mode || 'auto'
    const ext = path.extname(filePath).toLowerCase()
    const mimeType = IMAGE_MIME_TYPES[ext]
    const visionAvailable = isVisionModelAvailable(ctx)

    // ── 视觉代理：主模型无视觉能力时，请视觉子模型代看 ──────────────────────
    if (!visionAvailable && mode === 'auto' && isVisionProxyConfigured(ctx)) {
      const proxyResult = await describeImageWithVisionProxy(filePath, ctx)
      if (proxyResult.success) {
        return {
          type: 'image_vision_proxy',
          data: { text: proxyResult.output, viaProxy: true },
          content: proxyResult.output,
        }
      }
      ctx.logger.warn(`[vision-proxy] 视觉代理失败：${proxyResult.output}`)
    }

    // ── 断链止损：无视觉能力且视觉代理不可用时明确拒绝 ──────────────────────
    if (!visionAvailable) {
      const model = ctx.modelName || process.env.MODEL_NAME || '当前模型'
      throw new Error(
        `视觉读取不可用：模型 "${model}" 不具备视觉能力（vision=false），且未配置可用的视觉代理模型，无法查看图片像素。\n` +
        `请切换支持视觉的多模态模型，或配置轻任务视觉代理模型（utilityModel / VISION_PROXY_MODEL）。\n` +
        `不要再次尝试 vision 模式，也不要尝试自行解码图片二进制。`
      )
    }

    {
      const oversizeMessage = (sizeBytes: number, grew: boolean): string => {
        const sizeMiB = (sizeBytes / (1024 * 1024)).toFixed(1)
        const base = grew
          ? `Image grew beyond the native vision byte limit (${sizeMiB} MiB > 9.0 MiB); no pixels were sent.`
          : `Image exceeds native vision byte limit (${sizeBytes} bytes / ${sizeMiB} MiB > ${MAX_NATIVE_IMAGE_BYTES} bytes). Resize or compress the image before reading; no pixels were sent.`
        if (ctx.tools?.has('generate_image') && sizeBytes <= MAX_IMAGE_REFERENCE_BYTES) {
          return `${base} If you only need this file as an image-generation reference, pass its workspace path directly via generate_image({ referencePaths: [...] }) (up to 32 MiB total).`
        }
        return base
      }
      const detail = options?.imageDetail ?? (mode === 'auto' && stableImages() ? 'standard' : 'original')
      const exact = detail === 'original'
      const source = options?.imageSource
      const initialSize = source?.buffer.length ?? fs.statSync(filePath).size
      if (initialSize > MAX_NATIVE_IMAGE_BYTES && (exact || !source)) throw new Error(oversizeMessage(initialSize, false))
      const original = source?.buffer ?? fs.readFileSync(filePath)
      if (!source && original.length > MAX_NATIVE_IMAGE_BYTES) throw new Error(oversizeMessage(original.length, true))
      const prepared = await prepareImageForAnalysis(original, mimeType, detail === 'auto' ? 'standard' : detail, { originalHash: source?.originalHash })
      const { buffer, mime, precision } = prepared
      if (buffer.length > MAX_NATIVE_IMAGE_BYTES) throw new Error(oversizeMessage(buffer.length, false))
      const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`

      const resultData = {
        filename: path.basename(filePath),
        mimeType: mime,
        precision,
        exact,
        size: buffer.length,
        ...(prepared.width && prepared.height ? { width: prepared.width, height: prepared.height } : imageDimensionsFromHeader(buffer)),
        dataUrl,
        hasDataUrl: true as const
      }

      return {
        type: 'image_vision',
        data: resultData,
        image: resultData,
        content: JSON.stringify(resultData)
      }
    }
  }

  async write(filePath: string, data: any, _ctx: AgentContext): Promise<void> {
    if (path.extname(filePath).toLowerCase() === '.svg' && typeof data === 'string') { fs.writeFileSync(filePath, data, 'utf-8'); return }
    throw new Error('Writing images is not supported yet.')
  }
}
