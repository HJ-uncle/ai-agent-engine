# SQLite / LibSQL 移除可行性评估

- **调研日期**：2026-11-26
- **调研范围**：`D:\dev\ai-agent-engine` 当前源码、迁移、运行时动态 schema、已存在的 JSONL 会话后端，以及 SQLite/LibSQL 的官方能力边界。
- **问题**：能否把 SQLite 完全移除，只在文件系统（例如 `~/.aether`）保存配置和数据，并且只保留“必要的关联数据”？
- **结论先行**：可以大幅减少 SQLite 的职责；但在当前 Engine-full 功能集合下，不能在保持语义等价的前提下把所有 SQLite/LibSQL 都删掉。可以做一个明确受限的 **CLI-lite / 单用户模式**，完全不依赖主 SQLite；服务模式则仍需要一个关系型/事务型协调存储，或者把这部分替换成 Postgres 等外部关系数据库。建议先做“文件配置 + JSONL/Blob + 最小关系型协调核心”，不做一次性删除。

## 1. 最终判断

### 1.1 按运行模式回答

| 运行模式 | 是否可以完全移除 SQLite | 条件 |
|---|---:|---|
| 单用户、单进程、无登录/租户、无后台任务、无多进程协作的 CLI-lite | **可以** | 会话使用 JSONL；模型和配置使用 `~/.aether`；记忆/知识检索关闭或改用外部服务；不承诺跨进程恢复和并发抢占。 |
| 当前 HTTP Engine，但只想把“配置、模型、会话正文”移出 SQLite | **可以部分移除** | 配置、模型、会话正文可以文件化；账户、会话绑定、任务/cron、协作、子代理恢复、投影收据仍需关系型协调数据。 |
| 当前 Engine-full，保留认证、多租户、cron、任务队列、子代理、协作、Memory、Knowledge、审计和恢复 | **不能直接完全移除** | 必须保留 SQLite/LibSQL，或以另一个支持事务、唯一约束、并发锁和索引的关系型服务替代。 |
| 保持所有能力但只使用 JSON/JSONL/锁文件 | **不建议/不等价** | 需要重新实现事务、唯一约束、崩溃恢复、跨进程租约、分页索引、全文/向量检索和跨模块原子提交。 |

这里的关键不是“表里有没有很多 JSON 字段”，而是当前系统把数据库用作：

1. **身份和关联事实**：账号、会话、租户、父子账号、root run、子代理、协作参与者；
2. **并发仲裁**：任务 claim、cron run、recovery lease、delivery reservation、projection receipt；
3. **幂等和唯一性**：`UNIQUE`、`PRIMARY KEY`、`ON CONFLICT`、`RETURNING`；
4. **跨记录原子提交**：业务变更与审计、父子状态与 outbox、账户状态与会话撤销一起提交；
5. **检索索引**：Knowledge 的 FTS5 和 Memory 的向量/图谱索引。

因此，“只保留必要的关联数据”在工程上至少还要保留上述 2、3、4 类的**事务语义**，而不是只保留几张关联表。

### 1.2 推荐目标

推荐目标不是“零 SQLite”，而是：

```text
文件系统 / ~/.aether
├── aether.json              # 非敏感全局配置
├── models.json              # 模型元数据、启用状态、默认模型
├── tenants/*.json           # 仅在 lite 或单进程模式使用
├── secrets/
│   └── OS keychain / DPAPI / Secret Service；不要把明文 API key 放入项目 .ae
├── sessions/
│   └── <tenant>/<session>.jsonl
├── blobs/
│   └── 内容寻址的大型工具输出、历史附件、审计 payload
└── cache/

最小关系型协调存储（Engine-full）
├── identity/account（启用认证时）
├── session/root/subagent/collaboration
├── job/cron/lease/claim
├── projection/receipt/outbox
└── 审计索引（正文和大 payload 可在文件）

可选专用存储
├── memory.db / 外部向量服务：图谱 + embedding + ANN
└── knowledge.db / 外部搜索服务：文档 + FTS
```

如果产品目标是“模型启动后可以配置，而且配置入口不依赖数据库”，应优先落地 `~/.aether/models.json` 和 secrets adapter；这比先删除 SQLite 风险低得多，也不会破坏当前 CLI 的真实 HTTP/SSE 路径。

## 2. 当前实际架构：不是一个 DB

### 2.1 主库

`src/storage/sqlite/db.ts` 的 `getDb()` 根据 `DATA_DIR` 创建本地 `file:` 数据库，默认路径为 `./data/agent.db`，并通过 `LocalSqliteProcessClient` 启动本地 SQLite/LibSQL 子进程。该客户端不仅执行 SQL，还管理：

