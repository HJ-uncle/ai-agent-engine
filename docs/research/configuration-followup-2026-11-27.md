# 配置层级与 Agent 边界深度审计（2026-11-27）

> **审计性质**：只读、文档型审计。未修改产品源码、配置实现、测试文件或现有文档；本文件是本次唯一新增产物。
>
> **审计基准**：当前工作树（不是 `HEAD`）。执行前仓库已有较多未提交修改和未跟踪文件；以下结论描述“当前文件实际内容”，不对这些改动做提交归因。
>
> **数据边界**：未读取生产数据库、会话、凭据或 secrets。只读取了源码、公开/示例配置、仓库文档、目录元数据，以及用户指定的官方文档页面。

## 1. 结论先行

Aether Engine 已经把 Codex 文档中最有价值的三条原则部分落地：

1. **启动配置与运行态配置分离**：`runtime-profile.ts` 将启动合同、存储后端、项目指令预算和运行特性集中解析；`aether-config.ts` 将文件配置映射为环境变量；项目配置经过 `config-policy.ts` 白名单过滤。
2. **项目指令已经有分层、近目录优先和字节预算**：`project-instructions.ts` 支持用户层、项目根到当前目录的链路、`AE.override.md`/`AGENTS.override.md` 等覆盖名，并将默认总预算设为 32 KiB。
3. **工作区和子代理已经有真正的授权边界**：工作区使用 allowed roots、真实路径校验、租户目录隔离、session binding epoch/CAS；子代理保存并验证父任务的工作区快照，子代理根目录只能是父任务授权根的子集。

但与 ChatGPT Learn/Codex 文档的“配置即分层合同、项目层需可信、规则可审查可测试、子代理能力窄化、环境与工作树隔离”原则相比，仍有 **6 个优先级较高的缺口**：

- **P0：配置层级在不同启动入口存在两套解析 seam，文档、注释和实现存在漂移风险。** `bootstrapRuntimeEnvironment()` 与 `resolveRuntimeLaunchConfig()` 对显式环境变量和 managed 配置的处理阶段不同；需要一个单一、可打印、可测试的最终解析结果作为权威。
- **P0：项目配置没有等价于 Codex “trusted project” 的显式信任闸门。** 当前 `.ae/aether.json`/兼容 `.aether/aether.json` 会被引擎自动读取，虽然字段已白名单化，但项目仍可影响 `runtimeProfile`、存储后端、历史后端、指令 fallback 和预算；这比“只在信任项目时加载项目 `.codex/` 层”更宽。
- **P0：规范的 `.ae/` 目录被 `.gitignore` 整体忽略。** 源码和 `docs/cli.md` 把 `.ae/` 描述为新的共享项目配置位置，但当前仓库不能通过 Git 共享 `.ae/aether.json` 或 `.ae/AE.md`；这会导致“规范位置”和“可复现配置”脱节。
- **P1：规则系统不是仓库可审查的 Codex 风格命令规则。** 当前规则是 admin/数据库中的 `allow|ask|deny` + 命令 basename + 参数正则策略；没有项目层 `.rules`、前缀匹配语言、`execpolicy check` 式 dry-run 或规则单元测试入口。
- **P1：profile 概念被拆成两个名字但没有清晰的职责边界。** `runtimeProfile`（`full`/`cli-lite`）和 `configProfile`（用户 JSON 差异层）都叫 profile；后者没有 Codex 风格的模型/权限/沙箱/工具档案语义，容易把“持久化/启动合同”与“工作模式”混用。
- **P1：子代理有内置 `research`/`executor`/`general` 和 DB Agent 配置，但缺少仓库级窄职责 agent 模板。** Codex 文档建议用可复用、窄而有主张的 custom agents；当前最接近的能力是运行时 Agent 记录和三种内置角色，尚没有 `.codex/agents/*.toml` 等可审查、可版本化的 project-scoped agent 定义。

**最优总体方案**：保留 Aether 自己的 JSON/HTTP/DB 运行时模型，不照搬 Codex 文件格式；但采用 Codex 的分层思想，形成下面的职责分工：

- **受管层**：仅放 operator/security/路径/强制策略，且不可被项目文件或 UI 降级。
- **用户层**：`~/.aether/aether.json` + 差异 profile，只放个人默认值和本机工作模式，不放项目授权事实。
- **项目共享层**：可提交的 `.ae/aether.json`、项目指令和（未来的）窄职责 agent/rule 模板，只放非秘密、非 operator 的行为约定。
- **显式环境/CLI 层**：只做一次性、自动化、隔离测试和 secret 注入；不把长期默认值散落在 shell 脚本。
- **数据库运行态层**：只放会话/租户/Agent/审批等动态事实，不再作为“谁覆盖谁”的隐式配置源。
- **工作区层**：始终用显式绑定和 allowlist 传递路径；把逻辑路径防护明确写成“不是 OS sandbox”，需要强隔离时使用受控 runtime/worktree/container。

## 2. 官方一手依据

