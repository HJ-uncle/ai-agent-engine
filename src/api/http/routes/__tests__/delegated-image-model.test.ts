import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { createCanvas } from '@napi-rs/canvas'
import Fastify, { type FastifyInstance } from 'fastify'
import fastifyMultipart from '@fastify/multipart'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDb, initDb } from '../../../../storage/sqlite/db.js'
import { modelGatewayRoutes } from '../model-gateways.js'
import { modelsRoutes } from '../models.js'
import type { FinalResult } from '../../../../core/final-result.js'

vi.hoisted(() => { process.env.AETHER_GLOBAL_DIR = process.cwd() + '/.e2e-tmp/active-image-model/test-profile'; process.env.ENCRYPTION_KEY = 'ad'.repeat(32); process.env.LOG_LEVEL = 'silent' })
const root = path.resolve('.e2e-tmp/active-image-model/engine-integration')
let fixture: string, project: string, base: string, app: FastifyInstance, upstream: Server
let scenario: 'draw' | 'duplicate' | 'plain' | 'failure' | 'cutoff' | 'early-cutoff' | 'mixed-cutoff' | 'filtered' | 'edit' | 'read-upload' = 'draw'
const calls: { url: string; model: string; auth?: string; extra?: string; tools: string[]; args?: string; body?: Record<string, unknown> }[] = []
const receivedReferences: Buffer[][] = []
let strictText = false
const textWire: { pixels: boolean; messages: string; user: string }[] = []
// Small distinguishable silhouettes let us check both original byte order and that the rendered edit is a new asset.
function sampleImage(kind: 'cat' | 'bottle' | 'merged'): Buffer {
  const c=createCanvas(32,20), g=c.getContext('2d')
  if(kind!=='bottle'){g.fillStyle='#aa6833';g.beginPath();g.moveTo(2,3);g.lineTo(7,6);g.lineTo(11,6);g.lineTo(16,3);g.lineTo(16,14);g.quadraticCurveTo(9,20,2,14);g.closePath();g.fill()}
  if(kind!=='cat'){g.fillStyle='#208a93';g.fillRect(23,2,4,5);g.fillRect(21,7,8,10)}
  return c.toBuffer('image/png')
}
const cat=sampleImage('cat'), bottle=sampleImage('bottle'), merged=sampleImage('merged')
const imageOnTextWire = (value: string): boolean => /"(?:image_url|image_data|inline_data|inlineData)"\s*:|"type"\s*:\s*"(?:workspace_image|image_url|input_image|output_image|image_file|image)"|data:image\//i.test(value)
  || [cat,bottle,merged].some(image=>value.includes(image.toString('base64')))