- 独立子进程和请求转发；
- transaction handle；
- busy timeout、cache、mmap；
- 重连前等待旧连接释放；
- close ACK、native connection close、stdio close、exit 等关闭证据；
- 异常退出和强制终止的健康收据。

来源：`src/storage/sqlite/db.ts`、`src/storage/sqlite/local-process-client.ts`、`src/storage/sqlite/local-process-runtime.ts`。

### 2.2 Memory 库

`src/storage/memory/db.ts` 会在主数据目录旁边创建独立的 `memory/memory.db`，也由 `LocalSqliteProcessClient` 打开。它不是简单的 key-value：

- `memory_nodes` 记忆节点；
- `memory_edges` 有外键和级联删除；
- `memory_tags` 与 `memory_node_tags` 是多对多关系；
- 按 tenant/scope/session 隔离；
- `embedding` 使用 `F32_BLOB(1536)`，并尝试建立 `libsql_vector_idx(embedding)`；
- 本地不支持向量扩展时，代码退回 JSON embedding，但这只保证可存储，不保证 ANN 性能等价。

来源：`src/storage/memory/schema.ts` 第 1-149 行、`src/storage/memory/db.ts`、`src/storage/memory/memory-manager.ts`。

### 2.3 Knowledge 库

`src/storage/knowledge/db.ts` 在正常运行时创建独立的 `knowledge.db`。`src/storage/knowledge/kb-repo.ts` 使用：

- `knowledge_bases`、`documents`、`document_chunks` 多表关系；
- `chunks_fts USING fts5` 全文索引；
- FTS 查询和 LIKE/JSON 兜底查询；
- tenant 与 knowledge-base scope 过滤；
- 文档写入、chunk 重建、删除和 revision 一致性。

来源：`src/storage/knowledge/db.ts`、`src/storage/knowledge/kb-repo.ts`、`src/storage/knowledge/types.ts`。

### 2.4 启动流程直接依赖数据库

`src/main.ts` 当前启动顺序为：

1. 加载 `.env`、用户/项目 Aether 配置；
2. 并行初始化主库和 Memory 库；
3. 启动 `MemoryConsolidator`；
4. 从 `system_config` 读配置并同步到 `process.env`；
5. 应用 managed settings；
6. 启动 skills registry；
7. 构建并监听 HTTP server；
8. 关闭时分别关闭 Memory 和主库，并检查关闭收据。

删除主库会同时影响启动、配置同步、审计维护、历史维护、路由和优雅关闭，不是替换一个 `models.json` 就能完成。

来源：`src/main.ts` 第 31-151 行。

## 3. 当前 `.ae` / `~/.aether` 的实际语义

当前源码已将 `~/.aether` 作为用户级全局目录：

- 项目级目录：`<project>/.ae/`，由 `projectDataPath()` 定位；
- 用户级目录：默认 `~/.aether/`；
- 可通过 `AETHER_GLOBAL_DIR` 覆盖；
- `aether.json` 当前主要承载安全模式、OSM、skills 路径、agent 预算和 env 覆盖；
- 配置优先级注释为：内置默认 → `.env` → `~/.aether/aether.json` → 项目级 `aether.json` → DB `system_config` → 请求级透传。

来源：`src/core/aether-config.ts` 第 1-170 行。

本项目现在正式确定用户级配置入口为 `~/.aether/`，不再引入全局 `~/.ae/` 作为新路径：

```text
AETHER_GLOBAL_DIR 明确指定时使用它
否则使用 ~/.aether/
项目级使用 <project>/.ae/
项目级旧目录 <project>/.aether/ 仅保留只读兼容，不再生成
```

这样可以把两个作用域区分清楚：`~/.aether/` 是跨项目的用户级配置、模型目录、Secrets、Skills 和会话索引根目录；`<project>/.ae/` 是项目级配置与项目工件目录。现有源码的 `getUserAetherDir()`、MCP 全局配置和全局 Skills 已按这一约定工作。

## 4. 主库迁移和表的全量盘点

### 4.1 001-036 迁移已经承载的领域

主库迁移目录为 `src/storage/sqlite/migrations/`，当前至少到 `036_child_passwords.ts`。迁移中定义或扩展的表可归纳为：

