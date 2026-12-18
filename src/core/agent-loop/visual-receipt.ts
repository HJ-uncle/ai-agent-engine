import { createHash, randomUUID } from 'node:crypto'
import { assertOwnedDispatch } from '../collaboration/execution-owner.js'
import type { AgentContext, Message } from '../agent-context/types.js'
import type { ImagePrecision } from '../utils/image-preparation.js'
import { modelMessageContent } from '../utils/model-context.js'
import { imageFileVersion, imageToolPayload } from '../utils/multimodal-context.js'
import { adaptiveImages } from '../utils/image-policy.js'
import { imagePrecision } from './image-retry.js'
import type { VisualContext } from './visual-context.js'

type Image = { source: string; original: string; variant: string; precision: ImagePrecision; exact: boolean }
export type VisualReceipt = { v: 1; request: string; stage: 'attempt' | 'sent' | 'confirmed' | 'rejected'; images: Image[] }
type Scope = { tenantId: string; sessionId: string }
// Symbols survive internal projection spreads, not JSON or client-supplied metadata.
export const attachmentOrdinals = Symbol('attachmentOrdinals')
const identity = (i: Image) => [i.source, i.original, i.variant, i.precision, i.exact].join(':')
type Guard = { epoch: number; rootRunId: string; attemptId?: string; assertCurrent(): void }
type Store = {
  visualEpoch?(ctx: Scope): Promise<number>
  readVisual(ctx: Scope, key: string, guard?: Guard): Promise<VisualReceipt[]>
  appendVisual(ctx: Scope, key: string, receipt: VisualReceipt, guard?: Guard): Promise<void>
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

// Only this allowlist may cross the private storage boundary.
export function parseVisualReceipt(value: unknown): VisualReceipt | undefined {
  if (!value || typeof value !== 'object') return
  const { v, request, stage, images } = value as VisualReceipt
  if (v !== 1 || !digest(request) || !['attempt', 'sent', 'confirmed', 'rejected'].includes(stage)
    || !Array.isArray(images) || !images.length || images.length > 32) return
  const safe: Image[] = []
  for (const item of images) {
    if (!item || !digest(item.source) || !digest(item.original) || !digest(item.variant)
      || !imagePrecision(item.precision) || typeof item.exact !== 'boolean' || (item.exact && item.precision !== 'original')) return
    const { source, original, variant, precision, exact } = item
    safe.push({ source, original, variant, precision, exact })
  }
  return { v, request, stage, images: safe }
}

type Live = { id: string; image: Image; file: NonNullable<ReturnType<typeof imageFileVersion>>; ordinal?: number }
function liveImages(message: Message): Live[] {
  if (!message.id) return []
  const content = modelMessageContent(message)
  const items: Live[] = []
  const add = (url: string, file: ReturnType<typeof imageFileVersion>, precision: unknown, exact: unknown, ordinal?: number) => {
    if (!file || !url.startsWith('data:image/') || (exact !== undefined && typeof exact !== 'boolean')) return
    const original = file.expectedHash.slice(7)
    const level = imagePrecision(precision === undefined ? 'original' : precision)
    if (!digest(original) || !level || (exact === true && level !== 'original')) return
    const source = hash(JSON.stringify([message.role, message.id, message.toolCallId, ordinal, file.path]))
    items.push({ id: message.id!, file, ordinal, image: { source, original, variant: hash(url), precision: level, exact: exact === true } })
  }
  if (message.role === 'tool') {
    const payload = imageToolPayload(content)
    if (payload) add(payload.dataUrl, imageFileVersion(payload.fileVersion), payload.precision, payload.exact)
  } else if (message.role === 'user' && message.metadata?.initialVisionInput === true && Array.isArray(content)) {
    const files = message.metadata.initialVisionImages
    const ordinals = (message.metadata as { [attachmentOrdinals]?: number[] })[attachmentOrdinals]
    if (!Array.isArray(files)) return []
    for (const part of content) {
      if (part.type !== 'image_url') continue
      const n = items.length
      const f = files[n]
      if (!f) return []
      add(part.image_url.url, imageFileVersion({ encoding: 'binary-or-non-utf8', lineEnding: 'none', utf8Bom: false, ...f }), f.precision, f.exact, ordinals?.[n] ?? n)
      if (items.length === n) return []
    }
    if (items.length !== files.length) return []
  }
  return items
}

/** Rehydrate evidence only. Neither the key nor a receipt authorizes a pixel read. */
export class VisualJournal {
  private current?: VisualReceipt
  private guard?: Guard
  private constructor(private ctx: AgentContext, private store: Store, private scope: Scope, private key: string,
    private root: string, private turn: string, private resuming: boolean) {}

  static open(ctx: AgentContext, scope: string | undefined, resuming: boolean) {
    const { tenantId, sessionId, rootRunId, turnId } = ctx
    const store = ctx.history as Partial<Store>
    if (!adaptiveImages() || !scope || !tenantId || !sessionId || !rootRunId || !turnId || ctx.runId || ctx.parentSessionId
      || ctx.modelCaps?.vision !== true || !store?.readVisual || !store.appendVisual) return
    const key = hash(JSON.stringify([1, tenantId, sessionId, rootRunId, turnId, scope]))
    return new VisualJournal(ctx, store as Store, { tenantId, sessionId }, key, rootRunId, turnId, resuming)
  }

  private assertCurrent = () => {
    try {
      assertOwnedDispatch(this.ctx.executionOwner)
      if (!this.ctx.signal?.aborted) return
    } catch { /* invalidated execution */ }
    throw Object.assign(new Error('Visual execution expired'), { code: 'VISUAL_STALE' })
  }

  // Pin before reading history, never after asynchronous image preparation.
  async beforeHistory() {
    if (this.guard || !this.store.visualEpoch) return
    const epoch = await this.store.visualEpoch(this.scope)
    this.guard = { epoch, rootRunId: this.root, attemptId: this.ctx.executionAttemptId, assertCurrent: this.assertCurrent }
  }

  private failure(error: unknown, stage: string) {
    if ((error as { code?: string })?.code === 'VISUAL_STALE') throw error
    this.ctx.logger?.warn?.({ stage }, 'Visual receipt unavailable')
  }

  private belongs(message: Message) {
    return message.metadata?.rootRunId === this.root && message.metadata?.turnId === this.turn
  }

  async restore(messages: Message[], visual: VisualContext) {
    if (!this.resuming) return
    this.resuming = false
    try {
      await this.beforeHistory()
      this.assertCurrent()
      const events = this.guard ? await this.store.readVisual(this.scope, this.key, this.guard)
        : await this.store.readVisual(this.scope, this.key)
      this.assertCurrent()
      const states = new Map<string, VisualReceipt>()
      const latest = new Map<string, VisualReceipt>()
      for (const raw of events) {
        const event = parseVisualReceipt(raw)
        if (!event) return
        const prev = states.get(event.request)
        if (event.stage !== 'attempt' && !prev) continue // truncated prefix
        if (prev && (JSON.stringify(prev.images) !== JSON.stringify(event.images) ||
          !(prev.stage === 'attempt' && (event.stage === 'sent' || event.stage === 'rejected') ||
            prev.stage === 'sent' && (event.stage === 'confirmed' || event.stage === 'rejected')))) return
        states.set(event.request, event)
        for (const image of event.images) latest.set(identity(image), event)
      }
      if (!latest.size) return
      for (const message of messages) {
        if (!this.belongs(message)) continue
        for (const { id, file, ordinal, image } of liveImages(message)) {
          const stage = latest.get(identity(image))?.stage
          if (!stage) continue
          visual.restoreDelivery(id, ordinal, file, image.precision,
            stage === 'confirmed' ? 'presented' : stage === 'rejected' ? 'rejected_413' : 'loaded')
        }
      }
    } catch (error) { this.failure(error, 'restore') }
  }

  async attempt(messages: Message[]) {
    this.current = undefined
    try {
      const images = messages.filter(m => this.belongs(m)).flatMap(liveImages).map(item => item.image)
      if (!images.length || images.length > 32) return
      await this.write({ v: 1, request: hash(randomUUID()), stage: 'attempt', images })
    } catch (error) { this.failure(error, 'attempt') }
  }
  async sent() { if (this.current?.stage === 'attempt') await this.write({ ...this.current, stage: 'sent' }) }
  async confirm() { if (this.current?.stage === 'sent') await this.write({ ...this.current, stage: 'confirmed' }) }
  async reject() {
    if (this.current?.stage === 'attempt' || this.current?.stage === 'sent') await this.write({ ...this.current, stage: 'rejected' })
  }
  private async write(event: VisualReceipt) {
    this.current = undefined
    try {
      await this.beforeHistory()
      this.assertCurrent()
      if (this.guard) await this.store.appendVisual(this.scope, this.key, event, this.guard)
      else await this.store.appendVisual(this.scope, this.key, event)
      this.assertCurrent()
      this.current = event
    } catch (error) { this.failure(error, event.stage) }
  }
}
