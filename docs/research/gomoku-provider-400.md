# 五子棋会话末尾的 400：测试前证据与验收条件

**结论：按“上游报告输入内容检查未通过”处理，不按“五子棋内容违规”定性。** `DataInspectionFailed` 与阿里云百炼公开错误码吻合，方向来自 `Input data may contain inappropriate content.`，不是来自 `400` 或 `event:error`。当前适合修的是错误的识别、脱敏和终态呈现；没有证据支持修改游戏规则、提示词或切换模型。

## 证据边界

|证据|支持的结论|不能推出|
|---|---|---|
|用户给出的导出末尾：`400 event:error`，`data:` 中有 `request_id`、`code`、`message`|导出记录了这段错误文本；其中消息明确指向输入检查。`request_id` 可供有权限的维护者向实际服务方关联一次请求。|不是原始 HTTP 状态行、响应头或逐跳追踪；不证明是阿里直连、某特定代理、特定模型，也不证明六个会话都失败。|
|[阿里云百炼《错误信息》：400 / DataInspectionFailed](https://help.aliyun.com/zh/model-studio/error-code#datainspectionfailed-data-inspection-failed)|同一码列有 input、output、input or output 等措辞，另列自定义策略。此例与 input 条目相符。|不是独有的服务商指纹；不证明命中哪条策略、哪个词、是否误判或输入客观违规。外层 `An error occurred in model serving` 也不足以改判为瞬时服务故障。|
|[WHATWG SSE：事件流解析](https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream)|`event` 指定事件名，`data` 携带数据；`error` 名称不是 HTTP 状态。|不能从导出区分“HTTP 400，正文碰巧是 SSE 格式”和“HTTP 成功建流后出现错误事件、400 来自另一层”。更不能把它当作 Aether 对浏览器返回了 HTTP 400。|

检查对象也不等于最后一条用户话语：`src/core/agent-loop/react.ts:1000–1090` 会准备消息历史、系统提示和有效工具描述。历史可能含工具结果；是否存在某一成分、是否发送、是否触发，本例均无直接证据。不能据此归责用户、工具、游戏代码或证明游戏本身通过/不通过验收。

## 工作树中的传播路径（不是本次运行的链路追踪）

以下路径相对引擎仓库。静态核对日期 2026-11-29，HEAD `4380c7b`，含既有未提交修改；不假设产品运行版本与工作树相同。

1. **先分协议，再分 HTTP 状态。** `src/core/llm-adapter/factory.ts:createBaseAdapter` 综合显式格式、provider、端点和模型选择适配器，不能用错误字符串反推选路。本机安装的 `openai` 4.104.0 与 `@anthropic-ai/sdk` 0.20.9（各包 `core.mjs` 的 `makeStatusError` 调用及 `error.mjs:APIError.makeMessage`）在非成功响应上读取正文：整段不是 JSON 时可将原文拼入带状态前缀的异常。**这能解释 `400 event:error` 的外观，不证明实际走过该分支。**
2. **成功建流另有路径。** `src/core/llm-adapter/anthropic.ts:337–351` 的 fetch 包装调用 `anthropic-stream-error.ts:preserveAnthropicStreamErrors`，只扫描成功的 `text/event-stream`。`AnthropicStreamError` 识别顶层或 `error` 内的结构；当前白名单没有 `DataInspectionFailed`，本例若走此分支会归 `unknown`、不可重试、原消息被遮蔽。非成功响应不经过该扫描。OpenAI SDK 的 `streaming.mjs:fromSSEResponse` 对命名 error 事件用 `data.error`、`data.message` 构造异常；本例顶层 `code/request_id` 不保证被保留。两条路径不能互相代证。
3. **一次错误不等于一次重试。** `src/core/llm-adapter/request-attempt.ts` 记录物理尝试并重新抛错；`retry.ts:isRetryable/RetryingAdapter/FallbackAdapter` 对普通带状态 400 不重试、不回退，流已交付 chunk 后也不重放。缺状态时还有瞬时错误文本匹配。`openai.ts:createWithParamFallback` 及相邻流式实现另有“明确不支持某参数”的 400 降级，不能把内容检查送入该路径。以上是代码规则，不是本次尝试次数的证据。
4. **运行失败与流结束独立。** `react.ts:1349–1410` 正常捕获模型异常时先处理已产生的部分内容和中断操作；若结算成功且非取消、非预算错误，报告 `failed / provider_error / PROVIDER_ERROR`，用异常消息生成 `LLM call failed` 通知并返回。`src/api/http/routes/chat.ts:1603–1614` 将 outcome 写入 root run 并发布；逃出内层的异常另可走 `CHAT_FAILED` / `System Error`，不是每次都走这个兜底。`chat.ts:1984–2006` 和 `src/core/stream-pipeline/sse-sink.ts:63–89` 负责下行发布与结束；`[DONE]` 是传输结束，不是业务成功。若 SDK 异常含上游原文，直接复用 `err.message` 有把整个错误正文带到运行记录及界面的风险；本文未读取记录验证个案。

## 建议主进程如何修、如何判定通过

**改动位置：** 在实际出站适配器边界把受支持的结构化错误归一化，再交给重试、运行结算和展示层。兼顾非 2xx 的 JSON/SSE 形态与成功建流后的错误帧；非成功正文只做有界解析。以已知机器码识别内容检查，以明确的受认可措辞细分 input/output，歧义保留 unknown；不要仅凭 `400`、自由文本子串或域名认定。保留原有 `provider_error` 终态契约，可增加稳定的内容检查子类和 `retryable:false`，优先于参数降级、重试与 fallback。单独记录实测 HTTP 状态、事件错误码和经格式校验的关联 ID；缺失就留空，不从消息补造。用户提示可为“上游报告输入未通过内容检查，本轮已停止。如认为是误判，请联系管理员核查。”不要把原始正文、提示、历史、工具内容、认证头或任意上游消息写入日志、导出或下一轮上下文。

|主进程的离线回归条件（合成响应，不含违规材料）|通过标准|
|---|---|
|假 transport：HTTP 400 + JSON、HTTP 400 + SSE 文本、HTTP 200 + 分块的 SSE error；包含顶层/嵌套错误、无 ID 情形|均以可识别的检查失败终止；保留真实传输状态，不给 200 帧虚构 HTTP 400；合成合法 ID 可关联，坏 ID 不外显。|
|首帧拒绝；已有文本/工具参数后拒绝；启用 retry、参数兼容和 fallback|每个场景只发一次物理请求，不降级、不换模型；已有输出只保留一次并标明未完成，不执行残缺工具调用、不重复已有副作用。|
|从适配器到 root outcome、下行 SSE、重连及导出；错误正文放入无敏感性的泄漏哨兵|一次失败终态，不冒充成功、取消或等待；前端与导出能解释失败，`[DONE]` 不覆盖失败；日志、持久化和用户可见层均无哨兵、原始 SSE 正文。|
|反例：输出检查、方向不明、普通参数 400、429/503、取消、畸形或超长帧|不把其他错误报成输入审查；保留原有参数兼容、瞬态重试及取消语义；解析有界、安全降级。可沿用 `src/core/llm-adapter/__tests__/anthropic-stream-error.test.ts`、`provider-attempts.test.ts` 及现有 agent-loop、SSE sink 测试。|

**产品真测另算。** 由主进程按原计划执行六个独立 Aether 产品会话，逐会话分别记录真实终态和实际可验证的游戏交付结果。遇到拒绝就如实记“本轮被拒、后续验收未验证”，不要重放以求放行；必要时由授权人员用请求 ID、时间和已确认的服务渠道查证。错误被正确呈现仅证明错误处理通过，不能代替游戏验收；一次后续成功也不能解释历史触发原因。

**初始只读调研的范围（写于实测前）：** 只核对题给摘录、官方公开资料、工作树源码和本机 SDK 源码。未读取生产数据、凭据、完整导出或会话历史；未调用模型、创建产品会话、执行测试或修改代码，亦未尝试规避检查。

## 修复与实测（北京时间 2026-11-29；独立于上面的初始调研）

- 在供应商适配器边界识别 JSON / SSE **结构化机器码**且只保留安全的关联 ID。区分输入、输出和未说明方向。失败终态 `failed / provider_error / DATA_INSPECTION_FAILED`；保留已有内容和工具副作用。没有改变上游检查，也没有通过调参、重放或切换模型规避拒绝。OpenAI 兼容网关的顶层 JSON 需在 SDK 丢弃它之前处理；成功建流后的错误帧先于 `[DONE]`，已交付的内容不重放。
- Work 错误卡同时支持新的错误码和历史存储的 `400 event:error`；只有真实的审核拒绝才隐藏原样“继续”，不把自由文本或其他故障重新定性。诊断详情不再展示拒绝的原始消息正文。真实 Electron 窗口已验证失败、流结束、查看详情与重载。
- 单会话实测从独立数据目录经 Aether Work 入场；仅通过受支持的 OS 凭据桥取本机明确授权的已启用模型，实测出站 `deepseek-v4.1-flash-1017`。同一新会话先“开发一个 五子棋游戏”（197.1 秒），后“继续”（295.8 秒），两个根运行各自 `succeeded`。不是原 HTTP 数据包回放，也不能反推历史触发内容。凭据临时目录及模型密钥文件在退出时清理。
- **额外发现的真问题**：新建的轻量数据库缺 `sessions` / `tenant_configs`，请求还未到模型即失败；修后两轮能运行，但重连快照读取 `todos` 又失败。保留会话-角色、租户身份、任务关系及执行策略/审计所需表，无需初始化旧的模型、历史正文或 cron 表。复用既有测试会话与 JSONL，重启修复后的引擎读取两条原始消息和两个相符的运行 ID；复验中额外出站模型请求为 0。
- **压测脚本自身问题**（不是模型故障）：私有工作区应在所属租户目录内；初版 OSM `off` 正确限制了命令工具，不适用于开发团队；初版调度器把待审批错当终态并取消会话。已使用隔离实例的正常 `balanced` 工具配置，注册后检查命令能力；审批答复绑定原 run/request/toolCall，未知/未审命令不自动许可。保留原六个角色与会话，失败试跑不计入持续开发时长。

### 可复验入口

- `npm run build`（引擎，TypeScript 启用 noEmitOnError）。`npx vitest run src/core/llm-adapter src/core/agent-loop/__tests__/react.test.ts src/storage/sqlite/coordination-schema.test.ts --maxWorkers=1 --minWorkers=1`。审批调度另有 `node --test scripts/longrun/gomoku-work-turn.test.mjs`。
- 前端独立运行 `npm run typecheck`、`npx playwright test --config e2e/config/playwright.config.ts builtin-agent-team-transcript.spec.ts`；在 `electron-vite build` 后运行 `attachment-references-ui.spec.ts -g 历史网关内容审核`（同一 Playwright 配置）。插件站点测试另计，未接受与本次无关的源码快照。
- `node scripts/diagnostics/gomoku-live-model.mjs --help`。没有 `--run` 时不访问用户配置，也不调用真实模型。单会话用 `--run --export-replay --source-profile <获授权的桌面目录>`；六角色专项另用 `--run --studio --source-profile <同目录>`。专项工件在仓库忽略的 `.e2e-tmp/gomoku-live-model/<唯一运行目录>/`；原始密钥不属于证据或发布物。

### 三小时真测中另外复现的引擎故障：JSONL 摘要吞掉当前轮输入

这**不是**同一个 400。QA 第三轮在 `2026-11-29T15:05:05Z` 写入本轮唯一的 `user` 物理行（序号 234）；`15:10:31Z` 的摘要（序号 313）覆盖到序号 240，且没有保留该输入 ID。原始行仍在，活动投影中没有它，后续投递正确拒绝，根运行以 `RUNTIME_ERROR` 结束。市场第 3 轮、项目经理第 4 轮也有同一错误。不能从这类失败推断已完成的工具动作被回滚。

- **原因：** 轻量配置分别指定 `AETHER_HISTORY_DATA_DIR`（`history.jsonl` 是目录定位提示，不需要存在）和 `AETHER_ASSOCIATED_DB`（真正存放运行归属与维护凭据的 `associations.db`）。JSONL 维护代码错误地检查了前者是否是现存文件，因而在已授权的自动摘要中走了无租约路径。旧测试令两条路径碰巧相同，没有发现这个条件。
- **红灯→修复：** 使用生产式分离路径，在真实 ReAct/JSONL 边界用无敏感数据复现同一根运行错误；SQLite 对照通过。将维护、历史变更撤销和断点恢复统一定位到实际关联库；已有租约/种子、字节指纹、执行者、历史世代检查全部保留。旧历史不回写，不创建虚假的 `history.jsonl`。改动已有跨进程恢复、篡改拒绝及批量工具压缩测试亦覆盖分离路径。持久库和内存库仍沿用原先的数据源选择规则。
- 回归：`node node_modules/vitest/vitest.mjs run src/core/collaboration/__tests__/production-compaction.test.ts --maxWorkers=1 --minWorkers=1`：24/24（包括 fresh native process）。正式长测保持原进程、六个原会话及原时钟，不把修复后的隔离回归冒充原进程已热更新，也不改写长测失败记录。

## 三小时验收实绩（北京时间 11 月 29–30 日）

- **范围与计数**：22:40:07.046 → 次日 01:41:09.634，时长 3:01:02.588。6 个 Aether 岗位各自注册、持久绑定和实际出勤；9 轮共 54 条不同的根运行：46 成功、5 次 JSONL 锚点失败、3 次专项轮次/窗口超时取消。正式出站 1,933 条模型请求均为 `deepseek-v4.1-flash-1017`，可观测的 1,932 个响应头均为 200；未观察到原类型的审核 400。不能因此否认原拒绝，也不能把缺少响应头的请求计作成功。两次早期试启动不算时长。
- **三小时时满不是签核**：QA 当时验的是 `f7421a0e…` 旧 ZIP；窗口结束封存的同名中间 ZIP `1da41080…` 已含修复后的网页摘要，但内附验收/发布文档仍是 NO-GO、外置指纹陈旧，没有联合签核。二者均不交付。01:42–02:00 四个原岗位在新引擎上分别完成市场重打包、QA 实包验收、产品评审与项目签核，随后原市场另做包外宣发材料。此次真实市场会话恰遇一次完整自动摘要：用户输入物理行仍然唯一、ID 确实被保留、运行成功。补验与素材整理均不计入三小时。
- **本地 GO，非公网发布**：唯一签核的候选 SHA-256 `358201b3e46e1688f15ff5414fbcada4241143beb3961858fb1aaa90423005ed`。空目录解包不装 npm 依赖，规则测试 90/90，QA 实包浏览器断言 244/244，操作者另实跑 15/15；PowerPoint 成功打开并逐页渲染 10/10；独立源码洁净重建的 3 个编译文件与包内逐字节一致。游戏、官网、文档、PPT、宣发文案均由 Aether 角色完成，外部工具只负责调度、独立复验和归集交付文件。
- **工程边界**：引擎正式构建通过。较宽的历史与协作测试 623/625；排除本次锚点修复的独立对照重现了同两项失败（`owned-lifecycle` / `sqlite-react-boundary`）。桌面插件站点测试 5/5；`docs:check` 仍拒绝当前工作树 5 个既有受监控文件，未自动确认快照。不要把五子棋验收当作整仓发布绿灯。
- 专项支持 `--resume-studio <已停止的运行目录> --studio-review market,qa,po,pm`：拒绝运行中/未满时/未授权角色，复用角色及会话，凭据只在隔离实例短时存在。补验回执在独立 `postflight/`，不会覆盖正式报告。

[本机产品交付入口](../../release/gomoku-v0.8-358201b3/交付说明.md) · [逐项验收、时序、统计与证据](../../.e2e-tmp/gomoku-live-model/2026-11-29T14-29-53-688Z-c6781c63/external-checks/整体验收报告.md)。二进制和测试证据按仓库约定保存在忽略目录，链接指本次实测的本机文件，不是外部下载地址。
