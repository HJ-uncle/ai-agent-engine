import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { Client } from '@libsql/client'
import { v4 as uuidv4 } from 'uuid'
import { getDb } from '../sqlite/db.js'
import { withCronWrite } from './runs.js'
import { throwIfAborted } from '../../core/utils/abort.js'
import {
  CronValidationError,
  cronJitterOffsetMs,
  localCronTimeZone,
  normalizeCronConfiguration,
  nextOccurrence,
  type CronConfigurationV2,
  type CronSchedule,
} from '../../scheduler/cron-schedule.js'
import { isValidReasoningEffort } from '../../core/model-capabilities/overrides.js'
import { deleteCronMemory } from '../../scheduler/cron-memory.js'

const jobP1Schemas = new WeakMap<Client, Promise<void>>()
export function ensureCronJobP1Schema(db: Client): Promise<void> {
  let pending = jobP1Schemas.get(db)
  if (!pending) {
    pending = (async () => {
      const columns = (await db.execute('PRAGMA table_info(cron_jobs)')).rows
      if (columns.length > 0 && !columns.some(column => column.name === 'next_run_nominal_at')) {
        await db.execute('ALTER TABLE cron_jobs ADD COLUMN next_run_nominal_at INTEGER')
      }
    })().catch(error => { jobP1Schemas.delete(db); throw error })
    jobP1Schemas.set(db, pending)
  }
  return pending
}

let cachedJitterSalt: { dir: string; value: string } | null = null
const ephemeralJitterSalt = randomBytes(16).toString('hex')

export function getCronJitterSalt(): string {
  const dataDir = process.env.DATA_DIR?.trim()
  if (!dataDir) return ephemeralJitterSalt
  const dir = dataDir.endsWith('.db') ? path.dirname(dataDir) : dataDir
  if (cachedJitterSalt?.dir === dir) return cachedJitterSalt.value
  const saltPath = path.join(dir, '.cron-jitter-salt')
  try {
    const existing = fs.readFileSync(saltPath, 'utf8').trim()
    if (existing.length >= 16) {
      cachedJitterSalt = { dir, value: existing }
      return existing
    }
  } catch { /* generate below */ }
  const created = randomBytes(16).toString('hex')
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(saltPath, created, { encoding: 'utf8', mode: 0o600 })
  } catch { /* non-fatal; keep in memory */ }
  cachedJitterSalt = { dir, value: created }
  return created
}

export function configuredCronJitterMaxMs(): number {
  const raw = process.env.AETHER_CRON_JITTER_MS
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed >= 0 ? Math.min(59_000, Math.floor(parsed)) : 0
  }
  // Keep deterministic minute-aligned timestamps in test runners unless explicitly configured.
  if (process.env.VITEST || process.env.NODE_ENV === 'test') return 0
  return 45_000
}

export function computeCronNextRun(
  jobId: string,
  schedule: CronSchedule,
  afterMs: number,
  options?: { salt?: string; maxJitterMs?: number },
): { nominalAt: number | null; actualAt: number | null } {
  const nominalAt = nextOccurrence(schedule, afterMs)
  if (nominalAt == null) return { nominalAt: null, actualAt: null }
  const maxJitterMs = options?.maxJitterMs ?? configuredCronJitterMaxMs()
  const offset = cronJitterOffsetMs(jobId, schedule, options?.salt ?? getCronJitterSalt(), maxJitterMs)
  return { nominalAt, actualAt: nominalAt + offset }
}

export const DEFAULT_CRON_TIMEOUT_SECONDS = 0
export function validCronTimeoutSeconds(value: unknown): value is number | null | undefined {
  return value == null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}
