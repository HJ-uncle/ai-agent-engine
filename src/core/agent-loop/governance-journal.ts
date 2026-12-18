import { createHash, randomUUID } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import type { Client } from '@libsql/client'
import type { AgentContext } from '../agent-context/index.js'
import { serviceForOwner } from '../collaboration/execution-owner.js'
import { ExecutionGovernor, type GovernanceMode } from './execution-governor.js'
import { ConsecutiveFailureGuard, ReadonlyLoopGuard } from './loop-guard.js'
import { interruptedEvidence, ToolProgressTracker } from './tool-progress.js'

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const invalid = () => new Error('治理检查点损坏或操作中断，无法安全继续。请核实上次操作结果后另开任务。')
// Reduce WAL pages per commit without deferring commits or changing SQLite durability.
// Legacy JSON remains readable. Bound decompression and never emit an unreadable row.
const maxPackedBytes = 4 * 1024 * 1024
function pack(json: string) {
  if (json.length < 4096 || Buffer.byteLength(json) > maxPackedBytes) return json
  const packed = 'z1:' + deflateRawSync(json, { level: 1 }).toString('base64')
  return packed.length < json.length ? packed : json
}
function unpack(payload: string) {
  if (!payload.startsWith('z1:')) return payload
  try {
    return inflateRawSync(Buffer.from(payload.slice(3), 'base64'), { maxOutputLength: maxPackedBytes }).toString('utf8')
  } catch { throw invalid() }
}
const schema = new WeakMap<Client, Promise<void>>()
function ensure(db: Client) {
  let ready = schema.get(db)
  if (!ready) {
    ready = (async () => {
      await db.execute(`CREATE TABLE IF NOT EXISTS execution_governance (
      identity TEXT PRIMARY KEY, revision TEXT NOT NULL, payload TEXT NOT NULL, checksum TEXT NOT NULL
    )`)
      const columns = { intent: 'TEXT', tenant_key: 'TEXT', session_key: 'TEXT', run_key: 'TEXT',
        updated_at: 'INTEGER', protected_state: 'INTEGER NOT NULL DEFAULT 1' }
      const known = async () => (await db.execute('PRAGMA table_info(execution_governance)')).rows.map(row => row.name)
      const present = await known()
      for (const [name, type] of Object.entries(columns)) {
        if (present.includes(name)) continue
        try { await db.execute('ALTER TABLE execution_governance ADD COLUMN ' + name + ' ' + type) }
        catch (error) { if (!(await known()).includes(name)) throw error }
      }
      await db.execute('CREATE INDEX IF NOT EXISTS governance_session ON execution_governance(tenant_key,session_key,run_key)')
    })().catch(error => { schema.delete(db); throw error })
    schema.set(db, ready)
  }
  return ready
}

// Preserve the v1 wire shape without running independent guards alongside the governor.
const emptyReads = new ReadonlyLoopGuard().checkpoint()
const emptyFailures = new ConsecutiveFailureGuard().checkpoint()
const prompts = {
  warn: '近期操作重复，请核对是否获得了新证据。',
  pause: '仅暂停重复操作。请重新规划，继续独立工作或改用其他方法。',
  replan: '请停止重复同一路径，改用可验证的新方法；等待任务时请使用阻塞等待。',
  verify: '有操作效果未确认。请逐项核实目标状态，只处理未完成的部分，不要直接重复执行。',
  reconciled: '请核对已有文件版本，跳过已完成的部分，仅按原权限和版本条件处理剩余部分。'
}
type Notice = keyof typeof prompts

/** Trusted engine storage only. Never restore from model messages or tool output. */
export class GovernanceJournal {
  readonly tracker: ToolProgressTracker
  governor: ExecutionGovernor
  round = 0
  logicalId: string
  private revision = ''
  private readonly ownership: string[]
  private readonly notices = new Map<Notice, string>()
  private readonly intents: ReturnType<typeof interruptedEvidence>[] = []
  queue(kind: Notice, text = prompts[kind]) {
    // Only the latest guidance is relevant; never hide unresolved effects behind a loop hint.
    if (kind !== 'verify' && this.notices.has('verify') && this.governor.unknownCount) return
    this.notices.clear()
    this.notices.set(kind, text)
  }
  warnings() { return [...this.notices.values()] }
  async delivered() {
    if (!this.notices.size) return
    this.notices.clear()
    await this.save()
  }
  private constructor(ctx: AgentContext, mode: GovernanceMode, private db: Client | undefined, private key: string) {
    this.ownership = [ctx.tenantId ?? '', ctx.sessionId, ctx.runId ?? ctx.rootRunId ?? ''].map(digest)
    this.logicalId = key
    this.governor = new ExecutionGovernor(mode)
    this.tracker = new ToolProgressTracker(call => ctx.tools.executionMode?.(call.name, call.args))
  }

