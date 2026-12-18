import type { Message } from '../agent-context/types.js'
import type { ImagePrecision } from '../utils/image-preparation.js'
import { imageAllowance, imageFileVersion } from '../utils/multimodal-context.js'

const PRECISION_RANK: Record<ImagePrecision, number> = { overview: 1, standard: 2, high: 3, original: 4 }
type Delivery = 'loaded' | 'deferred' | 'presented' | 'rejected_413'
type Version = { reads: number; presentations: number; maxPrecision: ImagePrecision }
type Receipt = { version: Version; state: Delivery; duplicate: boolean; precision: ImagePrecision; path?: string; lastSent?: number; repeats: number }

/** One run only. Never retain pixels or copy file paths into diagnostics. */
export class VisualContext {
  private readonly versions = new Map<string, Version>()
  private readonly receipts = new Map<string, Receipt>()
  private readonly projection = new Map<string, 'live' | 'deferred'>()
  private readonly latest = new Map<string, string>()
  private readonly extra = new Map<string, number>()
  private retainedBytes = 0
  private retainedCount = 0
  private remainingTokens = 0
  private round = 0
  private retain = false
  private initialMessage?: string
  private initialIds: string[] = []
  private initialPresented = 0
  private analysisVariants = 0
  private precisionUpgrades = 0
  private duplicateReads = 0
  private repeatPresented = 0
  private presentations = 0
  private rejections = 0
  private deferrals = 0

  registerInitial(messageId: string, files: Array<{ path: string; expectedHash: string; precision?: ImagePrecision }>): void {
    this.initialMessage = messageId
    this.initialIds = files.map((file, index) => {
      const id = `attachment:${messageId}:${index}`
      const precision = file.precision ?? 'original'
      if (precision !== 'original') this.analysisVariants++
      this.recordRead(id, { ...file, encoding: 'binary-or-non-utf8', lineEnding: 'none', utf8Bom: false }, precision)
      return id
    })
  }

  projectInitial(messageId: string | undefined, index: number, mode: 'live' | 'deferred'): void {
    if (messageId === this.initialMessage) this.project(this.initialIds[index], mode)
  }

  recordRead(id: string, fileVersion: unknown, precision: ImagePrecision = 'original'): void {
    if (this.receipts.has(id)) return
    const file = imageFileVersion(fileVersion)
    // No reliable version: count the receipt but never infer a repeat from a filename.
    const key = file ? JSON.stringify([file.path, file.expectedHash]) : `receipt:${id}`
    const version = this.versions.get(key) ?? { reads: 0, presentations: 0, maxPrecision: precision }
    this.versions.set(key, version)
    const upgrade = version.reads > 0 && PRECISION_RANK[precision] > PRECISION_RANK[version.maxPrecision]
    if (upgrade) {
      this.precisionUpgrades++
      version.maxPrecision = precision
    } else if (version.reads > 0) {
      this.duplicateReads++
    }
    version.reads++
    const duplicate = !upgrade && version.presentations > 0
    if (duplicate) this.repeatPresented++
    const path = file?.path.replaceAll('\\', '/')
    if (path) this.latest.set(path, id)
    this.receipts.set(id, { version, state: 'loaded', duplicate, precision, path, repeats: 0 })
  }

  private restoredTools = 0
  private readonly rejectedMessages = new Set<string>()

  // Recovered deliveries are neither new reads nor a fresh retention allowance.
  restoreDelivery(messageId: string, ordinal: number | undefined, file: { path: string; expectedHash: string },
    precision: ImagePrecision, state: Delivery): void {
    const id = ordinal === undefined ? messageId : `attachment:${messageId}:${ordinal}`
    if (this.receipts.has(id)) return
    if (ordinal !== undefined) {
      if (this.initialMessage && this.initialMessage !== messageId) return
      this.initialMessage = messageId
      this.initialIds[ordinal] = id
    } else this.restoredTools++
    const key = JSON.stringify([file.path, file.expectedHash])
    const version = this.versions.get(key) ?? { reads: 0, presentations: 0, maxPrecision: precision }
    version.reads++
    if (PRECISION_RANK[precision] > PRECISION_RANK[version.maxPrecision]) version.maxPrecision = precision
    if (state === 'presented') version.presentations++
    if (state === 'rejected_413') this.rejectedMessages.add(messageId)
    this.versions.set(key, version)
    this.receipts.set(id, { version, precision, state, duplicate: false, repeats: 0 })
  }

  restoredRejections(): ReadonlySet<string> { return this.rejectedMessages }

  reminder(): string | undefined {
    if (!this.repeatPresented) return
    for (const receipt of this.receipts.values()) {
      if (receipt.duplicate && receipt.state === 'loaded') {
        return '本任务已发送过同版本图片。请复用已确认的视觉事实，简要保留新增观察；仅缺少细节、内容变化或用户要求复核时再读。'
      }
    }
  }

