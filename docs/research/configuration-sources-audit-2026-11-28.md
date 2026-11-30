# Aether 配置来源对账与优化建议（2026-11-28）

> 本文是只读对账与设计记录。没有读取、修改、迁移或删除 `agent.db`、会话正文、数据库 WAL、Secrets 或模型凭据。对用户目录的记录只保留结构和键名，不保留配置值。

## 1. 本轮取经的官方概念

用户指定的 ChatGPT/Codex Learn 页面集中体现了以下可迁移原则：

1. **一套分层合同，多入口复用**：CLI 与 IDE/桌面入口使用同一份配置语义；用户层配置、受信任项目层配置、档案和托管要求需要明确区分。
2. **默认值与 requirement 分离**：普通配置是默认值；管理员/设备/托管 requirement 是约束，不能用一个“managed 永远覆盖”规则解释所有字段。
3. **项目配置必须经过 trust gate**：项目本地配置、hooks、MCP、规则等只在项目层受信任时加载；用户层配置不受该开关影响。
4. **AGENTS.md 是逐级指令链**：从用户层、仓库根到当前目录逐级加载，每层保持边界，近目录指令用于更具体的约定；重复纠正应该沉淀为规则或自动检查，而不是无限膨胀文档。
5. **Skills 采用按需发现/渐进加载**：先展示元数据，命中后才读取完整技能；技能负责可复用工作流，MCP 负责外部工具和上下文。
6. **Custom agent 继承父会话能力边界**：可以覆盖角色指令、模型或推理默认，但不能通过模板扩大父会话的 provider、权限、沙盒或 MCP 边界。
7. **规则采用最严格聚合与 dry-run**：多条匹配规则按 `forbidden/deny > prompt/ask > allow` 聚合；规则解释应列出全部命中项、理由和最终决定，并且评估过程不能产生执行副作用。
8. **环境变量是显式边界**：持久配置放配置文件；环境变量主要用于启动覆盖、自动化和秘密。配置文件不能成为任意 `process.env` 注入或路径/凭据重定向入口。

这些原则来自用户给出的官方页面：customization、config basic/advanced/reference/sample、environment variables、AGENTS.md、subagents、rules。中文页面声明为 AI 翻译，精确字段仍以英文原文为准。

## 2. 真实配置目录对账（只读、脱敏）

### `C:\Users\wb.xielin02\.codex`

- `config.toml`：个人模型/provider 默认、桌面偏好、插件市场、插件启用状态、MCP server 启动信息、项目 trust、agents 默认推理强度、Windows sandbox 等。
- `AGENTS.md`：全局长期工作约定，重点是测试产物、临时文件、凭据和清理边界。
- `rules/`：规则层入口。
- `skills/`、`plugins/`、marketplace 缓存：渐进加载的技能和插件生态。
- 多个 SQLite/JSONL：全局状态、日志、队列、memory、session index、历史和运行索引。它们是 Codex 自身运行数据，不应成为 Aether 的配置迁移目标。
- 配置中存在 provider 认证字段；本报告不复制、不展示、不迁移这些值。

### `C:\Users\wb.xielin02\.codemaker`

- `config.toml` 当前为空，`mcps.json` 没有启用的 MCP server。
- `agent-client/ide-agents/`：IDE 侧 agent 实例快照/注册信息。
- `skills/`：用户/组织技能及其 eval/reference 数据。
- `plugin-bridge/agent-secrets.json`：插件桥接秘密，禁止纳入普通配置摘要。
- `session-store/`、`codemap/`、`doctor-agent/`：运行时会话、代码地图和诊断 agent 资源，不应与稳定配置混合。

### `C:\Users\wb.xielin02\.claude`

- `settings.json` 当前只有权限 allow 配置，未发现模型/provider 配置入口。
- `projects/`、`sessions/`、`cache/`、`backups/`：运行状态和会话数据，与稳定配置分离。

### 对 Aether 的直接结论

- 不复制 `.codex` 的 SQLite 运行数据，不把 `.codemaker` 的 session-store 或 `.claude` 的 sessions 作为配置来源。
- 借鉴的是**目录职责分离**、**信任门**、**按需加载**、**父能力继承**和**可解释规则**，而不是复制文件格式或产品内部数据库。
- 用户已经确定的唯一稳定入口 `~/.aether/` 是正确方向；项目稳定配置使用 `<workspace>/.ae/`。

## 3. Aether 当前优选合同

