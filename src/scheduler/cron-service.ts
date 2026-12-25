import { CronStore, updatedCronAgentId, validateCronFields, validateToolMigration, type CronJob, type CreateCronJobInput, type UpdateCronJobInput } from '../storage/cron/index.js'
import { SQLiteAgentStore } from '../storage/agent/index.js'
import { SessionStore } from '../storage/session/index.js'
import { workspaceManager } from '../workspace/manager.js'
import { probeGitRepoRoot, verifyGitBaseRef } from '../workspace/worktree-lifecycle.js'
import { isRequestAuthenticationRequired } from '../api/http/middleware.js'
import { CronValidationError, normalizeCronConfiguration, previewCronSchedule, type CronConfigurationV2, type CronMissedRunPolicy, type CronNotificationPolicy } from './cron-schedule.js'
import { resolveMainAgent } from '../core/builtin-agents.js'
import { recommendedAgentTools } from '../core/agent-management.js'

const record=(value:unknown):value is Record<string,unknown>=>Boolean(value && typeof value==='object' && !Array.isArray(value))
const fields=new Set(['name','description','cronExpr','message','sessionId','agentId','thinkingMode','timeoutSeconds','enabled','configuration','expectedRevision','confirmToolMigration'])
export interface CronCapabilities {
  version:2;executionSupported:boolean;reason?:'authenticated_dispatch_not_supported'
  schedules:Array<'once'|'interval'|'calendar'|'legacy'>;targets:Array<'session'|'standalone'|'workspace'>
  notificationPolicies:Array<CronNotificationPolicy>;overlapPolicy:'skip';missedRunPolicy:'skip';missedRunPolicies?:Array<CronMissedRunPolicy>
  manualRun:boolean;authEnabledDispatch:false;runHistory:boolean;ownedCancellation:boolean;persistentNotifications:boolean;workspacePathTarget?:boolean
  maxConcurrency?:number;jobMemory?:boolean;worktreeIsolation?:boolean;autoArchive?:boolean
}
export function cronCapabilities():CronCapabilities {
  const executionSupported=!isRequestAuthenticationRequired()
  return {version:2,executionSupported,...(!executionSupported?{reason:'authenticated_dispatch_not_supported' as const}:{}),
    schedules:['once','interval','calendar','legacy'],targets:['session','standalone','workspace'],notificationPolicies:['all_runs','on_alert','silent'],
    overlapPolicy:'skip',missedRunPolicy:'skip',missedRunPolicies:['skip','coalesce'],manualRun:true,authEnabledDispatch:false,
    runHistory:true,ownedCancellation:true,persistentNotifications:true,workspacePathTarget:true,maxConcurrency:Number(process.env.AETHER_CRON_MAX_CONCURRENCY)||3,jobMemory:true,worktreeIsolation:true,autoArchive:true}
}
function input(value:unknown,create:boolean):CreateCronJobInput|UpdateCronJobInput{
  if(!record(value))throw new CronValidationError('Cron configuration body must be an object')
  for(const key of Object.keys(value))if(!fields.has(key)||create&&(key==='expectedRevision'||key==='confirmToolMigration'))throw new CronValidationError('Unsupported cron field: '+key)
  if(create){for(const key of ['name','message'])if(typeof value[key]!=='string'||!String(value[key]).trim())throw new CronValidationError(key+' is required')}
  const normalized={...value,...(value.configuration!==undefined?{configuration:normalizeCronConfiguration(value.configuration)}:{})} as CreateCronJobInput|UpdateCronJobInput
  validateCronFields(normalized)
  return normalized
}
/** Both HTTP and AI tools pass through the same target and capability checks. */
export class CronService {
  constructor(private readonly store=new CronStore()){}
  private assertExecution(tenantId:string):void{
    if(isRequestAuthenticationRequired())throw new CronValidationError('Authenticated automation dispatch is not supported by this engine',409,'CRON_EXECUTION_UNSUPPORTED')
    if(tenantId!=='default')throw new CronValidationError('Local automation cannot dispatch another tenant',403,'CRON_TENANT_UNSUPPORTED')
  }
  private async validateTarget(
    tenantId:string,
    configuration:CronConfigurationV2,
    agentId?:string|null,
    options:{source?:'http'|'tool';callerSessionId?:string}={},
  ):Promise<void>{
    if(configuration.target.kind==='workspace'){
      let resolvedDir:string
      if('workspacePath' in configuration.target){
        try{
          resolvedDir=workspaceManager.validateAutomationWorkspacePath(tenantId,configuration.target.workspacePath,{
            requireExistingBinding:options.source==='tool',
            callerSessionId:options.callerSessionId,
          })
          configuration.target.workspacePath=resolvedDir
        }catch(error){
          const status=error instanceof Error && 'statusCode' in error && typeof error.statusCode==='number'?error.statusCode:400
          const code=error instanceof Error && 'code' in error && typeof error.code==='string'?error.code:'CRON_WORKSPACE_UNAVAILABLE'
          throw new CronValidationError(error instanceof Error?error.message:'Workspace directory is unavailable',status,code)
        }
      }else{
        try{
          const bound=workspaceManager.getBoundDirectory({tenantId,sessionId:configuration.target.sourceSessionId})
          if(!bound)throw new Error('Source session has no selected workspace')
          resolvedDir=bound
        }catch(error){throw new CronValidationError(error instanceof Error?error.message:'Source workspace is unavailable',400,'CRON_WORKSPACE_UNAVAILABLE')}
      }
      if(configuration.target.isolation==='worktree'){
        try{
          const repoRoot=await probeGitRepoRoot(resolvedDir)
          if(configuration.target.baseRef) await verifyGitBaseRef(repoRoot,configuration.target.baseRef)
        }catch(error){
          const status=error instanceof Error && 'statusCode' in error && typeof error.statusCode==='number'?error.statusCode:400
          const code=error instanceof Error && 'code' in error && typeof error.code==='string'?error.code:'CRON_WORKTREE_NOT_GIT_REPO'
          throw new CronValidationError(error instanceof Error?error.message:'Git worktree isolation requires a valid Git repository',status,code)
        }
      }
    }
    const available=(id:string)=>resolveMainAgent(id,tenantId,recommendedAgentTools,new SQLiteAgentStore())
    if(configuration.target.kind==='session'){
      const binding=await new SessionStore().getBinding(configuration.target.sessionId,tenantId)
      if(binding && agentId!==undefined && (binding.agentId??null)!==(agentId??null))throw new CronValidationError('The target session already has a fixed Agent; keep its binding',409,'CRON_AGENT_BINDING_CONFLICT')
      if(binding?.agentId && !await available(binding.agentId))throw new CronValidationError('The target session Agent is unavailable',400,'CRON_AGENT_UNAVAILABLE')
    }
    if(agentId && !await available(agentId))throw new CronValidationError('Agent is unavailable in this tenant',400,'CRON_AGENT_UNAVAILABLE')
  }
  async validateRunTarget(tenantId:string,configuration:CronConfigurationV2,agentId?:string|null):Promise<void>{
    await this.validateTarget(tenantId,configuration,agentId)
  }
  async prepareCreate(tenantId:string,raw:unknown,defaults:{sessionId?:string;source?:'http'|'tool'}={}):Promise<CreateCronJobInput>{
    const value=input(raw,true) as CreateCronJobInput
    // A paused configuration cannot dispatch. Keep its save path available when
    // execution is unsupported, matching the editor's explicit paused workflow.
    if(value.enabled!==false)this.assertExecution(tenantId)
    // The current conversation is the legacy tool default, never a fake v2 session.
    if(value.configuration===undefined && value.sessionId===undefined && defaults.sessionId)value.sessionId=defaults.sessionId
    const configuration=value.configuration??normalizeCronConfiguration({version:2,schedule:{kind:'legacy',expression:value.cronExpr,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone},
      target:{kind:'session',sessionId:value.sessionId},notificationPolicy:'all_runs',toolProfile:'general'})
    await this.validateTarget(tenantId,configuration,value.agentId,{source:defaults.source,callerSessionId:defaults.sessionId})
    return {...value,configuration}
  }
  async create(tenantId:string,raw:unknown,defaults:{sessionId?:string;source?:'http'|'tool'}={},preparedId?:string,signal?:AbortSignal):Promise<CronJob>{
    return this.store.create(tenantId,await this.prepareCreate(tenantId,raw,defaults),preparedId,signal)
  }
  async prepareUpdate(tenantId:string,id:string,raw:unknown,options:{sessionId?:string;source?:'http'|'tool'}={}):Promise<UpdateCronJobInput|null>{
    const value=input(raw,false) as UpdateCronJobInput
    const existing=await this.store.getById(id,tenantId)
    if(!existing)return null
    // Bind target/capability validation to the row actually read, not a caller's
    // guessed future revision that could match a later concurrent activation.
    if(value.expectedRevision!==undefined && value.expectedRevision!==existing.revision)
      throw new CronValidationError('Automation was modified; reload before saving',409,'CRON_REVISION_CONFLICT')
    validateToolMigration(existing,value)
    // Revalidate execution only when this mutation keeps or makes the plan live.
    // A draft save must not smuggle activation through an omitted enabled field.
    const remainsEnabled=value.enabled??existing.enabled
    if(remainsEnabled && (value.configuration!==undefined || value.enabled===true || value.agentId!==undefined || value.sessionId!==undefined || value.cronExpr!==undefined))this.assertExecution(tenantId)
    let configuration=value.configuration??existing.configuration
    if(!value.configuration && (value.sessionId!==undefined||value.cronExpr!==undefined)){
      if(configuration.schedule.kind!=='legacy'||configuration.target.kind!=='session')throw new CronValidationError('Use version 2 configuration to edit this automation',409,'CRON_CONFIGURATION_CONFLICT')
      configuration=normalizeCronConfiguration({...configuration,schedule:{...configuration.schedule,expression:value.cronExpr??configuration.schedule.expression},
        target:{kind:'session',sessionId:value.sessionId??configuration.target.sessionId}})
    }
    if(value.configuration!==undefined || value.enabled===true || value.agentId!==undefined || value.sessionId!==undefined)
      await this.validateTarget(tenantId, configuration, updatedCronAgentId(existing, configuration.target, value),{source:options.source,callerSessionId:options.sessionId})
    // Bind the validated target to this revision; a concurrent edit must be reviewed again.
    return {...value,...(value.configuration!==undefined?{configuration}:{}),expectedRevision:existing.revision}
  }
  async update(tenantId:string,id:string,raw:unknown,signal?:AbortSignal,options?:{sessionId?:string;source?:'http'|'tool'}):Promise<CronJob|null>{
    const prepared=await this.prepareUpdate(tenantId,id,raw,options)
    return prepared ? this.store.update(id,tenantId,prepared,signal) : null
  }
  async list(tenantId:string):Promise<CronJob[]>{return this.store.list(tenantId)}
  async get(tenantId:string,id:string):Promise<CronJob|null>{return this.store.getById(id,tenantId)}
  async delete(tenantId:string,id:string,expectedRevision?:number,signal?:AbortSignal):Promise<boolean>{return this.store.delete(id,tenantId,expectedRevision,signal)}
  preview(raw:unknown){
    if(!record(raw)||Object.keys(raw).some(key=>!['schedule','after','count'].includes(key)))throw new CronValidationError('Invalid schedule preview body')
    return previewCronSchedule(raw.schedule as Parameters<typeof previewCronSchedule>[0],raw.after as number|undefined,raw.count as number|undefined)
  }
}
export const cronService=new CronService()
