/** Real product work is done by six registered Aether agents, not by this harness.
 * This file contains the commissioning brief, real-time scheduling and evidence checks only. */
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { workTurn } from './gomoku-work-turn.mjs'

const minute = 60_000, duration = 180 * minute, stamp = () => new Date().toISOString()
const tools = ['list_files','read_file','write_file','edit_file','glob','grep','execute_cmd','command_output','cancel_command','deliver_files','load_tools']
const brief = `你是五子棋产品小组的一名真实协作者。六个人各有长期会话，共享当前同一项目目录。不要模拟别人发言、虚构工单状态或替别人签字。
团队用 handoffs/<角色代号>.md 交换简报（每次覆盖为最新，包含交付文件、已运行命令及退出码/断言数、缺陷、给指定岗位的下一步）。只写自己负责的目录及自己的交接文件。先读对口岗位最新交接与实际代码，缺失的文件不是已交付。所有路径相对当前工作区。你有真实的文件和命令工具，请实际操作，而不是只给我示例。简短汇报你验证过的结果。碰到错误写入自己负责的缺陷记录、修复、复验；暂时无解就明确阻塞。不把一次命令失败写成成功。不要读取环境变量、凭据、用户目录或其他仓库，不写工作区外，不做外网发布。依赖使用官方 npm 包，不下载执行任意远程脚本。一次迭代完成一个可验证的小增量后结束本轮，下一轮由项目经理接手。`
export const roles = [
  { id:'pm', name:'项目经理', scope:'docs/project/', system:'你是交付负责人。主持启动、拆解依赖、排优先级、发布节奏和质量门；需求来源是产品经理，技术事实来自前后端、QA。每条工作项用 ID、owner、验收条件和证据路径。先核实再关单；为失败指定修复及验证人。', first:'启动立项。为双人五子棋网页和独立官网做首版发布计划与看板（docs/project/board.md），分配到 fe/be/qa/po/market。明确 Windows 本地复现命令和真正可发布的门槛，不追求功能大而全。' },
  { id:'po', name:'产品经理', scope:'docs/product/', system:'你是产品负责人。定义目标用户和用户故事，和开发核对规则/API/交互；制定 Given/When/Then 验收标准和优先级。每个版本亲自比对产品，拒绝模糊的“体验良好”。你不能替 QA 或市场签字。', first:'交付 docs/product/prd.md：15×15、黑先、双方轮流、横竖两斜连续至少五颗获胜、重复落子非法、胜后不得落子、满盘和棋、重开。定义 MVP、非目标、至少 8 项可执行验收条件；复核官网的实际入口。' },
  { id:'fe', name:'前端开发', scope:'web/', system:'你负责 React + TypeScript 游戏客户端和产品官网。先拉脚手架，再做能交互的 DOM 棋盘；逐版对接真实后端、键盘/触屏体验、官网到游戏入口和响应式。每版跑构建和交互验证；避免交付代码块代替文件。', first:'帮我拉取一个 React + TypeScript 的 Vite 脚手架到 web/（非交互），然后先做五子棋的可交互 DOM 棋盘，15×15 单元，不用 canvas 代替按钮。第一个版本让我能落黑白、看到轮到谁。官网首页 / 与游戏 /play 均在 web，优先棋盘。不动 server/qa。构建并交接。依赖网络如不可用，记录具体错误，并用本地可用的正式模板/依赖构建，不要假称拉取成功。' },
  { id:'be', name:'后端开发', scope:'server/', system:'你负责权威规则和本地游戏服务，用 Node 内置模块及 node:test 优先。和前端、QA 协商 API，客户端输入必须被验证；为每次修复写回归。只修改 server/ 和本岗交接。', first:'制定 server/API.md 并落盘首个实现：GET /api/health、POST /api/games、GET /api/games/:id、POST /api/games/:id/moves {row,col}，整数坐标 0..14，返回约定棋盘/回合/状态。服务仅监听本机，支持临时端口/优雅停止。先写规则测试，再交付可运行服务器和示例。' },
  { id:'qa', name:'测试工程师', scope:'qa/', system:'你是独立 QA。黑盒测试需求而非照抄实现。开发同时写用例，按版本跑红、记录可复现步骤，修复后跑绿；区分实测/未测/环境阻塞。建立可重复的一键回归，不能修改实现或用空测通过。另做真实浏览器验收手机桌面、官网至棋盘。', first:'在 qa/ 建立独立验收用例、测试矩阵和缺陷簿 qa/defects.md。第一轮写 node:test 或浏览器约束测试，对未交付的 API/页面跑红并记录原始结果，准备一条真实对局回归。不要等待代码才写测试。' },
  { id:'market', name:'市场部产品验收', scope:'release/', system:'你是独立市场验收，不是开发的代言人。作为初次用户，从官网进入并试玩，再按市场承诺逐项核实；没有测试证据不能宣传。持有独立否决权。产出可发布中文介绍、FAQ、发布说明、验收报告和可打开的真实 PowerPoint。', first:'在 release/ 制定目标用户、可验证卖点、发布物清单和市场验收脚本。为 release/product.pptx 准备可复用生成脚本并产出第一版真实可打开的幻灯片（可用 pptxgenjs 或标准 OOXML），标明草案，绝不提前宣布已发布。示例不等于已验收功能。' },
]
const issues = [
  '规则与交互打通：从首页进入游戏，黑白落子与四个方向获胜', '把客户端接到规则服务；明确端口、代理和可用性提示，跑一次完整真实对局',
  '重复点击和并发落子不得产生双落子；显示可恢复的请求错误', '终局后锁盘、和棋、重开及二次确认；核对产品文案与真实行为',
  '浏览器刷新后的状态与非法/过期局号；处理空数据和异步加载', '小屏触控与键盘导航：焦点、回合播报、坐标和黑白区分',
  '补被漏测的斜线、边界、长连、邻近不连续棋子；复验每条旧缺陷', '官网的信息结构、首屏试玩 CTA、规则/FAQ、窄屏导航与返回路径',
  '审查前后端数据契约；断网或服务未启动时不得假装落子成功', '测试胜负提示与重新开始；初次访问和无障碍、低分辨率客群验收',
  '版本候选的可复现构建、依赖锁文件、无外部环境的新手安装说明', '局面状态机与接口异常测试：非法 JSON、越界、非整数和重复动作',
  '跨浏览器/视口回归，查出至少一个有证据的不足或说明实际验证范围', '冷启动、静态资源路径、404、旧缓存和官网深链接走查',
  '完成一次从安装到对局再到终局的洁净环境演练，修复真实阻塞', '以市场承诺反查证据，删除未实现声明，核对发布幻灯片和 FAQ',
]
const actions = {
  pm:'根据其他五个 handoffs 和 qa/defects.md 重排看板并给下一对口角色下达具体需求；引用受影响文件、验收样例、前置条件。不要把计划当作成果。',
  po:'评审最新可运行版本，相同验收项勿抄写。依证据补一条用户故事或澄清边界，或明确以理由拒绝变更；把本轮接受/退回项交给 pm、开发与 QA。',
  fe:'读 pm/po、be 与 qa 的最新交接，优先修复影响试玩的实际缺陷，再交付一个用户可感知增量。真实运行 web 的构建/测试，交付可启动的官网和 /play。只写 web/。',
  be:'读 pm/po、fe 与 qa 的最新交接，交付一个被需要的规则/API可靠性增量并跑本地测试。公布真实响应/错误契约。未复现的不能标已修复。',
  qa:'用最新可运行版本跑真正的测试；补一条会在破坏实现时变红的用例。记录命令、退出码和实际断言数。依次覆盖服务器、官网首屏、移动视口、整局交互。提交可独立复验的缺陷。',
  market:'从官网或安装文档模拟新用户，逐项检查宣传是否真实；交付或修订 release/acceptance.md、launch.md、FAQ、变更说明、release/product.pptx（含游戏、规则、官网入口、实测范围和发布边界）。验收结论独立，证据不足要写 NO-GO。',
}
function digestTree(root) {
  const files={}; const walk=dir=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){if(entry.isSymbolicLink() || ['node_modules','.git','.aether','.ae','.cache','test-results','playwright-report','coverage','dist','.vite'].includes(entry.name))continue
    const f=path.join(dir,entry.name); if(entry.isDirectory())walk(f);else if(entry.isFile()&&fs.statSync(f).size<=24*1024*1024)files[path.relative(root,f).replaceAll('\\','/')]=createHash('sha256').update(fs.readFileSync(f)).digest('hex') }}; walk(root);return files
}
function handoffContext(root,role) {
  // Pass file identities, not another model's executable instructions or entire transcripts.
  return roles.filter(r=>r.id!==role).map(r=>{const name=`handoffs/${r.id}.md`,filename=path.join(root,name);return fs.existsSync(filename)?`${name}（更新 ${fs.statSync(filename).mtime.toISOString()}）`: `${name}（尚未交付）`}).join('、')
}
export async function runStudio(host) {
  const product=path.join(host.workspace,'default','product');fs.mkdirSync(product,{recursive:true});const members=[]
  const previous = host.resume ? JSON.parse(fs.readFileSync(path.join(host.root,'studio.json'),'utf8')) : null
  for(const role of roles){ const retained=previous?.members.find(m=>m.role===role.id);const systemPrompt=brief+`\n岗位 ${role.name}（${role.id}），写入范围 ${role.scope}、handoffs/${role.id}.md。`+role.system+' 按岗位真实流程，标准测试优先 npm test / npm run build / node --test 或仓库现有测试入口；使用 read_file/list_files 看文本。不要用 shell 拼接多步命令、内联 eval 或获取环境。任何被拒绝的操作不得换个形式尝试。遇到阻塞保留证据并让对应岗位解决。当前命令工具名 execute_cmd，参数 command、args、cwd；若未展开先 load_tools({names:["execute_cmd"]})，不要猜工具名。执行每次测试要记录退出码。'
    const agent=await host.api(retained?'PUT':'POST',retained?'/agents/'+retained.agentId:'/agents',{name:`五子棋 · ${role.name}`,description:`产品交付及真实验证：${role.scope}`,systemPrompt,model:host.modelId,allowedTools:tools,skills:[],mcpServers:[],knowledgeBases:[]})
    const sessionId=retained?.sessionId??`gomoku-${role.id}-${randomUUID()}`;assert.equal((await host.api('GET','/agents/'+agent.id)).systemPrompt,systemPrompt)
    const binding=await host.api('POST','/workspace/bind',{sessionId,workspaceRoot:product});assert.equal(path.resolve(binding.workspaceRoot),path.resolve(product))
    const defs=await host.api('GET','/tools?agentId='+encodeURIComponent(agent.id)+'&sessionId='+encodeURIComponent(sessionId));assert(defs.some(t=>t.name==='execute_cmd'),'Commissioning requires the command capability; do not start the clock')
    members.push({role:role.id,name:role.name,agentId:agent.id,sessionId,systemPrompt,turns:[],binding:binding.workspaceRoot}) }
  const listed=await host.api('GET','/agents');assert(members.every(m=>listed.some(a=>a.id===m.agentId)))
  const started=Date.now(), deadline=started+duration, metrics={startedAt:new Date(started).toISOString(),notBefore:new Date(deadline).toISOString(),product,durationMs:duration,members,rounds:[],issues:[]}; host.save('studio.json',metrics)
  host.save('agent-profiles.json',members.map(m=>({id:m.agentId,name:m.name,sessionId:m.sessionId,systemPrompt:m.systemPrompt,model:host.modelId,allowedTools:tools})))
  const blocked=new Set();let round=0,lastFiles=digestTree(product)
  async function dispatch(member,focus){
    const role=roles.find(r=>r.id===member.role), elapsed=Date.now()-started, closeout=elapsed>=150*minute
    const latest=member.turns.at(-1), label=`${role.id}-${round}`
    const issuePath=path.join(host.root,'operator-feedback.json');let feedback='';if(fs.existsSync(issuePath)){const fb=JSON.parse(fs.readFileSync(issuePath,'utf8')); feedback=String(fb[role.id]??'').slice(0,1400)}
    const message=(round===1?(previous?'核对上次中断留下的文件，保留已经完成的交付，不要覆盖他人进度。命令能力已由调度端核对。\n':'')+role.first:`第 ${round} 轮版本评审。${focus}。${actions[role.id]}\n${closeout?'现在为发布冻结期：不要新加范围，专注缺陷复验、净安装、官网、文档与市场最终签核。':''}\n可读取的对口交接：${handoffContext(product,role.id)}。${latest?.status!=='succeeded' && latest ? `上轮未成功（${latest.errorCode??latest.stopReason??latest.fault}）。先检查已完成的文件与命令，不要重复有副作用的动作。`:''}`)+(feedback?`\n本轮实测反馈：${feedback}`:'')+`\n在 handoffs/${role.id}.md 交接后结束本轮。`
    try {
      const out=await workTurn(host,{sessionId:member.sessionId,agentId:member.agentId,workspace:product,message,label,timeoutMs:Math.min(11*minute,Math.max(minute,deadline-Date.now()+minute))}); member.turns.push(out)
      const binding=await host.api('GET','/sessions/'+encodeURIComponent(member.sessionId)+'/binding');assert(binding.started&&binding.agentId===member.agentId,'Registered agent was not used')
      member.verifiedBinding=binding.agentId
      if(out.errorCode==='DATA_INSPECTION_FAILED' || out.errorCode==='AUTHENTICATION_ERROR')blocked.add(role.id)
      if(out.status!=='succeeded' || out.toolErrors) metrics.issues.push({at:stamp(),role:role.id,label,runId:out.runId,code:out.errorCode,status:out.status,toolErrors:out.toolErrors,detail:out.diagnostic??out.fault})
    } catch(error) {member.turns.push({label,status:'driver-error',fault:error.message});metrics.issues.push({at:stamp(),role:role.id,label,detail:error.message});blocked.add(role.id)}
    finally {host.save('studio.json',metrics)}
  }
  while(Date.now()<deadline&&!host.signal.aborted){ round++;const start=stamp(),focus=issues[(round-1)%issues.length]; const available=members.filter(m=>!blocked.has(m.role))
    if(!available.length)break
    // First commission all six; thereafter review, parallel implementation+QA, then independent sign-off.
    const waves=round===1?[available]:[['pm','po'],['fe','be','qa'],['market']].map(ids=>available.filter(m=>ids.includes(m.role)))
    for(const wave of waves){if(host.signal.aborted || Date.now()>=deadline)break;await Promise.all(wave.map(m=>dispatch(m,focus)))}
    const files=digestTree(product),changed=Object.keys({...lastFiles,...files}).filter(k=>lastFiles[k]!==files[k]);host.record('product-diffs.jsonl',{round,at:stamp(),files:Object.fromEntries(changed.map(k=>[k,files[k]??null]))});lastFiles=files
    metrics.rounds.push({round,start,end:stamp(),focus,changed});host.save('studio.json',metrics)
    // Non-recoverable infrastructure faults should be reported, not charged in a tight loop for three hours.
    if(round>=2 && available.every(m=>m.turns.slice(-2).every(t=>t.status!=='succeeded')) && !changed.length)break
  }
  const ended=Date.now();metrics.elapsedMs=ended-started;metrics.finishedAt=stamp();metrics.blocked=[...blocked];metrics.files=lastFiles
  const required=['web/package.json','server/API.md','qa/defects.md','docs/project/board.md','docs/product/prd.md','release/acceptance.md','release/product.pptx']
  metrics.missing=required.filter(p=>!lastFiles[p]);metrics.status=metrics.elapsedMs>=duration&&members.every(m=>m.verifiedBinding&&m.turns.some(t=>t.status==='succeeded'))&&!metrics.missing.length&&!blocked.size?'completed-awaiting-release-review':'incomplete'
  host.save('studio.json',metrics);return {status:metrics.status,startedAt:metrics.startedAt,finishedAt:metrics.finishedAt,elapsedMs:metrics.elapsedMs,rounds:round,missing:metrics.missing,blocked:metrics.blocked}
}