| 领域 | 表/对象 | 主要用途 | 文件化判断 |
|---|---|---|---|
| 会话与上下文 | `conversations`、`conversation_usage_archive`、`sessions`、`conversation_projection_receipts`、`conversation_projection_epochs` | 会话消息、历史账单收据、首次 agent 绑定、JSONL/SQLite 投影边界 | 正文可文件化；收据、epoch、绑定仍需事务性存储 |
| 记忆旧表 | `memories` | 早期 session key-value memory | 单用户可迁移到 JSON；当前图谱 Memory 另在 `memory.db` |
| 缓存/作业 | `cache`、`jobs`、`job_execution_claims` | TTL cache、异步任务、跨进程 claim | cache 可去掉；jobs/claims 不能用普通 JSON 替代 |
| 配额/统计 | `quotas`、`tool_metrics` | tenant 日配额、工具耗时和成功率 | 单机统计可 JSONL/内存；强制配额需事务存储 |
| Prompt/Agent | `prompt_templates`、`agents`、`agent_skills`、`agent_mcp`、`agent_knowledge`、`agent_allowed_tools` | agent 定义和关联配置 | 单用户可 JSON；多租户/并发编辑需存储层 |
| 模型 | `model_whitelists`、`models` | provider、modelId、baseUrl、api key、能力、启用状态 | 可迁移到 `models.json` + secrets adapter；唯一身份和并发更新仍需 CAS/事务 |
| 配置 | `system_config`、`tenant_configs`、`network_policies`、`security_policies` | 系统/租户/网络/命令策略 | 文件可承载静态配置；运行时管理仍需原子版本和审计 |
| 技能导入 | `skill_imports` | 上传、分片、进度、冲突、断点和审计 | 低频单进程可 manifest JSON；并发上传/恢复需事务或专用状态存储 |
| 安全审计 | `security_audit_log`、`security_audit_payloads`、`security_audit_archives` | 决策索引、去重 payload、归档文件索引 | payload/归档正文适合 Blob/JSONL；索引和 retention cursor 仍适合关系型 |
| Knowledge 旧表 | `documents`、`document_chunks`、`chunks_fts` | 文档块和全文搜索 | 不能只用 JSON 保持 FTS 等价；需要 FTS5 或外部搜索 |
| 账号 | `users`、`account_profiles`、`account_sessions`、`account_refresh_tokens`、`account_access_tokens`、`account_identities`、`account_auth_attempts`、`account_audit` | 登录、第三方身份、refresh/access token、审计和限流 | **应保留关系型**，或迁移到成熟身份服务 |
| 外部登录 | `account_external_flows`、`account_external_limits` | OAuth/device flow 状态、过期、限流 | **应保留关系型** |
| 账号家庭 | `account_children`、`account_child_quotas`、`account_child_sessions`、`account_activation_codes`、`account_child_passwords`、`account_child_reset_codes` | 父子账号、配额、激活、密码和级联撤销 | **应保留关系型**；依赖 FK、UNIQUE、trigger 和原子提交 |
| 管理审计 | `account_admin_audit_outbox` | 业务变更和管理员审计收据同 commit | **应保留关系型**或改用可靠 outbox 服务 |
| Cron | `cron_jobs` | 调度定义和运行光标 | 单用户可静态文件；服务模式需关系型 |
| 计划 | `todos`、`task_plans`、`task_plan_items` | todo、计划 revision、顺序和恢复 | 单用户可版本化 JSON；多会话/并发仍需 CAS/事务 |
| 子代理基础 | `subagent_runs`、`subagent_events`、`subagent_outbox`、`subagent_usage_invocations` | 子代理状态、事件序列、outbox、使用量幂等 | **应保留关系型**或事件日志 + 索引服务 |

此外，运行时 schema 还会创建大量不在 001-036 迁移文件中的对象，见下一节。

### 4.2 运行时动态 schema：实际比 49 张迁移表更大

源码中的 `CREATE TABLE` 盘点还发现以下类别（不是完整列清单）：

- **协作/投影**：`collaboration_roots`、`collaboration_participants`、`collaboration_invocations`、`collaboration_messages`、`collaboration_deliveries`、`collaboration_controller_*`、`collaboration_jsonl_*`、`collaboration_history_maintenance*`；
- **子代理 durable state**：`subagent_records`、`subagent_checkpoints`、`subagent_tools`、`subagent_tool_versions`、`subagent_delegated_inputs`、`subagent_discovery_*`、`subagent_execution_receipts`、`subagent_projection_receipts`、`subagent_followup_admissions`、`subagent_usage_*`；
- **父子恢复与发布**：`child_recovery_*`、`parent_publication_*`、`parent_published_child_versions`、`parent_turn_bootstrap_*`；
- **Root/admission**：`root_runs`、`root_continuations`、`root_attempt_history`、`user_root_admissions`、`root_admission_subjects`、`server_root_admission_seeds`；
- **命令任务和依赖**：`command_jobs`、`command_job_output`、`command_output_gc`、`dependency_hooks`、`dependency_hook_scopes`、`dependency_task_bindings`、`dependency_joined_results`、`task_plan_wake_conditions`；
- **文件/结果投影**：`file_changes`、`created_directory_changes`、`child_artifact_manifests`、`final_result_manifests`、`result_asset_sources`；
- **会话/管理**：`session_toolkits`、`conversation_display_revisions`、`conversation_empty_output_recovery`、`conversation_rollback_requests`、`admin_*`。

