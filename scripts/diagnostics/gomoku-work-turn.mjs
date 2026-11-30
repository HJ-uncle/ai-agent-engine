import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
import { createHash, randomUUID } from 'node:crypto'
import { consumeSSE } from '../longrun/project-driver.mjs'

/** One real Work user message, one admission key, never re-POST an ambiguous or rejected turn. */
export async function workTurn(host, { sessionId, message, agentId, workspace, timeoutMs, label }) {
  const { api, base, headers, modelId, canonical, record, signal } = host
  const ctx = await api('GET', '/chat/admission/context?sessionId=' + encodeURIComponent(sessionId))
  const body = { sessionId, message, model: modelId, subagentModel: modelId, utilityModel: modelId,
    thinkingMode: 'low', toolkits: [], workspacePaths: workspace ? [workspace] : [], ...(agentId ? { agentId } : {}) }
  const selector = { protocolVersion: 1, namespace: ctx.namespace, owner: 'work', predecessor: ctx.predecessor }
  const bodyDigest = createHash('sha256').update(canonical({ selector, transport: ctx.transport, body })).digest('hex')
  const requestKey = randomUUID(); body.admission = { ...selector, requestKey, bodyDigest }
  const started = Date.now(), out = { label, sessionId, agentId, requestKey, bodyDigest, message, startedAt: new Date(started).toISOString(), tools: {}, toolErrors: 0, outputChars: 0 }
  record('activity.jsonl', { at: out.startedAt, event: 'dispatch', label, sessionId, agentId, requestKey, message })
  const ctrl = new AbortController(), timeout = setTimeout(() => ctrl.abort('turn deadline'), timeoutMs)
  const starts = new Set(), ends = new Set(); let run, fault
  const terminal = status => ['succeeded','failed','cancelled','interrupted'].includes(status)
  const getStatus = () => api('GET','/chat/status?sessionId='+encodeURIComponent(sessionId))
  const statusFor = async rootId => {
    for(let n=0;n<25;n++) { const state=await getStatus();if(state.run?.runId===rootId && (terminal(state.run.status)||state.run.status==='waiting' && state.run.pending?.some(x=>x.status==='pending')))return state.run;await sleep(125) }
    return (await getStatus()).run
  }
  let receipt
  try {
    let nextBody=body; const answered=new Set()
    for(;;) {
      const viewer=new AbortController();let interaction=false
      const response=await fetch(base+'/chat',{method:'POST',headers:headers(),body:JSON.stringify(nextBody),signal:AbortSignal.any([signal,ctrl.signal,viewer.signal])})
      out.http=response.status
      if(!response.ok || !response.headers.get('content-type')?.includes('text/event-stream'))throw Error(`Chat HTTP ${response.status}: ${(await response.text()).slice(0,400)}`)
      try { await consumeSSE(response.body,({data})=>{
      if (data.run) run = data.run
      if (typeof data.content === 'string') out.outputChars += data.content.length
      const tool = data.toolStart ?? data.toolCall, receipt = data.toolResult ?? data.toolEnd
      const item = tool ?? receipt, id = item?.toolCallId ?? item?.id
      const seen = tool ? starts : ends
      if (item && id && !seen.has(id)) {
        seen.add(id); const name=item.toolName ?? item.name ?? 'unknown'; let args=item.args
        if(typeof args==='string'){try{args=JSON.parse(args)}catch{args={}}}
        if(tool)out.tools[name]=(out.tools[name]??0)+1
        if(receipt?.success===false)out.toolErrors++
        let cmd
        if(name==='execute_cmd' && typeof args?.command==='string') cmd={program:args.command,args:Array.isArray(args.args)?args.args.map(v=>String(v).slice(0,160)).slice(0,10):[],cwd:args.cwd}
        record('activity.jsonl',{at:new Date().toISOString(),sessionId,label,event:tool?'tool':'receipt',id,name,success:receipt?.success,path:args?.path,cmd,
          ...(receipt?.success===false?{diagnostic:String(receipt.error??receipt.output??'').slice(0,350)}:{}),
          ...(receipt&&cmd?{commandResult:String(receipt.output??'').slice(-500)}:{})})
      }
      if (data.error) out.streamError = String(data.error?.message ?? data.error).slice(0,400)
        if(data.permissionRequest || data.run?.status==='waiting') {interaction=true;viewer.abort('detach waiting viewer')}
      }) } catch(error){if(!viewer.signal.aborted)throw error}
      receipt??=await api('POST','/chat/admission/receipt',{sessionId,namespace:ctx.namespace,requestKey,bodyDigest});if(receipt.status!=='accepted')throw Error('missing durable receipt')
      run=await statusFor(receipt.receipt.rootRunId)
      if(terminal(run?.status))break
      const pending=run?.pending?.find(x=>x.status==='pending'&&!answered.has(x.requestId))
      if(!pending||!workspace||run.status!=='waiting'||answered.size>=6) {out.pending=interaction?'requires review':undefined;break}
      // A denied command stays denied. Approval is NEVER inferred from role, tool name or prefix.
      const identity={sessionId,runId:run.runId,requestId:pending.requestId,toolCallId:pending.toolCallId,name:pending.toolName,args:pending.args}
      const digest=createHash('sha256').update(canonical(identity)).digest('hex'), key=`reviews/${digest}`
      host.save(key+'.json',{...identity,digest,kind:pending.kind,question:pending.question,options:pending.options,displaySummary:pending.displaySummary,openedAt:new Date().toISOString()})
      let output='rejected',source='default-deny'
      if(pending.kind==='ask' && pending.toolName==='ask_user') {output='仅按已确认的五子棋 PRD 推进；未确定的产品决策交给产品经理，不作额外授权，不代表验收通过。';source='brief'}
      else {
        const file=path.join(host.root,key+'.decision.json')
        for(let n=0;n<12&&!signal.aborted&&!ctrl.signal.aborted;n++){if(fs.existsSync(file)){const d=JSON.parse(fs.readFileSync(file,'utf8'));if(d.digest===digest && ['approved','rejected'].includes(d.output) && !(d.output==='approved'&&pending.displaySummary)){output=d.output;source='reviewed-exact-payload'}break}await sleep(1000)}
      }
      const current=await getStatus();const fresh=current.run?.pending?.find(x=>x.requestId===pending.requestId && x.status==='pending');
      if(current.run?.runId!==run.runId||!fresh||fresh.toolCallId!==pending.toolCallId||fresh.toolName!==pending.toolName||canonical(fresh.args)!==canonical(pending.args))throw Error('Pending selection changed; no response sent')
      host.record('review-decisions.jsonl',{at:new Date().toISOString(),label,sessionId,runId:run.runId,requestId:pending.requestId,digest,source,output});answered.add(pending.requestId)
      nextBody={sessionId,toolResponse:{runId:run.runId,requestId:pending.requestId,toolCallId:pending.toolCallId,name:pending.toolName,output}}
    }
  } catch (error) {fault=String(ctrl.signal.reason??error.message).slice(0,500)} finally {clearTimeout(timeout)}
  receipt??=await api('POST','/chat/admission/receipt',{sessionId,namespace:ctx.namespace,requestKey,bodyDigest})
  if (receipt.status !== 'accepted') throw new Error(`${label}: no durable receipt; ${fault ?? out.streamError ?? ''}`)
  const rootId = receipt.receipt.rootRunId
  let snap = await api('GET', '/chat/status?sessionId='+encodeURIComponent(sessionId))
  run = snap.run?.runId === rootId ? snap.run : receipt.run
  if (!['succeeded','failed','cancelled','interrupted'].includes(run?.status)) {
    // Cancel only the run owned by this receipt. Never auto-approve a pending interaction.
    await api('POST','/chat/cancel',{sessionId,runId:rootId})
    for(let i=0;i<25;i++){ snap = await api('GET','/chat/status?sessionId='+encodeURIComponent(sessionId)); if(snap.run?.runId===rootId) run=snap.run; if(['succeeded','failed','cancelled','interrupted'].includes(run?.status))break; await new Promise(r=>setTimeout(r,250)) }
  }
  Object.assign(out,{runId:rootId, turnId:receipt.receipt.turnId,status:run?.status,stopReason:run?.stopReason,errorCode:run?.error?.code,diagnostic:run?.error?.message?.slice(0,450),fault,pending:out.pending,elapsedMs:Date.now()-started,finishedAt:new Date().toISOString()})
  assert.equal(run?.runId,rootId,'Turn result must belong to this admission')
  record('turns.jsonl',out); return out
}

export async function exportReplay(host, sessionId, timeoutMs) {
  const turns=[]
  for(const message of ['开发一个 五子棋游戏','继续']) {
    const turn=await workTurn(host,{sessionId,message,timeoutMs,label:`export-${turns.length+1}`}); turns.push(turn); host.save('export-replay.json',{sessionId,turns})
    if(turn.status!=='succeeded') throw new Error(`Export turn ${turns.length}: ${turn.status} ${turn.errorCode ?? turn.fault ?? turn.stopReason}. Not resubmitted.`)
  }
  const snapshot=await host.api('GET','/chat/snapshot?sessionId='+encodeURIComponent(sessionId));const users=snapshot.history?.filter(row=>row.role==='user').map(row=>row.content)
  assert.deepEqual(users,['开发一个 五子棋游戏','继续']);assert.notEqual(turns[0].runId,turns[1].runId)
  host.save('export-replay.json',{sessionId,turns,users,verified:true});return turns
}