  // History may be rebuilt repeatedly for budgeting before a single dispatch.
  afterTools(names: Set<string>, observation: string): void {
    // Only follow uninterrupted source exploration. A known observation is
    // cheaper than another visual input unless further comparison is explicit.
    this.retain = names.size > 0 && [...names].every(name =>
      ['grep', 'glob', 'read_file', 'codegraph', 'list_files'].includes(name)) &&
      (!observation.trim() || /对照|对比|核对|待确认|compare|verify/i.test(observation))
  }

  beginProjection(contextWindow = 0): void {
    this.projection.clear()
    this.extra.clear()
    this.remainingTokens = this.retain ? Math.min(4096, Math.floor(contextWindow * 0.05)) : 0
  }

  initialId(messageId: string | undefined, ordinal: number): string | undefined {
    return messageId === this.initialMessage ? this.initialIds[ordinal] : undefined
  }

  eligible(id: string | undefined): boolean {
    if (!id || !this.round || this.remainingTokens <= 0) return false
    const item = this.receipts.get(id)
    return !!item?.path && this.latest.get(item.path) === id && item.state === 'presented' && item.lastSent === this.round
  }

  // Called only after admitting mandatory images. Never spend quota on a preview.
  retainGroup(items: Array<{ id: string; url: string }>, freeChars: number): boolean {
    if (!items.length || items.length > 2 || this.extra.size) return false
    let bytes = 0, tokens = 0
    const sizes: number[] = []
    for (const { id, url } of items) {
      if (!this.eligible(id)) return false
      const chars = url.length - url.indexOf(',') - 1
      freeChars -= chars
      const size = chars * 3 / 4 - (url.endsWith('==') ? 2 : url.endsWith('=') ? 1 : 0)
      bytes += size
      tokens += imageAllowance({ url })
      if (freeChars < 0 || bytes > 1024 * 1024 || bytes + this.retainedBytes > 2 * 1024 * 1024 ||
        tokens > this.remainingTokens || this.receipts.get(id)!.repeats >= (size <= 256 * 1024 ? 2 : 1)) return false
      sizes.push(size)
    }
    items.forEach(({ id }, i) => {
      this.extra.set(id, sizes[i])
      this.project(id, 'live')
    })
    return true
  }

  project(id: string | undefined, mode: 'live' | 'deferred', retainedChars?: number): void {
    if (!id || !this.receipts.has(id)) return
    if (retainedChars && this.state(id) === 'presented') this.extra.set(id, Math.floor(retainedChars * 3 / 4))
    this.projection.set(id, mode)
  }

  state(id: string | undefined): Delivery | undefined {
    return id ? this.receipts.get(id)?.state : undefined
  }

  finish(messages: Message[], outcome: 'success' | 'rejected_413'): void {
    if (outcome === 'success' && this.receipts.size) this.round++
    if (!this.projection.size) return
    for (const message of messages) {
      if (!message.id) continue
      if (message.role === 'user' && message.id === this.initialMessage) {
        for (const id of this.initialIds) if (id) this.settle(id, outcome, true)
      } else if (message.role === 'tool') this.settle(message.id, outcome, false)
    }
  }

  private settle(id: string, outcome: 'success' | 'rejected_413', initial: boolean): void {
      const mode = this.projection.get(id)
      if (!mode) return
      this.projection.delete(id)
      const receipt = this.receipts.get(id)!
      if (mode === 'deferred') {
        if (receipt.state !== 'deferred') this.deferrals++
        receipt.state = 'deferred'
      } else if (outcome === 'rejected_413') {
        this.rejections++
        receipt.state = 'rejected_413'
      } else {
        const size = this.extra.get(id)
        if (size !== undefined) {
          this.retainedBytes += size
          this.retainedCount++
          receipt.repeats++
        } else if (initial) this.initialPresented++
        receipt.lastSent = this.round
        this.presentations++
        receipt.version.presentations++
        receipt.state = 'presented'
      }
  }

  metrics() {
    if (!this.receipts.size) return undefined
    return { imageReads: this.receipts.size - this.initialIds.filter(Boolean).length - this.restoredTools, initialImageCount: this.initialPresented,
      analysisVariants: this.analysisVariants, precisionUpgrades: this.precisionUpgrades, uniqueImages: this.versions.size,
      duplicateReads: this.duplicateReads, rereadsAfterPresentation: this.repeatPresented,
      retainedImages: this.retainedCount, retainedBytes: this.retainedBytes,
      presentedImages: this.presentations, deferredImages: this.deferrals, rejectedImages413: this.rejections }
  }
}