这些 schema 的实现分散在 `src/core/collaboration/`、`src/core/subagent/`、`src/storage/root-admission/`、`src/storage/root-runs/`、`src/core/command-jobs/`、`src/storage/results/`、`src/api/http/admin/` 等目录中。只统计 `src/storage/sqlite/migrations/` 会低估删除成本。

## 5. 哪些数据可以移到 `~/.aether` / 文件

### 5.1 低风险：静态配置和模型元数据

以下数据适合首先迁移：

- `system_config` 中非敏感、非租户的启动配置；
- `tenant_configs`（仅单用户或每租户独立配置文件）；
- `models` 的 provider、modelId、baseUrl、displayName、apiFormat、capabilities、enabled、version；
- `model_whitelists` 中的静态能力/协议默认值；
- Agent、prompt template、skills/MCP 路径等配置；
- CLI 默认模型和最近使用的模型；
- 非强制性的用户偏好。

建议格式：

```json
{
  "version": 1,
  "models": [
    {
      "id": "...",
      "provider": "openai-compatible",
      "modelId": "...",
      "baseUrl": "...",
      "apiFormat": "openai",
      "displayName": "...",
      "enabled": true,
      "capabilities": {},
      "secretRef": "model/<id>/api-key"
    }
  ],
  "defaultModelId": "..."
}
```

不要把 `apiKey` 明文放到项目级 `.ae/aether.json` 或可提交的 `models.json`。当前 `src/storage/sqlite/models.ts` 会对 API key 加密后写入 `models`，`src/storage/sqlite/system-config.ts` 也会对 `SECRET_KEYS` 加密；迁移到文件时应抽象 `SecretStore`：

1. 优先使用 Windows DPAPI / macOS Keychain / Linux Secret Service 等 OS 凭据存储；
2. 无 OS keychain 时，使用权限严格的用户级 secrets 文件，并保留加密和密钥轮换；
3. 项目级 `.ae` 只保存 `secretRef`，不保存秘密本身；
4. API 返回和日志继续脱敏。

### 5.2 中风险：缓存、统计和可重建数据

可以移出或直接删除：

- `cache`：如果只是性能缓存，重启后丢失是可接受的；
- `lsp_diagnostics_cache`：以文件内容 hash 为 key，可重建；
- `tool_metrics`：如果不作为计费/限流依据，可写 JSONL 或仅保留内存；
- `security_audit_payloads` 的大正文：内容寻址文件或压缩 Blob；主库只保留 digest、引用、时间和租户；
- command/job output 的大内容：已经有文件输出模块的场景，保留 manifest/index，正文文件化；
- skill 上传包本体：文件系统是真源，数据库记录是导入进度/审计；单进程可使用 manifest JSON。

注意：把“可重建”与“可安全删除”区分开。审计、计费、限流和安全决策一旦成为合规/业务事实，就不能当普通 cache。

### 5.3 高收益但需要先完成边界拆分：会话正文

会话正文已经有 JSONL 后端：

- `src/storage/conversation/factory.ts` 默认选择 `JSONLConversationHistory`；
- `src/storage/conversation/jsonl-history.ts` 使用每个 session 一个追加写 JSONL 文件；
- delete/update/truncate 使用 tombstone/update 行；
- summary/compaction 使用追加行，避免原地重写；
- 旧 SQLite 会话有懒迁移逻辑。

因此，**会话正文已经可以脱离 `conversations` 表**。但这不等于会话系统可以脱离所有数据库：

- `src/storage/conversation/jsonl-origin.ts` 仍通过 `projectionDb()` 使用主库；
- projection receipt、epoch、admission seed、delivery、history maintenance 等仍由 SQL 记录；
- `JSONLConversationHistory` 需要文件锁/写队列，且还要防止 append 与 clear/compact 并发；
- 多进程之间不能只依赖进程内 `Map` 写队列。

结论：可以把“消息大字段”从 SQLite 删除，但要保留一个小型 projection/coordination store，除非同时关闭协作、恢复和跨进程投影能力。

## 6. 哪些数据不应直接改成 JSON

### 6.1 任务队列：pending → running 必须单赢家

`src/storage/task-queue/sqlite-queue.ts` 的处理流程是：

1. 先读一个 pending job；
2. 在 write transaction 内用 `UPDATE ... WHERE status='pending'` 抢占；
3. 抢占成功后写入 `job_execution_claims`；
4. 只有持有 claim 的执行者才能把 job 完成并删除 claim；
5. 更新失败/claim 改变时不能自动重放不确定的副作用。