  static async open(ctx: AgentContext, mode: GovernanceMode, resume: boolean,
    db = ctx.executionOwner ? serviceForOwner(ctx.executionOwner).db : undefined) {
    const identity = (id: string) => digest(JSON.stringify([ctx.tenantId, ctx.sessionId, ctx.runId ? 'child' : 'root', id]))
    const current = ctx.runId ?? ctx.rootRunId
    const journal = new GovernanceJournal(ctx, mode, current ? db : undefined, identity(current ?? 'local'))
    if (!db || !current) return journal
    await ensure(db)
    const prior = ctx.executionContinuation?.kind === 'child' ? ctx.executionContinuation.previousRunId : undefined
    const source = identity(prior ?? current)
    if (resume) {
      const { rows } = await db.execute({ sql: 'SELECT * FROM execution_governance WHERE identity=?', args: [source] })
      const row = rows[0]
      if (row) {
        const payload = String(row.payload)
        if (digest(source + payload + (row.intent ?? '')) !== row.checksum) throw invalid()
        const state = JSON.parse(unpack(payload))
        if (state?.version !== 1 || !Number.isSafeInteger(state.round) || state.round < 0 || typeof state.stop !== 'boolean'
          || typeof state.logicalId !== 'string' || !/^[a-f0-9]{64}$/.test(state.logicalId)) throw invalid()
        journal.logicalId = state.logicalId
        journal.round = state.round
        // v1 stop combined obsolete heuristics with explicit limits. Re-evaluate the live budget instead.
        journal.governor = ExecutionGovernor.restore(state.governor)
        if (state.notices !== undefined) {
          if (!Array.isArray(state.notices)) throw invalid()
          for (const kind of state.notices) {
            if (kind === 'failure' || kind === 'readonly') continue
            if (typeof kind !== 'string' || !Object.hasOwn(prompts, kind)) throw invalid()
            journal.queue(kind as Notice)
          }
        }
        if (row.intent != null) {
          journal.governor.restoreInterrupted(JSON.parse(String(row.intent)))
          journal.queue('verify')
        }
        new ReadonlyLoopGuard().restore(state.reads)
        new ConsecutiveFailureGuard().restore(state.failures)
        journal.tracker.restore(state.tracker)
        if (source === journal.key) {
          journal.revision = String(row.revision)
          // A validated, unchanged snapshot needs a new owner revision, not a second encoding.
          // Reconcile interrupted intents and migrate legacy ownership through the full save below.
          if (row.intent == null && row.tenant_key === journal.ownership[0] && row.session_key === journal.ownership[1]
            && row.run_key === journal.ownership[2] && row.protected_state === Number(journal.governor.unknownCount > 0)) {
            const next = randomUUID()
            const claim = await db.execute({
              sql: 'UPDATE execution_governance SET revision=?,updated_at=? WHERE identity=? AND revision=? AND intent IS NULL',
              args: [next, Date.now(), source, journal.revision],
            })
            if (claim.rowsAffected !== 1) throw invalid()
            journal.lastPayload = payload
            journal.revision = next
            return journal
          }
        }
      }
    }
    // Claim a new revision even on resume so a late previous writer cannot overwrite it.
    await journal.save()
    return journal
  }

  async begin(calls: Parameters<typeof interruptedEvidence>[0][]) {
    if (!this.db || !calls.length) return
    this.intents.push(...calls.map(interruptedEvidence))
    const intent = JSON.stringify(this.governor.interruptedCheckpoint(this.intents))
    const next = randomUUID()
    const result = await this.db.execute({
      sql: 'UPDATE execution_governance SET revision=?,intent=?,checksum=?,protected_state=1,updated_at=? WHERE identity=? AND revision=?',
      args: [next, intent, digest(this.key + this.lastPayload + intent), Date.now(), this.key, this.revision],
    })
    if (result.rowsAffected !== 1) throw invalid()
    this.revision = next
  }

  private lastPayload = ''
  async save() {
    if (!this.db) return
    const payload = pack(JSON.stringify({ version: 1, logicalId: this.logicalId, notices: [...this.notices.keys()],
      round: this.round, stop: this.tracker.failureBudgetReached(), governor: this.governor.checkpoint(), tracker: this.tracker.checkpoint(),
      reads: emptyReads, failures: emptyFailures }))
    const next = randomUUID()
    const args = [next, payload, digest(this.key + payload), ...this.ownership, Date.now(), Number(this.governor.unknownCount > 0), this.key]
    const result = await this.db.execute(this.revision ? {
      sql: 'UPDATE execution_governance SET intent=NULL,revision=?,payload=?,checksum=?,tenant_key=?,session_key=?,run_key=?,updated_at=?,protected_state=? WHERE identity=? AND revision=?',
      args: [...args, this.revision],
    } : { sql: 'INSERT OR IGNORE INTO execution_governance (revision,payload,checksum,tenant_key,session_key,run_key,updated_at,protected_state,identity) VALUES (?,?,?,?,?,?,?,?,?)', args })
    if (result.rowsAffected !== 1) throw new Error('治理检查点已由其他执行实例更新，已停止本次执行。')
    this.lastPayload = payload
    this.intents.length = 0
    this.revision = next
  }

  async clear() {
    if (this.db) await this.db.execute({ sql: 'DELETE FROM execution_governance WHERE identity=? AND revision=? AND protected_state=0 AND intent IS NULL', args: [this.key, this.revision] })
  }
}
