<!-- wuzu-plan:begin
session: sess-qx5yrdp9-mwvhzihs
mirroredAt: 2026-11-25 22:14:42
path: D:\dev\ai-agent-engine\.wuzu\plans\synthetic-soaring-sunrise.md
wuzu-plan:end -->

# 首版交互式 CLI 实施方案

## Context（背景与范围）

现有引擎已能脱离 Electron 运行。`src/main.ts` 用 Node 启动 HTTP 服务，已有会话、工作区、SSE、工具审批和取消；`src/admin-cli.ts` 只是管理命令。首版做一个**直接复用现有引擎的终端客户端**，不是重写 Agent、不把引擎嵌入 CLI 进程。用户应能完成「选工作区 → 提问 → 看流式输出 → 批准或拒绝 → 停止任务」的闭环。本文仅方案；不修改代码、不运行服务或测试、不发布。`exec --json`、复杂 TUI、单文件 exe 和 npm 发布不在首版范围，第三方仍可走引擎 HTTP/SSE。

## 1. 命令与交互

| 拟议入口 | 行为 |
|---|---|
| `ae [--cwd <本机目录>] [--model <id>]` | 交互模式，启动并管理本次专用的本机引擎。`--cwd` 是工作区候选；省略时只把终端当前目录作为候选提示，不自动授权。不选目录时进入隔离会话。 |
| `ae --connect <URL> [--workspace <服务端目录>] [--model <id>]` | 连接已运行且声明支持 CLI 契约的引擎。只使用服务端明确授权的目录，不传本机 `cwd`，不接管服务进程。 |
| `ae serve` | 薄封装现有服务入口，保留既有部署设置和启动行为，不走交互模式的本机开通流程。 |
| `ae --help` / `ae --version` | 不启动引擎，不打开数据库。 |

交互首版用 Node `readline` 和简单终端输出。一会话可多轮，同一时间只处理一轮；提供 `/help`、`/status`、`/exit`。状态显示连接方式、已绑定工作区和选模来源。省略 `--model` 时，请求**不带 `model` 字段**，不把上次用过或界面展示的值填回请求。项目模型默认值能否生效以引擎配置解析结果为准，不把之前拟议的配置解析器当作已上线。非 TTY 明确拒绝交互，不从管道自动回答审批。

## 2. 启动、认证和工作区

- **自启：** CLI 用绝对路径和受控环境启动 Node 子进程，不经 shell。分开运行时目录、可信启动 `cwd`、CLI 专用用户状态目录和工作区；不复用桌面数据库，不从候选工作区加载 `.env` 或把项目配置当作进程启动配置。实例只监听 `127.0.0.1:0`。在侦听和清理钩子就绪后，通过本次子进程的私有 IPC 发送版本化 `ready { origin, instanceId }`。父进程验证回环地址、`/meta` 中的实例标识和协议，再访问受保护接口。启动超时、子进程提前退出或身份不符即报错；不猜端口、不解析日志、不自动连接其他实例。复用 `src/main.ts` 的监听及关停；`sdk-package/src/embedded/processManager.ts` 可参考进程管理行为，现有 `portFinder` 和 `/health` 探针不能证明实例归属。
- **认证：** 实例门禁和业务身份分开。自启生成本次专用实例令牌，仍走现有普通账号登录与刷新；有门禁的已运行服务则由部署方提供实例令牌，再验证业务账号。不把实例令牌、模型凭据、后台管理凭据混用。专用库首跑须显式开通普通账号：建议复用现有一次性开通和审计逻辑，经可信父子通道完成仅限本次新建专用库的引导；限制一次成功、确认用户能保存恢复凭据、尊重托管注册限制。没有授权或引导失败时不关闭认证、不自动建管理员、不改旧 API Key。远端用 HTTPS，不自动跟随重定向或跨源传凭据；敏感输入不进命令行参数、终端日志或诊断。
- **会话与绑定：** 新增窄的认证会话登记接口（拟 `POST /api/v1/cli/sessions`），返回服务端分配的 `sessionId`，登记主体和 CLI 策略版本。复用 `POST /api/v1/workspace/bind` 校验允许根、真实路径和业务响应，并关联绑定版本 `bindingEpoch`。`--cwd` 和目录绑定都不等于项目可信；普通请求、续答、恢复、取消要检查会话归属，执行前重查工作区与信任。只支持明确具备该契约的服务，不用客户端自报标头当授权，也不因服务端较旧而走非鉴权路径。
- **首版工具范围：** 经授权的工作区可用读取、列举、搜索和问答；可信工作区才开放需要显式审批的有限文本写入/编辑。批准后仍校验目标路径、绑定和文件版本。任意 shell、脚本、子代理及 MCP 首版不开放；项目/inline MCP 必须在发现阶段之前被服务端拦住，不等工具调用时再检查。CLI 的限制由服务端根据会话执行，不能靠隐藏界面选项或提交一个可改写的 `safe` 标志。未信任项目不加载项目说明或可执行声明。