如果换成 JSON：必须实现跨进程 CAS/lease、崩溃恢复、重复执行防护、旧 owner 过期和完成 ACK。普通 `readFile → 修改对象 → writeFile` 会产生双执行或丢更新。

### 6.2 Cron：计划、运行和通知要一致

`src/storage/cron/runs.ts` 建立 `cron_runs`、`cron_notifications`，对 run 使用：

- `UNIQUE(tenant_id,job_id,scheduled_at)` 防止同一次调度重复运行；
- `UNIQUE(tenant_id,root_run_id)` 绑定执行身份；
- write transaction 同时更新 run、job 的 next/last time 和 notification；
- active run、cursor pagination、unread count 都依赖索引查询。

文件方案需要自己实现相同的原子多文件提交和唯一索引，否则重启、重复 tick 或多实例部署会造成重复执行或丢通知。

### 6.3 账户、token 和父子账号：安全边界不能靠普通文件

`src/storage/sqlite/migrations/021_accounts.ts`、`033_account_families.ts`、`034_account_activation.ts`、`036_child_passwords.ts` 使用：

- 外键 `ON DELETE CASCADE/RESTRICT`；
- token hash 唯一约束和过期索引；
- 激活码的 used/used_by 一致性 check；
- 父子账号容量 trigger；
- 禁用子账号时级联撤销 session；
- 父 session 撤销时级联撤销 delegated session；
- 账户变更和审计同一事务。

如果 Engine-full 保留登录、多租户、父子账号或 admin，建议保留关系型数据库，或者把账号完整交给专用身份服务。不能把这些安全不变量降级成多个 JSON 文件的最佳努力写入。

### 6.4 子代理、协作和恢复：关联数据本身就是产品功能

`src/core/collaboration/` 和 `src/core/subagent/` 的代码大量使用：

- sequence、revision、generation、fence、epoch；
- `RETURNING` 获取持久化序号；
- outbox/receipt 去重；
- lease、ack、close、interrupt、recovery；
- 父子运行、tool call、history projection 的跨表验证；
- 一个事务内写入多个表，随后由另一个进程恢复。

这些不是可选的“索引”，而是“谁有权继续执行、哪些消息已经投影、一次副作用是否已确认”的权威事实。纯 JSON 需要重写一套事件溯源 + 索引 + 恢复协议，风险远大于保留一个小 DB。

### 6.5 Memory 和 Knowledge：不仅是关联表

Memory 需要图关系和向量查询；Knowledge 需要 FTS5。将它们改成普通 JSON 会失去：

- 索引查询性能；
- 向量 ANN 或至少一致的向量空间；
- FTS tokenization/ranking；
- 增量更新和并发写入；
- 大规模数据下的可预测延迟。

可选替代方案是：

- Memory：外部向量数据库/向量服务，或保留独立 LibSQL/SQLite adapter；
- Knowledge：外部搜索服务、SQLite FTS5、倒排索引库；
- Lite profile：明确关闭 RAG/Memory/Knowledge，而不是声称 JSON 实现了相同能力。

## 7. 可以保留的最小关系型核心

“最小”应按启用的功能 profile 定义，而不是全产品共用一张固定小表。

### 7.1 CLI-lite 的最小状态

如果只支持单用户 CLI：

- 不启用账号、租户、admin、父子账号；
- 不启用 cron、持久任务队列和跨进程 subagent recovery；
- 不启用 collaboration delivery/admission；
- 会话正文写 JSONL；
- 模型和非敏感配置写 `~/.aether`；
- secrets 写 OS keychain；
- todo/plan 用带 revision 的原子 JSON；
- Memory/Knowledge 关闭或使用外部服务。

此时可以做到主进程不打开 SQLite，但代价是关闭上述跨请求恢复/协作能力。当前实现没有选择这个受限语义：`cli-lite` 仍保留一个最小的持久 `~/.aether/state/associations.db`，只承载必要的协调关联事实；模型、配置、会话正文和回退 journal 已经移到文件后端。

### 7.2 Engine-full 的最小协调核心

如果保留当前服务能力，建议先把大字段和配置移走，仅保留一个 `coordination` adapter，覆盖：

```text
sessions / root_runs / admission / continuation
subagent durable state / recovery lease / publication / bootstrap
collaboration roots / participants / messages / deliveries / epochs
jobs / execution claims / cron runs / notifications
projection receipts / history-maintenance receipts
file-change/result manifests and idempotency receipts
security audit index and retention cursor
```

启用认证时，另有 `identity` adapter：