```text
~/.aether/
├── aether.json                 用户稳定默认值
├── profiles/<name>.json        差异档案，不复制整份配置
├── agents/<name>.json          用户 agent 模板
├── AE.md                       用户级指令
├── models.json                 模型连接（可启动后配置）
├── settings.json               可变运行设置
└── state/
    ├── history.jsonl           会话内容/索引（轻量 profile）
    ├── rollback-journal.json   回滚证据
    └── associations.db         只保留必须事务化的关联事实

<workspace>/.ae/
├── aether.json                 受信任后加载的项目行为配置
├── AE.md                       项目规范指令
├── agents/*.json               项目 agent 模板
├── rules/*.json                项目规则
├── skills/                     项目技能
└── mcp.json                    项目 MCP（只返回安全摘要）

<workspace>/AGENTS.md / CLAUDE.md
└── 兼容的逐级项目指令
```

配置优先级不再用一条“谁最后覆盖谁”的静态描述，而是由字段合同决定：

- 普通默认值：内置 → 用户 → profile → trusted 项目 → 显式请求/环境。
- operator requirement：只能收紧或锁定启动边界。
- runtime 可热变字段：只能在 Engine 已支持的安全 seam 更新。
- 允许集合：取交集；禁止集合：取并集；规则：最严格胜出。
- agent 子会话：继承父会话 provider、MCP、工作区、权限和并发上限，模板只能缩窄能力。

## 4. 本轮落地的优化

- `/api/v1/config` 和 `/api/v1/config/schema` 已成为 CLI、Direct Engine、Desktop Embedded、Remote Engine 的统一配置诊断合同。
- `/config?sessionId=<id>` 按当前 workspace binding 重新读取 `.ae`、指令、MCP、Skills、rules、agents；binding epoch 变化时拒绝混合结果。
- `cli-lite` 默认使用 coordination-only SQLite；模型、设置、历史和回滚日志使用文件后端；不触碰旧生产库。
- `~/.aether/agents` 与 `<workspace>/.ae/agents` 支持用户/项目两层来源；项目 agent 默认只读，并在受信任项目之外不加载。
- 配置字段现在带 `source / locked / lockedBy / phase / mergePolicy / requirementKind`。
- 新增配置 drift diagnostics：对 `aether.json` 的非法 JSON、未知键、被项目 trust 拒绝的键、未知/受限 `env` 键进行脱敏报告；只报告文件、scope 和键名，不回显值。
- 项目规则按全部命中项做最严格聚合，存在安全 dry-run HTTP 入口，不执行命令、不写审计业务数据。
- CLI 在 Engine 启动后提供 `/model add`；模型可以在启动后加入并切换，避免启动时强制依赖模型数据库。
- CLI `/workspace use <目录>` 与 Engine binding/epoch 一致，切换后重新解析工作区配置资源。

## 5. 仍然保留的边界

- 不能宣称 SQLite 已经完全物理移除。跨进程 admission、CAS、顺序号、幂等、command jobs、子代理恢复、workspace binding 和权限续接仍需要事务协调存储。
- `restricted-files` 是路径边界，不等同于 OS sandbox；`docker` 才是容器执行隔离。配置摘要必须分别展示 runtime、isolation 和 image 状态。
- provider/API key、MCP env/headers、插件秘密、会话正文和真实运行数据库永远不进入 `/config` 普通响应。
- coding agent 的两份并发资源只约束本次开发会话和测试调度，不进入 Aether 配置；Aether 的 DeepSeek 部署默认子代理并发为 `2500`，测试仍使用 `--maxWorkers 1 --minWorkers 1`。

## 6. 下一轮验收清单

1. A/B 两个工作区分别走 CLI、Direct Engine、Desktop Embedded、Remote Engine，逐字段核对 config contract、MCP、Skills、rules、agents、指令链和 workspace epoch。
2. 对 `~/.aether/aether.json`、profile、项目 `.ae/aether.json`、受管 settings 的同一字段做 source/lock/mergePolicy 对账。
3. 对 user/project agent 做继承测试：模板不能扩大父会话权限、MCP、provider、工作区或并发。
4. 对 rules 做 `deny > ask > allow`、跨来源、命中理由、inline test 和 dry-run/真实执行一致性测试。
5. 在不触碰生产数据的隔离目录中验证 coordination-only 的 chat、tools、MCP、Skills、terminal、Git、upload、subagent、rollback 和 permission continuation。
6. 只有完成替代事务存储和 crash/recovery 对账后，才评估移除 `associations.db`；在此之前不做物理删除。
