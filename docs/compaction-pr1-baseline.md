# PR1 自动压缩基线 · 2026-12-22

引擎内部开关 `AETHER_PRECOMPACT_ENABLED=0`（也接受 false/off/no）只关 ReAct 工具阶段的后台预摘要，未设置时保持开启。部署时需让新引擎进程继承此变量；撤销后重启恢复。不会停用轻量清理、正式压缩、超限恢复或轮后维护。无客户端配置、历史格式或公开协议变更。

## 隔离回放

在引擎根目录的独立 PowerShell 窗口运行：

```powershell
$env:COMPACTION_BASELINE='1'
node node_modules/vitest/vitest.mjs run src/core/agent-loop/__tests__/react.test.ts -t 'compaction baseline'
```

Windows，Node 24.24.0。使用真实 ReAct 循环，模型、工具和存储为测试替身；每组 100 个独立任务，均先报告 75k 输入，奇数索引的 50 个任务再报告 96k 触发正式压缩。摘要请求固定返回 50 输入、20 输出 Token。一次定向回放如下：

|预生成|后台请求|现场请求|模拟提交|摘要输入/输出|整轮 P95|
|---|---:|---:|---:|---:|---:|
|开|100|0|50|5000 / 2000|4.32 ms|
|关|0|50|50|2500 / 1000|4.81 ms|

该负载下多出的 50 次请求对应未跨线任务。比例由夹具决定，不能外推实际账单。P95 为本地循环耗时，未模拟网络等待，固定执行顺序可能受预热影响；不是首字或线上压缩时延。未测线上流量、峰值内存和连续会话复用。暂不改默认阈值。

## 日志判读

按 `compactionEvent` 和 `traceId` 分组；轮后维护独立 trace，可用 `runId` 关联。`decisions` 汇总检查和跳过原因；`pre_start` / `pre_finish` 表示预任务而非模型调用。以适配器上报的 `request_start` 按 attemptId 计请求，`request_finish` 看来源、耗时与用量；缺失回执或 unknown 单列，不当作零消耗。重试或分段可产生多个请求，不能用 sequence 单独推断重试。`commit` 只计 outcome=committed，带 candidateId 的前台提交表示采用预摘要；noop、unconfirmed、冲突和失败分开。覆盖数是存储实际选中的旧消息条数，不证明摘要输入完全匹配。PR2 前如担心范围错位，优先关预生成。

## 验证边界

类型检查通过；串行运行核心循环、压缩进度、归档和存储相关测试共 73 项通过。SQLite / JSONL 含裸摘要覆盖错位特征用例，仅描述现状，不代表已修复。额外 HTTP 压缩进度套件 5/6 通过：等待历史锁期间的恢复场景 20 秒超时，使用 HEAD 源码对照也超时，原因待查。未放宽断言或超时。