```text
users / account_profiles / sessions / access+refresh tokens
identities / activation / child family / admin audit
```

Memory 和 Knowledge 不要强行塞进这个最小 coordination store，它们应保留专用 adapter。

这仍然可能是数十个小表，但它们是协调协议的实现，不是可随意改成配置文件的“关联数据”。

## 8. 迁移方案：分阶段，不做大爆炸

### Phase 0：先建立存储边界

新增接口而不是先删除 SQL 代码：

```text
ConfigStore
ModelStore
SecretStore
ConversationStore
CoordinationStore
AuditStore
MemoryStore
KnowledgeStore
```

要求：

- 所有 adapter 都能做 `export/import/verify`；
- 每个 record 有 schema version、tenant、revision、updatedAt；
- 记录迁移来源和 checksum；
- 不读写用户提供的生产 `agent.db` 做实验；测试使用隔离 DATA_DIR；
- 保留当前 `HISTORY_BACKEND=sqlite` 作为回滚开关。

### Phase 1：模型和配置文件化

1. 扩展 `aether.json` 或新增 `~/.aether/models.json`；
2. `ModelsStore` 改成接口，先实现 `SQLiteModelsStore` 和 `FileModelsStore`；
3. 写入时双写或先写文件、再写 DB mirror；
4. 启动时按 `file → DB legacy fallback` 读取；
5. API key 迁移到 `SecretStore`，模型文件只保存 `secretRef`；
6. `/model add`、`/model configure` 等 CLI 命令只调用 HTTP/API，不直接感知存储实现；
7. 经过导出/回读/脱敏验证后，默认停止写 `models` 和 `system_config`。

### Phase 2：移出可重建数据

- cache、LSP cache、工具指标改成可选文件或内存；
- 大型 command output、结果附件、audit payload 写 Blob；
- SQL 只保留 manifest、digest、owner、revision、retention 信息；
- 失败恢复时先扫描未完成 manifest，再补建索引。

### Phase 3：完成 JSONL 会话的独立投影边界

当前 JSONL 已经是默认后端，但需要把 `jsonl-origin` 对主 DB 的依赖抽象成 `ProjectionStore`：

- 只保留必要 receipt/epoch/lease；
- 文件写入前做 reservation，文件 sync 后做 commit；
- 崩溃时由 recovery scanner 根据 file identity、offset、hash、epoch 修复；
- 租户/会话级文件锁必须支持跨进程；
- 在关闭 collaboration/admission 时，CLI-lite 可以移除 ProjectionStore。

### Phase 4：可选 Memory/Knowledge adapter

先做能力开关：

```text
memory: disabled | sqlite | external-vector
knowledge: disabled | sqlite-fts | external-search
```

只有新 adapter 通过检索一致性、删除一致性、tenant 隔离、并发写入和恢复测试后，才允许删除旧 DB。

### Phase 5：发布两个 profile

```text
--profile cli-lite
  file config + JSONL + optional external search
  no auth/multi-tenant/cron/full recovery

--profile engine-full
  file config + JSONL/blob
  relational coordination core
  optional identity/memory/knowledge stores
```

不要让环境变量偷偷改变 profile 的安全边界；启动时打印当前 profile 和被禁用能力。

## 9. 文件存储必须补上的工程能力

如果某个领域改为 JSON/JSONL/Blob，至少需要：

1. **原子提交**：写临时文件、`sync()`、rename；必要时同步父目录；
2. **版本/CAS**：`revision` 或 content hash，更新必须带 expected revision；
3. **跨进程锁**：不能只使用进程内 Promise/Map；
4. **崩溃恢复**：临时文件、journal、pending/committed marker 可重放；
5. **唯一性**：模型 identity、session、job claim 等要有可验证索引；
6. **分页索引**：不能每次扫描所有 JSONL；需要 sidecar index，且 index 可重建；
7. **租约与过期**：owner、fence、expiresAt、generation；
8. **校验和**：防止半行 JSON、截断 blob 和 index/file 不一致；
9. **权限**：用户 secrets 文件 ACL，项目文件不得包含明文密钥；
10. **备份和回滚**：旧版本保留、迁移可重复、导入后可反向导出。

没有这些能力时，文件方案只适合低频配置和可丢失缓存，不适合任务执行和安全状态。

## 10. 验证矩阵

迁移每个 adapter 至少要有以下测试：

