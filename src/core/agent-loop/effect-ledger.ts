import { z } from 'zod'
import type { ProgressEvidence } from './progress-types.js'

type Target = { scopeKey: string; beforeVersion?: string; afterVersion?: string }
type Pending = { remaining: Map<string, Target>; applied: Set<string> }
const uncertain = '操作效果尚未确认。请先逐项读取并核实目标状态，不要直接重试；无法确认时说明阻塞点。'
const confirmed = '本次未执行。目标状态已核实，只处理尚未完成的部分。'
const replan = '已核实当前文件版本，但旧操作效果尚未确认。不要重放旧操作；请按最新读取版本重新规划剩余修改。'
const hash = /^sha256:[0-9a-f]{64}$/

const id = z.string().regex(/^[a-f0-9]{32}$/)
const currentVersion = z.union([z.literal('missing'), z.string().regex(hash)])
const version = currentVersion.nullable()
function fileVersion(v?: string) { return v && (v === 'missing' || hash.test(v)) ? v : null }
const target = z.tuple([id, version, version])
// A final batch can cross the admission threshold. Reject oversized snapshots rather
// than truncating targets and silently allowing an unresolved write to replay.
export const effectState = z.object({
  pending: z.tuple([id, target.array().min(1).max(64), id.array().max(64)]).array().max(128)
    .refine(entries => new Set(entries.map(([key]) => key)).size === entries.length
      && entries.every(([, targets, applied]) => {
        const scopes = new Set(targets.map(([scope]) => scope))
        return scopes.size === targets.length && new Set([...scopes, ...applied]).size <= 64
      })),
  resolved: z.tuple([id, id.array().min(1).max(64)]).array().max(64),
  replan: z.tuple([id, z.tuple([id, currentVersion]).array().max(64)]).array().max(192).optional(),
}).strict()

// Conflict is not proof of either version. Keep the scope blocked rather than
// choosing the most recent expectation or discarding a partially verified sibling.
function mergeTargets(prior: Pending | undefined, remaining: Map<string, Target>, applied: string[] = []): Pending {
  if (prior) {
    for (const [scope, target] of prior.remaining) {
      const next = remaining.get(scope)
      if (!next) remaining.set(scope, target)
      else if (fileVersion(next.beforeVersion) !== fileVersion(target.beforeVersion)
        || fileVersion(next.afterVersion) !== fileVersion(target.afterVersion)) remaining.set(scope, { scopeKey: scope })
    }
  }
  return { remaining, applied: new Set([...(prior?.applied ?? []), ...applied]) }
}

/** Request-local reconciliation. A file read proves current state, not execution history. */
export class EffectLedger {
  private readonly pending = new Map<string, Pending>()
  private readonly resolved = new Map<string, Set<string>>()
  // Separate from applied: a third version proves neither success nor failure.
  private readonly replans = new Map<string, Map<string, string>>()
  get size() { return this.pending.size }

  checkpoint(): z.infer<typeof effectState> {
    return {
      pending: Array.from(this.pending, ([key, entry]) => [key,
        Array.from(entry.remaining, ([scope, t]) => [scope, fileVersion(t.beforeVersion), fileVersion(t.afterVersion)]),
        [...entry.applied]]),
      resolved: Array.from(this.resolved, ([key, scopes]) => [key, [...scopes]]),
      replan: Array.from(this.replans, ([key, files]) => [key, [...files]]),
    }
  }

  restore(state: z.infer<typeof effectState>) {
    this.pending.clear()
    this.resolved.clear()
    this.replans.clear()
    for (const [key, files] of state.replan ?? []) this.replans.set(key, new Map(files))
    this.mergePending(state.pending)
    for (const [key, scopes] of state.resolved) this.resolved.set(key, new Set(scopes))
  }

  // Stage the whole merge. A capacity failure must leave the existing ledger
  // intact, and recovery must not replace an earlier unresolved operation.
  mergePending(entries: z.infer<typeof effectState>['pending']) {
    const staged = new Map(this.pending)
    for (const [key, targets, applied] of entries) {
      const remaining = new Map<string, Target>()
      for (const [scopeKey, before, after] of targets) {
        remaining.set(scopeKey, { scopeKey, beforeVersion: before ?? undefined, afterVersion: after ?? undefined })
      }
      const entry = mergeTargets(staged.get(key), remaining, applied)
      if (new Set([...entry.remaining.keys(), ...entry.applied]).size > 64) {
        throw new Error('Too many pending effect targets')
      }
      staged.set(key, entry)
    }
    if (staged.size > 128) throw new Error('Too many pending effects')
    for (const [key, entry] of staged) this.pending.set(key, entry)
  }
  needsRead(scope: string) {
    for (const files of this.replans.values()) if (files.has(scope)) return true
    for (const entry of this.pending.values()) if (entry.remaining.has(scope)) return true
    return false
  }