本审计使用 `learn.chatgpt.com` 的 ChatGPT Learn/Codex 官方文档；以下是页面的 canonical URL（页面当前可访问，2026-11-27）：

### 2.1 Customization

- [Customization overview](https://learn.chatgpt.com/docs/customization/overview)：把 `AGENTS.md`、memories、skills、MCP、subagents 定义为互补层；AGENTS 保持持久项目指导，skills 负责可复用流程，MCP 提供外部系统能力，subagents 负责委派。
- [Config basics](https://learn.chatgpt.com/docs/config-file/config-basic)：说明用户配置、项目配置、profile、CLI override、受管配置和内置默认值的优先级，以及项目配置只在 trusted project 中加载的原则。
- [Config advanced](https://learn.chatgpt.com/docs/config-file/config-advanced)：说明 profile 文件、`CODEX_HOME`、配置状态目录、provider 与一次性 CLI override。
- [Environment variables](https://learn.chatgpt.com/docs/config-file/environment-variables)：强调持久设置放配置文件，环境变量用于 shell 级 override、自动化 secrets、安装器和诊断；并区分 `CODEX_HOME`、认证变量和 `RUST_LOG`。

### 2.2 Agent configuration

- [AGENTS.md discovery](https://learn.chatgpt.com/docs/agent-configuration/agents-md)：规定全局层和项目层的发现链；每个目录最多选一个 instruction 文件；从根到当前目录合并，近目录在后；默认总大小 32 KiB；支持 `AGENTS.override.md`，fallback 文件名由配置明确声明。
- [Rules](https://learn.chatgpt.com/docs/agent-configuration/rules)：规则是独立于指令的命令执行控制面；支持 prefix matching、`allow/prompt/forbidden`、最严格决策胜出、inline match/not-match 测试和 `execpolicy check`。
- [Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents)：建议对独立的读密集工作并行委派；子代理继承父 sandbox/approval；custom agent 应窄职责、可指定模型/推理强度、可禁用能力，但不能替换父会话权限。

### 2.3 Project / environment boundary

- [Projects](https://learn.chatgpt.com/docs/projects)：项目用于跨聊天共享工作上下文；应把稳定、可复用的项目资料与只对单次请求有效的附件区分开。
- [Local environments](https://learn.chatgpt.com/docs/environments/local-environment)：本地环境可以声明 worktree setup scripts 和常用 actions；配置可以放到项目的 `.codex` 目录并提交共享。
- [Environment modes](https://learn.chatgpt.com/docs/environments/modes)：Local、Worktree、Cloud 是不同的执行/隔离形态；Cloud 不自动获得本机文件、进程、浏览器登录或 VPN；Worktree 用于隔离变更。

**借鉴边界**：这些文档描述的是 Codex 产品合同，不是 Aether 的兼容性规范。本报告把它们用于比较配置分层、信任边界、可审查性和工作区隔离原则，不主张直接复制 TOML、Starlark 或 Codex 内部实现。

## 3. 当前 Aether 配置模型（按实际源码）

### 3.1 稳定配置层级

源码声明的低到高顺序为：内置默认 → 用户 `~/.aether/aether.json` → 用户 profile → 项目 `.ae/aether.json`（兼容 `.aether/aether.json`）→ 显式 CLI/环境变量 → 受管配置；见 `src/core/aether-config.ts:14-20`、`src/core/runtime-profile.ts:521-528`。

启动合同的实际文件定位和合并在 `src/core/runtime-profile.ts:219-266`：

- 用户层：`<globalDir>/aether.json`，默认 `~/.aether/aether.json`。
- profile 层：`<globalDir>/profiles/<name>.json`，另兼容 `<globalDir>/<name>.config.json`；由 `AETHER_CONFIG_PROFILE` 或用户配置中的 `configProfile` 选择。
- 项目层：优先 `<project>/.ae/aether.json`，若不存在才读 `<project>/.aether/aether.json`。
- managed 层：Windows 为 `%PROGRAMDATA%\\Aether\\settings.json`，macOS 为 `/Library/Application Support/Aether/settings.json`，Linux 为 `/etc/aether/settings.json`；见 `src/core/aether-config.ts:90-98`。
- 项目字段通过 `restrictProjectConfig()` 过滤；当前允许 `runtimeProfile`、存储后端、指令预算/fallback、`osmMode` 和 agent 预算，禁止大部分 provider/auth/path/operator 字段；见 `src/core/config-policy.ts:10-60`。
- 项目 `env` 又被限制为五个行为预算键；见 `src/core/config-policy.ts:30-37,63-67`。

实现的优点是：项目配置不是任意 `process.env` 注入，且用户/项目/managed 的字段合并不是把完整对象直接交给 UI。`src/core/aether-config.ts:174-226` 还记录 managed keys，防止运行态设置覆盖受管字段。

### 3.2 两个运行 profile 与一个配置 profile

当前存在三层含义：

| 名称 | 当前值/位置 | 实际职责 | 证据 |
|---|---|---|---|
| `runtimeProfile` | `full` / `cli-lite` | 启动合同、文件/SQLite 后端、cron/memory/maintenance 等特性 | `src/core/runtime-profile.ts:15-19,314-330` |
| `configProfile` | `~/.aether/profiles/<name>.json` | 用户差异配置层，覆盖部分稳定字段 | `src/core/aether-config.ts:58-63,112-127`；`src/core/runtime-profile.ts:231-265` |
| tool profile | `general` / `code` | 决定可暴露工具集合，不等价于运行 profile | `src/tools/tool-profile.ts:3-4,23-50`；`docs/cli.md:84-93` |

`cli-lite` 当前默认文件化模型/配置/历史，关闭 memory/cron/maintenance，并保留独立的关联 SQLite；见 `src/core/runtime-profile.ts:314-329`、`README.md:20-22`、`docs/cli.md:39`。这是很好的职责收窄，但名称容易让使用者把 `configProfile=code`、`runtimeProfile=cli-lite` 和 tool profile `code` 混为一谈。

### 3.3 环境变量

`.env.example` 是当前最完整的用户入口说明，列出了监听、数据目录、加密/认证、workspace runtime、provider、上下文预算、OSM、安全模式、memory、skills、MCP 和日志变量；见 `.env.example:1-89`。

实现中重要的路径/启动变量包括：

- `AETHER_GLOBAL_DIR`：替换 `~/.aether`，见 `src/core/aether-config.ts:81-88`。
- `AETHER_CONFIG_PROFILE`：选择用户 profile，见 `src/core/aether-config.ts:117-127`。
- `AETHER_RUNTIME_PROFILE`、`AETHER_MODEL_STORE`、`AETHER_CONFIG_STORE`、`HISTORY_BACKEND`、`AETHER_SQLITE_MODE`：启动合同/后端选择，见 `src/core/aether-config.ts:188-214`。
- `AETHER_PROJECT_DOC_MAX_BYTES`、`AETHER_PROJECT_DOC_FALLBACK_FILENAMES`：项目指令加载策略，见 `src/core/aether-config.ts:197-205`。
- `WORKSPACE_ROOT`、`AETHER_ALLOWED_WORKSPACE_ROOTS`：工作区根和 allowlist，见 `src/workspace/manager.ts:44-55`。
- `AETHER_WORKSPACE_BINDINGS_FILE`：绑定事实文件位置，见 `src/workspace/manager.ts:57-70`。

`runtime-profile.ts` 在 `src/core/runtime-profile.ts:464-486` 组装跨 launcher 的环境合同，并把安全、不含 secrets 的运行摘要返回给客户端；`docs/cli.md:99-104` 说明 `/config`、`/workspace` 等查看入口。

### 3.4 项目指令链

`src/core/project-instructions.ts` 的行为如下：

1. 每个目录按 `AE.override.md`、`AE.md`、fallback 的 override、fallback 的顺序只选一个；见 `:54-60,72-79`。
2. fallback 默认是 `AGENTS.md`、`.agents.md`、`CLAUDE.md`，见 `src/core/runtime-profile.ts:21-24`。
3. 用户层先读取 `~/.aether/<instruction name>`；项目层从根到当前工作目录合并，近目录追加在后；见 `src/core/project-instructions.ts:88-101,109-141`。
4. 读取总量默认 32 KiB，最大 1 MiB，超出时截断；见 `:109-157`。
5. `getProjectContextBlock()` 每个请求重新读取项目上下文，避免必须重启 Engine 才能看到指令变化；见 `src/core/project-context.ts:11-22`。

当前仓库实际存在 `.aether/AE.md` 和根 `AGENTS.md`，没有 `.ae/AE.md`；因此当前项目同时具有兼容的 `.aether/AE.md` 项目上下文与根 `AGENTS.md` fallback。`.aether/AE.md` 自己也说明了这套迁移语义，见 `.aether/AE.md:1-28`。

### 3.5 Rules / 安全策略

当前 Aether 的“规则”是另一种产品模型：

- `src/security/policy-engine.ts:5-14` 定义 `allow`、`ask`、`deny` 和 `safe`、`standard`、`full-access` 三种会话安全模式。
- `src/security/policy-engine.ts:72-86` 的 `PolicyRule` 以命令 basename、可选参数正则、priority 和 action 表达规则。
- 管理后台提供规则 CRUD/evaluation/archive/restore 路由，见 `docs/docs/http-routes.md:36-43`、`docs/operations/engine-admin.md`。
- `DEFAULT_SECURITY_MODE` 非法值回退 `safe`，未设置默认为 `standard`；见 `src/security/policy-engine.ts:40-61`。

这套策略具有 operator 集中控制、审计和优先级等优点，但它不是可提交的项目规则文件，也没有 Codex 文档所说的 prefix-rule 语言和独立的 `execpolicy check` 验证入口。

### 3.6 Subagents / Agent configuration

当前实现已具备较强的运行时能力：

- 内置角色为 `research`、`executor`、`general`；`research` 明确 read-only，不执行命令、不改文件、不生成交付文件；见 `src/core/subagent/builtin-roles.ts:2-29`。
- 工具 profile 的 `code` 集合包含读写文件、命令、子代理、skills、MCP、browser 等；扩展工具还需经过 profile 判断；见 `src/tools/tool-profile.ts:23-50`。
- 自定义 Agent 的 persisted 配置包含 system prompt、model、skills、MCP servers、knowledge bases 和 allowed tools；插件 mount 会检查 skill/MCP 是否属于当前 Agent；见 `src/plugins/agent-configuration.ts:8-49`。
- 子代理 continuation 保存 `workspacePaths`、`projectRoot`、`cwd` 并在恢复时验证；见 `src/tools/subagent/subagent-tool.ts:294-380`。

这已经满足“能力按 Agent 授权而不是只靠 prompt”的重要原则；缺口是没有一个可随仓库审查、可版本化的窄职责 Agent 模板目录，也没有与 `agents.max_concurrent_threads_per_session` 类似的明确配置合同（至少在本次审计所见的 project config/文档入口中没有发现）。

### 3.7 Workspace boundary

`WorkspaceManager` 的实际边界强于单纯的 `cwd`：

- 根和额外 allowlist 在构造时解析；见 `src/workspace/manager.ts:44-55`。
- 绑定目录必须存在、是目录、真实路径合法，并默认落在 allowed roots；认证租户还要通过 private-root/tenant 目录约束；见 `src/workspace/manager.ts:136-185`。
- 绑定以 tenant + session 为键，绑定 epoch 用 CAS 保护，读操作前后和实际 dispatch 前都再次核验；见 `src/workspace/manager.ts:276-313,350-368`。
- 路径解析拒绝 NUL、编码穿越、越过绑定根和不允许的 symlink spelling；见 `src/workspace/manager.ts:318-347`。
- 子代理只能继承父工作区根的子集，且父 binding 改变会使子代理失效；见 `src/workspace/manager.ts:244-269`、`src/tools/subagent/workspace-scope.ts:8-31`。

但这仍是**应用层路径授权**，不是 OS sandbox。仓库自己的运行指南也明确说明 cwd/shell:false 不能等同于 OS 级隔离；见 `docs/runtime-guide.md` 的安全与可观测性部分、`README.md:18-22`。这与官方 Local/Worktree/Cloud 文档所说的执行环境隔离不是同一层能力。

## 4. 对照官方原则的差距矩阵

| 主题 | 官方原则 | 当前实现 | 评价 | 最优补齐方向 |
|---|---|---|---|---|
| 配置优先级 | CLI override > trusted project layers > profile > user > managed/system/default 按产品策略 | managed / explicit env/CLI / project / profile / user / default；但有两个解析 seam | **部分符合，需统一** | 生成一个最终 `resolved configuration`，所有 launcher 和 `/config` 共用；为每项显示 source、phase、可覆盖性 |
| 项目信任 | project `.codex` 仅在项目 trusted 时加载；机器 provider/auth 等不可由项目覆盖 | project JSON 白名单化，但自动读取；无显式 trust gate | **重要缺口** | 引入 project trust/approval；未信任时只加载指令，或只加载极小的非安全行为字段 |
| 用户与项目 config | 用户 `~/.codex/config.toml` + 项目 `.codex/config.toml` 可提交共享 | 用户 `~/.aether` + 规范 `.ae`，但 `.ae/` 被整体 ignore；当前实际仍使用兼容 `.aether` | **文档/仓库契约漂移** | 让非秘密 `.ae/aether.json`、`.ae/AE.md` 可提交；继续忽略 `.ae/mcp.json` 和 secrets |
| profile | profile 是差异层，专注于不同工作模式；不把 profile 选择放进项目层 | `configProfile` 是 JSON 差异层，另有 `runtimeProfile` 和 tool profile | **能力有，命名不清** | 改文档术语：`launch profile`、`user config profile`、`tool profile`；禁止项目选择 user profile |
| 环境变量 | 持久设置放 config；env 用于 shell override、automation secrets、installer/diagnostic | `.env.example` 很全；Aether config 会把字段映射到 env；项目 env 已限制 | **基本符合** | 补一份机器可读 schema/分类表，明确 secret、startup-only、runtime-hot、project-safe 四类 |
| 指令发现 | 全局 + root-to-cwd，每目录最多一个，override 优先，32 KiB 上限 | 用户 + `.ae`/`.aether` + root-to-cwd，32 KiB，fallback/override | **较好，但有迁移边角** | 把 `.ae/AE.md` 与根 instruction 选择规则统一成“每个逻辑目录最多一个”；增加 source chain 诊断 |
| Rules | 独立、可审查、可测试、prefix matching、最严格决策胜出 | admin DB 规则 + priority + arg regex + evaluation API | **安全能力有，开发体验缺** | 保留 admin 规则为最高层；增加受信项目规则 overlay 和 dry-run/test，不允许项目弱化 admin deny |
| Subagents | 并行适合读密集工作；custom agent 窄职责；继承 parent sandbox/approval | `research/executor/general`、DB Agent、工具过滤、父 workspace 快照 | **运行时强，配置产品化不足** | 增加 project-scoped agent templates；给审计/调研默认 read-only，明确并发上限和成本 |
| Workspace | Local/Worktree/Cloud 是不同隔离形态；setup/actions 可复用 | session binding + allowed roots + CAS；无 `.codex` setup/actions 等价物 | **路径授权强，环境隔离不足** | 明确 Local path guard 与 OS sandbox 的边界；为 worktree/container 提供显式 operator 配置 |
| 可观测性 | 能验证 instruction、rules、配置来源和 subagent activity | `/config`/`/workspace` 有摘要；规则有 admin evaluation；instruction sources 主要是内部结果 | **可见性不完整** | `/config` 输出非秘密 source chain、effective values、masked env categories、instruction source files |

## 5. 关键具体发现

### 5.1 P0：配置解析应只有一个权威 seam

`src/core/runtime-profile.ts` 同时存在：

- `bootstrapRuntimeEnvironment()`：为了避免静态 import 提前打开数据库，在启动早期读取文件配置并写入环境，见 `:269-331`。
- `resolveRuntimeLaunchConfig()`：处理 launcher options 后再次应用 managed overrides，见 `:441-500`。

前者在解析 profile 时先看显式 `env.AETHER_RUNTIME_PROFILE`（`:285-288`），后者则在 launcher 参数之后重新应用 managed 字段（`:441-449`）。这可能是有意的“早期初始化 + 最终合同”设计，但它意味着：

- 不同入口若只调用其中一个函数，优先级可能不同；
- `docs/cli.md:15` 宣称的稳定顺序需要逐入口测试，而不能只读注释；
- `/meta` 的 `precedence` 目前是静态数组（`:521-528`），不等于本次实际每个字段的 source。

**建议**：保留早期 bootstrap，但让它只解析不可避免的最小字段；所有最终字段由一个 immutable `ResolvedConfig` 计算，并返回每个 key 的 `source`、`lockedBy`、`phase`。测试至少覆盖 direct Engine、CLI child、desktop-owned child、remote URL 四条启动链。

### 5.2 P0：项目配置的信任语义还不够窄

Codex 官方文档明确把 trusted project 作为 project-scoped config/rules/hooks 的加载前提。Aether 当前通过白名单降低风险，但并未区分“项目文件可信”和“不可信”：

- `runtimeProfile`、`modelStore`、`configStore`、`historyBackend`、`sqliteMode` 可以由项目文件参与决定；见 `src/core/config-policy.ts:10-20`。
- `projectDocMaxBytes` 和 fallback filenames 影响 prompt 注入边界；
- `agent` 预算也可项目化；
- 只有 `env` 被进一步限制为行为预算键；
- `.ae` 目录还被 `.gitignore` 整体忽略，导致用户无法清楚看到“这份项目配置是否来自受信提交”。

**建议分层**：

- 未信任项目：只读 instruction 文件；不加载项目 JSON 的启动/存储/环境配置。
- 已信任项目：允许非安全行为字段，如 OSM、上下文预算、指令字节预算。
- operator/managed：决定 runtime profile、存储、路径、认证、workspace allowlist、默认安全级别和 admin deny。
- 显式 CLI/env：允许一次性覆盖，但受 managed hard constraint 限制。

### 5.3 P0：`.ae/` 规范位置与 Git 共享相冲突

`src/core/project-storage.ts:4-23`、`src/core/aether-config.ts:7-12` 和 `docs/cli.md:13-24` 都把 `.ae/` 定为规范的新位置；但 `.gitignore:40-43` 直接忽略 `.ae/`。因此：

- 新项目配置无法自然地随仓库共享；
- 当前实际依赖 `.aether/AE.md` 和根 `AGENTS.md`，与迁移说明不一致；
- 任何“把配置提交进仓库”的建议都会被 Git 静默忽略。

**建议**：不在本次审计中改动 `.gitignore`，但后续应采用精细 ignore：默认忽略 `.ae/*`，只 unignore 明确无秘密的 `aether.json`、`AE.md`、可审查的 agent/rule 模板；继续忽略 `mcp.json`、本地 secrets、运行态和缓存。若团队不希望提交 `.ae`，则应把文档改为“`.ae` 是本机项目状态”而不是共享配置，二者必须择一。

### 5.4 P1：Rules 应分为 operator policy 与 project policy

Aether 现在的 admin rule 适合做 operator policy：集中管理、可审计、可 archive/restore、按优先级计算，并且不让普通 project 文件直接改变它。这一层不应被替换。

缺失的是开发者需要的 project policy：例如“本仓库禁止直接执行生产部署”“允许 `npm test -- <path>`，但 `git push` 必须 prompt”。Codex 的借鉴原则不是照搬 Starlark，而是：

- 规则文件可 code review；
- 规则决定可预测、最严格 wins；
- 规则自身带 match/not-match 测试；
- 有一个不执行命令的 evaluator。

**建议**：新增一个安全子集（JSON/TOML 均可）作为 project overlay，默认只允许收紧、不能放宽 managed/admin deny；把规则 evaluator 放到既有 test 体系或 CLI 的 `policy check` 命令中；保留 admin DB 规则为更高层，且在 `/config` 中显示“命中来源”。

### 5.5 P1：Profile 应拆名而不是继续复用

推荐在文档和 API 中固定以下术语：

- **Launch profile**：`cli-lite` / `full`，决定持久化和可选后台能力。
- **User config profile**：`audit-readonly` / `dev` / `desktop`，只覆盖用户默认值。
- **Tool profile**：`code` / `general`，决定模型可见工具目录。
- **Agent role**：`research` / `executor` / `general`，决定子代理角色和 read-only 语义。
- **Security mode**：`safe` / `standard` / `full-access`，决定审批和命令策略。

当前 `docs/cli.md:89-91` 把 `--profile code|general` 和 `--config-profile <name>` 放在同一组选项中，虽然实现可区分，但用户体验上仍容易误读。

### 5.6 P1：Read-only 需要“工具能力 + 运行权限”双重保证

`research` 内置角色明确要求不执行命令和不修改文件，这是好的 prompt/role contract；同时 `subagent-tool.ts` 和工具 registry 还对 read-only action 做拦截，这提供了执行层保障。

不过官方 subagent 文档提醒：custom agent 文件不能替换父 sandbox/approval。Aether 也应明确：

- `research` 是角色级能力收窄，不等价于 OS 只读；
- `DEFAULT_SECURITY_MODE=safe` 不是“所有文件只读”；
- 真正的只读审计应同时使用 `research`、只读工具 allowlist/child registry、受控 workspace 和不含凭据的环境；
- 任何需要写成果的调研，应由 parent agent 在单独明确授权后完成。

### 5.7 P1：Workspace 边界需要在产品文档中分层命名

当前 `WorkspaceManager` 做了大量正确的应用层防护，但以下术语不应混用：

- **workspace authorization**：当前 session/tenant 可访问哪些真实路径；由 allowlist、binding、tenant rule、CAS 负责。
- **tool authorization**：当前 Agent/子代理可以调用哪些工具；由 tool profile、Agent allowedTools、plugin scope 负责。
- **process sandbox**：命令进程是否被容器、受限 runtime、OS sandbox 隔离；当前 `cwd` 和 `shell:false` 不提供这一保证。
- **Git worktree isolation**：工作副本是否与当前 checkout 分离；当前仓库没有 Codex `.codex` setup/actions 等价配置合同。

最优方案不是把 workspace root 再做成万能安全开关，而是让 operator 明确选择 `local-path-guard`、`restricted-files`、`container` 或 `worktree`，并在 `/meta`/`/config` 显示实际模式。

## 6. 推荐配置方案

### 6.1 推荐的长期目录布局

```text
<repo>/
├─ AGENTS.md                         # 团队通用工程规则；保持短小
├─ <subdir>/AGENTS.md                # 只放该目录的专属规则（需要时）
├─ .ae/
│  ├─ aether.json                    # 可提交的非秘密项目行为默认值
│  ├─ AE.md                          # 可选：项目上下文；不要与 AGENTS.md 重复
│  ├─ agents/                         # 建议能力：窄职责 agent 模板
│  └─ rules/                          # 建议能力：只能收紧权限的项目规则
└─ .ae/mcp.json                      # 若含 URL/header/token，保持忽略，不提交

%USERPROFILE%\\.aether\\
├─ aether.json                        # 个人默认值
├─ profiles\\
│  ├─ dev.json
│  ├─ audit-readonly.json
│  └─ desktop.json
├─ AE.md                              # 个人工作习惯；不要放项目事实
└─ secrets\\                           # 仅本机/受管注入
```

当前仓库已经有 `.aether/AE.md` 和 `.aether/aether.json` 兼容层；迁移时应保留只读兼容，避免一次性删除用户已有文件。

### 6.2 推荐优先级合同

最终对外公布一条并由所有入口共用的顺序：

```text
managed hard constraints / operator policy
  > explicit CLI flags and one-shot environment
  > trusted project .ae/aether.json
  > selected user config profile
  > user ~/.aether/aether.json
  > built-in defaults
```

附加规则：

1. 项目配置不能选择用户 profile、provider、auth、secret、host path、workspace allowlist 或降低 admin deny。
2. managed 层可以限制 allowed values，而不是只把一个 JSON 文件当普通 defaults。
3. 运行态数据库只保存 mutable state；不能通过 UI 隐式改变 launch contract。
4. `/config` 返回每个非秘密字段的 effective value、source、locked/overridable 状态；路径和 secret 默认脱敏。
5. 任何 fallback/legacy path 都必须在 `/config` 标为 compatibility，避免用户误以为它是当前写入位置。

### 6.3 推荐的默认工作模式

| 场景 | launch profile | tool/agent | security | workspace | 说明 |
|---|---|---|---|---|---|
| 交互开发 | `cli-lite` | `code` + `general`/`executor` | `standard` | 明确绑定的项目目录 | 需要写入时由用户审批；不使用生产 data dir |
| 文档/配置审计 | `cli-lite` | `code` + `research` | `safe`，再叠加 read-only tool set | 只允许目标仓库 | `safe` 本身不等于 OS 只读；禁止 production DB/credentials |
| 桌面完整能力 | `full` | `general`/`code` | `standard` | desktop-owned binding | 明确承认 full 的持久化和后台能力 |
| CI/自动化 | `cli-lite` | 最小 tool allowlist | managed 强制 `safe` 或受限 runtime | 临时隔离目录 | secrets 只通过进程环境/secret manager 注入，任务结束清理 |

对于本次这类审计，推荐使用 `cli-lite + research/read-only + safe + 目标仓库绑定`；写入结果文件是单独、明确授权的交付动作，不应被误解为审计过程拥有通用写权限。

### 6.4 推荐的 project config 内容边界

项目共享配置建议只包含非秘密、非 operator 的行为默认值，例如：

```json
{
  "$comment": "Only project behavior defaults; never put provider keys, auth, paths, or secrets here.",
  "projectDocMaxBytes": 32768,
  "projectDocFallbackFilenames": ["AGENTS.md", ".agents.md", "CLAUDE.md"],
  "osmMode": "balanced",
  "agent": {
    "contextWindowBudget": 268000,
    "toolOutputMaxChars": 4000
  }
}
```

不建议放入项目共享文件的字段：`runtimeProfile`、`configProfile`、`modelStore`/`configStore`/`historyBackend`、`AETHER_GLOBAL_DIR`、`WORKSPACE_ROOT`、`AETHER_ALLOWED_WORKSPACE_ROOTS`、provider/auth/secret、任何可扩大权限的 security default。若产品决定允许其中一部分，必须先有 trusted-project 闸门和受管约束。

### 6.5 推荐的 profile 内容边界

用户 profile 可以保存差异，不复制整份配置：

- `dev`：`cli-lite`、常用模型/预算、交互 `standard`。
- `audit-readonly`：`cli-lite`、文件化状态、`safe`、较低并发/预算；再由调用方选择 `research` 和只读工具集合。
- `desktop`：显式 `full`，只有桌面自管进程选择。

不要把 API key 直接写入 JSON profile；provider 的 secret 仍走已有 secrets/环境注入机制。不要把 `audit-readonly` 当作 sandbox 的替代品。

## 7. 建议的补齐顺序（不在本次执行）

### P0：先统一合同和信任边界

1. 为四种入口（direct Engine、CLI child、desktop child、remote URL）增加配置解析矩阵测试，断言每个 key 的实际 source。
2. 让 `bootstrapRuntimeEnvironment()` 只完成最小早期 seam；最终配置由一个 resolver 生成，并供 `/meta`、`/config`、launcher 共同使用。
3. 引入 project trust 状态；未信任项目不加载启动/存储/环境配置。最初可以只允许 instruction 文件。
4. 解决 `.ae/` 的 Git 策略：unignore 明确的非秘密文件，或把“不可提交”写成正式契约，不能维持现在的两套说法。

### P1：提升可审查性和操作安全

5. 保留 admin DB policy 作为最高 operator policy；增加 project policy 的只收紧 overlay、dry-run evaluator 和 match/not-match 测试。
6. 将 profile、tool profile、agent role、security mode 的名称和 CLI 帮助分开，避免 `--profile` 与 `--config-profile` 的认知冲突。
7. 为 `research`/审计建立一个可版本化的 agent 模板，明确 `developerInstructions`、模型/推理默认、工具 allowlist、不能继承写入的条件和预期输出格式。
8. 在 `/config` 显示 instruction source chain（文件名、scope、bytes、truncated）、config source（只显示非秘密 key）、policy source 和 workspace mode。

### P2：补齐环境产品能力

9. 为本地项目提供类似 setup/actions 的受管入口，但把安装/启动动作和 agent 可执行命令分开，不把任意 setup script 当成安全策略。
10. 明确 worktree/container/restricted-files 的执行模式，给每种模式写负向契约：不能把应用层 path check 宣称为 OS sandbox。
11. 增加配置 drift 检查：文档中的变量、JSON schema、`/config` 输出和源码 resolver 必须由测试/诊断交叉核对。

## 8. 本次未执行的事项

- 未修改 `src/**`、`.gitignore`、`.env.example`、现有文档或测试。
- 未创建测试配置、脚本、日志、截图、数据库或根目录临时文件。
- 未运行会改变数据库或生成生产数据的迁移、服务启动、模型配置向导、管理员写操作。
- 未读取 `data/`、`db.sqlite`、`secrets/`、真实 `.env`、会话 JSONL 或任何生产凭据。
- 未据当前未提交改动推断提交历史或发布状态。

## 9. 一手来源索引（仓库）

- 配置结构/用户目录/managed 目录：`src/core/aether-config.ts:1-236`
- 配置字段白名单：`src/core/config-policy.ts:1-67`
- 启动 profile、配置文件解析、环境合同、优先级摘要：`src/core/runtime-profile.ts:1-593`
- 项目指令发现与预算：`src/core/project-instructions.ts:1-158`
- 项目上下文注入：`src/core/project-context.ts:1-22`
- 兼容项目目录：`src/core/project-storage.ts:1-23`
- 当前仓库项目上下文：`.aether/AE.md:1-28`
- 当前仓库项目配置：`.aether/aether.json:1-5`
- 当前仓库约定：`AGENTS.md:1-16`
- 环境变量示例：`.env.example:1-89`
- CLI 配置和 workspace 说明：`docs/cli.md:1-122`
- 工具 profile：`src/tools/tool-profile.ts:1-51`
- 内置 subagent 角色：`src/core/subagent/builtin-roles.ts:1-34`
- Agent/Skill/MCP mount 范围：`src/plugins/agent-configuration.ts:1-51`
- 子代理工作区继承：`src/tools/subagent/workspace-scope.ts:1-32`、`src/tools/subagent/subagent-tool.ts:294-380`
- 工作区路径与 binding/CAS：`src/workspace/manager.ts:44-55,136-185,244-347,350-368,417-437`
- 安全模式与命令策略：`src/security/policy-engine.ts:1-543`
- `.ae` 当前 Git 忽略规则：`.gitignore:40-43`

## 10. 审计结论

当前实现不是“缺少配置系统”，而是已经有一个相当完整的 Aether-specific 配置/权限/工作区系统；它的问题主要是 **配置合同的可见性、信任闸门、共享位置一致性和规则/agent 的版本化可审查性**。最优路线不是继续堆新的环境变量或再复制一套 Codex 文件格式，而是：

1. 统一最终解析 seam，并让 effective source 可观察；
2. 把项目配置限制到 trusted、非 operator、非秘密的行为层；
3. 解决 `.ae` 规范目录被 ignore 的矛盾；
4. 将 admin policy 与项目可审查 policy 分层；
5. 将 `research`/read-only、tool allowlist、workspace binding 和受限 runtime 组合成明确的审计 profile；
6. 用 worktree/container/restricted-files 表达真正的环境隔离，不把路径检查冒充 OS sandbox。

这套方案能最大化借鉴官方文档的可维护性和安全边界，同时保留 Aether 现有的多租户、持久子代理、文件后端和 HTTP/SSE 运行时特性。

## 11. 本轮落地对账（2026-11-27，工作树当前状态）

本报告前文的 P0 建议已在当前工作树完成第一轮落地，后续阅读以本节和源码为准：

- `src/core/runtime-profile.ts` 现在由同一 resolver 生成 direct Engine、CLI child、Desktop child 要传递的 launch contract，并记录每个非敏感启动字段的 `source`/`locked` 摘要；CLI `/config` 与 `/meta.launchContract` 使用同一摘要。
- resolver 会清除自己上一次写入的派生环境值，再按新的 workspace/profile 重建默认值，避免 CLI 工作区切换时把 A 项目的 `jsonl/file` 或 B 项目的 `full/sqlite` 混带到下一次启动。
- 新增 `AETHER_PROJECT_CONFIG_MODE=trusted|instructions-only|disabled`。项目配置默认兼容 `trusted`；不受信任仓库可只加载 `AE.md`/`AGENTS.md` 指令而不加载项目 `aether.json` 启动配置。项目文件不能改变自身 trust mode。
- `AETHER_SQLITE_SCHEMA=coordination-only|full` 已进入用户/受管配置和完整启动合同；`cli-lite` 默认 coordination-only，明确选择 `full` 时会在摘要和子进程环境中保持 full。
- `.gitignore` 不再把 `.ae/` 整体吞掉：`aether.json`、项目指令和项目 skills 可审查/提交；MCP、secrets、state、cache 仍保持忽略。
- Desktop Engine 转发 `AETHER_PROJECT_CONFIG_MODE`，与已有的 `AETHER_SQLITE_SCHEMA` 等合同键保持一致。

仍需后续阶段完成的事项：

1. 把 source 摘要扩展为可显示的 instruction source chain（文件名、scope、bytes、truncated）。
2. 为 project rules/agent templates 增加可提交、可 dry-run 的 evaluator；现有 admin policy 仍是最高 operator policy。
3. 对 chat、tools、MCP、Skills、terminal、Git、LSP、upload/download、command jobs、subagents、rollback 和 permission continuation 做 coordination-only A/B 全入口回归。
4. 继续按动态表依赖清单评估无 SQLite 模式；在没有替代事务协调存储前，不能宣称物理移除 SQLite。