## 3. 一轮对话与流式恢复

1. `POST /api/v1/chat` 提交 `sessionId`、消息和可选的显式模型。首版使用已有的带请求键的接纳协议：先取 `/api/v1/chat/admission/context`，用现有规范生成摘要，丢首帧时用 `/api/v1/chat/admission/receipt` 查**这一笔**，不能把同一会话的最新运行猜成这笔。普通网络错误不自动重发原消息。
2. 新增 SSE 解析器与单轮状态机。区分运行的 `runId` 和流里的 SSE `id`；只有处理完整帧后才推进游标。流式输出正文，工具显示开始/结束的简短状态，审批时独占输入。日志走 `stderr`，服务端内容不得直接注入终端控制序列。不要直接复用只提取文本的 `sdk/client.ts` 聊天接口。
3. 断线但尚无终态，按原会话的 `lastEventId` 继续 `GET /api/v1/chat/stream`；遇 `snapshot_required` 取 `/api/v1/chat/snapshot`。活跃快照替换投影而非追加，再按配套游标续读；已持久化的快照按匹配 `runId` 恢复历史、终态或待答请求。恢复有次数和总时限；不确定时显示「运行结果未确认」，不自动开启下一轮掩盖问题。
4. **只有本轮 `run.status = succeeded` 才报成功。** `failed` / `cancelled` / `interrupted` 分别展示。`[DONE]` 或 EOF 只说明流结束；`waiting + [DONE]` 仍是等待输入。`durable` 运行断流不一定停止，所以断线恢复和主动取消分开处理。

## 4. 工具审批、提问和取消

- **审批：** 认服务端的 `permissionRequest`，用会话、运行和请求标识去重，不因兼容的 `ask_user` 帧重复出提示。显示可信的工具名称、操作目标、可核对的摘要和真实选项；信息不够就不提供批准。常规审批发 `approved` / `rejected`；特殊动作只接受服务端给出的选项；普通提问单独显示，允许明确选择或非空回答。空输入、超时、EOF、断线或旧卡片都不是同意。
- **续答：** 同一身份、同一会话重新 `POST /api/v1/chat`，用空 `message` 和 `toolResponse { runId, requestId, toolCallId, name, output }`。这是**同一运行的新 attempt、新 SSE**，不是发新聊天，也不是往旧连接写。批准前后服务端核对仍待答、绑定和封存动作；回复断线先查快照，不盲重答；已经取消或失效的提示不再受理。
- **Ctrl+C：** 空闲时清当前输入；运行或等待审批时，关闭当前审批输入，用独立请求发 `POST /api/v1/chat/cancel { sessionId, runId }`，观察原运行终态。HTTP 200 不等于停止；按响应的 `cancelled` / `settled` 和匹配的运行状态区分已取消、抢先完成和未确认。没拿到可靠 `runId`，先中止本地等待、限时查接纳回执；不退化为只传 `sessionId` 的取消。不保证撤回已生效的工具动作。
- **退出：** `/exit`、EOF、终端关闭共享有界收尾：不自动批准，若可定位则尝试取消本 CLI 的未完运行。自启用 IPC 请求既有 shutdown 并等待真实子进程退出，在 Windows 不把 `SIGTERM` 返回当成清理证明；超时只对自己启动的进程兜底，报告清理未确认。连接模式只断开，绝不停止外部服务。第二次中断可以放弃本地等待，不能把它报告为已取消。