export type CronThinkingMode = boolean | string | null
export function validCronThinkingMode(value: unknown): value is CronThinkingMode | undefined {
  return value === undefined || value === null || typeof value === 'boolean' || isValidReasoningEffort(value)
}
export interface CronJob {
  id: string; tenantId: string; name: string; description?: string
  cronExpr: string | null; message: string; sessionId: string | null; agentId?: string
  thinkingMode?: CronThinkingMode; timeoutSeconds?: number | null; enabled: boolean
  configuration: CronConfigurationV2; revision: number; scheduleRevision: number
  lastRunAt?: number; nextRunAt?: number; nextRunNominalAt?: number; createdAt: number; updatedAt: number
}
export interface CreateCronJobInput {
  name: string; description?: string; cronExpr?: string; message: string; sessionId?: string; agentId?: string | null
  thinkingMode?: CronThinkingMode; timeoutSeconds?: number | null; enabled?: boolean; configuration?: CronConfigurationV2
}
export interface UpdateCronJobInput {
  name?: string; description?: string; cronExpr?: string; message?: string; sessionId?: string; agentId?: string | null
  thinkingMode?: CronThinkingMode; timeoutSeconds?: number | null; enabled?: boolean; configuration?: CronConfigurationV2; expectedRevision?: number; confirmToolMigration?: true
}
function requiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new CronValidationError(field+' must be a non-empty string')
  return value.trim()
}
export function validateCronFields(input: CreateCronJobInput | UpdateCronJobInput): void {
  if (!validCronTimeoutSeconds(input.timeoutSeconds)) throw new CronValidationError('Invalid timeoutSeconds: expected a non-negative integer or null')
  if (!validCronThinkingMode(input.thinkingMode)) throw new CronValidationError('Invalid thinkingMode')
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new CronValidationError('enabled must be boolean')
  for (const field of ['name','message','cronExpr','sessionId'] as const) if(input[field]!==undefined) requiredText(input[field],field)
  if(input.agentId!=null)requiredText(input.agentId,'agentId')
  if (input.description!==undefined && typeof input.description!=='string') throw new CronValidationError('description must be a string')
  if('expectedRevision' in input && input.expectedRevision!==undefined && (!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<1))throw new CronValidationError('expectedRevision must be a positive integer')
}
/** A new reuse target supplies its own binding. Explicit null still requires validation. */
export function updatedCronAgentId(job: CronJob, target: CronConfigurationV2['target'], input: UpdateCronJobInput): string | null | undefined {
  if (input.agentId !== undefined) return input.agentId
  const previous = job.configuration.target
  if (target.kind === 'session' && (previous.kind !== 'session' || target.sessionId !== previous.sessionId)) return undefined
  return job.agentId
}
/** Never broaden a saved tool scope as a side effect of editing or enabling a job. */
export function validateToolMigration(job: CronJob, input: UpdateCronJobInput): void {
  if (job.configuration.toolProfile !== 'code') {
    if (input.confirmToolMigration !== undefined) throw new CronValidationError('此计划无需确认旧版工具范围，请刷新后再保存。')
    return
  }
  if (input.enabled === false && Object.keys(input).every(key => key === 'enabled' || key === 'expectedRevision')) return
  if (input.confirmToolMigration !== true || input.configuration?.toolProfile !== 'general' ||
      input.enabled !== false || input.expectedRevision !== job.revision) {
    throw new CronValidationError('请在自动化编辑器确认旧版工具范围变更，保存为暂停后再恢复计划。', 409, 'CRON_TOOL_MIGRATION_REQUIRED')
  }
}
function legacyConfiguration(cronExpr: unknown, sessionId: unknown): CronConfigurationV2 {
  return normalizeCronConfiguration({version:2,schedule:{kind:'legacy',expression:requiredText(cronExpr,'cronExpr'),timeZone:localCronTimeZone()},
    target:{kind:'session',sessionId:requiredText(sessionId,'sessionId')},notificationPolicy:'all_runs',toolProfile:'general'})
}
function legacyColumns(configuration:CronConfigurationV2): {cronExpr:string|null;sessionId:string|null} {
  return {cronExpr:configuration.schedule.kind==='legacy'?configuration.schedule.expression:null,
    sessionId:configuration.target.kind==='session'?configuration.target.sessionId:null}
}
function configurationForCreate(input:CreateCronJobInput):CronConfigurationV2 {
  const configuration=input.configuration===undefined?legacyConfiguration(input.cronExpr,input.sessionId):normalizeCronConfiguration(input.configuration)
  const legacy=legacyColumns(configuration)
  if((input.cronExpr!==undefined && input.cronExpr!==legacy.cronExpr)||(input.sessionId!==undefined && input.sessionId!==legacy.sessionId))
    throw new CronValidationError('Legacy fields conflict with configuration',409,'CRON_CONFIGURATION_CONFLICT')
  return configuration
}
export function cronJobFromRow(row:Record<string,unknown>):CronJob {
  const configuration=row.configuration_json==null ? normalizeCronConfiguration({version:2,
    schedule:{kind:'legacy',expression:row.cron_expr,timeZone:localCronTimeZone()},target:{kind:'session',sessionId:row.session_id},
    notificationPolicy:'all_runs',toolProfile:'general'},{allowInvalidLegacy:true}) : normalizeCronConfiguration(JSON.parse(String(row.configuration_json)),{allowInvalidLegacy:true,fromStorage:true})
  // Keep the original record readable without scheduling it under a different tool scope.
  const legacyTools = configuration.toolProfile === 'code'
  return {id:String(row.id),tenantId:String(row.tenant_id),name:String(row.name),description:row.description==null?undefined:String(row.description),
    cronExpr:row.cron_expr==null?null:String(row.cron_expr),message:String(row.message),sessionId:row.session_id==null?null:String(row.session_id),
    agentId:row.agent_id==null?undefined:String(row.agent_id),thinkingMode:row.thinking_mode==null?undefined:JSON.parse(String(row.thinking_mode)) as CronThinkingMode,
    timeoutSeconds:row.timeout_seconds==null?null:Number(row.timeout_seconds),enabled:!legacyTools && Boolean(row.enabled),configuration,
    revision:Number(row.revision??1),scheduleRevision:Number(row.schedule_revision??1),lastRunAt:row.last_run_at==null?undefined:Number(row.last_run_at),
    nextRunAt:legacyTools || row.next_run_at==null?undefined:Number(row.next_run_at),
    nextRunNominalAt:legacyTools || row.next_run_nominal_at==null?undefined:Number(row.next_run_nominal_at),
    createdAt:Number(row.created_at),updatedAt:Number(row.updated_at)}
}
export class CronStore {
  private get db(){return getDb()}
  async create(tenantId:string,input:CreateCronJobInput,preparedId?:string,signal?:AbortSignal):Promise<CronJob> {
    throwIfAborted(signal)
    validateCronFields(input)
    await ensureCronJobP1Schema(this.db)
    const name=requiredText(input.name,'name'),message=requiredText(input.message,'message'),configuration=configurationForCreate(input)
    const id=preparedId??uuidv4(),now=Date.now(),enabled=input.enabled!==false,legacy=legacyColumns(configuration)
    const computed=enabled?computeCronNextRun(id,configuration.schedule,now):{nominalAt:null,actualAt:null}
    await withCronWrite(this.db,async tx=>{
      await tx.execute({sql:`INSERT INTO cron_jobs (id,tenant_id,name,description,cron_expr,message,session_id,agent_id,thinking_mode,timeout_seconds,enabled,created_at,updated_at,configuration_json,revision,schedule_revision,next_run_at,next_run_nominal_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,1,?,?)`,args:[id,tenantId,name,input.description??null,legacy.cronExpr,message,legacy.sessionId,input.agentId??null,
        input.thinkingMode==null?null:JSON.stringify(input.thinkingMode),input.timeoutSeconds??null,enabled?1:0,now,now,JSON.stringify(configuration),computed.actualAt,computed.nominalAt]})
    },signal)
    return (await this.getById(id,tenantId))!
  }
  async getById(id:string,tenantId:string):Promise<CronJob|null>{
    const result=await this.db.execute({sql:'SELECT * FROM cron_jobs WHERE id=? AND tenant_id=?',args:[id,tenantId]})
    return result.rows[0]?cronJobFromRow(result.rows[0]):null
  }
  async list(tenantId:string):Promise<CronJob[]>{return (await this.db.execute({sql:'SELECT * FROM cron_jobs WHERE tenant_id=? ORDER BY created_at DESC',args:[tenantId]})).rows.map(cronJobFromRow)}
  async listEnabled():Promise<CronJob[]>{return (await this.db.execute('SELECT * FROM cron_jobs WHERE enabled=1')).rows.map(cronJobFromRow).filter(job=>job.enabled)}
  async update(id:string,tenantId:string,input:UpdateCronJobInput,signal?:AbortSignal):Promise<CronJob|null>{
    throwIfAborted(signal)
    validateCronFields(input)
    await ensureCronJobP1Schema(this.db)
    if(input.expectedRevision!==undefined && (!Number.isSafeInteger(input.expectedRevision)||input.expectedRevision<1))throw new CronValidationError('expectedRevision must be a positive integer')
    return withCronWrite(this.db,async tx=>{
      const result=await tx.execute({sql:'SELECT * FROM cron_jobs WHERE id=? AND tenant_id=?',args:[id,tenantId]})
      if(!result.rows[0])return null
      const job=cronJobFromRow(result.rows[0])
      if(input.expectedRevision!==undefined && input.expectedRevision!==job.revision)throw new CronValidationError('Cron job was modified; reload before saving',409,'CRON_REVISION_CONFLICT')
      validateToolMigration(job,input)
      let configuration=job.configuration
      if(input.configuration!==undefined)configuration=configurationForCreate({...input,name:job.name,message:job.message,configuration:input.configuration})
      else if(input.cronExpr!==undefined || input.sessionId!==undefined){
        if(configuration.schedule.kind!=='legacy'||configuration.target.kind!=='session')throw new CronValidationError('Use version 2 configuration to edit this automation',409,'CRON_CONFIGURATION_CONFLICT')
        configuration=normalizeCronConfiguration({...configuration,schedule:{...configuration.schedule,expression:input.cronExpr??configuration.schedule.expression},
          target:{kind:'session',sessionId:input.sessionId??configuration.target.sessionId}})
      }
      const agentId = updatedCronAgentId(job, configuration.target, input) ?? null
      const enabled=input.enabled??job.enabled,scheduleChanged=JSON.stringify(configuration.schedule)!==JSON.stringify(job.configuration.schedule),enableChanged=enabled!==job.enabled
      const recomputed=(scheduleChanged||enableChanged)
        ? (enabled ? computeCronNextRun(job.id,configuration.schedule,Date.now()) : {nominalAt:null,actualAt:null})
        : {nominalAt:job.nextRunNominalAt??job.nextRunAt??null,actualAt:job.nextRunAt??null}
      const legacy=legacyColumns(configuration),thinking=input.thinkingMode!==undefined?input.thinkingMode:job.thinkingMode
      throwIfAborted(signal)
      await tx.execute({sql:`UPDATE cron_jobs SET name=?,description=?,cron_expr=?,message=?,session_id=?,agent_id=?,thinking_mode=?,timeout_seconds=?,enabled=?,updated_at=?,configuration_json=?,revision=?,schedule_revision=?,next_run_at=?,next_run_nominal_at=? WHERE id=? AND tenant_id=?`,args:[
        input.name?.trim()??job.name,input.description!==undefined?input.description:job.description??null,legacy.cronExpr,input.message?.trim()??job.message,legacy.sessionId,
        agentId,thinking==null?null:JSON.stringify(thinking),input.timeoutSeconds!==undefined?input.timeoutSeconds:job.timeoutSeconds??null,
        enabled?1:0,Date.now(),JSON.stringify(configuration),job.revision+1,job.scheduleRevision+(scheduleChanged||enableChanged?1:0),recomputed.actualAt,recomputed.nominalAt,id,tenantId]})
      const updated=await tx.execute({sql:'SELECT * FROM cron_jobs WHERE id=? AND tenant_id=?',args:[id,tenantId]})
      return cronJobFromRow(updated.rows[0])
    },signal)
  }
  async updateRuntime(id:string,lastRunAt:number,nextRunAt?:number|null):Promise<void>{
    await this.db.execute({sql:'UPDATE cron_jobs SET last_run_at=?,next_run_at=?,updated_at=? WHERE id=?',args:[lastRunAt,nextRunAt??null,Date.now(),id]})
  }
  async delete(id:string,tenantId:string,expectedRevision?:number,signal?:AbortSignal):Promise<boolean>{
    const deleted = await withCronWrite(this.db,async tx=>{
      if(expectedRevision!==undefined){
        const result=await tx.execute({sql:'SELECT revision FROM cron_jobs WHERE id=? AND tenant_id=?',args:[id,tenantId]})
        if(!result.rows[0])return false
        if(Number(result.rows[0].revision)!==expectedRevision)throw new CronValidationError('Automation was modified; reload before deleting',409,'CRON_REVISION_CONFLICT')
      }
      throwIfAborted(signal)
      return (await tx.execute({sql:'DELETE FROM cron_jobs WHERE id=? AND tenant_id=?',args:[id,tenantId]})).rowsAffected>0
    },signal)
    if (deleted) deleteCronMemory(tenantId, id)
    return deleted
  }
}
