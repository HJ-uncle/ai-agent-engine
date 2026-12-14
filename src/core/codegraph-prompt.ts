import type { AgentContext } from './agent-context/types.js'
import { workspaceManager } from '../workspace/index.js'
import { canonicalFilePathSync } from '../shared/file-version.js'
import { projectDataPath } from './project-storage.js'
import { captureSubagentWorkspace, workspaceContains } from '../tools/subagent/workspace-scope.js'
import { openReadonlyCodegraphSnapshot, requiresReadonlyCodegraph } from '../tools/codegraph/codegraph-readonly.js'

/**
 * 代码图索引的请求上下文
 *
 * 主 Agent、子代理和恢复执行都在 ReAct 的请求边界重新发现当前授权工作区中的索引。
 * 已有索引时提供受当前注册表权限约束的查询定义，并返回项目调研与调用关系查询指引。
 * 只探测索引是否存在，不打开数据库、不建图，也不将文件存在视为完整或最新的证明。
 *
 * 动态指引放在历史之后的 requestContext 尾部，不写入会话历史或静态 system 前缀；
 * ReAct 在工具被收尾策略移除时同步丢弃指引，避免要求模型调用不可用工具。
 *
 * 无索引、无工具或探测失败时返回空串。下方保留旧提示词构造接口供兼容调用方使用。
 */

/** 注入区块的标记，便于日志/排查时识别 */
const BLOCK_HEADER = '# 代码图索引（codegraph）'

interface IndexedRootSummary {
  root: string
  state?: string
  stale?: boolean
  fileCount?: number
  nodeCount?: number
  edgeCount?: number
}

function formatRootSummary(item: IndexedRootSummary): string {
  const pathText = JSON.stringify(item.root)
  if (item.fileCount == null || item.nodeCount == null) {
    return `- ${pathText}（已建索引，可直接查询）`
  }
  const stateLabel = item.state ? `状态: ${item.state}${item.stale ? '/已过期' : ''}` : ''
  const counts = `${item.fileCount} 文件 / ${item.nodeCount} 符号${item.edgeCount != null ? ` / ${item.edgeCount} 关系` : ''}`
  return `- ${pathText}（${stateLabel ? `${stateLabel}，` : ''}${counts}）`
}

/** Discover only the current authorized roots. An existing index justifies
 * exposing its query schema; it does not prove completeness or freshness.
 * Kept request-local so child/resumed runs cannot inherit a stale root hint. */
export async function prepareCodegraphRequestContext(ctx: AgentContext): Promise<string> {
  try {
    if (!ctx.tools.has?.('codegraph')) return ''
    const scope = captureSubagentWorkspace(ctx)
    const authorizedRoot = (root: string): string => {
      scope.assertCurrent()
      const resolved = canonicalFilePathSync(workspaceManager.resolveSafePathForSnapshot(ctx, scope.snapshot, root))
      if (!scope.roots.some(allowed => workspaceContains(allowed, resolved))) throw new Error('Codegraph root outside workspace')
      for (const entry of ['', 'codegraph.db', 'codegraph.db-wal', 'codegraph.db-shm', 'codegraph.db-journal']) {
        if (!workspaceContains(resolved, projectDataPath(resolved, entry))) throw new Error('Codegraph storage outside project')
      }
      return resolved
    }
    const { loadCodeGraph } = await import('../tools/codegraph/codegraph-module.js')
    const codegraph = await loadCodeGraph()
    scope.assertCurrent()
    const indexedRoots = scope.roots.flatMap(root => {
      try {
        const resolved = authorizedRoot(root)
        return codegraph.isInitialized(resolved) && authorizedRoot(root) === resolved ? [resolved] : []
      } catch { return [] }
    })
    scope.assertCurrent()
    if (!indexedRoots.length || !ctx.tools.has('codegraph')) return ''
    const offered = () => (ctx.tools.listForRequest?.() ?? ctx.tools.listForModel?.() ?? ctx.tools.list())
      .some(tool => tool.name === 'codegraph')
    if (!offered()) {
      if (ctx.tools.hasModelToolLoader?.() !== true || !ctx.tools.loadForModel) return ''
      ctx.tools.loadForModel(['codegraph'])
    }
    scope.assertCurrent()
    if (!ctx.tools.has('codegraph') || !offered()) return ''
    const readonly = requiresReadonlyCodegraph()
    const summaries: IndexedRootSummary[] = await Promise.all(indexedRoots.map(async root => {
      try {
        const assertCurrent = () => {
          scope.assertCurrent()
          if (authorizedRoot(root) !== root) throw new Error('Codegraph root changed')
        }
        const cg = readonly
          ? await openReadonlyCodegraphSnapshot(root, codegraph, assertCurrent)
          : codegraph.openSync(root)
        try {
          const stats = cg.getStats()
          return {
            root,
            state: cg.getIndexState() ?? 'unknown',
            stale: cg.isIndexStale(),
            fileCount: stats.fileCount,
            nodeCount: stats.nodeCount,
            edgeCount: stats.edgeCount,
          }
        } finally {
          cg.close()
        }
      } catch {
        return { root }
      }
    }))
    scope.assertCurrent()
    const pathHint = summaries.length === 1
      ? '单索引工作区可直接省略 path 参数；多工作区查询时传对应绝对 path。'
      : '存在多个已索引工作区，查询时请传入目标项目的绝对 path。'
    return `${BLOCK_HEADER}\n`
      + '当前工作区代码图索引已就绪，可直接调用 codegraph 查询（无需先跑 status）：\n'
      + summaries.map(formatRootSummary).join('\n')
      + `\n${pathHint}\n`
      + '【必须优先使用 codegraph 的场景】\n'
      + '- 查符号定义与调用链：定位函数/类/接口定义、查「谁调用了 X」「X 调用了谁」时，必须先用 codegraph search/callers/callees，不要用 grep 搜符号名。\n'
      + '- 跨文件重构与改接口：修改公共函数、类型、接口或 IPC 契约前，先跑 codegraph impact 或 callers 评估影响面。\n'
      + '- 架构梳理与大项目调研：先读适用且尚未提供的 AGENTS.md/入口说明，再用 codegraph files/search 定位模块与入口，不要用 list_files 递归或全仓 grep 逐层扫目录。\n'
      + '【边界与降级】纯文本、报错文案、注释与配置检索仍用 grep；定位到目标后用 read_file 核对当前源码。若索引报 partial/failed/stale 或查询无结果，再回退 grep/read_file，不循环重试。不要仅为调研自动重建索引（index 仅在用户明确要求时调用）；普通聊天或与代码无关的任务无需调用。'
  } catch { return '' }
}

