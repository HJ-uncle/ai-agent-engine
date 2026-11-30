/** Reopen only an owned, already-completed isolated replay. No credentials and no POST /chat. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {randomBytes} from 'node:crypto'
import {spawn} from 'node:child_process'
import {createServer} from 'node:net'
const repo=fileURLToPath(new URL('../../',import.meta.url)), parent=fs.realpathSync(path.join(repo,'.e2e-tmp/gomoku-live-model'))
const root=fs.realpathSync(process.argv[2]);assert.equal(path.dirname(root),parent);const read=name=>JSON.parse(fs.readFileSync(path.join(root,name),'utf8'))
const replay=read('export-replay.json'), turns=replay.turns;assert.deepEqual(turns.map(x=>x.status),['succeeded','succeeded'])
assert(!fs.existsSync(path.join(root,'global/secrets/models.json')));const token=randomBytes(32).toString('hex'), listen=createServer();await new Promise(r=>listen.listen(0,'127.0.0.1',r));const port=listen.address().port;await new Promise(r=>listen.close(r))
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|^AETHER_|^LLM_|^WORKSPACE_|^DATA_DIR$|^ELECTRON_|^NODE_OPTIONS|^DEBUG|^AUTH_|^MCP_|^SKILLS_)/i.test(k)))
const exe=path.join(repo,'../aether-code/node_modules/electron/dist/electron.exe'), started=Date.now()
const child=spawn(exe,[path.join(root,'engine-host.mjs')],{cwd:root,windowsHide:true,stdio:['ignore','ignore','ignore','ipc'],env:{...env,ELECTRON_RUN_AS_NODE:'1',AETHER_INSTANCE_TOKEN:token,AETHER_DESKTOP_OWNED:'1',AUTH_ENABLED:'false',AETHER_ENGINE_HOST:'127.0.0.1',AETHER_ENGINE_PORT:String(port),AETHER_GLOBAL_DIR:path.join(root,'global'),AETHER_HOME:path.join(root,'global'),DATA_DIR:path.join(root,'state/agent.db'),WORKSPACE_ROOT:path.join(root,'workspace'),HOME:path.join(root,'user'),USERPROFILE:path.join(root,'user'),APPDATA:path.join(root,'user/Roaming'),LOCALAPPDATA:path.join(root,'user/Local'),PROGRAMDATA:path.join(root,'managed-config'),TMP:path.join(root,'tmp'),TEMP:path.join(root,'tmp'),HISTORY_BACKEND:'jsonl',SKILLS_ROOT:path.join(root,'skills'),LOG_LEVEL:'warn'}})
const closed=new Promise(r=>child.once('close',r)); let wire=0;child.on('message',event=>{if(event.kind==='wire_request')wire++})
const pause=ms=>new Promise(r=>setTimeout(r,ms)); const headers={'x-aether-instance-token':token,'x-aether-tool-profile':'general','x-aether-subagent-protocol':'2','x-aether-run-lifetime':'durable'}
try{
 const url=`http://127.0.0.1:${port}/api/v1`; let ready=false
 for(let n=0;n<100 && !ready;n++){try{ready=(await fetch(url+'/plugins',{headers,signal:AbortSignal.timeout(800)})).ok}catch{};if(!ready)await pause(400);assert.equal(child.exitCode,null)}
 assert(ready);const res=await (await fetch(url+'/chat/snapshot?sessionId='+encodeURIComponent(replay.sessionId),{headers})).json();assert.equal(res.code,200,res.message)
 const users=res.data.history.filter(x=>x.role==='user').map(x=>x.content);assert.deepEqual(users,['开发一个 五子棋游戏','继续']);assert.deepEqual(turns.map(x=>x.runId),res.data.runs.map(x=>x.runId).reverse().sort((a,b)=>turns.findIndex(t=>t.runId===a)-turns.findIndex(t=>t.runId===b)));assert.equal(wire,0)
 const result={at:new Date().toISOString(),sessionId:replay.sessionId,users,runIds:turns.map(x=>x.runId),statuses:turns.map(x=>x.status),snapshotAfterRestart:true,additionalModelCalls:wire};fs.writeFileSync(path.join(root,'reconnect-verification.json'),JSON.stringify(result,null,2));console.log(result)
}finally{if(child.connected)child.send({command:'shutdown'});let timer;try{await Promise.race([closed,new Promise((_,rej)=>{timer=setTimeout(()=>rej(Error('shutdown timeout')),15000)})])}catch{const {stopCommandProcessTree}=await import('../../dist/core/command-jobs/process-tree.js');await stopCommandProcessTree(child,started);await closed}finally{clearTimeout(timer)}}