const png = createCanvas(13,7).toBuffer('image/png')
async function setup(backend: string) {
  fs.mkdirSync(root,{ recursive:true }); fixture=fs.mkdtempSync(path.join(root,'case-')); project=path.join(fixture,'project'); fs.mkdirSync(project)
  scenario='draw'; calls.length=0;receivedReferences.length=0;strictText=false;textWire.length=0
  upstream = createServer(async(req,res) => {
    const url=req.url ?? '', chunks: Buffer[]=[]; for await(const chunk of req) chunks.push(Buffer.from(chunk)); const raw=Buffer.concat(chunks)
    if (url==='/image/images/edits') {
      const type=req.headers['content-type'] ?? ''
      const form=await new Response(new Uint8Array(raw),{headers:{'Content-Type':type}}).formData()
      const files=[...form.getAll('image'),...form.getAll('image[]')]
      receivedReferences.push(await Promise.all(files.map(async file=>typeof file==='string'?Buffer.alloc(0):Buffer.from(await file.arrayBuffer()))))
      calls.push({url,model:String(form.get('model')),auth:req.headers.authorization,tools:[],args:String(form.get('prompt'))})
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({data:[{b64_json:(strictText?merged:png).toString('base64')}]}));return
    }
    const body=JSON.parse(raw.toString() || '{}')
    calls.push({url,model:body.model,auth:req.headers.authorization,extra:String(req.headers['x-channel'] ?? ''),tools:(body.tools??[]).flatMap((tool:{function?:{name?:unknown}})=>typeof tool.function?.name==='string'?[tool.function.name]:[]),args:body.prompt,body})
    if (url==='/image/responses') {
      const item={id:'ig_fixture',type:'image_generation_call',status:'completed',result:png.toString('base64')}
      const events=[{type:'response.output_item.done',item},{type:'response.completed',response:{id:'resp_fixture',status:'completed',output:[item]}}]
      res.writeHead(200,{'content-type':'text/event-stream'}).end(events.map(event=>`data: ${JSON.stringify(event)}\n\n`).join('')); return
    }
    if (url==='/image/images/generations') { res.writeHead(scenario==='failure'?503:200,{'content-type':'application/json'}).end(JSON.stringify({data:[{b64_json:(strictText?cat:png).toString('base64')}]}));return }
    if (url!=='/chat/chat/completions') { res.writeHead(400).end();return }
    if (strictText) {
      const messages=JSON.stringify(body.messages), pixels=imageOnTextWire(messages)
      textWire.push({messages,pixels,user:JSON.stringify(body.messages.filter((m:{role:string;content:unknown})=>m.role==='user' && !String(m.content).startsWith('[Current runtime context]')).at(-1)?.content ?? '')});if (pixels) {res.writeHead(415,{'content-type':'application/json'}).end(JSON.stringify({error:{message:'Fixture accepts text and tools only'}}));return}
    }
    const previous=scenario==='edit'||scenario==='read-upload'?calls.filter(c=>c.url==='/chat/chat/completions').length-1:body.messages.filter((m:{role:string})=>m.role==='tool').length
    if (scenario==='filtered' && previous) { res.writeHead(200,{'content-type':'text/event-stream'}).end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}\n\ndata: [DONE]\n\n'); return }
    if (scenario==='early-cutoff' || ['cutoff','mixed-cutoff'].includes(scenario) && previous) { res.writeHead(200,{'content-type':'text/event-stream'}).end('data: {"choices":[{"index":0,"delta":{"content":"Partial text"},"finish_reason":null}]}\n\n'); return }
    const dispatch = scenario!=='plain' && (!previous || ((scenario==='duplicate' || scenario==='failure') && previous===1))
    const delta=dispatch?{role:'assistant',tool_calls:[{index:0,id:'image-call-'+previous,type:'function',function:{name:scenario==='read-upload'?'read_file':'generate_image',arguments:JSON.stringify(scenario==='read-upload'?{path:'.ae/attachments/bottle.png',mode:'ocr'}:{prompt:strictText&&scenario==='edit'?'把上传的瓶子放到上一张猫图旁边':'小猫坐在池塘边钓鱼', ...(scenario==='edit'?{useLastImage:true}:{}), ...(['cutoff','filtered'].includes(scenario) ? {onlyRequestedDeliverable:true} : {})})}}]}:{role:'assistant',content:'本地对话模型完成。'}
    const chunk={id:'fixture-text',model:body.model,choices:[{index:0,delta,finish_reason:dispatch?'tool_calls':'stop'}]}
    res.writeHead(200,{'content-type':'text/event-stream'}).end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
  }); await new Promise<void>((ok,err)=>upstream.once('error',err).listen(0,'127.0.0.1',ok)); const addr=upstream.address(); if (!addr || typeof addr==='string') throw new Error('invalid loopback'); base=`http://127.0.0.1:${addr.port}`
  for(const [k,v] of Object.entries({AETHER_GLOBAL_DIR:fixture,DATA_DIR:path.join(fixture,'engine.db'),AETHER_ASSOCIATED_DB:path.join(fixture,'model.db'),AETHER_SQLITE_SCHEMA:'full',AUTH_ENABLED:'false',AETHER_DESKTOP_OWNED:'1',AETHER_ENGINE_HOST:'127.0.0.1',WORKSPACE_ROOT:path.join(fixture,'scratch'),AETHER_ALLOWED_WORKSPACE_ROOTS:root,AETHER_WORKSPACE_BINDINGS_FILE:path.join(fixture,'bindings.json'),SKILLS_ROOT:path.join(fixture,'skills'),MCP_CONFIG_PATH:path.join(fixture,'mcp.json'),AETHER_MODEL_STORE:backend,AETHER_CONFIG_STORE:'sqlite',DEFAULT_SECURITY_MODE:'standard',MEMORY_DB_PATH:path.join(fixture,'memory.db'),HISTORY_BACKEND:'jsonl',ENABLE_LONG_TERM_MEMORY:'false',OSM_MODE:'off',QA_LOG_ENABLED:'false',OPENAI_API_KEY:'fixture-fallback-disabled',OPENAI_BASE_URL:base+'/wrong',LLM_PROVIDER:'openai',LLM_PRIMARY_MODEL:'unused-model',LLM_FALLBACK_MODEL:'',LLM_SUMMARIZE_MODEL:''})) vi.stubEnv(k,v)
  await initDb(); app=Fastify({logger:false,ajv:{customOptions:{allowUnionTypes:true}}}); app.addHook('onRequest',async (_request,reply)=>{reply.raw.setTimeout=()=>reply.raw})
  await app.register(fastifyMultipart);await app.register((await import('../workspace.js')).workspaceRoutes);await app.register(modelsRoutes);await app.register(modelGatewayRoutes);await app.register((await import('../chat.js')).chatRoutes);await app.register((await import('../conversation.js')).conversationRoutes)
}
afterEach(async()=>{
  const {activeStreams}=await import('../../../../core/stream-pipeline/stream-bus.js'); for(const [key,stream] of activeStreams) { if(stream.disconnectTimeout) clearTimeout(stream.disconnectTimeout); await stream.endOrdered(); activeStreams.delete(key) }
  await (await import('../../../../storage/memory/db.js')).closeMemoryDb();await app?.close();await closeDb(); if(upstream){upstream.closeAllConnections();await new Promise<void>(ok=>upstream.close(()=>ok()))}; vi.unstubAllEnvs()
  if(fixture && fs.existsSync(fixture)){ if(fs.lstatSync(fixture).isSymbolicLink()||path.dirname(fs.realpathSync(fixture))!==fs.realpathSync(root)||!path.basename(fixture).startsWith('case-')) throw new Error('Unexpected fixture path'); fs.rmSync(fixture,{recursive:true,maxRetries:8,retryDelay:50}) }
})
async function catalog(){
  const save=async (modelId:string, kind:string, token:string, suffix:string)=>{
    const res=await app.inject({method:'POST',url:'/api/v1/models',payload:{modelId,modelKind:kind,provider:'custom',apiFormat:'openai',baseUrl:base+suffix,apiKey:token}}); expect(res.statusCode,res.body).toBe(200); const id=res.json().data.id as string
    expect((await app.inject({method:'PUT',url:'/api/v1/models/'+id,payload:{isEnabled:true}})).statusCode).toBe(200); return id
  }
  const chat=await save('regular-text','chat','fixture-ordinary-key','/chat'), other=await save('shared-image-slug','image','fixture-manual-key','/manual')
  const imported=await app.inject({method:'POST',url:'/api/v1/model-gateways/import',payload:{document:{kind:'aether-model-gateways',schemaVersion:1,gateways:[{key:'selected',name:'selected',baseUrl:base+'/image',allowInsecureHttp:true,apiFormat:'openai-responses',auth:{type:'bearer',requiredHeaders:['x-channel']},models:[{modelId:'shared-responses-turn',modelKind:'image'}]}]},credentials:{selected:{apiKey:'fixture-image-key',extraHeaders:{'x-channel':'images'}}}}});expect(imported.statusCode,imported.body).toBe(200)
  return { chat,image:imported.json().data.models[0].id as string,other }
}
async function conversation(sessionId:string, model:string, imageGenerationModelRef?:string, others:Record<string,unknown>={}){
  const response=await app.inject({method:'POST',url:'/chat',payload:{message:scenario==='plain'?'几点了':'生成一张小猫钓鱼图',sessionId,model,imageGenerationModelRef,workspacePaths:[project],memoryScope:'off',mcpServers:[],thinkingMode:false,...others}});expect(response.statusCode,response.body).toBe(200)
  const snapshot=await app.inject('/chat/snapshot?sessionId='+sessionId);expect(snapshot.statusCode,snapshot.body).toBe(200)
  return {raw:response.body, data:snapshot.json().data}
}
async function assertPublishedOriginal(sessionId: string, history: Array<{metadata?: {finalResult?: FinalResult}}>, expected=png) {
  const results = history.flatMap(message => message.metadata?.finalResult ? [message.metadata.finalResult] : [])
  expect(results).toHaveLength(1)
  const [result] = results
  expect(result).toMatchObject({sessionId, presentation:'generated-image', items:[{kind:'image', mimeType:'image/png'}]})
  const query = new URLSearchParams({sessionId,runId:result.runId,assetId:result.items[0].assetId})
  const read = await app.inject('/conversation/result-asset?' + query)
  expect(read.statusCode).toBe(200)
  const body = read.json(); expect(body, JSON.stringify({code:body.code,msg:body.msg})).toMatchObject({code:200,data:{encoding:'base64',mimeType:'image/png',totalSize:expected.length}})
  expect(Buffer.from(body.data.content,'base64')).toEqual(expected)
  query.set('sessionId',sessionId+'-unrelated')
  expect((await app.inject('/conversation/result-asset?' + query)).json()).toMatchObject({code:40400,data:null})
  return result
}
for(const backend of ['sqlite','file']) describe(backend+' delegated image',()=>{
 beforeEach(()=>setup(backend))
 it('advertises the capability and actually delegates exactly once to the selected connection, preserving the text model and decoded original',async()=>{
   expect((await app.inject('/api/v1/model-gateways/capabilities')).json().data).toMatchObject({delegatedImageGeneration:true,imageReferenceEditing:true,imageEditBase:true}); const {chat,image}=await catalog();scenario='duplicate'
   const {raw,data}=await conversation('delegated-draw', chat,image)
   expect(calls[0].tools).toContain('generate_image'); expect(calls.filter(v=>v.url!=='/chat/chat/completions')).toEqual([{url:'/image/images/generations',model:'shared-responses-turn',auth:'Bearer fixture-image-key',extra:'images',tools:[],args:'小猫坐在池塘边钓鱼',body:{model:'shared-responses-turn',n:1,prompt:'小猫坐在池塘边钓鱼'}}]); expect(calls.filter(v=>v.url==='/image/images/generations')[0].body).toMatchObject({prompt:'小猫坐在池塘边钓鱼',n:1});expect(calls.filter(v=>v.url==='/chat/chat/completions').every(v=>v.model==='regular-text'&&v.auth==='Bearer fixture-ordinary-key')).toBe(true)
   expect(data.run).toMatchObject({status:'succeeded',actualModelId:'regular-text'});expect(raw).toContain('generated-image');expect(raw).not.toContain('fixture-image-key')
   const dir=path.join(project,'生成图片'),files=fs.readdirSync(dir);expect(files).toHaveLength(1);expect(fs.readFileSync(path.join(dir,files[0]))).toEqual(png);await assertPublishedOriginal('delegated-draw',data.history)
 },60000)
 it('does not offer a missing/stale/slug/text/disabled connection and keeps ordinary messages free of image requests',async()=>{
   const {chat,image,other}=await catalog();scenario='plain';await app.inject({method:'PUT',url:'/api/v1/models/'+other,payload:{isEnabled:false}})
   for(const [i,ref] of [undefined,'missing-id','shared-responses-turn',chat,other,image,image].entries()) { const before=calls.length;const res=await conversation('plain-'+i,chat,ref,i===6?{allowedTools:[]}:{});expect(res.data.run.status).toBe('succeeded');expect(calls.length).toBe(before+1);expect(calls.at(-1)?.tools.includes('generate_image')).toBe(i===5) }
   expect(calls.every(v=>v.url==='/chat/chat/completions')).toBe(true)
 },60000)
 it('delivers the already saved original when only the subsequent text stream cuts off; gets no image when the initial tool call is incomplete',async()=>{
   const {chat,image}=await catalog();scenario='cutoff';const {raw,data}=await conversation('cutoff-after-file',chat,image)
   expect(calls.filter(c=>c.url==='/image/images/generations')).toHaveLength(1)
   expect(data.run).toMatchObject({status:'succeeded',stopReason:'image_delivered_text_interrupted'});expect(raw).toContain('generated-image');expect(raw).toContain('文字回复中断');expect(fs.readdirSync(path.join(project,'生成图片'))).toHaveLength(1)
   const dir=path.join(project,'生成图片');fs.renameSync(path.join(dir,fs.readdirSync(dir)[0]),path.join(fixture,'moved-original.png'));await assertPublishedOriginal('cutoff-after-file',data.history)
   calls.length=0; scenario='early-cutoff';const before=await conversation('cutoff-before-file',chat,image);expect(before.data.run.status).toBe('failed');expect(before.raw).not.toContain('generated-image');expect(calls.filter(c=>c.url==='/image/images/generations')).toHaveLength(0)
 },60000)
 it('does not mark an unfinished mixed request or an explicit provider rejection as a completed task',async()=>{
   const {chat,image}=await catalog()
   scenario='mixed-cutoff';const mixed=await conversation('mixed-delivery',chat,image,{message:'请画一只猫，另外写一篇训练幼猫的详细说明。'})
   expect(calls.filter(call=>call.url==='/image/images/generations')).toHaveLength(1);expect(mixed.data.run.status).toBe('failed');expect(mixed.data.run.stopReason).not.toBe('image_delivered_text_interrupted');expect(mixed.raw).toContain('本轮任务未全部完成')
   calls.length=0;scenario='filtered';const denied=await conversation('provider-denied',chat,image)
   expect(calls.filter(call=>call.url==='/image/images/generations')).toHaveLength(1);expect(denied.data.run.status).toBe('failed');expect(denied.data.run.stopReason).not.toBe('image_delivered_text_interrupted')
 },60000)
 it('deduplicates a verified canvas original only by its origin; mismatched bytes never reach the image provider',async()=>{
   const {chat,image}=await catalog(), session='canvas-origins'
   const first=await conversation(session,chat,image);const original=await assertPublishedOriginal(session,first.data.history)
   const sourceImage={runId:original.runId,assetId:original.items[0].assetId}
   for(const name of ['canvas.png','upload.png']) fs.writeFileSync(path.join(project,name),png)
   const disk={name:'upload.png',type:'image/png'},canvas={name:'canvas.png',type:'image/png',sourceImage}
   scenario='edit';calls.length=0
   const edit=await conversation(session,chat,image,{message:'把两张参考图合在一起。',attachments:[canvas,disk]})
   expect(receivedReferences).toEqual([[png,png]]); expect(calls.filter(call=>call.url==='/image/images/generations')).toHaveLength(0)
   const currentResult=(history:Array<{metadata?:{finalResult?:FinalResult}}>,runId:string)=>history.map(m=>m.metadata?.finalResult).find(r=>r?.runId===runId)
   const edited=currentResult(edit.data.history,edit.data.run.runId)
   expect(edited?.imageInputs).toHaveLength(2);expect(edited?.imageInputs?.[0].sourceImage).toEqual(sourceImage);expect(edited?.imageInputs?.[1].sourceImage).toBeUndefined()
   calls.length=0;fs.writeFileSync(path.join(project,'canvas.png'),createCanvas(4,3).toBuffer('image/png'))
   const bad=await conversation(session,chat,image,{message:'用选择的画布图片再次修改。',attachments:[canvas]})
   expect(calls.filter(call=>call.url.startsWith('/image/'))).toHaveLength(0);expect(bad.raw).toContain('请从画布重新加入原图');const refused=currentResult(bad.data.history,bad.data.run.runId);expect(refused?.presentation).not.toBe('generated-image');expect(refused?.imageInputs ?? []).toHaveLength(0);expect(refused?.items ?? []).toHaveLength(0)
 },60000)
 it('lets a text-only tool model edit a previous cat with an uploaded bottle, without sending a single pixel to the chat gateway',async()=>{
   const {chat,image}=await catalog(), session='text-only-edit'
   const caps={vision:false,toolCalling:true}
   expect((await app.inject({method:'PUT',url:'/api/v1/models/'+chat,payload:{capabilityOverrides:caps}})).json()).toMatchObject({code:200})
   expect((await app.inject('/api/v1/models')).json().data).toContainEqual(expect.objectContaining({id:chat,capabilityOverrides:caps,resolvedCapabilities:expect.objectContaining(caps)}))
   vi.stubEnv('VISION_PROXY_MODEL','');const ocr=vi.spyOn(await import('../../../../tools/file/ocr.js'),'extractTextWithOCR').mockResolvedValue({success:false,output:'fixture: no OCR text available'})
   try {
     strictText=true
     // The exact endpoint under test must really reject a multimodal request; discard this harness probe before exercising the application.
     const probe=await fetch(base+'/chat/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'regular-text',messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,'+cat.toString('base64')}}]}]})})
     expect(probe.status).toBe(415);await probe.text();calls.length=0;textWire.length=0
     const binding=(await app.inject({method:'POST',url:'/workspace/bind',payload:{sessionId:session,workspaceRoot:project}})).json();expect(binding).toMatchObject({code:200,data:{workspaceRoot:project}})
     const first=await conversation(session,chat,image), original=await assertPublishedOriginal(session,first.data.history,cat)
     expect(calls.filter(c=>c.url.startsWith('/image/')).map(c=>c.url)).toEqual(['/image/images/generations']);expect(textWire.length).toBeGreaterThan(0);expect(textWire.every(r=>!r.pixels)).toBe(true)
     const name='.ae/attachments/bottle.png',form=new FormData();form.set('sessionId',session);form.set('path',name);form.set('expectedRoot',binding.data.workspaceRoot);form.set('bindingEpoch',binding.data.bindingEpoch);form.set('file',new Blob([new Uint8Array(bottle)],{type:'image/png'}),'bottle.png')
     const request=new Response(form),upload=await app.inject({method:'POST',url:'/workspace/upload',headers:{'content-type':request.headers.get('content-type')!},payload:Buffer.from(await request.arrayBuffer())})
     expect(upload.json()).toMatchObject({code:200,data:{path:name,size:bottle.length}});expect(fs.readFileSync(path.join(project,name))).toEqual(bottle)
     calls.length=0;textWire.length=0;scenario='edit'
     const edit=await conversation(session,chat,image,{message:'把上传的瓶子放到上一张猫图旁边',attachments:[{name,type:'image/png',displayName:'bottle.png',referenceLabel:'瓶子'}]})
     expect(edit.data.run).toMatchObject({status:'succeeded',actualModelId:'regular-text'})
     expect(receivedReferences).toEqual([[cat,bottle]]);expect(calls.filter(c=>c.url.startsWith('/image/'))).toEqual([{url:'/image/images/edits',model:'shared-responses-turn',auth:'Bearer fixture-image-key',tools:[],args:'把上传的瓶子放到上一张猫图旁边'}])
     expect(calls.filter(c=>c.url==='/chat/chat/completions').every(c=>c.model==='regular-text'&&c.auth==='Bearer fixture-ordinary-key')).toBe(true)
     expect(textWire.length).toBeGreaterThanOrEqual(2);expect(textWire.every(r=>!r.pixels)).toBe(true)
     const thisTurn=edit.data.history.filter((m:{metadata?:{finalResult?:FinalResult}})=>m.metadata?.finalResult?.runId===edit.data.run.runId)
     const edited=await assertPublishedOriginal(session,thisTurn,merged);expect(edited.imageInputs).toHaveLength(2);expect(edited.imageInputs?.[0].sourceImage).toEqual({runId:original.runId,assetId:original.items[0].assetId});expect(edited.imageInputs?.[1].name).toBe('bottle.png')
     expect(textWire[0].messages).not.toContain('附件读取失败')
     expect(textWire[0].user).toContain('调用 generate_image 读取并校验原图');expect(textWire[0].user).toContain('read_file');expect(ocr).not.toHaveBeenCalled()
     calls.length=0;textWire.length=0;scenario='read-upload';ocr.mockResolvedValueOnce({success:true,output:'显式读取瓶身编号 RAW-849'})
     const read=await conversation(session,chat,image,{message:'读取这个瓶子上的文字，不要修改图片',attachments:[{name,type:'image/png'}]})
     expect(read.data.run.status).toBe('succeeded');expect(calls[0].tools).toContain('read_file');expect(ocr).toHaveBeenCalledTimes(1);expect(textWire[0].user).not.toContain('RAW-849');expect(textWire.at(-1)?.messages).toContain('RAW-849');expect(textWire.every(r=>!r.pixels)).toBe(true);expect(calls.filter(c=>c.url.startsWith('/image/'))).toHaveLength(0)
     calls.length=0;textWire.length=0;scenario='edit'
     const missing=await conversation(session,chat,image,{message:'修改这个已移除的附件',attachments:[{name:'.ae/attachments/missing.png',type:'image/png'}]})
     expect(calls.filter(c=>c.url.startsWith('/image/'))).toHaveLength(0);expect(missing.raw).toContain('无法读取本轮参考图');expect(textWire[0].user).toContain('附件读取失败');expect(textWire[0].user).not.toContain('当前只提供附件名称')
     // Without a permitted on-demand reader, keep automatic extraction. A blank OCR transcript does not mean a missing file.
     calls.length=0;textWire.length=0;scenario='plain'
     await conversation(session,chat,image,{message:'看看这个瓶子',attachments:[{name,type:'image/png'}],allowedTools:['generate_image']})
     expect(ocr).toHaveBeenCalledTimes(2);expect(textWire[0].user).toContain('这张图片没有可用的文字描述');expect(textWire[0].user).not.toContain('附件读取失败')
     calls.length=0;textWire.length=0;ocr.mockResolvedValue({success:true,output:'瓶身编号 ABC-731'})
     await conversation(session,chat,undefined,{message:'读取瓶身标签',attachments:[{name,type:'image/png'}]})
     expect(ocr).toHaveBeenCalledTimes(3);expect(textWire[0].user).toContain('瓶身编号 ABC-731');expect(receivedReferences).toHaveLength(1)
   } finally {ocr.mockRestore()}
 },60000)
 it('honors explicit imageEditBase over delegated useLastImage regardless of attachment order and rejects tampered or unrouted bases before admission',async()=>{
   const {chat,image}=await catalog(), session='explicit-base-conflict'
   const digest = (buf: Buffer) => createHash('sha256').update(buf).digest('hex')
   strictText=true
   const first=await conversation(session,chat,image); const firstResult=await assertPublishedOriginal(session,first.data.history,cat)
   // Produce a newer second turn image (merged) so latestGeneratedImage !== firstResult.
   fs.writeFileSync(path.join(project,'bottle.png'),bottle)
   scenario='edit'
   const second=await conversation(session,chat,image,{message:'先做一轮合成图',attachments:[{name:'bottle.png',type:'image/png',attachmentId:'att-b1'}]})
   expect(second.data.run.status).toBe('succeeded')
   // Turn 3: select firstResult (cat) as explicit imageEditBase even though it is placed second in attachments,
   // while the delegated LLM still sends useLastImage:true. Upstream must receive [cat, bottle], never [merged, ...].
   fs.writeFileSync(path.join(project,'old-base.png'),cat)
   const base={attachmentId:'att-old-base',sha256:digest(cat)}
   const sourceImage={runId:firstResult.runId,assetId:firstResult.items[0].assetId}
   const attachments=[
     {name:'bottle.png',type:'image/png',attachmentId:'att-material',displayName:'瓶子.png'},
     {name:'old-base.png',type:'image/png',attachmentId:'att-old-base',displayName:'旧原图.png',sourceImage}
   ]
   receivedReferences.length=0; calls.length=0
   const third=await conversation(session,chat,image,{message:'基于旧原图加入瓶子',attachments,imageEditBase:base})
   expect(third.data.run.status).toBe('succeeded')
   expect(receivedReferences).toEqual([[cat,bottle]])
   const thirdUser=third.data.history.find((m:{id:string})=>m.id===third.data.run.userMessageId)
   expect(thirdUser?.metadata?.imageEditBase).toEqual(base)
   const thirdResult=third.data.history.map((m:{metadata?:{finalResult?:FinalResult}})=>m.metadata?.finalResult).find((r:FinalResult|undefined)=>r?.runId===third.data.run.runId)
   expect(thirdResult?.imageInputs).toHaveLength(2)
   expect(thirdResult?.imageInputs?.[0].sourceImage).toEqual(sourceImage)
   expect(thirdResult?.imageInputs?.[1].sourceAttachment).toEqual({messageId:third.data.run.userMessageId,attachmentId:'att-material'})

   // Pre-admission rejections: wrong sha256, missing route, disallowed generate_image, and stripped forged metadata.imageEditBase.
   calls.length=0
   const wrongHash=await app.inject({method:'POST',url:'/chat',payload:{message:'校验失败',sessionId:session,model:chat,imageGenerationModelRef:image,workspacePaths:[project],memoryScope:'off',mcpServers:[],thinkingMode:false,attachments,imageEditBase:{attachmentId:'att-old-base',sha256:digest(bottle)}}})
   expect(wrongHash.statusCode).toBe(400)
   const noRoute=await app.inject({method:'POST',url:'/chat',payload:{message:'无路由',sessionId:session,model:chat,workspacePaths:[project],memoryScope:'off',mcpServers:[],thinkingMode:false,attachments,imageEditBase:base}})
   expect(noRoute.statusCode).toBe(400)
   const disallowed=await app.inject({method:'POST',url:'/chat',payload:{message:'禁工具',sessionId:session,model:chat,imageGenerationModelRef:image,allowedTools:[],workspacePaths:[project],memoryScope:'off',mcpServers:[],thinkingMode:false,attachments,imageEditBase:base}})
   expect(disallowed.statusCode).toBe(409)
   expect(calls).toHaveLength(0)

   scenario='plain'
   const forged=await conversation(session,chat,image,{message:'普通问题',metadata:{imageEditBase:base}})
   const forgedUser=forged.data.history.find((m:{id:string})=>m.id===forged.data.run.userMessageId)
   expect(forgedUser?.metadata?.imageEditBase).toBeUndefined()
 },60000)
 it('reuses canonical published sourceAttachment across turns and canvas input snapshots while isolating forged or independent uploads',async()=>{
   const {chat,image}=await catalog(), session='canonical-attachment-reuse'
   strictText=true
   const first=await conversation(session,chat,image); await assertPublishedOriginal(session,first.data.history,cat)
   const currentResult=(history:Array<{metadata?:{finalResult?:FinalResult}}>,runId:string)=>history.map(m=>m.metadata?.finalResult).find(r=>r?.runId===runId)

   // Turn 2: first upload of bottle.png establishes canonical sourceAttachment { messageId: turn2.userMessageId, attachmentId: 'att-bottle-1' }.
   fs.writeFileSync(path.join(project,'bottle.png'),bottle)
   scenario='edit'; calls.length=0
   const turn2=await conversation(session,chat,image,{message:'加入瓶子素材',attachments:[{name:'bottle.png',type:'image/png',attachmentId:'att-bottle-1',displayName:'瓶子.png'}]})
   expect(turn2.data.run.status).toBe('succeeded')
   const res2=currentResult(turn2.data.history,turn2.data.run.runId)
   const canonical={messageId:turn2.data.run.userMessageId,attachmentId:'att-bottle-1'}
   const bottleInput2=res2?.imageInputs?.find(item=>item.sourceAttachment?.attachmentId==='att-bottle-1')
   expect(bottleInput2?.sourceAttachment).toEqual(canonical)

   // Turn 3: reusing the same attachment with its canonical sourceAttachment keeps the original messageId + attachmentId.
   calls.length=0
   const turn3=await conversation(session,chat,image,{message:'再次引用同一瓶子',attachments:[{name:'bottle.png',type:'image/png',attachmentId:'att-bottle-1',displayName:'瓶子.png',sourceAttachment:canonical}]})
   expect(turn3.data.run.status).toBe('succeeded')
   const res3=currentResult(turn3.data.history,turn3.data.run.runId)
   const bottleInput3=res3?.imageInputs?.find(item=>!item.sourceImage)
   expect(bottleInput3?.sourceAttachment).toEqual(canonical)
   expect(bottleInput3?.sourceAttachment?.messageId).not.toBe(turn3.data.run.userMessageId)

   // Turn 4: selecting the published input snapshot from canvas (sourceImage pointing at turn2's input) promotes back to canonical sourceAttachment.
   fs.writeFileSync(path.join(project,'canvas-bottle.png'),bottle)
   calls.length=0
   const turn4=await conversation(session,chat,image,{message:'从画布参考卡再次加入会话',attachments:[{name:'canvas-bottle.png',type:'image/png',attachmentId:'att-canvas-pick',displayName:'瓶子.png',sourceImage:{runId:res2!.runId,assetId:bottleInput2!.assetId}}]})
   expect(turn4.data.run.status).toBe('succeeded')
   const res4=currentResult(turn4.data.history,turn4.data.run.runId)
   const bottleInput4=res4?.imageInputs?.find(item=>!item.sourceImage)
   expect(bottleInput4?.sourceAttachment).toEqual(canonical)

   // Turn 5: forged sourceAttachment claiming mismatched bytes or independent byte-identical upload without sourceAttachment never merges with canonical.
   fs.writeFileSync(path.join(project,'independent-bottle.png'),bottle)
   fs.writeFileSync(path.join(project,'other-bytes.png'),cat)
   calls.length=0
   const turn5=await conversation(session,chat,image,{
     message:'独立上传同像素图片与伪造来源测试',
     attachments:[
       {name:'independent-bottle.png',type:'image/png',attachmentId:'att-independent',displayName:'独立瓶子.png'},
       {name:'other-bytes.png',type:'image/png',attachmentId:'att-forged',displayName:'伪造.png',sourceAttachment:canonical}
     ]
   })
   expect(turn5.data.run.status).toBe('succeeded')
   const res5=currentResult(turn5.data.history,turn5.data.run.runId)
   const freshInputs=(res5?.imageInputs ?? []).filter(item=>!item.sourceImage)
   expect(freshInputs.map(item=>item.sourceAttachment)).toEqual([
     {messageId:turn5.data.run.userMessageId,attachmentId:'att-independent'},
     {messageId:turn5.data.run.userMessageId,attachmentId:'att-forged'}
   ])
 },60000)
 it('applies and snapshots only this standalone image turn parameters on Images and Responses',async()=>{
   await catalog()
   const mediaConfig={aspectRatio:'1:1',size:'1024x1024',quality:'low'}
   const created=await app.inject({method:'POST',url:'/api/v1/models',payload:{modelId:'gpt-image-turn',modelKind:'image',provider:'custom',baseUrl:base+'/image',apiKey:'fixture-turn-key-long-enough',mediaConfig}});expect(created.statusCode,created.body).toBe(200)
   const manual=created.json().data.id as string
   expect(created.json().data).toMatchObject({id:manual,modelKind:'image'})
   const imported=await app.inject({method:'POST',url:'/api/v1/model-gateways/import',payload:{document:{kind:'aether-model-gateways',schemaVersion:1,gateways:[{key:'turn-responses',name:'turn-responses',baseUrl:base+'/image',allowInsecureHttp:true,apiFormat:'openai-responses',auth:{type:'bearer'},models:[{modelId:'shared-responses-turn',modelKind:'image',imageHostModel:'regular-text'}]}]},credentials:{'turn-responses':{apiKey:'fixture-turn-responses-key'}}}});expect(imported.statusCode,imported.body).toBe(200)
   const image=imported.json().data.models.find((model:{id:string;imageHostModel?:string})=>model.imageHostModel==='regular-text').id as string
   expect((await app.inject('/api/v1/models')).json().data).toContainEqual(expect.objectContaining({id:manual,modelKind:'image',isEnabled:true}))
   for(const [index,id,url] of [[0,manual,'/image/images/generations'],[1,image,'/image/responses']] as const){
     const mediaTurnOverrides={version:1,image:{connectionId:id,aspectRatio:'9:16',size:'1152x2048',quality:'high'}}
     const route=index?{model:'shared-responses-turn',modelRef:id}:{}
     const data=await conversation('standalone-turn-'+index,id,undefined,{...route,requiredModelKind:'image',...(index?{requiredImageHostModel:'regular-text'}:{}),mediaTurnOverrides})
     expect(data.data.run.error,JSON.stringify(data.data.run)).toBeUndefined()
     expect(data.data.run).toMatchObject({status:'succeeded',requestConfig:{modelKind:'image',mediaTurnOverrides}})
     const provider=calls.find(call=>call.url===url)!.body!
     const settings=url.endsWith('/responses')?(provider.tools as Record<string, unknown>[])[0]:provider
     expect(settings).toMatchObject({size:'1152x2048',quality:'high'});expect(settings).not.toHaveProperty('aspect_ratio');expect(settings).not.toHaveProperty('connectionId')
     const {rootRunStore}=await import('../../../../storage/root-runs/index.js')
     expect((await rootRunStore.get('default',data.data.run.runId))?.request.mediaTurnOverrides).toEqual(mediaTurnOverrides)
     const next=await conversation('standalone-default-'+index,id,undefined,{...route,requiredModelKind:'image',...(index?{requiredImageHostModel:'regular-text'}:{})})
     expect(next.data.run.status).toBe('succeeded')
   }
   const images=calls.filter(call=>call.url==='/image/images/generations')
   expect(images[1].body).toMatchObject({size:'1024x1024',quality:'low'})
   expect((calls.filter(call=>call.url==='/image/responses').at(-1)?.body?.tools as Record<string, unknown>[] | undefined)?.[0]).toEqual({type:'image_generation',model:'shared-responses-turn'})
   const before=calls.length
   const invalid=await app.inject({method:'POST',url:'/chat',payload:{sessionId:'invalid-image-turn',message:'draw',model:manual,requiredModelKind:'image',mediaTurnOverrides:{version:1,image:{connectionId:manual,aspectRatio:'9:16',size:'1024x1024'}}}})
   expect(invalid.statusCode).toBe(400);expect(calls.length).toBe(before)
 },60000)
 it('does not automatically repeat an ambiguous failed image request, including a model retry with a new call ID',async()=>{
   const {chat,image}=await catalog();scenario='failure';const res=await conversation('image-failure',chat,image);expect(calls.filter(call=>call.url==='/image/images/generations')).toHaveLength(1);expect(res.raw).toContain('503');expect(res.raw).not.toContain('generated-image');expect(fs.existsSync(path.join(project,'生成图片'))).toBe(false)
 },60000)
})
