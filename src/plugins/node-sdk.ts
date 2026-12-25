/** Loaded before plugin code. Transport carries capability requests/results only, never engine credentials. */
export function nodePluginSdk(context: Record<string, unknown>): string {
  return `const context = ${JSON.stringify(context).replace(/</g, '\\u003c')};
const pending = new Map(); let seq = 0;
const sdkError=(message,name='Error')=>{const error=new Error(message);error.name=name;error.stack=name+': '+message;return error};
const capEnv = process.env || {};
const capEndpoint = capEnv.AETHER_PLUGIN_CAP_ENDPOINT || '';
const capToken = capEnv.AETHER_PLUGIN_CAP_TOKEN || '';
const workerMode = capEnv.AETHER_PLUGIN_WORKER_MODE === '1';
const asyncHooks = process.getBuiltinModule ? process.getBuiltinModule('node:async_hooks') : null;
const reqStorage = asyncHooks?.AsyncLocalStorage ? new asyncHooks.AsyncLocalStorage() : null;
if (process.env) {
  delete process.env.AETHER_PLUGIN_CAP_ENDPOINT;
  delete process.env.AETHER_PLUGIN_CAP_TOKEN;
  delete process.env.AETHER_PLUGIN_WORKER_MODE;
}
let workerHandlers = null;
const pendingWorkerRequests = [];
let capSocket = null, capReady = false, capClosed = false, capBuffer = '';
const capQueue = [];
function handleMessage(message) {
  if (message?.aetherWorker === 1 && typeof message.reqId === 'string') {
    if (!workerHandlers) { pendingWorkerRequests.push(message); return; }
    void dispatchWorkerRequest(message);
    return;
  }
  if(message?.aetherCapability!==1)return;
  const item=pending.get(message.id);if(!item)return;
  if(message.event){
    Promise.resolve().then(()=>item.onEvent?.(message.event)).then(()=>{
      if(isTransportConnected() && pending.has(message.id))sendFrame({aetherCapability:1,id:message.id,ack:message.sequence});
    }).catch(error=>{
      if(isTransportConnected())sendFrame({aetherCapability:1,id:message.id,cancel:true});
      settle(message.id,error instanceof Error?error:sdkError('流事件处理失败'));
    });
    return;
  }
  settle(message.id,message.error?sdkError(message.error):undefined,message.result);
}
function isTransportConnected() {
  if (capEndpoint) return !capClosed;
  return Boolean(process.connected);
}
function refTransport() {
  if (capSocket) capSocket.ref?.();
  else process.channel?.ref?.();
}
function unrefTransport() {
  if (capSocket) capSocket.unref?.();
  else process.channel?.unref?.();
}
function ensureSocket() {
  if (!capEndpoint || capSocket || capClosed) return;
  const net = process.getBuiltinModule ? process.getBuiltinModule('node:net') : null;
  if (!net) { capClosed = true; return; }
  capSocket = net.createConnection(capEndpoint);
  capSocket.setEncoding('utf8');
  capSocket.once('connect', () => {
    capSocket.write(JSON.stringify({ aetherCapabilityAuth: 1, token: capToken }) + '\\n');
    capReady = true;
    while (capQueue.length) {
      const next = capQueue.shift();
      capSocket.write(next.line, err => next.cb?.(err));
    }
    if (!workerMode && !pending.size) unrefTransport();
  });
  capSocket.on('data', chunk => {
    capBuffer += chunk;
    let idx;
    while ((idx = capBuffer.indexOf('\\n')) >= 0) {
      const line = capBuffer.slice(0, idx).trim();
      capBuffer = capBuffer.slice(idx + 1);
      if (!line) continue;
      try { handleMessage(JSON.parse(line)); } catch {}
    }
  });
  const onClose = () => {
    capClosed = true;
    for (const id of pending.keys()) settle(id, sdkError('宿主连接已关闭'));
  };
  capSocket.once('error', onClose);
  capSocket.once('close', onClose);
}
function sendFrame(frame, cb) {
  if (capEndpoint) {
    if (capClosed) { cb?.(new Error('closed')); return; }
    ensureSocket();
    const line = JSON.stringify(frame) + '\\n';
    if (!capReady) { capQueue.push({ line, cb }); return; }
    capSocket.write(line, err => cb?.(err));
    return;
  }
  if (!process.connected) { cb?.(new Error('closed')); return; }
  process.send(frame, err => cb?.(err));
}
const call = (capability, method, args = {}, options = {}) => new Promise((resolve, reject) => {
  if (!isTransportConnected()) return reject(sdkError('宿主能力不可用'));
  if (options.signal?.aborted) return reject(sdkError('调用已取消','AbortError'));
  if (options.onEvent !== undefined && typeof options.onEvent !== 'function') return reject(new TypeError('onEvent 必须是函数'));
  const id = String(++seq);
  const cancel = () => {
    if (!pending.has(id)) return;
    if (isTransportConnected()) sendFrame({aetherCapability:1,id,cancel:true});
    settle(id, sdkError('调用已取消','AbortError'));
  };
  pending.set(id, {resolve, reject, onEvent:options.onEvent, cleanup:()=>options.signal?.removeEventListener('abort',cancel)}); refTransport();
  options.signal?.addEventListener('abort', cancel, {once:true});
  const activeReq = reqStorage?.getStore?.();
  sendFrame({aetherCapability:1,id,...(activeReq?.reqId?{reqId:activeReq.reqId}:{}),capability,method,args}, error => {
    if(error)settle(id,sdkError('宿主连接已关闭'));
  });
});
function settle(id,error,result){const item=pending.get(id);if(!item)return;pending.delete(id);item.cleanup();if(error)item.reject(error);else item.resolve(result);if(!workerMode && !pending.size)unrefTransport()}
async function dispatchWorkerRequest(message) {
  const reqId = message.reqId;
  const tool = String(message.tool || '');
  const args = message.args && typeof message.args === 'object' && !Array.isArray(message.args) ? message.args : {};
  const reqCtx = message.context && typeof message.context === 'object' ? { ...context, ...message.context } : { ...context };
  const handler = workerHandlers && Object.hasOwn(workerHandlers, tool) ? workerHandlers[tool] : undefined;
  if (typeof handler !== 'function') {
    sendFrame({ aetherWorker: 1, reqId, error: { code: 'UNKNOWN_TOOL', message: 'Unknown local tool name: ' + tool } });
    return;
  }
  const run = async () => {
    try {
      const out = await handler(args, { context: reqCtx, tool });
      if (out && typeof out === 'object' && !Array.isArray(out) && Object.hasOwn(out, 'result')) {
        sendFrame({ aetherWorker: 1, reqId, result: out.result, ...(Array.isArray(out.artifacts) ? { artifacts: out.artifacts } : {}) });
      } else {
        sendFrame({ aetherWorker: 1, reqId, result: out === undefined ? null : out });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : undefined;
      sendFrame({ aetherWorker: 1, reqId, error: code ? { code, message: msg } : msg });
    }
  };
  if (reqStorage) await reqStorage.run({ reqId, context: reqCtx }, run);
  else await run();
}
function defineTools(handlers) {
  if (!handlers || typeof handlers !== 'object' || Array.isArray(handlers)) {
    throw new TypeError('$AE.defineTools() 需要一个工具名到处理函数的对象映射');
  }
  if (workerMode) {
    workerHandlers = { ...handlers };
    ensureSocket();
    refTransport();
    sendFrame({ aetherWorker: 1, ready: true });
    while (pendingWorkerRequests.length) {
      void dispatchWorkerRequest(pendingWorkerRequests.shift());
    }
    return;
  }
  void (async () => {
    try {
      let input = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) input += chunk;
      const parsed = JSON.parse(input);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid request');
      const tool = String(parsed.tool || '');
      const args = parsed.args && typeof parsed.args === 'object' && !Array.isArray(parsed.args) ? parsed.args : {};
      const handler = Object.hasOwn(handlers, tool) ? handlers[tool] : undefined;
      if (typeof handler !== 'function') throw new Error('Unknown local tool name: ' + tool);
      const out = await handler(args, { context: { ...context }, tool });
      const envelope = out && typeof out === 'object' && !Array.isArray(out) && Object.hasOwn(out, 'result')
        ? out
        : { result: out === undefined ? null : out };
      process.stdout.write(JSON.stringify(envelope) + '\\n');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stdout.write(JSON.stringify({ error: msg }) + '\\n');
      process.exitCode = 1;
    }
  })();
}
if (!capEndpoint) {
  process.on('message', message => { handleMessage(message); });
  process.on('disconnect',()=>{for(const id of pending.keys())settle(id,sdkError('宿主连接已关闭'))});
  process.channel?.unref();
}
const bind=(capability,method)=>(args={})=>call(capability,method,args);
const methods={skills:['skills.read',{list:'list',get:'get'}],session:['session.read',{messages:'messages'}],models:['models.read',{list:'list'}]};
const sdk={call,defineTools,context:async()=>({...(reqStorage?.getStore?.()?.context ?? context)})};
for(const [name,[capability,actions]]of Object.entries(methods))sdk[name]=Object.freeze(Object.fromEntries(Object.entries(actions).map(([name,method])=>[name,bind(capability,method)])));
sdk.workspace=Object.freeze({list:bind('workspace.read','list'),read:bind('workspace.read','read'),write:bind('workspace.write','write')});
sdk.knowledge=Object.freeze({list:bind('knowledge.read','list'),get:bind('knowledge.read','get'),search:bind('knowledge.read','search'),create:bind('knowledge.write','create'),update:bind('knowledge.write','update')});
sdk.ai=Object.freeze({run:bind('ai.run','run'),stream:(args,options)=>call('ai.run','stream',args,options)});
sdk.mcp=Object.freeze({list:bind('mcp.read','list'),tools:bind('mcp.read','tools'),call:bind('mcp.invoke','call')});
sdk.settings=Object.freeze({get:bind('settings.read','get'),set:bind('settings.write','set')});
sdk.agents=Object.freeze({list:bind('agents.read','list'),tools:bind('agents.read','tools'),status:bind('agents.read','status'),run:bind('agents.manage','run'),stream:(args,options)=>call('agents.manage','stream',args,options),cancel:bind('agents.manage','cancel')});
Object.defineProperty(globalThis,'$AE',{value:Object.freeze(sdk),writable:false,configurable:false});
`
}
