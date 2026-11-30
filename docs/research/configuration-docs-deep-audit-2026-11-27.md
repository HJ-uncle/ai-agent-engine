# ChatGPT/Codex 配置文档深度审计（2026-11-27）

> **审计性质**：只读研究；未修改生产源码、测试源码、运行数据库或凭据。本文件是本轮唯一新增的仓库文档产物。
>
> **数据边界**：未读取或修改 `agent.db`、`data/` 下运行数据、会话、secrets 或生产凭据；未运行并发测试。官方文档页面仅通过 HTTP 读取并保存到本任务的 `.e2e-tmp/` 临时目录用于核对，临时抓取产物不属于交付内容。
>
> **审计基准**：当前工作树，而不是 `HEAD`。结论针对当前文件实际内容；不对未提交改动做提交归因。

## 1. 官方来源

本次逐页核对了用户指定的官方 ChatGPT/Codex Learn 页面。中文页明确提示其为 AI 翻译；涉及精确字段名称和产品行为时，后续实现应同时核对对应英文原文。

- [Customization overview](https://learn.chatgpt.com/zh-Hans/docs/customization/overview)
- [Config basics](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-basic)
- [Config advanced](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-advanced)
- [Config reference](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-reference)
- [Environment variables](https://learn.chatgpt.com/zh-Hans/docs/config-file/environment-variables)
- [Config sample](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-sample)
- [AGENTS.md](https://learn.chatgpt.com/zh-Hans/docs/agent-configuration/agents-md)
- [Subagents](https://learn.chatgpt.com/zh-Hans/docs/agent-configuration/subagents)
- [Rules](https://learn.chatgpt.com/zh-Hans/docs/agent-configuration/rules)

## 2. 结论先行

Aether 已经有一套明显超出“只有 `.env` + SQLite”的配置系统：有用户/档案/项目/受管层、`projectConfigMode` 信任闸门、32 KiB 项目指令预算、`.ae/rules`、`.ae/agents`、`/config`、session binding epoch 和受限工作区运行时。前两份研究报告中的大方向仍然成立，但当前工作树已经完成了其中一部分落地，因此需要把问题从“有没有能力”更新为“是否遵循同一套、可解释的配置合同”。

本轮独立审阅后，最值得优先处理的是：

1. **P0：把“默认值”和“强制要求”分成两种不同的优先级语义。** 官方 Codex 文档把配置值定义为默认值，把 requirements/托管策略定义为约束；Aether 目前把 managed 当成所有字段的最高值来源，容易造成“受管默认值”“不可降级要求”“平台硬边界”混在一起。应改成字段级 `source / lockedBy / phase / mergePolicy`，而不是仅打印一条静态 precedence 数组。
2. **P0：项目指令链和项目配置链目前不是同一个“当前工作区事实”。** `loadProjectInstructions()` 对 `.ae/AE.md` 有特殊短路规则，并在多工作区远程 Engine 中从进程环境读取指令策略；官方语义是从项目根到当前目录逐级、每层最多一个文件并合并，且每次运行/会话重建。应把 root discovery、active instruction chain、trust mode、budget 和当前 session binding 统一成一次解析结果。
3. **P0：规则决策不是官方“所有匹配规则取最严格”的语义。** 当前项目规则先于数据库规则、按 priority 取第一条，且 `standard` 会把 `deny` 转成 `ask`、把 `ask` 转成 `allow`；官方规则跨匹配项采用 `forbidden > prompt > allow`。项目规则只能收紧，不能间接削弱 operator deny/prompt。应先形成全部匹配项，再按来源约束和最严格决策合并。
4. **P0：环境变量入口仍是开放式 denylist，缺少机器可读的分类合同。** `restrictUserEnv()` 只拒绝少量键，其余任意环境名可以从用户/profile 文件进入进程；这和官方“持久设置写配置，env 用于 shell override、自动化 secrets、安装器和诊断”的边界不够清晰。需要 typed allowlist、secret 引用、startup-only/runtime-hot/project-safe 分类，以及未知键/高风险键诊断。
5. **P1：自定义 subagent 已有 `.ae/agents/*.json`，但和官方 custom-agent 合同仍不一致。** 缺少用户级 agent 目录、`developer_instructions`/`model_reasoning_effort` 语义、`[agents]` 全局开关/默认模型/默认推理强度/并发上限/中断消息等；当前 `systemPrompt`、`temperature`、`readOnly`、`allowedTools` 需要明确哪些是项目模板、哪些只能继承父会话。
6. **P1：工作区路径授权已经较强，但不能等同于官方 Local/Worktree/Cloud 的执行环境隔离。** 当前 `restricted-files`、`docker`、`host` 主要是运行时实现，且 `AETHER_WORKSPACE_RUNTIME`/镜像并未进入统一 launch contract 的 source 摘要；`project_root_markers`、worktree setup/actions、环境类型也没有同等的一等配置语义。
7. **P1：`docs/cli.md`、`.env.example`、启动 resolver 对同一配置的解释仍有漂移。** 例如 `.env.example` 写成环境/.env → 配置 → SQLite → managed，而 CLI 文档写 managed → 显式 → 项目 → profile → 用户 → 默认；`--profile` 是工具 profile，`--config-profile` 是持久配置档案，名字相近但职责没有在所有入口统一解释。

这些结论不意味着 Aether 应复制 Codex 的 TOML、Starlark 或产品名。建议复制的是**分层、可信项目、可观测来源、字段级强制策略、规则可测试性、子代理继承边界和环境隔离的概念**。

## 3. 官方合同中最关键的语义

### 3.1 配置层级不是单一的“谁覆盖谁”

官方 Config basics 给出的配置值顺序（高到低）是：CLI flag/`--config` → 受信任项目逐级配置 → profile 文件 → 用户配置 → 云端托管 config 默认值 → 系统配置 → 内置默认值；同时，官方单独说明 requirements/托管策略是约束而不是普通默认值，并且更高优先级策略可以压过更具体但更低的策略。

对 Aether 的含义：

- 需要把 `default`、`override`、`requirement/lock`、`hard boundary` 分开建模。
- “managed 最终覆盖所有字段”不能作为通用规则；例如 operator 可以锁死工作区运行时和认证，但不应把一个受管默认模型和用户的一次性请求 override 混成同一种覆盖。
- 同一字段可能需要不同 merge policy：标量取高优先级、列表替换/追加、允许集合取交集、禁止集合取并集、规则按最严格决策合并。
- `/config` 需要显示每个字段的 effective value（脱敏）、source、锁定原因、解析阶段和是否可被 CLI/项目覆盖。

来源：[Config basics](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-basic)、[Config reference](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-reference)。

### 3.2 项目配置只在 trusted project 层加载

官方说明：不受信任项目会跳过项目 `.codex/` 层，包括项目 config、hooks、rules；用户级和系统级配置仍然生效。项目 config 不能重定向凭据、改变主机控制元数据、改变 provider auth、选择 profile 或启用本机通知/遥测命令；项目相对路径以其 `.codex/` 目录为基准。

Aether 已有 `trusted | instructions-only | disabled`，这是正确方向，但要把“trusted 的项目资源集合”一次性定义清楚：当前 `.ae/aether.json`、`.ae/rules`、`.ae/agents`、`.ae/mcp.json`、`.ae/skills`、hooks/未来扩展是否全部受同一闸门控制，哪些是只读资源，哪些会触发执行。不能只对白名单字段做过滤后就默认等价于 trusted project。

来源：[Config basics](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-basic)、[Config advanced](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-advanced)。

### 3.3 AGENTS.md 是逐目录指令链，不是单个项目说明文件

官方语义：全局层在 `CODEX_HOME` 下先选 `AGENTS.override.md`，否则选 `AGENTS.md`，且只用第一个非空文件；项目层从项目根到当前工作目录逐级查找，每层最多选一个文件，候选顺序为 override、`AGENTS.md`、配置列出的 fallback；根到近目录拼接，近目录在后；空文件跳过；默认总上限 32 KiB。项目根默认由 `.git` 等 marker 决定，且可通过 `project_root_markers` 修改。

官方还把 `## Code Review Rules` 作为 AGENTS.md 中面向 GitHub review 的专门章节，并建议把反复出现的纠正沉淀到指南、让 CI/检查工具执行规则，而不是将 AGENTS.md 写成不可执行的长手册。

来源：[AGENTS.md](https://learn.chatgpt.com/zh-Hans/docs/agent-configuration/agents-md)、[Customization overview](https://learn.chatgpt.com/zh-Hans/docs/customization/overview)。

### 3.4 Rules 是独立的命令控制面

官方 `.rules` 具有以下关键语义：

- 每个生效配置层有自己的 `rules/`；项目规则只有在项目 `.codex/` 层 trusted 时才加载。
- 使用 token prefix matching，而不是单一 command basename + 整串参数 regex；pattern 位置支持 literal 或 `any_of`。
- 决策为 `allow / prompt / forbidden`，多条规则命中时最严格者胜出：`forbidden > prompt > allow`。
- 规则带可读 justification，并可带 `match`/`not_match` inline tests。
- 对 `bash -lc`、`bash -c`、`sh`、`zsh` 等 shell wrapper，能安全拆分时逐条评估；不能安全拆分时采取保守的整调用评估，防止把危险命令藏进安全前缀。
- 提供 `codex execpolicy check` dry-run，输出决定、命中规则和 justification；规则引擎解析应无文件系统等副作用。

来源：[Rules](https://learn.chatgpt.com/zh-Hans/docs/agent-configuration/rules)。

### 3.5 Subagents 是能力窄化和上下文隔离，不是权限升级

官方当前文档强调：子代理适合读密集、可拆分、并行的工作；会增加模型/工具调用成本；建议先用于探索、测试、排查和总结，对并行写入要谨慎。子代理继承父 sandbox 和 approval，不能通过 custom-agent 文件覆盖父权限；同时继承 provider、MCP 和 skills，可通过配置禁用个别 skill。自定义 agent 文件至少需要 `name`、`description`、`developer_instructions`，可指定 model 和 reasoning effort。

`[agents]` 全局配置包括 `enabled`、`max_concurrent_threads_per_session`、`default_subagent_model`、`default_subagent_reasoning_effort`、`interrupt_message`；启动时明确指定值优先于默认值。官方还区分个人 `~/.codex/agents/` 与项目 `.codex/agents/`，同名 custom agent 可覆盖内置 agent。

来源：[Subagents](https://learn.chatgpt.com/zh-Hans/docs/agent-configuration/subagents)。

### 3.6 环境变量有明确角色，不是第二个永久配置数据库

官方 Environment variables 页面把变量分为核心存储位置、安装器、认证/网络、诊断；强调长期设置写 `config.toml`，环境变量用于当前 shell 的临时 override、自动化凭据、安装行为和诊断。`CODEX_HOME` 统一配置/身份/日志/会话/技能/包元数据根目录；`CODEX_SQLITE_HOME` 只定位 SQLite 状态；provider API key 通过 provider 的 `env_key` 指定，而不是由客户端硬编码所有变量名；`RUST_LOG` 是诊断变量。

对 Aether 的含义：应把 `AETHER_GLOBAL_DIR`、状态库、历史、模型、secret、日志、诊断和 provider credentials 做成不同类别，不要只用“任意 env 字典”承载全部行为。

来源：[Environment variables](https://learn.chatgpt.com/zh-Hans/docs/config-file/environment-variables)、[Config advanced](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-advanced)。

## 4. 当前实现对账

### 4.1 已经存在且应保留的能力

| 能力 | 当前证据 | 评价 |
|---|---|---|
| 用户/档案/项目/managed 配置文件 | `src/core/runtime-profile.ts:254-318,321-358`；`src/core/aether-config.ts:47-77` | 有明确文件边界和项目字段过滤。 |
| 项目配置信任模式 | `src/core/runtime-profile.ts:332-343`；`src/core/config-policy.ts:10-56` | `instructions-only`/`disabled` 不加载项目启动配置；方向正确。 |
| 项目指令预算与 source | `src/core/project-instructions.ts:18-30,109-157` | 默认 32 KiB，按目录链选择，能返回 sources/truncated。 |
| 项目 rules / agents | `src/security/project-rules.ts:80-129`；`src/core/subagent/project-agents.ts:32-84` | 已有 bounded、禁止 symlink、trusted gate 和 `/config` 可见性。前一份 followup 对“完全没有项目模板”的结论已经过时。 |
| launch contract | `src/core/runtime-profile.ts:594-749` | direct/CLI/Desktop 复用同一 resolver 的方向正确。 |
| workspace binding/CAS | `src/workspace/manager.ts`、`src/tools/subagent/workspace-scope.ts:13-32` | session 绑定、epoch、父子 workspace scope 是重要安全优势。 |
| 配置可观测性 | `src/api/http/routes/config.ts:20-86`；`src/cli.ts:200-224` | `/config` 能展示 launch、workspace、agents、policy、instruction 摘要，但仍需补齐字段级来源和运行时隔离摘要。 |

### 4.2 配置和优先级缺口

#### P0-A：managed、explicit、project 的语义需要拆成“默认/覆盖/要求”

当前代码在 `src/core/runtime-profile.ts:385-399` 中把 `managed` 放在 source 选择的第一位，`applyManagedLaunchOverrides()` 在 `:272-298` 直接写入启动环境；`docs/cli.md:15` 也将“受管配置”列为最高优先级。这个做法可以作为 Aether 的 operator policy，但它并不等价于官方文档里的普通 config precedence。

需要明确的设计选择：

- `managed` 中哪些键是 `required`（例如 auth、workspace runtime、allowed roots、secret provider、禁止的 SQLite schema），哪些只是受管默认值（例如默认模型、日志级别、UI 偏好）。
- `explicit CLI/env` 是否能覆盖 managed default；若不能，响应中要显示 `lockedBy=managed`，不能只显示 source=managed。
- `project` 的标量、列表、规则和 capabilities 是否都用同一种“覆盖”语义；官方策略文档已经表明不同字段的合并规则可能不同。
- system/operator 层与 cloud/tenant 层是否是同一层。当前没有 `system`/`cloud-managed` 的独立 source，部署方无法表达“机器默认但可被用户 override”和“组织强制不可降级”的差异。

**建议的合同**：每个配置项输出 `{ value, source, phase, lockedBy?, mergePolicy }`；`source` 只说明来自哪里，`lockedBy` 说明为什么不能再覆盖；`requirements` 以约束集合进入解析，不伪装成普通值。

#### P0-B：最终解析 seam 仍需贯穿 session workspace

`resolveRuntimeLaunchConfig()` 已统一启动入口，但 `getProjectContextBlock()` → `loadProjectInstructions()`（`src/core/project-context.ts:15-21`）只传 `projectRoot/workingDirectory`，指令策略仍从 `process.env` 读取；`/config` 则在 `src/api/http/routes/config.ts:29-39` 为 session binding 重新计算 launch contract。远程 Engine 发生 `/workspace use` 后，项目文件和项目配置的 workspace root 已经是 session 级事实，但 max bytes、fallback、项目配置模式和 instruction source chain 仍有进程级/会话级混用风险。

此外，`src/core/project-instructions.ts:122-134` 在发现 `<project>/.ae/AE.md` 时不再读取 root `AE.md`/`AGENTS.md`，而官方是从项目根开始逐级合并；`src/core/project-instructions.ts:54-60` 又让 `AE.override.md`/`AE.md` 优先于所有 fallback。若这是 Aether 的有意 canonical 规则，必须在文档中明确它不是 Codex 兼容发现顺序；若目标是共享 AGENTS 生态，应改成每个逻辑目录同一候选序列、不要用 `.ae/AE.md` 短路整条根目录链。

还缺少官方对应的 `project_root_markers`/“找不到 Git 根时只检查当前目录”语义。当前 `projectRoot` 主要由 `--cwd`/`WORKSPACE_ROOT` 传入或直接取 `process.cwd()`；这在多仓库、仓库子目录和非 Git 工作区中会让项目级配置/指令边界不稳定。

#### P0-C：规则合并、匹配和 shell wrapper 语义不一致

当前 `src/security/policy-engine.ts:442-529` 的行为是：先找项目规则，命中第一条项目规则即返回；再按数据库 priority 处理。虽然 `:474-480` 阻止项目 allow 直接覆盖匹配的数据库 deny/ask，但它不能阻止项目 ask 先于数据库 deny 返回，也没有把所有匹配规则统一取最严格结果。

与官方规则相比的具体缺口：

- `src/security/project-rules.ts:44-73` 只支持 `command` basename、整串参数 `argPattern`、`allow/ask/deny`；没有 prefix token、`any_of`、`forbidden/prompt/allow` 的统一决策等级。
- 无 `match`/`not_match` inline tests；目前有 `PolicyEngine.check()` 和 HTTP `/security/policy/check`，但没有官方文档所示的 CLI dry-run 入口和可直接执行的规则文件测试合同。
- `detectInjection()` 是静态字符检测，不是官方对 shell wrapper 的安全拆分/保守整调用规则。`bash -lc 'safe && dangerous'`、变量展开、重定向、通配符和控制流应有明确的 parse-or-conservative 行为。
- 当前 `standard` 会对规则动作做 `deny→ask`、`ask→allow`（`policy-engine.ts:451-457`）；如果这是安全模式策略，应在规则合并后作为单独 policy transform，不能让 project/database precedence 失去可解释性；operator forbidden/hard boundary 应永远不可降级。
- Aether 的 hard-delete/tool redirect 是额外安全边界，可以保留，但应在 `/security/policy/check` 中明确显示 `hardBoundary`、命中的 rule 和最终 action。

#### P0-D：环境变量和配置文件的写入面仍然过宽

当前 `src/core/config-policy.ts:88-96` 的 `restrictUserEnv()` 是“除少量禁止键之外都允许”；`src/core/aether-config.ts:75-76` 还公开 `env?: Record<string,string>`。这会产生几个问题：

- 用户/profile 配置可以成为任意子进程环境注入器，未知键的拼写错误不会失败；`NODE_OPTIONS`、动态加载、代理、日志、区域、运行时开关等键的风险级别没有集中注册。
- project env 虽只允许五个预算键，这是正确的最小化方向，但没有 source/phase/热更新合同，且预算键同时映射到旧名 `MAX_ITERATIONS`/`TOKEN_BUDGET` 和当前上下文策略，容易让 profile、project、CLI 之间出现旧语义漂移。
- provider secret 仍通过 `system_config`、进程 env 和硬编码 provider 名组合解析：`src/core/llm-adapter/factory.ts:135-211`。官方以 `env_key` 把“provider 配置”和“实际 secret 变量名”解耦；Aether 应提供 secretRef/envKey，而不是在每个适配器里继续扩展固定变量列表。
- `.env.example:1-7` 写“环境/.env → 用户/项目 aether 配置 → SQLite → managed”，但 `docs/cli.md:15` 和 runtime source resolver 是 managed → explicit → project → profile → user → default；这不是同一维度的描述。应把 `.env` 的加载阶段、现有 shell 值、文件配置、SQLite 可变设置和 managed requirement 分开写清楚。

**建议**：新增版本化 `configuration-schema`（即使只作为内部 JSON schema/诊断输出），为每个键声明 `scope`、`sourceKinds`、`secret`、`startupOnly`、`hotReload`、`projectSafe`、`managedLockable`；用户/profile 只允许注册键，project 只能取 `projectSafe`；未知键产生可定位 warning 或 strict error。

### 4.3 AGENTS、rules、subagents 缺口

#### P1-A：AGENTS 发现链可用，但 Aether 特有 canonical 短路应重新定义

`src/core/project-instructions.ts` 已实现：用户层、root→cwd、每层最多一个文件、override、fallback 和 32 KiB budget。但它的默认序列是 `AE.override.md`、`AE.md`、`AGENTS.override.md`、`AGENTS.md`、`.agents.override.md`、`.agents.md`、`CLAUDE.override.md`、`CLAUDE.md`，并且 `.ae/AE.md` 存在时跳过根层选择。这与官方每层“候选文件中选一个”的 AGENTS 链不完全相同。

建议二选一并写入 `docs/cli.md`：

- **兼容模式**：默认按 AGENTS 语义工作，Aether 名称放入显式 fallback，且 `.ae/AE.md` 只作为 `.ae` 目录的文件，不替换仓库根层指令；或
- **Aether 模式**：保留 AE canonical，但明确它是 Aether-specific，提供 `/config?includeInstructions=true`/诊断命令列出每层候选、选中、被跳过原因，避免用户以为它完全兼容 Codex。

当前根 `AGENTS.md`（仓库约定）只有公开文档同步和测试/临时文件约束，没有 `## Code Review Rules`。若 Aether 的 review agent 需要读取 review-specific 规则，应补充与其审查入口对应的显式 section，或在 agent/review 配置中定义等价的、可版本化的 review rules，而不是假定普通工程约定自动等价于官方 review 规则。

#### P1-B：项目 agent 模板已存在，但缺少官方的用户层和全局 agent 控制面

当前 `src/core/subagent/project-agents.ts:6-84` 已支持 `.ae/agents/*.json`，默认 `readOnly=true`，有大小/数量/symlink/trusted 限制；这比先前报告“没有项目模板”的描述更准确。但和官方 custom agent 仍有差距：

- 没有 `~/.aether/agents/` 个人 agent 层，也没有清晰的 user → project 同名覆盖/优先级。
- schema 不要求官方的 `name`、`description`、`developer_instructions` 三元组；当前 `systemPrompt` 可选、`name` 可由文件名补出，导致发现信息和执行指令的可审查性不足。
- 没有 `model_reasoning_effort`，只有 `model`/`temperature`；运行时确有 `reasoningEffort` 类型，但它来自请求/父任务而非 agent 文件的稳定配置。
- 没有 `[agents]` 等价的 `enabled`、`max_concurrent_threads_per_session`、默认子代理模型/推理强度、`interrupt_message`；当前缺少并发、成本和中断可见性的统一上限/默认合同。
- `readOnly`/`allowedTools`/`mcpServers`/`knowledgeBases` 是能力窄化有用字段，但应明确：项目模板可减少能力，不能提升父会话 approval/sandbox、不能把 inherited provider/MCP 变成新权限；恢复时应把模板版本/hash 固化到 continuation。
- 内置角色是 `research/executor/general`（`src/core/subagent/builtin-roles.ts:1-30`），与官方 `default/worker/explorer` 命名不同；不必改名，但需要在 docs/CLI/API 中明确映射和行为差异。

#### P1-C：rules 应有版本化 schema、最严格聚合和用户可执行验证

当前 `.ae/rules/*.json` 有 `version:1`、最大文件/规则数、无符号链接和 `/config` source；这是良好基础。下一步应补：

1. `decision` 统一成 `allow/prompt/forbidden` 或提供明确映射，保留 Aether 的 `deny` 仅作为兼容别名。
2. token prefix/any-of matcher 和 wrapper 解析策略。
3. `match`/`notMatch` 加载时验证，错误应包含文件、规则名和失败样例。
4. 一个不启动 agent、不写 audit 的 CLI/HTTP dry-run 入口，输出最终决策、全部命中规则、source、justification、hard boundary。
5. 明确 operator/database/project/user rule 的层级：高层 deny/forbidden 永不被项目 allow/standard transform 弱化；多个匹配项先聚合再做模式转换。
6. 规则测试纳入现有 `src/security/**/__tests__/`，而不是在仓库根目录生成专项配置/脚本。

### 4.4 Subagent、环境隔离与入口一致性

#### P1-D：workspace path guard 与 OS sandbox/worktree 需要在配置合同中分层

当前 `src/security/policy-engine.ts:187-195` 已明确“工作目录不是 OS sandbox”；`deploy/workspace-runtime/README.md` 也区分 `restricted-files`、`docker`、`host`，并声明 OCI 不是完整 VM 隔离。这是正确的安全诚实性。

但当前统一 launch contract（`src/core/runtime-profile.ts:594-749`）主要覆盖 profile、storage、instruction policy、project config mode 和 paths；`.env.example:52-56` 中的 `AETHER_WORKSPACE_RUNTIME`、`AETHER_WORKSPACE_IMAGE` 没有同等的 `source/locked/phase` 摘要。结果是：

- `/config` 可能显示 workspace binding，却不能直接告诉用户命令究竟运行在 host、restricted-files 还是 docker，以及是否真正启用镜像/隔离。
- `host` 的“只接受 `AUTH_ENABLED=false`”与 `full-access` 安全模式是不同维度，文档必须明确二者不能互相替代。
- 官方 Local/Worktree/Cloud 是执行环境类型；Aether 应至少有一等 `environmentMode`（local/worktree/container/remote）和 `isolationGuarantee`（path-guard/OS-process/container/unknown），不要只暴露一个字符串 runtime。
- worktree、container、setup/action 的入口如果由 operator/deploy 脚本提供，应在 launch contract 中报告“是否已准备、由谁准备、失败是否 fail closed”，而不是只靠 README。

#### P1-E：CLI、Desktop、direct Engine、remote URL 的配置传播需要逐字段对账

`src/core/runtime-profile.ts:639-749` 已试图让 direct/CLI/Desktop 共用 resolver；`src/cli/engine.ts` 又把 allowed roots、workspace binding file、port、auth 等进程专属字段追加到子进程环境。这是正确架构，但仍有以下风险：

- `AETHER_WORKSPACE_RUNTIME`、`AETHER_WORKSPACE_IMAGE`、`AETHER_ALLOWED_WORKSPACE_ROOTS`、日志/诊断级别等并不都在同一份 launch source 摘要中。
- remote `--url` 下，CLI 的 `--cwd` 是“远程机器上的绝对路径”（`src/cli.ts` 的校验），而用户级 `--global-dir`/profile 不应被误认为会改变远程 Engine；`docs/cli.md` 需要把“client-side option”和“remote server-side option”分成表。
- workspace 切换时需要同时重算：project config trust、instruction fallback/max bytes、rules、agents、skills/MCP scope、runtime/isolation；不能只更新 binding epoch 和 cwd。
- `/config` 当前返回 `effective.environment` 的预算字段和 launch summary，但没有 model/provider/credential source 的脱敏摘要，也没有列出“被忽略的项目键”和“原因”。
- `--profile code|general` 与 `--config-profile <name>` 名称相近；前者是 tool exposure，后者是用户持久配置档案，必须在 `--help`、`docs/cli.md`、`/config` JSON 中使用不同命名，例如 `toolProfile` 与 `userConfigProfile`。

#### P1-F：项目/系统配置文件应支持可诊断的错误与未知字段策略

当前 bootstrap `readJson()` 在 `src/core/runtime-profile.ts:235-245` 中故意 best-effort，解析失败时静默返回 undefined；完整配置加载器会记录安全 warning，但 early bootstrap 和 final resolver 可能看到不同的文件状态。官方配置文档强调可验证、可诊断的配置行为；Aether 至少需要：

- 文件不存在、JSON 无效、schema 无效、字段被 trust policy 丢弃、字段被 managed lock 覆盖分别有稳定 code。
- `/config` 输出 `ignoredKeys`/`warnings`（只含 key/path，不含 secret），并注明是 startup-only 还是 request-time。
- 对受管配置解析失败采用 fail-closed 或明确的部署策略；不能一律当作“没有配置”。
- 对项目配置可选择 lenient（忽略未知并诊断）或 strict（trusted CI 直接失败），避免拼写错误悄悄回退默认。

## 5. 模型/提供商配置的额外缺口

官方 Config basics/reference 把默认 model、provider、approval、sandbox、MCP 等作为统一 config surface；Config advanced 还给出 profile 文件、CLI `-c/--config` 临时覆盖、provider 定义、`env_key`、model reasoning/verbosity/context window 等语义。

Aether 当前把模型主要放在 ModelsStore/system config/环境变量/请求 override 的混合路径：

- `src/core/llm-adapter/resolve-model.ts:30-57`：request model → request override/parent → enabled model record/capability；
- `src/core/llm-adapter/factory.ts:135-211`：system config → process env → hardcoded default，provider/API key/base URL 又按 provider 特判；
- `docs/cli.md:50-61`：`cli-lite` 文件模型/secret 与 `/model add`；
- `.env.example:58-65`：固定列出 OpenAI/Anthropic/Ollama 变量。

这套实现可以工作，但缺少一个可审计的“模型请求合同”：

1. 默认模型、请求模型、agent model、fallback model、summary/compaction model 的优先级和禁止跨 provider 继承规则应写成表。
2. `/config`/`/models --json` 应返回 model/provider/base URL 的脱敏来源（DB/file/env/request/agent），而不是只返回当前值；secret 只显示 ref/存在性。
3. provider 应支持 `envKey`/`secretRef`/`apiFormat`/`baseUrl` 的配置化；不要继续把新增 provider 逻辑全部写进 `factory.ts` 的固定变量列表。
4. `reasoningEffort`、thinking enabled、context window、verbosity/summary 等应区分“模型能力”“用户 profile 默认”“单次 request override”，并在模型不支持时返回可解释的降级原因。
5. 如果 Aether 有意不提供通用 `-c key=value`，应在 CLI 文档中明确：哪些键有专用 flag、哪些只能写配置文件、哪些只能由 operator 设置；不要让用户误以为 `.env` 是完整 config reference。

## 6. 建议的目标配置合同（不要求本轮实现）

### 6.1 解析顺序

建议把当前单一 precedence 改为两条并行管线：

**A. 默认值管线（可被更高层覆盖）**

```text
built-in defaults
  -> system defaults
  -> managed/user defaults
  -> user config profile
  -> trusted project behavior config
  -> explicit CLI/env/request override
```

**B. 约束管线（不可被低层放宽）**

```text
platform hard boundary
  -> organization/managed requirements
  -> tenant/session requirements
  -> parent-agent sandbox/approval/workspace ceiling
  -> project/user capabilities (intersection only)
```

最终值由字段的 `mergePolicy` 计算：scalar override、set intersection/union、most-restrictive rule, immutable path/root, etc. 这比单个“managed > explicit”数组更接近官方文档，也更适合 Aether 的多租户/会话模型。

### 6.2 建议的配置键分类

| 类别 | 示例 | 可来源 | 生效阶段 | 项目可否设置 |
|---|---|---|---|---|
| 进程启动合同 | `WORKSPACE_ROOT`、`AETHER_GLOBAL_DIR`、存储后端、schema | operator/CLI/env/profile（项目只读） | startup-only | 否或仅受限 |
| 安全约束 | auth、allowed roots、workspace runtime、sandbox ceiling、禁止命令 | platform/managed/tenant/session | startup + request | 只能收紧 |
| 行为默认 | tool profile、OSM、预算、默认模型、reasoning | user/profile/project-safe/CLI/request | startup 或 request | 可按 schema |
| 项目指令 | AGENTS/AE/fallback/max bytes | user + project chain | 每 run/session | 仅文件内容，不是 secret |
| 规则 | admin/project/user rules | operator + trusted project/user | request | 只可收紧 |
| agent 模板 | user/project `.ae/agents` | user + trusted project | spawn | 只能窄化 |
| 认证/secret | provider envKey/secretRef | operator/user secret store/env | startup/request | 项目禁止 |
| 诊断 | log level/trace/log dir | env/CLI/user/operator | startup | 项目禁止 |

### 6.3 建议的 source/diagnostic 结构

`/config` 至少应能返回如下脱敏结构：

```json
{
  "key": "workspaceRuntime",
  "value": "docker",
  "source": "managed",
  "lockedBy": "organization-requirement",
  "phase": "startup-only",
  "mergePolicy": "immutable",
  "overridesIgnored": ["project", "request"]
}
```

对指令、规则、agents、skills、MCP 也要返回 chain/source：文件、scope、bytes/hash、selected/ignored、trust mode、validation warning；不返回正文和 secret。`includeInstructions=true` 只应在用户明确请求时返回正文，这一点当前 `/config` 已有良好基础。

## 7. 建议的最小后续验证矩阵

本轮没有运行测试。若后续实施，优先使用已有测试体系，不在根目录增加临时配置或脚本；临时产物写 `.e2e-tmp/<任务名>/`，不触碰 `agent.db`。

1. **Precedence**：direct Engine、CLI child、Desktop child、remote URL；每个字段验证 source/locked/phase，而不是只验证最终值。
2. **Trust**：trusted/instructions-only/disabled 对 config、rules、agents、MCP、skills、hooks、fallback instruction 的加载矩阵。
3. **Instructions**：Git root、marker 自定义、非 Git 目录、嵌套 cwd、同层多个候选、override、空文件、32 KiB 截断、Unicode UTF-8 边界、session workspace switch。
4. **Rules**：多规则跨层命中，最严格胜出；项目 allow 不得削弱 operator deny；shell wrapper 可拆/不可拆；inline match/not-match；dry-run 与真实执行一致。
5. **Subagents**：user/project 同名优先级、模型/推理默认、并发上限、父 sandbox/approval 继承、read-only/tool allowlist 只能窄化、workspace snapshot continuation。
6. **Environment**：未知键、secret 键、startup-only 键、project-safe 键、`.env`/shell/file/managed 冲突；CLI help 与 docs 一致。
7. **Workspace/entry**：`AETHER_WORKSPACE_RUNTIME` host/restricted-files/docker、镜像不可用 fail-closed、worktree/container setup、远程 `--cwd` 语义、`/workspace use` 后重算全部项目资源。

## 8. 文件级行动清单

### P0

- `src/core/runtime-profile.ts`：将普通 config value 与 managed/system/tenant requirement 分离；统一 direct/CLI/Desktop/remote/session 的 resolved contract；补字段级 `lockedBy/phase/mergePolicy`。
- `src/core/project-instructions.ts`、`src/core/project-context.ts`：统一 root discovery、session workspace、每层候选与 `.ae/AE.md` 短路策略；source chain 应成为正式结果，而不是只在 `/config` 临时拼装。
- `src/security/project-rules.ts`、`src/security/policy-engine.ts`：实现全部匹配项聚合、最严格决策、prefix/any-of、shell wrapper 保守解析和可执行 dry-run 合同。
- `src/core/config-policy.ts`、`src/core/aether-config.ts`、`src/core/llm-adapter/factory.ts`：把任意 env denylist 改成版本化 allowlist/schema；provider secret 改为 `envKey/secretRef`。
- `docs/cli.md`、`.env.example`、CLI `--help`：消除 precedence、`.env`、`--profile`/`--config-profile`、remote option 的说法漂移。

### P1

- `src/core/subagent/project-agents.ts`、`src/core/subagent/builtin-roles.ts`、`src/tools/subagent/subagent-tool.ts`：增加用户 agent 层、全局 agent defaults/concurrency/interruption、developer instructions/reasoning effort、模板版本/hash 和继承合同。
- `src/api/http/routes/config.ts`：补 model/provider/credential-ref、workspace runtime/isolation、ignored keys/warnings、完整 instruction/rule/agent source chain。
- `src/workspace/manager.ts`、`src/cli/engine.ts`、`deploy/workspace-runtime/README.md`：把 path guard、container/worktree/host 的差异写入统一 launch/environment contract。
- `AGENTS.md` 及项目 review 入口：明确普通工程约定与 `Code Review Rules`/review agent 的关系。

### P2

- 增加配置 schema/reference 生成物和迁移/弃用诊断（旧 env 名、旧 profile 名、旧 `.aether` 路径）。
- 为 `/config` 增加 machine-readable JSON schema/version，便于 Desktop、CLI、诊断工具共用。
- 在 `docs/research/` 维护官方合同变更审计，官方文档改变时重新核对而不是复制旧结论。

## 9. 现有报告的修订意见

- `docs/research/configuration-audit-2026-11-27.md` 的总体边界判断仍有效，但其中“当前只有三种内置 subagent、没有可审查 project-scoped agent/rule”的表述应由本报告修订：当前工作树已有 `.ae/rules` 与 `.ae/agents` loader、trusted gate、bounded file scan 和 `/config` 来源。
- `docs/research/configuration-followup-2026-11-27.md` 第 11 节已记录第一轮 P0 落地（统一 resolver、project config mode、coordination-only schema、`.ae` ignore 修复）；本报告新增的重点是：**统一 resolver 还没有延伸到 session-level instruction policy/isolation/model diagnostics，规则 evaluator 仍非官方最严格聚合，subagent 模板已存在但 schema/global controls 不完整，env 仍过宽**。
- `docs/cli.md` 已经比之前更完整，但仍是当前用户能看到的主入口；所有配置合同变化必须同步这里、`--help`、`/config` 输出和 `.env.example`，并避免把内部实现备注当成稳定 API 承诺。

## 10. 最终判断

当前 Aether 的主要风险不是“少几个配置键”，而是**不同配置对象已经足够多，却还没有一个统一的语义类型系统**：普通默认、一次性 override、operator requirement、项目行为、父代理能力上限、运行时隔离、secret 和诊断变量仍部分通过环境变量/数据库/文件混合表达。

最优路线不是把 Codex 的所有功能平移过来，而是完成以下四件事：

1. 用字段级 source/lock/phase/merge policy 取代单一 precedence 文案；
2. 用 trusted project + root-to-cwd source chain 统一项目资源边界；
3. 用 most-restrictive、可测试的规则聚合和父权限继承约束 rules/subagents；
4. 用 machine-readable schema 统一 direct/CLI/Desktop/remote/workspace 入口，并明确 path guard 与 OS/container isolation 的差别。

完成后，Aether 可以保留自己的 JSON/HTTP/DB/多租户模型，同时获得官方文档中最有价值的可解释性、可审查性和安全边界，而不必声称自己兼容 Codex 文件格式。
