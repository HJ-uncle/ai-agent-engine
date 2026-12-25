# Aether CLI

`aether` 是连接 Engine HTTP/SSE 服务的真实终端客户端，不会在 CLI 内复制一套 Agent 或模型执行逻辑。模型调用、工具执行、权限判断、会话持久化都由 Engine 完成，CLI 只负责输入、流式展示和继续交互。

## 配置根目录

用户级配置入口统一使用 `~/.aether/`：

- Windows：`C:\Users\<用户名>\.aether\`
- macOS/Linux：`$HOME/.aether/`
- 可通过 `AETHER_GLOBAL_DIR` 指向受管部署或隔离测试目录

项目级配置和项目工件继续使用 `<project>/.ae/`；项目中的旧 `<project>/.aether/` 只用于兼容读取，不再作为新的写入位置。后续模型目录、`model-catalog.json`、Secrets、会话索引和可选文件存储也统一挂在 `~/.aether/` 下，避免把用户配置入口和 SQLite 文件路径绑定在一起。

稳定配置按字段解析，而不是把所有受管值粗暴当成同一种优先级：受管 **requirement**（运行时、SQLite schema、项目信任和安全边界）不可降级；受管 **default** 可被显式 CLI/环境值覆盖；其余普通值按显式 CLI/环境变量 → `<project>/.ae/aether.json`（仅 `trusted` 模式） → `~/.aether/profiles/<name>.json` → `~/.aether/aether.json` → 内置默认值解析。`/config` 会为每个字段显示 `source`、`locked`、`lockedBy`、`phase`、`mergePolicy` 和 `requirementKind`，避免把“来自 managed”误解成“所有 managed 字段都不可覆盖”。可通过 `--config-profile <name>` 或 `AETHER_CONFIG_PROFILE` 选择档案；档案只覆盖差异字段，不复制整份配置。

配置诊断合同固定为 aether.engine.config version 1。受保护的 GET /api/v1/config/schema 返回机器可读 JSON Schema；GET /api/v1/config?sessionId=<id> 还会返回当前绑定 workspace 的 MCP/Skills/Agent/rules/instructions 来源摘要。MCP 摘要只包含服务器 ID、名称、启用状态、传输类型和来源，不返回 env、headers 或其他凭据；environmentSummary.diagnostics 只报告配置文件路径、作用域和键名，不回显值。CLI /config 优先读取运行中的 Engine 端点，因此本地、Desktop Embedded 和 Remote Engine 使用同一份结果。

项目配置有一个独立的信任开关，不影响 `AE.md`、`AGENTS.md` 等项目指令的读取：

- `trusted`（默认）：加载 `<project>/.ae/aether.json` 的受限行为字段；不允许它覆盖凭据、认证、进程根目录、关联库路径或项目信任模式本身。
- `instructions-only`：只加载项目指令和工作区资源，不加载项目 `aether.json` 的启动/存储/预算字段。适合打开来源不明的仓库。
- `disabled`：完全忽略项目 `aether.json`，仍可读取项目指令。连接本地子 Engine 时可通过 `--project-config <模式>`，也可通过 `AETHER_PROJECT_CONFIG_MODE` 或用户/受管 `aether.json` 设置；远程 `--url` 模式由远端 Engine 自己的配置决定，项目文件不能自我提升为 `trusted`。

`cli-lite` 默认使用 `AETHER_SQLITE_SCHEMA=coordination-only`，只为 admission、workspace binding、协作、子代理恢复和 command jobs 等必须事务化的关联事实创建表；模型、系统配置、会话正文和回退日志使用文件后端。只有迁移旧部署或明确需要完整兼容表时才设置 `AETHER_SQLITE_SCHEMA=full`，或使用 `--runtime-profile full`。已有 SQLite 不会被自动删表。

### 分层项目指令

Aether 保留 `AE.md` 作为规范名称，同时吸收 Codex 的目录级指令链：

- 用户层：`~/.aether/AE.md`（也支持 `AE.override.md`）。
- 项目层：优先 `<project>/.ae/AE.md`；旧 `<project>/.aether/AE.md` 和根目录 `AE.md` 只读兼容。
- 当前目录链：从工作区根目录到请求当前目录，每层最多选一个 `AE.override.md`、`AE.md` 或配置的备用名称；近目录内容排在后面。
- 默认备用名称：`AGENTS.md`、`.agents.md`、`CLAUDE.md`；可通过 `projectDocFallbackFilenames` 配置。
- 总注入内容受 `projectDocMaxBytes` 限制，默认 32 KiB，最大 1 MiB；超出部分会被截断并记录在内部 source 摘要中。

示例（项目文件可提交，凭据不要放入其中）：

```json
{
  "projectDocMaxBytes": 65536,
  "projectDocFallbackFilenames": ["AGENTS.md", "TEAM_GUIDE.md"],
  "osmMode": "balanced",
  "agent": { "tokenBudget": 12000 }
}
```

`defaultSecurityMode`、模型提供商和认证属于用户/受管配置，不是项目 `aether.json` 的可覆盖字段。

这些文件只提供项目工作约定，不是模型凭据、会话历史或数据库；`/meta` 只返回不含路径和秘密的指令策略摘要。

### 自定义 Agent 模板

自定义 Agent 的文件入口与其他配置一样，按用户层和当前工作区层分开：

- 用户层：`~/.aether/agents/<name>.json`，ID 为 `user:<name>`。
- 项目层：`<workspace>/.ae/agents/<name>.json`，ID 为 `project:<name>`；只有 `projectConfigMode=trusted` 时加载。
- `/config` 返回两个目录、每个文件的校验结果和最终可见 Agent 摘要；不会返回完整提示词或任何凭据。

最小示例：

```json
{
  "name": "researcher",
  "description": "只做证据核对",
  "developerInstructions": "先列出证据，再给出结论和未核实项。",
  "model": "claude-sonnet",
  "reasoningEffort": "medium",
  "readOnly": true,
  "allowedTools": ["read_file", "grep"],
  "skills": [],
  "mcpServers": []
}
```

项目 Agent 默认只读；用户 Agent 默认继承当前父任务能力，仍不能扩大父任务的工作区、工具、MCP、技能或知识库范围。Agent 一旦启动，后续 continuation 会固定其 ID、模型/推理设置和已接纳的权限，不能通过 follow-up 换成另一个模板。

本地 CLI 也可以通过 `--model-store file` 选择文件模型配置；远程 `--url` 模式由服务端的 `AETHER_MODEL_STORE` 决定。`cli-lite` 默认把模型、系统配置和会话正文放到文件后端：模型在 `~/.aether/models.json`，敏感值在 `~/.aether/secrets/models.json`，系统配置在 `~/.aether/settings.json` / `~/.aether/secrets/settings.json`，会话正文在 `~/.aether/state/sessions/`。为了保证 root run、admission、subagent、命令任务等跨请求关联事实的事务性，仍保留独立的 `~/.aether/state/associations.db`；其中用户配置、模型凭据和会话正文不再写入该库。新建的 `cli-lite` 关联库默认使用 `AETHER_SQLITE_SCHEMA=coordination-only`：启动阶段不再运行 001–036 的完整兼容迁移，必要的 root/admission、协作、子代理、命令任务和投影表由对应能力按需幂等创建；已有数据库不会被自动删表，需显式设置 `AETHER_SQLITE_SCHEMA=full` 才恢复完整兼容迁移。`AETHER_SQLITE_MODE=memory` 只表示可选的旧 SQLite 适配器（例如 Memory/Knowledge），不表示整个 Engine 没有持久关联存储。回退幂等日志使用 `rollback-journal.json`。需要完整旧式持久化/桌面能力时显式使用 `--runtime-profile full`。模型存储后端可通过 `AETHER_MODEL_STORE` 选择：`sqlite` 保持现有数据库行为；`file` 只使用文件模型存储；`file-fallback` 在模型文件尚未创建时读取 SQLite，第一次写入后切换到文件。未设置时 `cli-lite` 默认使用 `file`；只有显式 `runtimeProfile: full` / `--runtime-profile full` 才默认使用持久 SQLite 主库。

### 项目命令规则

受信任项目可在 `<workspace>/.ae/rules/*.json` 定义命令规则；`instructions-only` 和 `disabled` 不加载项目规则。规则只允许收紧引擎的安全边界，项目 `allow` 不能覆盖更高层的 `deny`/硬边界。

```json
{
  "version": 1,
  "rules": [
    {
      "name": "deny-git-push",
      "commandPrefix": "git",
      "argPattern": "^push(?:\\s|$)",
      "action": "deny",
      "justification": "推送前必须人工确认远端目标。",
      "match": ["git push origin main"],
      "notMatch": ["git status"]
    }
  ]
}
```

`action` 使用 `allow`、`ask`、`deny`；多条规则同时命中时按 `deny > ask > allow` 聚合，`priority` 只用于同一动作内的稳定排序。`match`/`notMatch` 是加载时示例校验，`justification` 会出现在 `/api/v1/security/policy/check` 的 dry-run 结果和审批解释中。规则摘要只返回可审查的元数据，不回显秘密。
### SQLite 模型迁移

迁移命令默认只读预览，不会创建表、运行数据库迁移，也不会修改来源 SQLite：

```powershell
npm run cli -- models export --from-sqlite D:\path\to\agent.db --global-dir .e2e-tmp\model-export
npm run cli -- models export --from-sqlite D:\path\to\agent.db --global-dir .e2e-tmp\model-export --apply
```

命令只读取指定数据库的活动模型，保留模型记录 ID、租户、提供商、模型身份和能力覆盖，并将 API Key 重新加密到目标目录的 `secrets/models.json`；`models.json` 不包含明文凭据；SQLite 中的思考模式白名单会写入 `model-catalog.json`，file/file-fallback 模式可直接读取该目录。`--apply` 执行前请先检查预览中的来源、目标和数量。无法从 SQLite 解密的凭据会计入“缺少 API Key”，不会打印密钥；目标文件中已有的同身份凭据会被保留。


## 开发环境运行

```powershell
npm run cli -- --help
npm run cli -- models --data .e2e-tmp/cli/agent.db --cwd .e2e-tmp/cli
npm run cli -- --data .e2e-tmp/cli/agent.db --cwd .e2e-tmp/cli -p "你好"
```

不指定 `--url` 时，CLI 会在本机随机端口启动一个轻量 Engine 子进程；即使模型文件为空也会先启动。进入交互模式后直接执行 `/model add`，CLI 会通过 Engine 的模型 API 采集并保存配置、启用模型（API Key 在真实终端中不回显），随后无需退出即可发送消息；也可以用 `/engine` 查看管理端地址。`--data` 只用于兼容关联数据/旧式 full profile；默认路径是 `~/.aether/state/associations.db`。建议始终给 CLI 指定隔离的工作区和 `--global-dir`，不要把桌面正在使用的生产数据库作为写入目标。

本地数据库中的模型凭据如果使用 Electron `safeStorage` 加密，需要在启动 CLI 的同一进程环境中安全注入：

```powershell
$env:ENCRYPTION_KEY = '<64 位 hex；不要写入脚本、日志或仓库>'
npm run cli -- --data .e2e-tmp/cli/agent.db --cwd .e2e-tmp/cli
Remove-Item Env:ENCRYPTION_KEY
```

不要把密钥作为聊天内容、命令行历史或提交内容保存。

## 连接已经运行的 Engine

```powershell
$env:AETHER_INSTANCE_TOKEN = '<实例令牌>'
npm run cli -- --url http://127.0.0.1:12323 models
npm run cli -- --url http://127.0.0.1:12323 --cwd D:\work\project
Remove-Item Env:AETHER_INSTANCE_TOKEN
```

也可以使用 `--instance-token` 或 `--api-key`。如果服务端启用了租户认证，还需要由服务端认证层提供相应的身份；`--tenant` 只用于模型列表筛选，不会伪造服务端身份。

## 常用选项

- `models`：列出模型；加 `--json` 输出机器可读结果。没有模型时也会先启动引擎，不会在启动阶段失败。
- `--model <id>`：指定模型 ID 或数据库记录 ID。
- `--session <id>`：固定会话 ID；不传时为本次 CLI 自动生成。
- `--profile general|code`：默认 `general`。保留 `code` 用于兼容旧引擎；当前引擎统一使用 `general`，此参数不会选择 Aether Code Agent，也不用于限制工具权限。
- `--config-profile <name>`：选择 `~/.aether/profiles/<name>.json` 配置档案。
- `--no-tools`：只做模型对话，不向模型提供工具。
- `--show-thinking`：在 stderr 显示思考增量。
- `--prompt` / `-p`：单次发送并退出；不带 prompt 时进入交互模式。

交互模式支持：

- `/help`：显示命令说明。
- `/models`：从运行中的 Engine 刷新模型列表；没有模型时会提示 `/model add`。
- `/config`：显示当前 Engine 的实际配置合同、配置层、存储后端、功能开关和优先级；不会显示密钥。
- `/model add`：在 CLI 内打开模型配置向导，通过 Engine API 创建并启用模型；不会直接修改 SQLite，也不会打印 API Key。
- `/model [ID|default]`：显示或切换当前模型；未指定 ID 时可让 Engine 使用启动后的默认配置。
- `/session`：显示当前会话 ID。
- `/workspace`：显示当前工作区和 binding epoch。
- `/workspace use <目录>`：切换当前会话工作区；本地 CLI 会用同一套 profile/config 重启轻量 Engine，远程 Engine 在原进程内重新绑定。切换后旧请求的 binding epoch 会失效。
- `/workspace list`：显示切换帮助。
- `/cancel`：请求 Engine 取消当前运行。
- `/jobs`：列出当前会话的后台命令任务。
- `/job <jobId>`：显示命令任务的结构化状态（包含 `jobId/status/exitCode/cwd`）。
- `/job-output <jobId> [--tail]`：通过 Engine 的分页接口读取 stdout/stderr；CLI 不会重新启动命令。
- `/job-cancel <jobId>`：通过 Engine 取消后台命令。
- `/engine`：显示 Engine 地址和管理端地址。
- `/exit`、`/quit`、`:q`：退出 CLI。

## 权限与恢复

需要审批或用户回答的工具会暂停 Engine 运行，CLI 会显示问题并把完整的 `runId`、`requestId`、`toolCallId` 和工具名提交回 Engine；CLI 不会自行执行模型返回的工具参数。

`execute_cmd` 的工具回执会以结构化终端块显示：`jobId`、`status`、`exitCode`、`cwd`、`stdout` 和 `stderr`。后台命令的查询、分页和取消都复用 Engine 的 `/command-jobs` API，CLI 不会根据模型输出自行再次执行命令。

SSE 连接意外断开时，CLI 会优先使用 `lastEventId` 连接 `/api/v1/chat/stream`，避免重复发送原始用户消息；如果服务端已经淘汰该游标，则读取 `/api/v1/chat/snapshot`，恢复终态、待审批状态和可见文本。

测试或诊断产物统一写入仓库内已忽略的 `.e2e-tmp/<任务名>/`，不要在项目根目录散放临时数据库、日志或截图。


