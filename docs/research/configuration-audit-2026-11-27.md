# Aether 配置对账与优解（2026-11-27）

## 结论先行

Aether 不应照搬 Codex、Claude Code 或 Codemaker 的目录内容；应吸收它们的**边界设计**：

1. **配置、状态、缓存、日志、凭据分离**，不要用一个数据库承载所有东西。
2. **稳定配置使用一个明确入口**：用户级 `~/.aether/aether.json`，项目级 `<workspace>/.ae/aether.json`。
3. **配置层级和优先级固定且可解释**，并能通过 `/config` 或 `/meta` 看见实际生效结果。
4. **配置档案单独成文件**，用于在 code/review/readonly 等运行方式之间切换，而不是把大量 profile 嵌在一个巨型文件中。
5. **项目配置只覆盖项目可控字段**；提供商认证、主机路径、凭据、运行时安全边界不能由不受信任的项目文件改变。
6. **模型必须允许 Engine 先启动、运行后配置**。模型/凭据是业务配置，不是 Engine 能否启动的前置条件。
7. **工作区绑定是会话级 CAS 事实**，切换工作区时拒绝旧 epoch 的请求；进程启动和会话工作区不能混为一谈。

## 取经结果

### Codex

官方文档明确把以下概念分开：

- 用户级 `~/.codex/config.toml` 与项目级 `.codex/config.toml`；项目配置只在受信任项目中加载。
- 配置优先级：项目覆盖、配置档案、用户配置，再叠加更高优先级的 CLI/托管要求。
- 配置档案是单独的 `<profile>.config.toml` 文件，而不是在主配置里维护一套巨大嵌套表。
- `AGENTS.md` 按全局 → 项目根 → 子目录逐级合并，离工作目录越近的规则越靠后。
- 技能、MCP、规则、子智能体各有独立目录/配置边界，只有在需要时加载详细内容。
- `CODEX_HOME` 下包含配置、会话、日志、缓存和状态；SQLite 是运行状态的一部分，不等同于全部配置。

对 Aether 最有价值的不是 TOML 语法，而是**可解释的层级、信任边界和按需加载**。

### Claude Code

当前机器上的 `.claude` 目录呈现出清晰的“设置 + 运行资料”分层：

- `settings.json`：稳定设置入口，当前主要包含权限相关配置。
- `projects/`、`sessions/`：项目/会话运行资料。
- `cache/`：缓存，不应被当作用户配置迁移。
- `backups/`：配置备份，不应参与正常解析。

Aether 应保留这种边界：`aether.json` 不能承载历史正文、缓存和备份。

### Codemaker

当前机器上的 `.codemaker` 更接近 IDE/语言服务运行目录，而不是一个适合复用的统一配置模型：

- 顶层 `config.toml` 和语言服务器 `config.toml` 目前为空。
- `mcps.json` 是独立的 MCP 配置入口。
- `agent-client/ide-agents/` 保存 IDE 客户端发现/心跳元数据。
- `log/`、语言服务器异常状态、内置运行时、技能包属于运行资产或诊断资料。
- `plugin-bridge/agent-secrets.json` 存在敏感值，绝不能复制到项目、报告或 Aether 配置示例中。

因此不应把 `.codemaker` 的运行目录作为 Aether 的配置模板；只能吸收它对 MCP、IDE 客户端和插件桥接的独立分层。

## 本机目录对账（只检查结构与键名）

| 产品 | 稳定配置入口 | 运行状态/数据 | SQLite/大数据 | 敏感边界 |
| --- | --- | --- | --- | --- |
| Codex | `~/.codex/config.toml`、`rules/`、`AGENTS.md`、`skills/` | 会话、索引、插件、沙盒、日志、缓存 | 多个 SQLite，含历史/日志/状态 | `auth`/环境变量/沙盒秘密不能复制 |
| Codemaker | `mcps.json`；主 config 当前为空 | IDE agent、LSP、日志、内置 runtime、skills | 结构中未发现适合作为 Aether 配置源的统一 DB | `plugin-bridge/agent-secrets.json` 必须隔离 |
| Claude | `settings.json` | sessions、projects、cache、backups | 本次结构扫描未把 SQLite 作为稳定配置入口 | 不迁移 backup/cache/session 正文 |
| Aether | `~/.aether/aether.json`、可选 `profiles/` | `state/`、`cache/`、`logs/`、技能/MCP | 仅保留必要关联事实 | `secrets/` 独立且加密 |

## Aether 推荐目录