  admission(key: { operationKey: string; mutationScopes?: readonly string[]; mutationVersions?: readonly (string | undefined)[] }): string | undefined {
    if (this.pending.has(key.operationKey)) return '本次未执行。' + uncertain
    if (this.replans.has(key.operationKey)) return '本次未执行。' + replan
    if (this.resolved.has(key.operationKey)) return confirmed
    for (const [i, scope] of (key.mutationScopes ?? []).entries()) {
      for (const files of this.replans.values()) {
        if (files.has(scope) && files.get(scope) !== key.mutationVersions?.[i]) return '本次未执行。' + replan
      }
      for (const entry of this.pending.values()) {
        if (entry.remaining.has(scope)) return '本次未执行。' + uncertain
        if (entry.applied.has(scope)) return confirmed
      }
    }
  }

  observe(items: readonly ProgressEvidence[]): string | undefined {
    if (!this.size && !this.replans.size && !this.resolved.size && !items.some(e => e.unknownEffect)) return
    const reads = new Map<string, Set<string>>()
    for (const item of items) {
      if (item.kind === 'progress' && !item.unknownEffect && !item.blocked && !item.errorFingerprint) {
        // A successful replan retires the version fence, not the old operation key.
        if (item.effect === 'mutation') for (const files of this.replans.values()) {
          for (const scope of item.mutationScopes ?? [item.scopeKey]) files.delete(scope)
        }
        for (const [key, scopes] of this.resolved) {
          if ((item.mutationScopes ?? [item.scopeKey]).some(scope => scopes.has(scope))) this.resolved.delete(key)
        }
      }
      if (item.toolName !== 'read_file' || item.effect !== 'readonly' || item.blocked || item.unknownEffect
        || !item.afterVersion || (item.kind !== 'evidence' && item.kind !== 'no_progress')) continue
      // ENOENT remains a failed tool call. Only a trusted single-file receipt
      // can prove absence; neither an error message nor a bare sentinel can.
      if (item.afterVersion === 'missing') {
        if (item.verifiedMissing !== true) continue
      } else if (item.errorFingerprint || item.verifiedMissing || !hash.test(item.afterVersion)) continue
      const versions = reads.get(item.scopeKey) ?? new Set<string>()
      versions.add(item.afterVersion)
      reads.set(item.scopeKey, versions)
    }
    for (const files of this.replans.values()) {
      for (const scope of files.keys()) {
        const versions = reads.get(scope)
        if (versions?.size === 1) files.set(scope, [...versions][0])
      }
    }
    let applied = false, unchanged = false, changed = false
    for (const [operation, pending] of this.pending) {
      for (const [scope, target] of pending.remaining) {
        const versions = reads.get(scope)
        // A versionless target may be an external intent or conflicting recovery data.
        if (versions?.size !== 1 || !(fileVersion(target.beforeVersion) || fileVersion(target.afterVersion))) continue
        if (target.afterVersion && versions.has(target.afterVersion)) {
          pending.applied.add(scope)
          applied = true
        } else if (target.beforeVersion && versions.has(target.beforeVersion)) {
          unchanged = true
        } else {
          const files = this.replans.get(operation) ?? new Map<string, string>()
          if ((!this.replans.has(operation) && this.replans.size >= 192) || files.size >= 64) continue
          files.set(scope, [...versions][0])
          this.replans.set(operation, files)
          changed = true
        }
        pending.remaining.delete(scope)
      }
      if (!pending.remaining.size) {
        this.pending.delete(operation)
        if (pending.applied.size) {
          if (this.resolved.size >= 64) this.resolved.delete(this.resolved.keys().next().value!)
          this.resolved.set(operation, pending.applied)
        }
      }
    }
    const hadPending = this.size > 0
    // Never let a sibling read (possibly earlier or concurrent) clear a new uncertainty.
    for (const item of items) {
      if (!item.unknownEffect) continue
      const targets = item.effect === 'mutation' ? item.reconciliation ?? [item] : [{ scopeKey: item.scopeKey }]
      const remaining = new Map<string, Target>()
      for (const target of targets) remaining.set(target.scopeKey, remaining.has(target.scopeKey) ? { scopeKey: target.scopeKey } : target)
      for (const scope of item.mutationScopes ?? []) if (!remaining.has(scope)) remaining.set(scope, { scopeKey: scope })
      if (!remaining.size) remaining.set(item.scopeKey, { scopeKey: item.scopeKey })
      this.pending.set(item.operationKey, mergeTargets(this.pending.get(item.operationKey), remaining))
    }
    return [changed && replan, applied && '已核实达到目标版本的文件，不要重复写入。',
      unchanged && '仍为原版本的文件可按原权限和版本条件单独重新申请执行。',
      !hadPending && this.size > 0 && uncertain].filter(Boolean).join('') || undefined
  }
}