/**
 * 工作区索引状态探测结果
 */
export interface CodegraphAvailability {
  /** 已建索引的工作区根路径 */
  indexedRoots: string[]
}

/**
 * 探测哪些工作区已建索引
 *
 * 探测失败（包未安装等）一律当"没有索引"处理：提示词里少一段无伤大雅，
 * 但因此让整轮对话报错是不可接受的。
 */
export async function detectCodegraphAvailability(
  workspacePaths: string[]
): Promise<CodegraphAvailability> {
  if (workspacePaths.length === 0) return { indexedRoots: [] }

  try {
    const { loadCodeGraph } = await import('../tools/codegraph/codegraph-module.js')
    const CodeGraph = await loadCodeGraph()
    const indexedRoots = workspacePaths.filter((root) => {
      try {
        return CodeGraph.isInitialized(root)
      } catch {
        return false
      }
    })
    return { indexedRoots }
  } catch {
    return { indexedRoots: [] }
  }
}

/**
 * 生成注入到 system prompt 的代码图说明块
 *
 * @param availability 已探测到的索引可用性；无已建索引时返回空串
 * @param primaryRoot  主工作区路径，用于把工具的默认作用域说清楚
 */
export function buildCodegraphPromptBlock(
  availability: CodegraphAvailability,
  primaryRoot?: string
): string {
  const { indexedRoots } = availability
  if (indexedRoots.length === 0) return ''

  const scope =
    indexedRoots.length === 1
      ? `当前工作区（${indexedRoots[0]}）已建好代码图索引`
      : `以下工作区已建好代码图索引：\n${indexedRoots.map((p) => `  - ${p}`).join('\n')}`

  const defaultScope = primaryRoot ? `\n不传 path 时默认查询：${primaryRoot}` : ''

  return `

---
${BLOCK_HEADER}

${scope}。${defaultScope}

**这是已落库的结构化符号/调用关系数据，比在文件里逐字搜索更快也更准。**
遇到下列问题时，必须先查代码图，不要一上来就 grep / 通读文件：

| 你想知道 | 用哪个 action |
| --- | --- |
| 某个函数/类/方法定义在哪 | \`search\` |
| X 被谁调用（谁依赖它） | \`callers\` |
| X 调用了谁（它依赖什么） | \`callees\` |
| 改 X 会影响哪些地方（范围评估） | \`impact\` |
| 索引里有哪些文件 | \`files\` |
| 索引统计（节点/边/文件数） | \`status\` |

使用要点：
- 一次调用只传一个 \`action\`，符号名放 \`query\`；\`callers\`/\`callees\` 已返回节点 ID 时，
  后续可直接传 \`nodeId\` 跳过再次搜索。
- **改代码前先 \`impact\`**：确认改动波及面，再决定要不要连带修改调用方。
- 代码图是静态索引，可能落后于刚写入的文件；若结果与当前文件明显不符，
  用 \`grep\`/\`smart_read\` 交叉验证，而不是直接相信索引。
- 纯文本检索（找字符串常量、报错信息、注释）仍用 \`grep\`，代码图不擅长这类查询。
- 索引缺失时才用 \`action=index\` 建，且**仅在用户明确要求时**调用。
`
}