```text
~/.aether/
  aether.json                 # 用户级稳定、非敏感配置
  profiles/
    code.json                 # 可选配置档案
    review.json
  models.json                 # 模型身份、能力覆盖、secretRef
  mcp.json                    # 用户级 MCP
  secrets/
    models.json               # 加密后的模型凭据
    settings.json             # 加密后的可变设置
  skills/                     # 用户级技能
  state/
    associations.db           # 关联/恢复事实；当前物理 schema 仍兼容全集
    history.jsonl             # 会话历史正文/索引文件
    sessions/                 # 大块会话与附件元数据
    rollback-journal.json
    workspace-bindings.json
  cache/
  logs/

<workspace>/.ae/
  aether.json                 # 项目级可提交覆盖
  mcp.json                    # 项目级 MCP
  skills/                     # 项目技能
  AE.md                       # 项目上下文/说明
  rules/                      # 项目命令策略（仅受信项目加载）
  agents/                     # 可选项目智能体定义
```

旧 `<workspace>/.aether/` 只读兼容，不再作为新的写入入口；用户级入口始终是 `~/.aether/`。

## 最终优先级

对启动契约和稳定配置，采用以下高 → 低顺序：

```text
managed/operator
  > explicit CLI or environment
  > project <workspace>/.ae/aether.json
  > selected user profile ~/.aether/profiles/<name>.json
  > user ~/.aether/aether.json
  > built-in defaults
```

运行时 UI/API 写入 `settings.json` 的字段属于**可变运行设置**，不能重定向启动契约；启动 profile、配置档案、关联库、历史后端、全局目录等信任边界字段不能被运行中的普通 settings 写入覆盖。

## SQLite 决策

当前不做“为了去 SQLite 而去 SQLite”。`cli-lite` 已经把模型、配置和历史正文迁移到文件后端，并把旧的可选 Memory/Knowledge SQLite 适配器切到内存；剩下的 `associations.db` 在逻辑上用于 root/admission/subagent、Command Jobs、恢复/幂等和工作区绑定等跨请求事实。当前主库初始化仍执行兼容迁移全集，后续需把物理 schema 再拆成 coordination-only，不能把这一阶段误称为“SQLite 已完全移除”。

只有在以下能力全部有文件型、并发安全、可恢复的替代实现后，才重新评估零 SQLite：

- 多进程事务与唯一约束；
- Command Jobs 持久恢复；
- root/admission/subagent 关联；
- permission continuation、retry、rollback CAS；
- 崩溃恢复和幂等写入。

## 已落地的统一行为

- `RuntimeLaunchConfig` 成为 Direct Engine、CLI 本地子进程和 Desktop Embedded 的共同解析结果。
- `/meta` 返回不含路径/凭据的 launch contract 摘要；CLI `/config` 展示当前实际 profile、后端、功能开关、绑定模式和优先级。
- `--config-profile <name>` 与 `~/.aether/profiles/<name>.json` 提供命名配置档案；同时兼容顶层 `<name>.config.json`。
- Desktop 启动 Embedded Engine 时优先把最近的项目目录作为 `WORKSPACE_ROOT`，从而在启动阶段读取相同的项目 `.ae/aether.json`，不再默认只读取内部 scratch workspace。
- `AETHER_GLOBAL_DIR`、配置档案、关联库、历史目录和 rollback journal 被视为启动契约，不能被普通 settings 热写覆盖。
- 模型继续支持“Engine 先启动、随后 `/model add` 配置并启用”。
- 项目指令已从单一 `AE.md` 扩展为有界的分层加载：用户层 → `.ae/AE.md` → 工作区根到当前目录，每层最多一个 override/备用文件；默认兼容 `AGENTS.md`、`.agents.md`、`CLAUDE.md`，总字节数默认 32 KiB。
- `/meta` 和 CLI `/config` 现在会显示 instruction policy（仅策略，不暴露本地路径）；启动合同把这个策略传递给 CLI、Direct Engine 和 Desktop Embedded Engine。
- Git status 在子目录请求下恢复仓库根相对路径，且 numstat/未跟踪文件统计使用同一仓库根，避免 `sub/sub/file` 路径漂移。Windows 慢速 Git fixture 采用显式 30 秒测试预算，不改变生产超时。

## 来源

- [自定义](https://learn.chatgpt.com/zh-Hans/docs/customization/overview)
- [配置基础](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-basic)
- [配置高级](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-advanced)
- [配置参考](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-reference)
- [环境变量](https://learn.chatgpt.com/zh-Hans/docs/config-file/environment-variables)
- [配置示例](https://learn.chatgpt.com/zh-Hans/docs/config-file/config-sample)
- [AGENTS.md](https://learn.chatgpt.com/zh-Hans/docs/agent-configuration/agents-md)
- [子智能体](https://learn.chatgpt.com/zh-Hans/docs/agent-configuration/subagents)
- [规则](https://learn.chatgpt.com/zh-Hans/docs/agent-configuration/rules)

