# Aether 配置方案对账与优化结论（2026-11-28）

## 结论

当前推荐的唯一配置入口是：

```text
用户层：~/.aether/
项目层：<workspace>/.ae/
受管层：Windows %PROGRAMDATA%/Aether/settings.json
```

CLI、Direct Engine、Desktop Embedded Engine 和 Remote Engine 都通过
`src/core/runtime-profile.ts` 解析同一个 launch contract。Desktop 只负责把
合同传给子 Engine，并通过 `/api/v1/config` 展示 Engine 的最终结果；它不再维护
第二套模型、工作区或项目配置解析器。

## 已落地的字段语义

`/config`/`/meta.launchContract.sources` 对每个字段返回：

```text
source           值来自 managed / explicit / project / profile / user / default
locked           当前值是否不可被低优先级层覆盖
lockedBy         operator-requirement 或 startup-boundary
phase            startup 或 runtime
mergePolicy      replace / default / restrict
requirementKind  default / managed-default / operator-requirement / hard-boundary
```

不要再把所有 `managed` 值都解释为强制值：

- `managed-default`：受管默认值，显式 CLI/env 可以覆盖；
- `operator-requirement`：部署约束，显式值不能降级；
- `hard-boundary`：启动/安全边界，项目和请求层不能改变。

启动期路径、认证、凭据和 preload 相关键仍由 allowlist/边界规则保护；项目文件
不能注入 API key、改写根目录、改写关联库路径或提升自身信任模式。

## Agent / Subagent 方案

### 模板位置

```text
~/.aether/agents/<name>.json       -> user:<name>
<workspace>/.ae/agents/<name>.json -> project:<name>
```

用户模板基线先加载，受信任项目模板再加载；`instructions-only` 和 `disabled`
不会加载项目模板。项目模板默认 `readOnly=true`，用户模板默认跟随父任务能力。
模板只允许缩小父任务的 workspace、tool、MCP、skill 和 knowledge scope。

模板支持：

- `description`
- `developerInstructions`
- `systemPrompt`
- `model`
- `reasoningEffort`
- `readOnly`
- `allowedTools`
- `skills`
- `mcpServers`
- `knowledgeBases`

Agent 被接纳后，continuation 固化 Agent ID、模型、推理强度、提示和权限快照，
不能通过 follow-up 换模板或扩大能力。数据库 Agent 也已补齐
`developer_instructions`、`reasoning_effort` 和 `read_only` 字段，并新增
037 兼容迁移；本次没有触碰用户指定的生产 `agent.db`。

### 全局默认

用户/受管 `aether.json` 的 `agents` 对象支持：

```json
{
  "agents": {
    "enabled": true,
    "defaultModel": "<model-id>",
    "defaultReasoningEffort": "medium",
    "concurrencyLimit": 2500,
    "interruptionMessage": "保留证据并说明未完成范围"
  }
}
```

项目 `aether.json` 不能设置这个全局对象。`cli-lite` 与 `full` 默认并发均为 2500；这不是 coding agent 的两份工具资源限制，
也不再设置 16 的 Aether 硬上限。显式 `SUBAGENT_CONCURRENCY_LIMIT` 或设置 API 可以按部署
能力调整，值必须是正的 JavaScript 安全整数；降低限制不会杀死已经运行的子代理。

## SQLite 边界

本阶段没有宣称“已经完全移除 SQLite”。当前真实边界是：

- 已文件化：模型配置、普通系统设置、会话历史、回滚日志、Agent 模板；
- 仍需要事务协调：workspace binding、root/admission、subagent recovery、command
  jobs、幂等、CAS、权限续接、事件/索引和结果关联；
- `cli-lite` 使用独立的 `~/.aether/state/associations.db`，默认
  `AETHER_SQLITE_SCHEMA=coordination-only`，不复用旧桌面路径；
- `full` 仍保留完整 SQLite 兼容路径；旧数据库不会自动删表或迁移。

因此，下一步若要物理移除 SQLite，必须先为上述协调事实提供具备跨进程事务、CAS、
顺序、恢复和幂等语义的替代存储，再做迁移和双写验证，不能仅把配置文件化就宣布
完成。

## 工作区切换合同

工作区切换不是修改 Electron cwd，也不是让多个目录进入一个列表，而是对
`tenant + session` 做带 epoch/CAS 的 binding 切换：

1. CLI `/workspace use <dir>` 用同一份 `~/.aether`、profile 和 profile defaults
   重启本地轻量 Engine；
2. Remote Engine 在原进程内重新绑定 session；
3. `/config?sessionId=...` 从绑定快照重新解析 `.ae/aether.json`、指令、rules、
   agents、MCP、skills、runtime 和安全边界；
4. 旧 epoch 请求失败，失败切换保留原绑定。

## 验证记录

按项目并发约束顺序执行，使用单 worker：

```text
npm run typecheck                                  PASS
npm test -- --run --maxWorkers 1 --minWorkers 1    PASS
  6 个相关测试文件，57 个测试
npm run build                                     PASS
```

Desktop：

```text
npm run typecheck:web                              PASS
npm run typecheck:node                             PASS
node --test src/renderer/src/core/engine/config.contract.test.mjs PASS
```