| 场景 | 需要证明的性质 |
|---|---|
| 两个进程同时创建同一模型 | 只生成一个 live identity，另一个得到可解释冲突 |
| 两个 worker 同时抢一个 job | 只有一个 owner 执行副作用 |
| worker 在 claim 后崩溃 | lease 过期后可恢复，但不会无条件重放不确定副作用 |
| append 后、receipt commit 前崩溃 | 重启可判断已写文件、未写收据和可重放动作 |
| compact/delete 与 SSE append 并发 | 不会复活已清理 session，不会删除 admitted input |
| 父账号禁用子账号 | 子 session 同一逻辑操作被撤销，不能重新登录 |
| cron 重复 tick/重启 | 同一 scheduled time 不重复创建 run |
| FTS 删除和重建 | 搜索不返回已删除 chunk，tenant 不串数据 |
| 向量空间切换 | 旧 embedding 不被错误地和新空间比较 |
| 多租户隔离 | 任何文件路径、索引、缓存和 query 都不能跨 tenant |
| Windows 非正常退出 | 没有未回收的子进程、锁文件或损坏的临时状态 |

测试产物遵循项目约定写入 `.e2e-tmp/<任务名>/`，不触碰 `C:\Users\wb.xielin02\AppData\Roaming\Aether Code\engine\state\agent.db`。

## 11. 回滚和数据迁移策略

推荐使用“新写入双路径 + 可验证切换”，不要直接删除旧库：

1. 先冻结 schema 版本和导出格式；
2. 从旧库导出到临时隔离目录；
3. 对每个 tenant/session/model 生成 checksum；
4. 新 adapter 读文件、旧 DB 只读 fallback；
5. 在一段时间内双写并比较读结果；
6. 所有 live sessions 验证通过后，再停止旧写入；
7. 保留旧 DB 只读备份和回滚开关；
8. 只有完成一个完整发布周期后，才考虑删除旧文件。

对于会话，已有 `HISTORY_BACKEND=sqlite` 可以作为低风险逃生门；对于模型/配置，应保留 legacy DB fallback，直到 UI/API、CLI 和启动流程都通过验证。

## 12. 官方能力边界（用于设计判断）

以下不是把 SQLite 当作不可替代的结论，而是说明替换时必须补齐的能力：

- SQLite WAL、事务和原子提交文档说明了并发读写、写事务和崩溃恢复的语义：
  - <https://sqlite.org/wal.html>
  - <https://sqlite.org/lang_transaction.html>
  - <https://sqlite.org/atomiccommit.html>
- SQLite FTS5 文档说明全文检索并不是普通 JSON 扫描：
  - <https://sqlite.org/fts5.html>
- 项目使用的本地 LibSQL client 和其类型/运行时实现：
  - `package.json` 的 `@libsql/client` 依赖；
  - `src/storage/sqlite/local-process-client.ts`；
  - `src/storage/sqlite/local-process-runtime.ts`。
- Node 文件句柄同步、rename 和目录持久化语义应以当前 Node 版本官方文档为准：
  - <https://nodejs.org/api/fs.html>

## 13. 建议的决策

### 现在不要做

- 不要直接删除 `src/storage/sqlite/`；
- 不要把 `agent.db` 替换成一个 `models.json` 就宣布完成；
- 不要把 API key 明文写入 `~/.aether` 或项目 `.ae`；
- 不要在未关闭/未重构 projection、auth、task、cron、subagent 的情况下切换到“纯 JSON”；
- 不要对生产数据库做就地迁移实验。

### 现在应该做

1. **确定产品 profile**：CLI-lite 是否允许关闭 auth、cron、协作、Memory/Knowledge；
2. **先把模型和配置做成 FileStore**，并兼容当前 DB；
3. **维持 `~/.aether` 作为唯一用户级配置入口**；
4. **保留 JSONL 会话正文，继续缩小 projection DB**；
5. **定义 `CoordinationStore` 接口**，为以后保留 SQLite、换 Postgres 或其他关系型服务做准备；
6. **把 Memory/Knowledge 作为可选专用存储，不和配置迁移绑定**；
7. **等两个 profile 的一致性和恢复测试通过后，再决定是否把协调核心替换为其他事务型存储；不能把 `associations.db` 误称为用户配置数据库**。

**最终结论**：

> 可以把 SQLite 从“配置和大块内容的默认真源”中移除。当前 `cli-lite` 已做到“文件配置 + JSONL 正文 + JSON 回退日志 + 独立关联 SQLite（兼容 schema）”；它还没有做到“零 SQLite”或物理上的 coordination-only schema，因为 root/admission/subagent/任务恢复仍要求事务型关联事实。若一定要完全没有 SQLite，就必须同时关闭这些能力，或把必要的关系型核心迁移到另一个成熟数据库，而不能只用普通 `~/.aether/*.json` 文件替代。

## 14. 当前已落地内容（Phase 1 + 轻量运行阶段）

当前已完成从“配置/正文依赖主库”到“文件后端 + 最小关联库”的可回滚迁移：

