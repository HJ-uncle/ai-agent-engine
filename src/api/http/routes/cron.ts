import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { AuthContext } from '../../../auth/types.js'
import { CronValidationError } from '../../../scheduler/cron-schedule.js'
import { cronService, cronCapabilities } from '../../../scheduler/cron-service.js'
import { cronScheduler } from '../../../scheduler/cron-scheduler.js'
import { onCronNotificationCreated, onCronRunUpdated } from '../../../scheduler/cron-events.js'
import { deleteCronMemory, readCronMemory } from '../../../scheduler/cron-memory.js'
import { removeRunWorktree } from '../../../workspace/worktree-lifecycle.js'
import { cancelCronRun } from '../../../scheduler/cron-dispatch.js'
import { CronRunStore } from '../../../storage/cron/runs.js'
import { isRequestAuthenticationRequired } from '../middleware.js'
import { success, fail, paginateArray } from '../response.js'

const runs=new CronRunStore()
function tenant(request:FastifyRequest):string{
  const context=(request as FastifyRequest&{authContext?:AuthContext}).authContext
  if(context?.tenantId)return context.tenantId
  if(isRequestAuthenticationRequired())throw new CronValidationError('Authentication required',401,'CRON_AUTHENTICATION_REQUIRED')
  return 'default'
}
function limit(value:unknown):number|undefined{
  if(value===undefined)return undefined
  if(typeof value!=='string' || !/^[1-9]\d*$/.test(value) || Number(value)>100)throw new CronValidationError('limit must be from 1 to 100')
  return Number(value)
}
function cursor(value:unknown):string|undefined{
  if(value===undefined)return undefined
  if(typeof value!=='string'||!value||value.length>1024)throw new CronValidationError('Invalid cursor')
  return value
}
function errorResponse(error:unknown){
  if(error instanceof RangeError)return fail(40001,error.message)
  if(error instanceof CronValidationError)return fail(error.statusCode===400?40001:error.statusCode===409?40900:error.statusCode===403?40300:40100,error.message)
  if(error instanceof Error && 'statusCode' in error && Number(error.statusCode)<500)return fail(Number(error.statusCode)*100,error.message)
  throw error
}
const protect=<T>(action:()=>Promise<T>)=>action().catch(error=>errorResponse(error))
export async function cronRoutes(fastify:FastifyInstance){
  fastify.get('/cron/capabilities',async()=>success(cronCapabilities()))
  fastify.get('/cron/runtime/status',async request=>protect(async()=>{
    const status=await runs.getRuntimeStatus(tenant(request))
    return success({schedulerRunning:cronScheduler.isRunning(),...status})
  }))
  fastify.post('/cron/runtime/nudge',async request=>protect(async()=>{
    tenant(request)
    await cronScheduler.nudge()
    return success({nudged:true,schedulerRunning:cronScheduler.isRunning()})
  }))
  fastify.get('/cron/events',async(request,reply)=>{
    let tenantId:string
    try{tenantId=tenant(request)}catch(error){return errorResponse(error)}
    reply.hijack()
    reply.raw.writeHead(200,{
      'Content-Type':'text/event-stream',
      'Cache-Control':'no-cache, no-transform',
      Connection:'keep-alive',
    })
    const send=(event:string,data:unknown)=>{
      if(reply.raw.writableEnded||reply.raw.destroyed)return
      try{reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)}catch{/* client disconnected */}
    }
    send('ready',{schedulerRunning:cronScheduler.isRunning()})
    const offRun=onCronRunUpdated(event=>{
      if(event.tenantId!==tenantId)return
      send('cron.run.updated',{
        runId:event.runId,jobId:event.jobId,jobName:event.jobName,status:event.status,
        triggerKind:event.triggerKind,sessionId:event.sessionId,
        ...(event.rootRunId?{rootRunId:event.rootRunId}:{}),
        ...(event.archivedAt!==undefined?{archivedAt:event.archivedAt}:{}),
        updatedAt:event.updatedAt,
      })
    })
    const offNotify=onCronNotificationCreated(event=>{
      if(event.tenantId!==tenantId)return
      send('cron.notification.created',{notification:event.notification,unreadCount:event.unreadCount})
    })
    const heartbeat=setInterval(()=>{
      if(reply.raw.writableEnded||reply.raw.destroyed)return
      try{reply.raw.write(': keepalive\n\n')}catch{/* ignore */}
    },25_000)
    heartbeat.unref?.()
    const cleanup=()=>{
      clearInterval(heartbeat)
      offRun()
      offNotify()
    }
    request.raw.on('close',cleanup)
    request.raw.on('error',cleanup)
  })
  fastify.post<{Body:unknown}>('/cron/preview',async request=>{
    try{return success(cronService.preview(request.body))}catch(error){return errorResponse(error)}
  })
  fastify.get<{Querystring:{current?:number;pageSize?:number}}>('/cron',async request=>protect(async()=>paginateArray(await cronService.list(tenant(request)),request.query.current,request.query.pageSize)))
  fastify.post<{Body:unknown}>('/cron',async request=>protect(async()=>success(await cronService.create(tenant(request),request.body))))
  fastify.get<{Querystring:{cursor?:string;limit?:string;unreadOnly?:string}}>('/cron/notifications',async request=>protect(async()=>{
    const unread=request.query.unreadOnly
    if(unread!==undefined && unread!=='true'&&unread!=='false')throw new CronValidationError('unreadOnly must be true or false')
    return success(await runs.listNotifications(tenant(request),{cursor:cursor(request.query.cursor),limit:limit(request.query.limit),unreadOnly:unread==='true'}))
  }))
  fastify.post<{Params:{id:string}}>('/cron/notifications/:id/read',async request=>protect(async()=>{
    const notification=await runs.readNotification(tenant(request),request.params.id)
    return notification?success(notification):fail(40400,'Notification not found')
  }))
  fastify.get<{Params:{runId:string}}>('/cron/runs/:runId',async request=>protect(async()=>{
    const run=await runs.get(tenant(request),request.params.runId)
    return run?success(run):fail(40400,'Automation run not found')
  }))
  fastify.post<{Params:{runId:string}}>('/cron/runs/:runId/cancel',async request=>protect(async()=>{
    const run=await cancelCronRun(tenant(request),request.params.runId)
    return run?success(run):fail(40400,'Automation run not found')
  }))
  fastify.post<{Params:{runId:string};Body:{deleteBranch?:boolean}|undefined}>('/cron/runs/:runId/cleanup-worktree',async request=>protect(async()=>{
    const tenantId=tenant(request)
    const run=await runs.get(tenantId,request.params.runId)
    if(!run)return fail(40400,'Automation run not found')
    if(['claimed','running','waiting'].includes(run.status)){
      throw new CronValidationError('运行尚未结束，无法清理正在使用的 Git Worktree。',409,'CRON_WORKTREE_BUSY')
    }
    if(!run.worktreePath)return success(run)
    const deleteBranch=Boolean(request.body && typeof request.body==='object' && request.body.deleteBranch)
    const removed=await removeRunWorktree(run.worktreePath,{branch:run.worktreeBranch,deleteBranch})
    const updated=await runs.updateWorktree(tenantId,run.id,{
      worktreeState:removed.removed?'cleaned':'cleanup_failed',
      ...(removed.removed && deleteBranch ? { worktreeBranch: '' } : {}),
    })
    if(!removed.removed)throw new CronValidationError(`清理 Worktree 失败（可能存在文件占用）：${removed.error ?? '未知错误'}`,409,'CRON_WORKTREE_CLEANUP_FAILED')
    return success(updated ?? run)
  }))
  fastify.post<{Params:{runId:string};Body:{cleanupWorktree?:boolean;deleteBranch?:boolean}|undefined}>('/cron/runs/:runId/archive',async request=>protect(async()=>{
    const tenantId=tenant(request)
    const run=await runs.get(tenantId,request.params.runId)
    if(!run)return fail(40400,'Automation run not found')
    if(['claimed','running','waiting'].includes(run.status)){
      throw new CronValidationError('运行尚未结束，无法归档。',409,'CRON_RUN_ACTIVE')
    }
    const body=request.body && typeof request.body==='object'?request.body:{}
    if(body.cleanupWorktree && run.worktreePath && run.worktreeState !== 'cleaned'){
      const removed=await removeRunWorktree(run.worktreePath,{branch:run.worktreeBranch,deleteBranch:Boolean(body.deleteBranch)})
      await runs.updateWorktree(tenantId,run.id,{
        worktreeState:removed.removed?'cleaned':'cleanup_failed',
        ...(removed.removed && body.deleteBranch ? { worktreeBranch: '' } : {}),
      })
    }
    const archived=await runs.archiveRun(tenantId,run.id,'manual')
    return archived?success(archived):fail(40400,'Automation run not found')
  }))
  fastify.post<{Params:{runId:string}}>('/cron/runs/:runId/unarchive',async request=>protect(async()=>{
    const restored=await runs.unarchiveRun(tenant(request),request.params.runId)
    return restored?success(restored):fail(40400,'Automation run not found')
  }))
  fastify.get<{Params:{id:string};Querystring:{cursor?:string;limit?:string;includeArchived?:string}}>('/cron/:id/runs',async request=>protect(async()=>{
    const includeArchived=request.query.includeArchived==='false'?false:true
    return success(await runs.listByJob(tenant(request),request.params.id,{cursor:cursor(request.query.cursor),limit:limit(request.query.limit),includeArchived}))
  }))
  fastify.get<{Params:{id:string}}>('/cron/:id/memory',async request=>protect(async()=>{
    const tenantId=tenant(request)
    const job=await cronService.get(tenantId,request.params.id)
    if(!job)return fail(40400,'Cron job not found')
    return success(readCronMemory(tenantId,job.id))
  }))
  fastify.delete<{Params:{id:string}}>('/cron/:id/memory',async request=>protect(async()=>{
    const tenantId=tenant(request)
    const job=await cronService.get(tenantId,request.params.id)
    if(!job)return fail(40400,'Cron job not found')
    return success({cleared:deleteCronMemory(tenantId,job.id)})
  }))
  fastify.get<{Params:{id:string}}>('/cron/:id',async request=>protect(async()=>{
    const job=await cronService.get(tenant(request),request.params.id)
    return job?success(job):fail(40400,'Cron job not found')
  }))
  fastify.put<{Params:{id:string};Body:unknown}>('/cron/:id',async request=>protect(async()=>{
    const job=await cronService.update(tenant(request),request.params.id,request.body)
    return job?success(job):fail(40400,'Cron job not found')
  }))
  fastify.delete<{Params:{id:string}}>('/cron/:id',async request=>protect(async()=>await cronService.delete(tenant(request),request.params.id)?success({deleted:true}):fail(40400,'Cron job not found')))
  fastify.post<{Params:{id:string}}>('/cron/:id/run',async request=>protect(async()=>{
    const tenantId=tenant(request)
    const run=await cronScheduler.triggerManual(tenantId,request.params.id,{
      validateTarget:job=>cronService.validateRunTarget(tenantId,job.configuration,job.agentId)
    })
    return run?success(run):fail(40400,'Cron job not found')
  }))
  for(const enabled of [true,false])fastify.post<{Params:{id:string}}>('/cron/:id/'+(enabled?'enable':'disable'),async request=>protect(async()=>{
    const job=await cronService.update(tenant(request),request.params.id,{enabled})
    return job?success(job):fail(40400,'Cron job not found')
  }))
}
