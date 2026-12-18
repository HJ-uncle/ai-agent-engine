// node scripts/diagnostics/governance-resources.mjs [smoke|reverse]
// Each arm gets a fresh V8 process and file DB. Only temporary copies are instrumented.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import assert from 'node:assert/strict'
const root = fileURLToPath(new URL('../../', import.meta.url))
const base = path.join(root, '.e2e-tmp/governance-resources')
const sha = s => createHash('sha256').update(s).digest('hex')
if (process.argv[2] !== 'arm') {
  fs.mkdirSync(base, { recursive: true })
  const dir = fs.mkdtempSync(path.join(base, 'run-'))
  console.log(dir)
  for (const [agents, rounds] of process.argv[2] === 'smoke' ? [[2, 25]] : [[1,1000],[4,500],[8,500]]) {
    for (const mode of (agents === 4) !== (process.argv[2] === 'reverse') ? ['packed','plain'] : ['plain','packed']) {
      const r = spawnSync(process.execPath,['--expose-gc','--import','tsx',fileURLToPath(import.meta.url),'arm',dir,String(agents),String(rounds),mode], {stdio:'inherit'})
      assert.equal(r.status,0)
    }
  }
  process.exit(0)
}
const [, , , parent, count, length, mode] = process.argv
assert.equal(path.dirname(parent),path.normalize(base))
const agents = Number(count), rounds = Number(length)
const dir = path.join(parent, `${count}-${mode}`)
fs.mkdirSync(dir)
const file = path.join(dir,'test.db')
process.env.DATA_DIR = file
process.env.HISTORY_BACKEND = 'jsonl'
const hashes = {}
function source(name) {
  const file = path.join(root,'src',name+'.ts')
  const text = fs.readFileSync(file,'utf8')
  hashes[name] = sha(text)
  const rel = path.relative(dir,path.dirname(file)).replaceAll('\\','/')
  return text.replace(/from '(\.[^']+)'/g,(_,p)=>`from '${rel}/${p}'`)
}
function temp(name,text) {
  const p = path.join(dir,name+'.ts')
  fs.writeFileSync(p,text)
  return pathToFileURL(p).href
}
const loop = 'core/agent-loop/'
const journal = source(loop+'governance-journal')
assert(journal.includes('function pack(json: string) {'))
temp('journal', journal.replace('function pack(json: string) {','function actualPack(json: string) {') + `
export function pack(json: string) {
  return globalThis.measurePack(json, actualPack)
}`)
const coordinator = source(loop+'execution-coordinator').replace(/from '[^']+\/governance-journal.js'/,"from './journal.ts'")
assert(coordinator.includes("from './journal.ts'"))
const { ExecutionCoordinator } = await import(temp('coordinator',coordinator))
// Sample the actual SQLite child between groups of rounds; never send SQL or user data to the sampler.
const runtime = source('storage/sqlite/local-process-runtime').replace("process.on('message', request => {",`process.on('message', request => {
  if (request.sampleResources) {
    process.send({resources: { cpu: process.cpuUsage(), memory: process.memoryUsage(), pid: process.pid }})
    return
  }`)
