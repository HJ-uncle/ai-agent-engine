import { createHash } from 'node:crypto'
import type { AgentContext, CompressionPreview } from '../agent-context/types.js'

type Candidate = { key: string; text: string; id: string; preview?: CompressionPreview }
type Entry = { scope: string; key: string; tokens: number; time: number; failures: number; ready?: Candidate }
const DEFAULT_PRECOMPACT_TIMEOUT_MS = 180_000
function preCompactTimeoutMs(): number {
  const raw = Number.parseInt(process.env.AETHER_PRECOMPACT_TIMEOUT_MS?.trim() ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PRECOMPACT_TIMEOUT_MS
}
const hosts = new WeakMap<object, CompactionScheduler>()
export function schedulerFor(host: object) {
  let scheduler = hosts.get(host)
  if (!scheduler) hosts.set(host, scheduler = new CompactionScheduler())
  return scheduler
}

/** A lease belongs to one run. Only completed text survives release, never a context or billing hook. */
export class CompactionScheduler {
  private entries = new Map<string, Entry>()
  private owners = new Map<string, symbol>()
  private active?: { session: string; controller: AbortController }
  private closed = false
  constructor(private now = Date.now) {}

  invalidate(tenant: string, id: string) {
    const session = JSON.stringify([tenant, id])
    this.owners.delete(session)
    this.entries.delete(session)
    if (this.active?.session === session) this.active.controller.abort()
  }

  close() {
    this.closed = true
    this.entries.clear()
    this.owners.clear()
    this.active?.controller.abort()
  }

  private prune() {
    let bytes = 0, count = 0
    for (const [session, entry] of [...this.entries].reverse()) {
      const size = Buffer.byteLength(entry.ready?.text ?? '')
      if (this.now() - entry.time >= 600_000 || count >= 16 || bytes + size > 4 * 1024 ** 2) this.entries.delete(session)
      else { count++; bytes += size }
    }
  }

  open(ctx: AgentContext, model: string, enabled: boolean) {
    const { tenantId, sessionId, signal, managementPrincipal: auth } = ctx
    const session = JSON.stringify([tenantId, sessionId])
    if (this.closed || !sessionId || !tenantId || ctx.parentSessionId || sessionId.startsWith('subagent-')) return
    if (!enabled || signal?.aborted || !auth || auth.tenantId !== tenantId || (!auth.userId && auth.method !== 'none')) {
      this.invalidate(tenantId, sessionId)
      return
    }
    const scope = createHash('sha256').update(JSON.stringify([auth.method, auth.userId, auth.sessionId, auth.roles,
      ctx.agentId, ctx.workspaceDir, ctx.workspacePaths, ctx.toolProfile, ctx.managementKnowledgeScope, ctx.resourceScope,
      ctx.history.retainsArchive, model, ctx.resolvedModel?.connectionId, process.env.LLM_SUMMARIZE_MODEL])).digest('hex')
    this.prune()
    if (this.entries.get(session)?.scope !== scope || this.owners.has(session)) this.invalidate(tenantId, sessionId)
    const owner = Symbol()
    this.owners.set(session, owner)
    const valid = () => this.owners.get(session) === owner
    const abort = () => { if (valid()) this.invalidate(tenantId, sessionId) }
    signal?.addEventListener('abort', abort, { once: true })
    const clear = () => {
      if (!valid()) return
      this.entries.delete(session)
      if (this.active?.session === session) this.active.controller.abort()
    }
    return {
      clear,
      release: () => {
        signal?.removeEventListener('abort', abort)
        if (!valid()) return
        this.owners.delete(session)
        if (this.active?.session === session) this.active.controller.abort()
      },
      take: (key?: string) => {
        this.prune()
        const result = valid() ? this.entries.get(session)?.ready : undefined
        clear()
        return result && result.key === key ? result : undefined
      },
      takeReady: () => {
        this.prune()
        const result = valid() ? this.entries.get(session)?.ready : undefined
        if (!result?.preview?.anchor) return undefined
        clear()
        return result
      },
      start: (tokens: number, budget: number, id: string,
        prepare: (signal: AbortSignal) => Promise<{ key?: string; preview?: CompressionPreview; generate: () => Promise<string> } | undefined>,
        report: (reason: string) => void) => {
        this.prune()
        if (!valid() || this.active) return report('busy')
        const old = this.entries.get(session)
        if (old?.ready && tokens - old.tokens < budget * 0.05) return report('low_growth')
        if (old?.failures && this.now() - old.time < 60_000) return report('cooldown')
        const controller = new AbortController()
        this.active = { session, controller }
        const timeout = setTimeout(() => controller.abort(), preCompactTimeoutMs())
        timeout.unref()
        const current = () => valid() && !controller.signal.aborted
        const save = (entry: Entry) => {
          if (!current()) return
          this.entries.delete(session)
          this.entries.set(session, entry)
          this.prune()
        }
        void (async () => {
          let key = ''
          try {
            const input = await prepare(controller.signal)
            if (!current() || !input?.key) return report('unavailable')
            key = input.key
            if (old?.key === key && (old.ready || old.failures >= 2)) return report('duplicate')
            const text = (await input.generate()).trim()
            if (!current()) return report('cancelled')
            if (!text || Buffer.byteLength(text) > 4 * 1024 ** 2) throw new Error('Invalid summary')
            save({ scope, key, time: this.now(), tokens, failures: 0, ready: { key, id, text, preview: input.preview } })
            report('ready')
          } catch {
            if (current()) save({ scope, key, time: this.now(), tokens, failures: old?.key === key ? old.failures + 1 : 1 })
            report(current() ? 'failed' : 'cancelled')
          } finally {
            clearTimeout(timeout)
            this.active = undefined
          }
        })()
      },
    }
  }
}
