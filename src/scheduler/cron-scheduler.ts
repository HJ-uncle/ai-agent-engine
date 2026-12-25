import { updateFrozen } from '../runtime/update-gate.js'
import { CronStore, computeCronNextRun } from '../storage/cron/index.js'
import { CronRunStore, type CronAutomationRun } from '../storage/cron/runs.js'
import { CronValidationError } from './cron-schedule.js'
import { cronBaseUrl, dispatchCronRun, reconcileCronRuns, stopCronDeadlineTimers, stopCronOwnedRun } from './cron-dispatch.js'
import { isRequestAuthenticationRequired } from '../api/http/middleware.js'

const DEFAULT_MAX_CONCURRENCY = 3
const QUEUED_CONCURRENCY_GRACE_MS = 120_000
const PRUNE_INTERVAL_MS = 6 * 3_600_000

export function configuredCronMaxConcurrency(): number {
  const raw = Number(process.env.AETHER_CRON_MAX_CONCURRENCY)
  return Number.isSafeInteger(raw) && raw >= 1 && raw <= 32 ? raw : DEFAULT_MAX_CONCURRENCY
}

export class CronScheduler {
  private timer:ReturnType<typeof setInterval>|null=null
  private initialTimer:ReturnType<typeof setTimeout>|null=null
  private jitterTimers=new Set<ReturnType<typeof setTimeout>>()
  private lastPruneAt=0
  private pruning=false
  private store: Pick<CronStore, 'listEnabled'> & Partial<Pick<CronStore, 'getById'>>
  private runs: Pick<CronRunStore, 'get' | 'claimDue' | 'finishUnadmitted'> & Partial<Pick<CronRunStore, 'claimManual' | 'pruneHistory'>>
  private baseUrl:string
  private maxConcurrency:number
  private running=false
  private generation=0
  private activeJobs=new Map<string,{tenantId:string;controller:AbortController;completion:Promise<void>}>()
  private deferredDue=false
  private initialized=false
  private tick:Promise<void>|null=null
  private stopPromise: Promise<void> | null = null
  private stopping=false
  private failures:unknown[]=[]
  constructor(baseUrl?:string, private readonly dependencies: {
    store?: Pick<CronStore, 'listEnabled'> & Partial<Pick<CronStore, 'getById'>>
    runs?: Pick<CronRunStore, 'get' | 'claimDue' | 'finishUnadmitted'> & Partial<Pick<CronRunStore, 'claimManual' | 'pruneHistory'>>
    reconcile?: typeof reconcileCronRuns; dispatch?: typeof dispatchCronRun; stopOwned?: typeof stopCronOwnedRun
    maxConcurrency?: number
  } = {}) {
    this.baseUrl=baseUrl ?? cronBaseUrl(); this.store=dependencies.store ?? new CronStore(); this.runs=dependencies.runs ?? new CronRunStore()
    this.maxConcurrency=dependencies.maxConcurrency ?? configuredCronMaxConcurrency()
  }
  start() {
    if (this.running) return
    if (this.stopPromise) throw new Error('Cron scheduler cannot restart before owned shutdown finishes')
    if (this.failures.length) throw new Error('Cron scheduler prior cleanup is unknown')
    this.stopping=false
    this.running=true
    const tick=()=>{if(this.running) this.checkAndRun().catch(error=>console.error('[CronScheduler] tick error:',error))}
    this.initialTimer=setTimeout(()=>{this.initialTimer=null;if(!this.running)return;tick();this.timer=setInterval(tick,60000)},60000-Date.now()%60000)
  }
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.stopping=true;this.running=false;this.generation++;this.deferredDue=false
    stopCronDeadlineTimers()
    if(this.initialTimer){clearTimeout(this.initialTimer);this.initialTimer=null}
    if(this.timer){clearInterval(this.timer);this.timer=null}
    for (const handle of this.jitterTimers) clearTimeout(handle)
    this.jitterTimers.clear()
    if (!this.tick && this.activeJobs.size === 0 && this.failures.length===0) return Promise.resolve()
    const stopped = (async () => {
      const failures: unknown[] = [...this.failures]
      // A claim may be in progress. Its post-await generation fence must run
      // before we capture readers; otherwise a late dispatch escapes shutdown.
      try { await this.tick } catch (error) { failures.push(error) }
      const active = [...this.activeJobs.entries()]
      const results = await Promise.allSettled(active.map(async ([id, job]) => {
        let stopError: unknown
        try { await (this.dependencies.stopOwned ?? stopCronOwnedRun)(job.tenantId, id) }
        catch (error) { stopError = error }
        // Reader abort happens after durable-root cancel/join was attempted;
        // it is never the evidence that the durable task stopped.
        job.controller.abort(new Error('Cron scheduler stopped'))
        try { await job.completion } catch (error) { if (!stopError) stopError = error }
        if (stopError) throw stopError
      }))
      for (const result of results) if (result.status === 'rejected') failures.push(result.reason)
      if (failures.length) throw new AggregateError(failures, 'CRON_STOP_CLEANUP_UNKNOWN')
    })()
    this.stopPromise=stopped
    // An unknown join is sticky. A new timer generation cannot hide the old
    // owner/reader failure by overwriting its only shutdown promise.
    void stopped.then(()=>{if(this.stopPromise===stopped)this.stopPromise=null},()=>undefined)
    return stopped
  }
  hasActivity(): boolean { return !!this.tick || !!this.activeJobs.size || !!this.failures.length || this.stopping }
  isRunning(): boolean { return this.running && !this.stopping }
  async nudge(): Promise<void> {
    if (!this.running || this.stopping) return
    await this.checkAndRun()
  }
  async triggerManual(
    tenantId: string,
    jobId: string,
    options?: { validateTarget?: (job: Awaited<ReturnType<CronStore['getById']>> & object) => Promise<void> }
  ): Promise<CronAutomationRun | null> {
    if (this.stopping || updateFrozen()) throw new CronValidationError('引擎正在更新或停止，暂不支持立即运行。', 409, 'CRON_SCHEDULER_STOPPING')
    if (isRequestAuthenticationRequired()) throw new CronValidationError('Authenticated automation dispatch is not supported by this engine', 409, 'CRON_EXECUTION_UNSUPPORTED')
    if (tenantId !== 'default') throw new CronValidationError('Local automation cannot dispatch another tenant', 403, 'CRON_TENANT_UNSUPPORTED')
    const store = this.store.getById ? this.store : new CronStore()
    const job = await store.getById!(jobId, tenantId)
    if (!job) return null
    if (job.configuration.toolProfile === 'code') {
      throw new CronValidationError('请在自动化编辑器确认旧版工具范围变更后再试跑。', 409, 'CRON_TOOL_MIGRATION_REQUIRED')
    }
    if (options?.validateTarget) await options.validateTarget(job)
    const generation = this.generation
    const runs = this.runs.claimManual ? this.runs : new CronRunStore()
    const run = await runs.claimManual!(job)
    if (!run) return null
    if (generation !== this.generation || this.stopping) {
      await this.runs.finishUnadmitted(run.tenantId, run.id, 'cancelled', 'Scheduler stopped during manual claim; occurrence was not dispatched')
      throw new CronValidationError('引擎正在停止，本次试跑已取消。', 409, 'CRON_SCHEDULER_STOPPING')
    }
    this.fireJob(run).catch(error => console.error('[CronScheduler] manual dispatch failed:', error))
    return run
  }
  async checkAndRun():Promise<void> {
    if (updateFrozen()) return
    if(this.stopping)return this.stopPromise ?? Promise.resolve()
    if(this.tick)return this.tick
    const generation=this.generation
    const pending=this.check(generation).catch(error=>{this.failures.push(error);throw error}).finally(()=>{if(this.tick===pending)this.tick=null})
    this.tick=pending;return pending
  }
  private async check(generation:number) {
    await (this.dependencies.reconcile ?? reconcileCronRuns)({baseUrl:this.baseUrl,interruptClaims:!this.initialized,excludeClaims:new Set(this.activeJobs.keys())})
    this.initialized=true
    // A missing SSE end frame must not retain one reader per completed turn forever.
    for(const [id,active] of this.activeJobs) {
      const run=await this.runs.get(active.tenantId,id)
      if(!run || !['claimed','running'].includes(run.status))active.controller.abort(new Error('Cron viewer detached after persisted state changed'))
    }
    if(generation!==this.generation || isRequestAuthenticationRequired())return
    const now=Date.now()
    const minuteEnd=Math.floor(now/60000)*60000 + 60_000
    const wasDeferred=this.deferredDue
    this.deferredDue=false
    const enabledJobs=await this.store.listEnabled()
    // Sort earliest-due first for fair dispatch under concurrency caps.
    enabledJobs.sort((a,b)=>(a.nextRunAt??Number.MAX_SAFE_INTEGER)-(b.nextRunAt??Number.MAX_SAFE_INTEGER))
    const upcomingInMinute=new Set<number>()
    for(const job of enabledJobs) {
      if(generation!==this.generation)return
      if(job.nextRunAt==null)continue
      if(job.nextRunAt>now) {
        if (this.running && job.nextRunAt < minuteEnd) upcomingInMinute.add(job.nextRunAt)
        continue
      }
      if (this.activeJobs.size >= this.maxConcurrency) {
        this.deferredDue = true
        continue
      }
      // Advance from nominal schedule point when on-time so deterministic jitter never drifts.
      const nominalAnchor = Math.max(now, job.nextRunNominalAt ?? job.nextRunAt)
      const next = computeCronNextRun(job.id, job.configuration.schedule, nominalAnchor)
      const run=await this.runs.claimDue(job, job.nextRunAt, next.actualAt, now, {
        nextRunNominalAt: next.nominalAt,
        queuedGraceMs: wasDeferred ? QUEUED_CONCURRENCY_GRACE_MS : 0,
      })
      if (generation !== this.generation) {
        if (run?.status === 'claimed') await this.runs.finishUnadmitted(run.tenantId, run.id, 'cancelled', 'Scheduler stopped during claim; occurrence was not dispatched')
        return
      }
      if(run?.status==='claimed') this.fireJob(run).catch(error=>console.error('[CronScheduler] dispatch failed:',error))
    }
    if (this.running && generation === this.generation && !this.pruning && this.runs.pruneHistory
      && (this.lastPruneAt === 0 || now - this.lastPruneAt >= PRUNE_INTERVAL_MS)) {
      this.lastPruneAt = now
      this.pruning = true
      void this.runs.pruneHistory().catch(error => console.error('[CronScheduler] prune error:', error)).finally(() => { this.pruning = false })
    }
    if (this.running && generation === this.generation && upcomingInMinute.size > 0) {
      for (const targetTime of upcomingInMinute) {
        const delay = Math.max(50, targetTime - Date.now() + 20)
        const handle = setTimeout(() => {
          this.jitterTimers.delete(handle)
          if (this.running && generation === this.generation) {
            void this.checkAndRun().catch(error => console.error('[CronScheduler] jitter tick error:', error))
          }
        }, delay)
        handle.unref?.()
        this.jitterTimers.add(handle)
      }
    }
  }
  private fireJob(run:CronAutomationRun):Promise<void> {
    const prior=this.activeJobs.get(run.id)
    if(prior)return prior.completion
    const controller=new AbortController()
    const completion=Promise.resolve().then(async () => {
      await (this.dependencies.dispatch ?? dispatchCronRun)(run,{baseUrl:this.baseUrl,signal:controller.signal})
      if(this.activeJobs.get(run.id)?.controller===controller)this.activeJobs.delete(run.id)
      if(this.deferredDue && this.running && !this.stopping) {
        queueMicrotask(() => { void this.checkAndRun().catch(error => console.error('[CronScheduler] deferred dispatch error:', error)) })
      }
    })
    this.activeJobs.set(run.id,{tenantId:run.tenantId,controller,completion})
    return completion
  }
}
export const cronScheduler=new CronScheduler()