验证覆盖了字段来源与 managed 语义、workspace image/runtime、环境 allowlist、
prefix/any-of rules、project/user agents、Agent 新字段原子持久化、subagent 并发、
`/config` 脱敏摘要和 Desktop 旧/新字段兼容。

## 后续顺序

1. 做 workspace A/B 的四入口 parity smoke，特别是 MCP、Skills、rules、agents 和
   runtime isolation 的 session 绑定重算；
2. 为 `/config` 输出正式 schema/version，并让 CLI/Desktop 使用同一份 schema；
3. 评估 association store 的替代实现与迁移策略；在此之前保留 coordination-only
   SQLite；
4. 最后再做文档/reference 生成和旧路径/旧环境变量的迁移诊断。
## 第二阶段落地（2026-11-28）

本阶段继续沿用官方文档中最有价值、且适合 Aether 的三条原则：

1. 配置值与受管约束分离，不能把所有 managed 值都当作强制值；
2. CLI、IDE/桌面和 Engine 读取同一份有效配置，而不是各自维护 precedence；
3. 工作区层资源必须随信任边界和当前 workspace 重新解析，不能复用旧项目缓存。

具体落地：

- 新增 `aether.engine.config` machine-readable contract（version 1），`GET /api/v1/config/schema` 返回正式 JSON Schema；`GET /api/v1/config` 返回 contract descriptor、工作区绑定、有效环境、指令、规则、Agent、MCP 和 Skills 来源摘要。
- CLI `/config` 现在优先读取正在运行的 Engine `/config`，本地轻量 Engine、Desktop Embedded 和 Remote Engine 不再分别拼装诊断摘要；本地解析只作为旧 Engine/端点不可用时的 fallback。
- `/config?sessionId=...` 在绑定 epoch 校验前按目标 workspace 重新读取 `.ae/mcp.json`、`.ae/skills` 和 `.ae/agents`，并且只返回 MCP 元数据，不返回 env/headers 等秘密。
- `cli-lite` 的 coordination-only SQLite 在首次使用 Agent REST API 时只懒创建 Agent 相关表，不恢复旧的 conversations/models/system_config 全量表；这样兼容旧 Agent API，同时保持轻量边界。
- `/workspace/recent` 在 coordination-only 模式下不再依赖缺失的 `conversations` 表；当 JSONL 是历史权威来源时，从 `<history-data-dir>/sessions/<tenant>` 建立会话索引。

这一步仍然没有物理删除 SQLite。SQLite 仍只承担需要跨请求/进程事务、CAS、恢复和幂等的关联事实；模型、普通设置、会话正文和回滚日志继续走文件后端。
## 第三阶段落地（2026-11-28）

在继续对照官方配置文档的“机器可读合同、可诊断漂移、所有入口使用同一有效配置”原则后，本阶段补齐了合同消费侧，而不是只提供 Engine 端点：

- `AETHER_CONFIG_JSON_SCHEMA` 现在把 `effective.environment.diagnostics` 作为稳定必备字段；未知键、项目禁用键、非法 JSON 的诊断仍只返回文件、scope、key、kind 和原因，不回显值。
- Engine 端新增配置合同描述检查：CLI `/config` 在收到未知合同 ID、未支持版本或 schema 不匹配时显示兼容性警告；缺少合同描述的旧 Engine 继续按旧协议兼容读取，不会被误判为失败。
- Desktop 配置摘要同样检查 `aether.engine.config` 的合同 ID、版本和 schema，并在摘要中展示警告；它仍然不自行重算 precedence。
- 项目规则继续使用 Aether 的 JSON 合同，但吸收了官方规则的可审查语义：justification 会进入 dry-run/匹配结果，match/notMatch 在加载时验证示例；Aether 的 deny/ask/allow 对应最严格优先级的 forbidden/prompt/allow，项目 allow 不能削弱更高层 deny。
- Desktop Engine 设置页的配置摘要请求改成带 `workspace/session/刷新序号` 的请求键。连接切换或工作区切换期间，旧摘要不会短暂冒充新 Engine 的配置；旧的管理后台错误也不会跨 Engine 实例泄漏。
- 新增 `/config` schema、诊断脱敏、合同兼容性测试；配置/合同相关 Engine 24 个定向测试、规则相关 Engine 17 个测试、Desktop 3 个合同测试、两套 TypeScript 检查均通过。

这一步仍然不涉及生产 `agent.db`，也没有改变 coordination-only SQLite 的边界。

### 下一步顺序

1. 建立隔离 workspace A/B 的四入口 parity smoke：CLI、Direct Engine、Desktop Embedded、Remote Engine；逐字段核对 model、runtime、security、trust、instructions、MCP、Skills、Agents、Rules、binding epoch 和 isolation。
2. 继续完善规则 evaluator 的诊断合同：加载失败原因、复杂 shell wrapper 的保守处理、justification 展示和 dry-run/真实执行的一致性；当前所有命中项聚合与最严格决策、inline match/not-match 已有测试。
3. 把模型/provider/credential 只以 `source`、`provider`、`modelId`、`secretRef`/存在性进入 `/config`，不泄露 secret value；同时核对 `/model add` 与 Desktop 配置入口。
4. 在协调事实有替代存储、CAS、恢复和幂等证据前，继续保留 `~/.aether/state/associations.db`，不宣称物理移除 SQLite。