## 5. 模块清单与顺序

| 顺序 | 预计模块 | 职责 |
|---|---|---|
| 1 | 新增 `src/cli.ts`、`src/cli/launcher.ts`、`src/cli/auth.ts`；调整 `src/main.ts`，按需复用 `src/auth/accounts.ts`、`src/auth/account-activation.ts` | 命令解析、owned/attach 生命周期、IPC 回执、登录和本机专用库首跑。不要导入会直接启动的 `main.ts` 来实现交互。 |
| 2 | 新增 CLI 会话路由与策略；调整 `src/api/http/server.ts`、`routes/workspace.ts`、`src/workspace/manager.ts`、`src/tools/registry-factory.ts` 与受控文件工具 | 登记会话、校验主体及绑定版本、工具白名单、发现前禁用扩展、约束可写范围。现有非 CLI 客户端行为保持不变。 |
| 3 | 新增 `src/cli/transport.ts`、`src/cli/sse.ts`、`src/cli/session.ts`、`src/cli/terminal.ts`；复用 `src/api/http/routes/chat.ts`、`chat-admission.ts`、`src/core/stream-pipeline/public-pending.ts` | 实现提交、回执/恢复、终态、审批/续答和取消；必要的服务端改动集中在 CLI 会话校验及只读能力声明，不另造 Agent 协议。 |
| 4 | `package.json`、`scripts/build.ts`、`sdk-package/scripts/copy-bin.js` / `create-cdn-package.js` | 先用 `node dist/cli.js` 开发验收。首个用户版沿现有归档做 Windows x64 便携包：`ae.cmd`、包内 Node、编译产物、匹配的原生依赖和运行资产；参考 `scripts/longrun/create-isolated-test-package.mjs` 的运行时布局。不承诺单 exe、其他平台全功能或现有 npm 根包原样可装。 |

## 6. 验收（实施后执行）

| 场景 | 可观察结果 |
|---|---|
| 两种连接 | 自启拿到真实端口；错误实例或早退不算就绪；用普通账号身份通过业务认证。自启退出释放进程与监听；连接模式退出后外部服务仍可用。 |
| 工作区与权限 | 合法目录能绑定；不受信任、越界、链接跳出、换绑和过期审批不能放行；项目 MCP 启动次数和握手次数均为零。没主动选模时请求不带模型。 |
| 流式和审批 | 覆盖分片、断线续读、过期游标、纯 `[DONE]` 不算成功；等待仅弹一次。真实批准只执行一次，拒绝或空输入无副作用，丢消息/答复回执不造成重复提交。 |
| 取消竞态 | 未得运行标识、输出中、等待审批及自然完成抢先都各有明确反馈；不把断流、HTTP 200 或强杀当作成功，不误停其他运行。 |
| 便携交付 | 干净 Windows x64（无系统 Node、无 Electron，路径带空格和中文），解压启动并完成一轮对话、审批、取消与退出；验证 SQLite 和随包原生依赖。 |

用 `npm run typecheck` 和定向 Vitest。复用 `chat-recovery.test.ts`、`sse-sink.test.ts`、`pending-publication.test.ts`、`instance-token-http.test.ts`，新 CLI 单测放 `src/cli/__tests__/`；进程烟测参考 `sdk-package/scripts/smoke-embedded-runtime.mjs`。夹具、数据库和日志放 `.e2e-tmp/cli-v1/`，用隔离账号、工作区和模拟模型，不接触生产数据和凭据。当前仅提交实施方案供阅读，不据此开始改代码。