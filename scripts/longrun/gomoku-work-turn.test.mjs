/** The Aether test supervisor must not treat an approval prompt as a finished or cancelled turn. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { workTurn } from '../diagnostics/gomoku-work-turn.mjs'

test('an unreviewed approval is explicitly rejected on the same durable turn, without replay or cancellation', async t => {
  const parent=path.resolve('.e2e-tmp/gomoku-turn-test');fs.mkdirSync(parent,{recursive:true});const root=fs.mkdtempSync(path.join(parent,'gate-'))
  t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),fs.realpathSync(parent));fs.rmSync(root,{recursive:true,force:true})})
  const scope={runId:'root-one',requestId:'approval-one',toolCallId:'call-one',toolName:'execute_cmd',kind:'permission',status:'pending',args:{command:'not-authorized'}}
  const waiting={runId:'root-one',status:'waiting',pending:[scope]},complete={runId:'root-one',status:'succeeded',stopReason:'completed'}
  const requests=[],log=[];let run=waiting
  const sse=data=>new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`,{headers:{'content-type':'text/event-stream'}})
  t.mock.method(globalThis,'fetch',async(_url,init)=>{let body=JSON.parse(init.body);requests.push(body);if(!body.toolResponse)return sse({run:waiting});assert.equal(body.toolResponse.output,'rejected');run=complete;return sse({run:complete})})
  const api=async(method,url)=>{if(url.startsWith('/chat/admission/context'))return {namespace:{id:'fake',generation:'one'},predecessor:null,transport:{}};if(url==='/chat/admission/receipt')return {status:'accepted',receipt:{rootRunId:'root-one',turnId:'turn-one'},run};if(url.startsWith('/chat/status'))return {run};assert.fail(`unexpected API call: ${method} ${url}`)}
  const host={api,base:'http://fixture.invalid',modelId:'fixture',headers:()=>({}),signal:new AbortController().signal,canonical:JSON.stringify,root,record:(name,v)=>log.push([name,v]),save:(name,v)=>{const review=path.join(root,name);fs.mkdirSync(path.dirname(review),{recursive:true});fs.writeFileSync(review,JSON.stringify(v));fs.writeFileSync(review.replace(/\.json$/,'.decision.json'),JSON.stringify({digest:'stale-review',output:'approved'}))}}
  const out=await workTurn(host,{label:'fixture',sessionId:'same-session',message:'test',workspace:root,timeoutMs:10000})
  assert.equal(out.status,'succeeded');assert.equal(requests.length,2);assert.equal(requests.filter(b=>b.message).length,1);assert.equal(requests[1].toolResponse.runId,'root-one');assert.equal(log.find(([name])=>name==='review-decisions.jsonl')[1].source,'default-deny')
})

for (const scenario of ['still-running', 'unfinished-clock', 'blocked-role']) test(`postflight refuses ${scenario} before touching credentials or formal evidence`, async t => {
  const {spawnSync}=await import('node:child_process');const parent=path.resolve('.e2e-tmp/gomoku-live-model');fs.mkdirSync(parent,{recursive:true});const root=fs.mkdtempSync(path.join(parent,'postflight-guard-'))
  t.after(()=>{assert.equal(path.dirname(fs.realpathSync(root)),fs.realpathSync(parent));fs.rmSync(root,{recursive:true,force:true})})
  const report={scenario:'six-agent-studio',modelId:'deepseek-v4.1-flash-1017',cleanup:{engineStopped:scenario!=='still-running',modelCredentialFileRemoved:scenario!=='still-running',credentialProfileRemoved:true,modelDatabaseRemoved:true}}
  const full=3*60*60*1000,stamp=ms=>new Date(ms).toISOString(),studio={startedAt:stamp(0),notBefore:stamp(full),finishedAt:stamp(scenario==='unfinished-clock'?1:full),members:[{role:'qa',verifiedBinding:'original',agentId:'original'}],blocked:scenario==='blocked-role'?['qa']:[]}
  const sentinel=path.join(root,'global/secrets/models.json');fs.mkdirSync(path.dirname(sentinel),{recursive:true});fs.writeFileSync(sentinel,'test-only marker');fs.writeFileSync(path.join(root,'report.json'),JSON.stringify(report));fs.writeFileSync(path.join(root,'studio.json'),JSON.stringify(studio));
  const p=spawnSync(process.execPath,[path.resolve('scripts/diagnostics/gomoku-live-model.mjs'),'--run','--source-profile',path.join(root,'does-not-exist'),'--resume-studio',root,'--studio-review','qa'],{encoding:'utf8',windowsHide:true});assert.equal(p.status,1);assert.match(p.stderr,scenario==='still-running'?/Previous host must be stopped/:scenario==='unfinished-clock'?/three-hour window did not finish/:/Cannot retest a blocked/);
  assert.equal(fs.readFileSync(sentinel,'utf8'),'test-only marker');assert.equal(fs.readFileSync(path.join(root,'report.json'),'utf8'),JSON.stringify(report));assert.equal(fs.readFileSync(path.join(root,'studio.json'),'utf8'),JSON.stringify(studio));assert.equal(fs.existsSync(path.join(root,'postflight')),false)
});