assert(runtime.includes('request.sampleResources'))
temp('runtime',runtime)
const client = source('storage/sqlite/local-process-client').replace(/from '[^']+\/local-process-runtime.js'/,"from './runtime.ts'")
assert(client.includes("from './runtime.ts'"))
const { LocalSqliteProcessClient } = await import(temp('client',client))
const db = new LocalSqliteProcessClient({ url:'file:'+file.replaceAll('\\','/') })
const now = () => performance.now()
const cpu = v => (v.user + v.system)/1000
const size = name => fs.statSync(name,{throwIfNoEntry:false})?.size ?? 0
const samples = [], packs = [], waits = [], replay = []
let actualPack, bytes=0, encoded=0, peakRss=0, peakHeap=0
const measure = () => {
  const m = process.memoryUsage()
  peakRss = Math.max(peakRss,m.rss); peakHeap = Math.max(peakHeap,m.heapUsed)
  return m
}
globalThis.measurePack = (json, fn) => {
  actualPack = fn
  if ((packs.length + 1) % (agents * 25) === 0) replay.push(Buffer.from(json))
  const t = now(), value = mode === 'packed' ? fn(json) : json
  packs.push(now()-t); bytes += Buffer.byteLength(value)
  if (value.startsWith('z1:')) encoded++
  return value
}
async function sample(round) {
  const child = db.child
  const sql = await new Promise((resolve,reject)=>{
    const timer = setTimeout(()=>reject(Error('SQLite sample timeout')),5000)
    function listener(msg) {
      if (!msg.resources) return
      clearTimeout(timer); child.off('message',listener); resolve(msg.resources)
    }
    child.on('message',listener); child.send({sampleResources:true})
  })
  samples.push({round, time:now(), cpu:cpu(process.cpuUsage()), memory:measure(), sql, db:size(file), wal:size(file+'-wal')})
}
const pct = (a,p) => a.slice().sort((a,b)=>a-b)[Math.ceil(a.length*p)-1]
const states = []
try {
  await db.execute('PRAGMA journal_mode=WAL')
  const { GovernanceJournal } = await import(pathToFileURL(path.join(dir,'journal.ts')).href)
  const open = GovernanceJournal.open.bind(GovernanceJournal)
  GovernanceJournal.open = (ctx,mode,resume)=>open(ctx,mode,resume,db)
  for(let i=0;i<agents;i++) {
    const ctx = { tenantId:'fixture', sessionId:`session-${i}`, rootRunId:`root-${i}`, tools:{
      executionMode: name=>name==='read_file'?'readonly':'serial',
      execute: async (name,args)=>({success:true,status:'succeeded',output: JSON.stringify(args),metadata:{expectedHash:'sha256:'+sha(args.path)}})
    }}
    states.push({ctx, coord:await ExecutionCoordinator.restore(ctx,'enforce',false)})
  }
  packs.length=0; replay.length=0; bytes=encoded=0
  global.gc(); await sample(0)
  for(let i=1;i<=rounds;i++) {
    await Promise.all(states.map(async ({ctx,coord},agent)=>{
      const id = `${agent}-${i}`, write = (i+agent)%2===0
      const call = {id,name:write?'write_file':'read_file',args:{path:`fixture/${id}.txt`,...(write?{data:id}:{})}}
      const items = [{call,messageId:id}]
      const t = now()
      const batch = await coord.dispatch(ctx,{kind:'ordinary',items,block:()=>undefined})
      assert.equal(batch.results[0].success,true)
      await coord.settle(items,batch)
      assert.equal(coord.journal.stop,false)
      waits.push(now()-t)
    }))
    if (i%5===0) measure()
    if (i%25===0 || i===rounds) await sample(i)
  }
  const first=samples[0], last=samples.at(-1)
  const elapsed=last.time-first.time, engineCpu=last.cpu-first.cpu, sqlCpu=cpu(last.sql.cpu)-cpu(first.sql.cpu)
  assert.equal(packs.length,agents*rounds)
  assert.equal(encoded>0,mode==='packed')
  const stats = { agents,rounds,mode,elapsed,engineCpu,sqlCpu,peakRss,peakHeap,bytes,encoded,
    packAvg:packs.reduce((a,b)=>a+b)/packs.length,pack95:pct(packs,.95),wait95:pct(waits,.95),wait99:pct(waits,.99) }
  for(const {ctx,coord} of states) {
    const restored = await ExecutionCoordinator.restore(ctx,'observe',true)
    assert.equal(restored.journal.round,rounds)
    assert.equal(restored.journal.governor.checkpoint().mode,'enforce')
    await restored.finalize(ctx,true)
  }
  states.length=0
  assert.equal((await db.execute('SELECT count(*) AS n FROM execution_governance')).rows[0].n,0)
  await new Promise(resolve=>setImmediate(resolve)); global.gc(); await sample('released')
  // Replay a uniform sample outside the timed workload to avoid sub-ms CPU clock quantization.
  for (let i=0;i<replay.length;i++) replay[i]=replay[i].toString()
  const start = process.threadCpuUsage()
  for(let i=0;i<400;i++) actualPack(replay[i%replay.length])
  stats.packThreadMs = cpu(process.threadCpuUsage(start))/400
  replay.length=0
  await new Promise(resolve=>setImmediate(resolve)); global.gc(); await sample('clean')
  stats.checkpoint = (await db.execute('PRAGMA wal_checkpoint(PASSIVE)')).rows[0]
  console.log(JSON.stringify(stats))
  fs.writeFileSync(path.join(dir,'resources.json'), JSON.stringify({node:process.version,hashes,stats,samples},null,2))
} finally {
  assert.equal((await db.closeWithReceipt()).healthy,true)
}
