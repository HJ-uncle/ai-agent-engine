import { createHash } from 'node:crypto'
import { effectiveContextWindow } from '../../../core/context-budget.js'
import { prepareImageForAnalysis, type ImagePrecision, type PreparedImage } from '../../../core/utils/image-preparation.js'
import { imageAllowance, MAX_NATIVE_IMAGE_BYTES } from '../../../core/utils/multimodal-context.js'

const noView = /(?:不要|不必|不用|无需|不需要|禁止|别|不)\s*(?:再|去|先|直接|给模型)?\s*(?:看|查看|读取|读图|打开|识别|分析|理解|描述|解析|发送像素|传图|传像素)|\b(?:do not|don't|never|no need to)\s+(?:look|view|inspect|read|analy[sz]e|describe)\b/i
const visualTask = /比较|对比|区别|差异|不同之处|找茬|看看|查看|识别|分析|提取文字|描述|解读|读图|看懂|是什么|有什么|看一下|看下|看图|辨认|提取图|\b(?:ocr|compare|contrast|differences?|inspect|describe|analy[sz]e)\b/i
const fileTask = /复制|拷贝|另存|重命名|移动到|原样保存|\b(?:copy|rename|move|save as)\b/i
const generation = /生图|出图|生成.{0,12}(?:图|照|画|海报|壁纸|头像)|重绘|画一|改图|换背景|底图|作为参考|用作参考|仅作参考|只作参考|仅作为|只作为|\b(?:generate_image|generate (?:an? )?(?:image|picture|photo)|draw|redraw|reference image)\b/i
const originalPrecision = /原图|不要压缩|无损|像素级|1px|边框|取色|色值|报错文字|代码截图|提取文字|ocr|\b(?:original|lossless|exact pixel|pixel-level|color hex|don't compress)\b/i

function ordinal(value: string): number {
  if (/^\d+$/.test(value)) return Number(value)
  const digit = (ch: string) => '零一二三四五六七八九'.indexOf(ch)
  const [tens, ones] = value.replace('两', '二').split('十')
  return ones === undefined ? digit(tens) : (tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0)
}

function requestedImages(text: string): Set<number> {
  const result = new Set<number>()
  for (const match of text.matchAll(/(?:图片?|第|\bimages?\s*#?)\s*(\d+|[一二三四五六七八九十两]{1,3})(?:\s*张)?/gi)) {
    if (match[0].startsWith('第') && !match[0].endsWith('张')) continue
    const id = ordinal(match[1])
    if (id > 0) result.add(id)
  }
  return result
}

/** One instance per user turn. Failed, unrequested and deferred files spend no budget. */
export class VisualInput {
  readonly images: Array<{ path: string; expectedHash: string; precision?: ImagePrecision }> = []
  private readonly selected: Set<number>
  private readonly pathsOnly: boolean
  private readonly generationOnly: boolean
  private readonly preferredPrecision: ImagePrecision
  position = 0
  private readonly maxTokens: number
  private readonly maxBytes: number
  private tokens = 0
  private bytes = 0

  constructor(message: string, private readonly reader: boolean, contextWindow?: number) {
    // The desktop client's appended delivery instructions aren't user intent.
    const text = message.split('<!--aether-delivery:v1-->', 1)[0].normalize('NFKC')
    const visual = visualTask.test(text)
    this.pathsOnly = noView.test(text) || (!visual && (fileTask.test(text) || generation.test(text)))
    this.generationOnly = !visual && /参考图|绘制|合成|换成|改成|换掉|去掉|图生图|绑定.*三视图|\bas (?:a )?reference\b/i.test(text)
    this.preferredPrecision = originalPrecision.test(text) ? 'original' : 'standard'
    // Do not treat filenames in an injected attachment list as instructions to select a subset.
    this.selected = requestedImages(text.replace(/【图\d+\s*[(（]文件[：:][^】]*】/g, ''))
    this.maxTokens = Math.min(8192, Math.floor(effectiveContextWindow(contextWindow) / 10))
    this.maxBytes = reader ? 3 * 1024 * 1024 : MAX_NATIVE_IMAGE_BYTES
  }

  wantsPixels(label: string, generationReference: boolean): boolean {
    if (this.pathsOnly || (this.generationOnly && generationReference)) return false
    const id = requestedImages(label).values().next().value ?? this.position
    return !this.selected.size || this.selected.has(id)
  }

  fits(size: number): boolean {
    return this.bytes + size <= this.maxBytes && (!this.reader || (this.images.length < 4 && this.tokens < this.maxTokens))
  }

  admit(path: string, mime: string, buffer: Buffer, originalHash?: string, precision: ImagePrecision = 'original'): boolean {
    // Recheck the bytes actually read, not just the earlier stat or client metadata.
    if (!this.fits(buffer.length)) return false
    if (this.reader) {
      // The shared estimator only needs the header; defer full encoding until admitted.
      const url = `data:${mime};base64,${buffer.subarray(0, 48).toString('base64')}`
      const cost = imageAllowance({ url })
      if (this.tokens + cost > this.maxTokens) return false
      this.tokens += cost
    }
    this.bytes += buffer.length
    this.images.push({
      path,
      expectedHash: originalHash ?? `sha256:${createHash('sha256').update(buffer).digest('hex')}`,
      ...(precision !== 'original' ? { precision } : {}),
    })
    return true
  }

  async admitPrepared(path: string, mime: string, originalBuffer: Buffer): Promise<PreparedImage | null> {
    if (this.reader && (this.images.length >= 4 || this.tokens >= this.maxTokens)) return null
    const originalHash = `sha256:${createHash('sha256').update(originalBuffer).digest('hex')}`
    const prepared = await prepareImageForAnalysis(originalBuffer, mime, this.preferredPrecision, { originalHash })
    if (!this.admit(path, prepared.mime, prepared.buffer, originalHash, prepared.precision)) return null
    return prepared
  }
}