- src/storage/models/file-store.ts 提供 FileModelsStore；
- ~/.aether/models.json 只保存模型元数据和 secretRef；
- 加密凭据保存到 ~/.aether/secrets/models.json，不把 API key 明文写入模型文件；
- ModelsStore 保留兼容门面，支持 sqlite、file、file-fallback；
- file-fallback 在模型文件不存在时读 SQLite，首次写入后切换到文件；
- 本地 CLI 支持 --model-store file，未显式设置 AETHER_GLOBAL_DIR 时使用 ~/.aether；
- 文件写入使用临时文件 + rename，并在单进程内串行化，暂不承诺多个 Engine 实例同时写同一份文件。
- `cli-lite` 默认使用 `~/.aether/state/associations.db`，不再回退到 legacy `agent.db`；新建关联库通过 `AETHER_SQLITE_SCHEMA=coordination-only` 跳过 001–036 完整兼容迁移，必要表由 root/admission、协作、子代理、命令任务和投影能力按需创建。已有数据库不自动删表；设置 `AETHER_SQLITE_SCHEMA=full` 可保留完整兼容迁移。
- `~/.aether/settings.json` 与 `~/.aether/secrets/settings.json` 承载系统配置；
- 会话正文默认使用 `~/.aether/state/sessions/` JSONL，回退幂等日志使用 `rollback-journal.json`；
- CLI、本地直接 Engine、桌面内置 Engine 通过同一 launch contract 解析 profile、模型后端、历史后端和关联库路径；
- 工作区按 tenant + session 绑定，切换通过 `/workspace/bind` 和 `bindingEpoch` fence，不改变桌面进程 cwd。

因此，当前不能宣称“SQLite 已完全移除”；下一阶段应继续补齐 A/B 工作区全入口回归、长任务 fence 和桌面/CLI 启动契约验证，再评估是否把必要关联核心替换为其他事务型存储。

---

## 来源索引

- **S1** `src/storage/sqlite/db.ts`：主库路径、`file:` client、初始化/关闭和 SQLite runtime stats。
- **S2** `src/storage/sqlite/local-process-client.ts`：本地 SQLite 子进程、事务代理、重连和关闭收据。
- **S3** `src/main.ts`：启动阶段初始化主库/Memory、读取 `system_config`、构建 server、关闭流程。
- **S4** `src/core/aether-config.ts`：`<project>/.ae`、`~/.aether`、`AETHER_GLOBAL_DIR` 和配置优先级。
- **S5** `src/storage/sqlite/migrations/001_initial.ts` - `036_child_passwords.ts`：主库静态迁移表及约束。
- **S6** `src/storage/memory/schema.ts`、`src/storage/memory/db.ts`、`src/storage/memory/memory-manager.ts`：图谱、外键、embedding 和向量索引。
- **S7** `src/storage/knowledge/db.ts`、`src/storage/knowledge/kb-repo.ts`：独立 Knowledge DB、FTS5、chunk/document 查询和 revision。
- **S8** `src/storage/conversation/factory.ts`、`src/storage/conversation/jsonl-history.ts`、`src/storage/conversation/jsonl-origin.ts`：JSONL 会话后端、旧 SQLite 懒迁移和仍存在的 projection DB 依赖。
- **S9** `src/storage/sqlite/models.ts`、`src/storage/sqlite/system-config.ts`：模型/API key 加密、唯一身份冲突和 system config 读写。
- **S10** `src/storage/task-queue/sqlite-queue.ts`：job claim、execution claim 和完成条件。
- **S11** `src/storage/cron/runs.ts`：cron run/notification schema、唯一约束、事务写入和分页。
- **S12** `src/auth/account-database.ts`、`src/auth/accounts.ts`、`src/auth/account-family.ts`、`src/auth/child-login.ts`：账户写事务、重试、token/session、父子账号和审计。
- **S13** `src/storage/sqlite/migrations/021_accounts.ts`、`033_account_families.ts`、`034_account_activation.ts`、`036_child_passwords.ts`：FK、trigger、激活和子账号密码约束。
- **S14** `src/core/collaboration/`：协作消息、delivery、origin、epoch、history maintenance 和恢复。
- **S15** `src/core/subagent/`：durable state、outbox、lease、publication、bootstrap、recovery 和幂等收据。
- **S16** `src/security/audit-log.ts`、`src/security/audit-payloads.ts`、`src/security/audit-archive.ts`：审计索引与文件归档的跨存储提交。
- **S17** `src/storage/results/`、`src/core/command-jobs/`、`src/storage/changes/`：结果、命令输出、文件变更和 manifest/receipt 存储。
- **S18** SQLite 官方文档：WAL、事务、原子提交和 FTS5，见第 12 节链接。
