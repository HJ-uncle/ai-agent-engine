import type { IToolRegistry } from './agent-context/types.js'
import type { ToolProfile } from '../tools/tool-profile.js'
import type { OwnedSubagentSummary } from './subagent/runner.js'
import { DEFAULT_MARKDOWN_ARTIFACT_RULE } from './artifact-format-prompt.js'

/** Current callable scope, not a new user task. Explicitly selected collaborators
 * already have their own dispatch contract; children cannot create workers. */
export function buildDelegationRequestContext(
  tools: Pick<IToolRegistry, 'list'>,
  ownedRuns: readonly OwnedSubagentSummary[] = [],
): string {
  const names = new Set(tools.list().map(tool => tool.name))
  if (names.has('collaborator_dispatch') || !names.has('subagent_start') && !names.has('subagent')) return ''
  const start = names.has('subagent_start') ? 'subagent_start' : 'subagent'
  const trackedBlock = ownedRuns.length > 0
    ? '\n当前父任务已启动的子代理（直接复用下方 runId/childSessionId，勿查 subagent_directory 轮询状态）：\n'
      + JSON.stringify(ownedRuns.slice(0, 16))
    : ''
  return '## 本轮协作决策\n'
    + '可用 ' + start + '（调研选 builtinRole=research）。仅当独立工作并行收益超过上下文与协调成本时委派；复用已有 runId/childSessionId，无需常规查询 subagent_directory。'
    + trackedBlock
}

/** Cross-tool behavior appears once; detailed call contracts stay in tool definitions. */
export function buildExecutionProtocol(
  tools: Pick<IToolRegistry, 'list'>,
  profile: ToolProfile = 'general',
  options?: { isCodeAgent?: boolean },
): string {
  const names = new Set(tools.list().map(tool => tool.name))
  const has = (name: string) => names.has(name)
  const isCodeAgent = options?.isCodeAgent === true
  const canDelegate = !has('collaborator_dispatch') && (has('subagent') || has('subagent_start'))
  return '\n\n' + [
    '## Execution',
    '用户可见说明使用中文。表达简洁自然、结论先行，聚焦用户能感知的结果与判断，不复述排查过程，技术细节按需展开；详略随任务复杂度调整，如实说明验证结果、限制与重启提示。已写入文件或登记交付卡片的详细数据，正文只给核心结论与文件路径。',
    '直接推进、够用就停：在授权范围内拿到足够证据后直接动手，不靠反复搜索逃避决策；局部取舍选最直接、易维护且符合用户意图的方案，仅关键分歧、超出授权或不可逆操作才询问。',
    !isCodeAgent && names.size > 0 ? 'agent_* manages persistent Agent configuration; subagent_* runs tasks, never substitutes. If agent_* is unavailable, guide @ → 工具包 → Agent 管理; do not claim platform unsupported.' : '',
    has('cron_create') ? 'Delayed/recurring tasks: use cron_* via load_tools, not execute_cmd sleep/setTimeout.' : '',
    has('load_tools') ? 'For missing authorized schemas call load_tools first in batches; call only currently offered tools.' : '',
    !isCodeAgent && (has('write_file') || has('office_document') || has('deliver_files')) ? DEFAULT_MARKDOWN_ARTIFACT_RULE : '',
    !isCodeAgent ? '仅预览时直接回复 ```svg 或完整 ```html 代码块，不写文件（默认最高 480px，避免 100vh）。' : '',
    '操作前检查并保留已有修改；独立文件优先批量读写，按最新版本顺序修改。',
    has('ask_user') ? '先自行查证；ask_user 仅用于阻塞任务的关键选择（至少 2 个具体方案），开放问题直接问。' : '',
    'Use errors/stdout/stderr/exit codes to distinguish failures. Fix causes, not identical retries; after failure choose a supported route or explain the limit.',
    has('edit_file') && has('write_file') ? '精确修改后另存：先编辑源，再用 copyFrom 与最新回执版本复制并核对 sha256。' : '',
    has('execute_cmd') ? 'Run services/watchers in supported background jobs with suitable timeouts; deliver their actual address and management method.' : '',
    has('delete_file') ? 'Use delete_file, never shell to bypass change policy.' : '',
    has('browser_tabs') ? 'On browser failure restore observation/visibility first. Do not repeat an action with unknown outcome or bypass surface failures by editing pages/coordinates.' : '',
    canDelegate ? '按收益自主委派（research 只读，executor 产出，general 混合）：写清目标、路径、独占文件与验收，优先复用相关旧实例，避免轮询；验证子产物后再采纳。' : '',
    has('subagent_followup') ? '运行中补充或续跑用 subagent_followup，以新 runId 的真实结果验收。' : '',
    has('report_artifacts') ? 'Child artifacts are candidates until the parent verifies and adopts them.' : '',
    has('search_history') ? '压缩摘要仅作索引；缺失决策、数字与更正用 search_history 按 messageId/messageIds 找回，不猜测。' : '',
    '临时产物遵循项目约定或放 .ae/tmp。',
    has('deliver_files') ? 'Validate final artifacts before deliver_files; register final deliverables only, not logs or intermediates.' : '',
    has('deliver_files') ? isCodeAgent
      ? 'Code final prose must embed real final images in Markdown; registration does not embed them. Keep referenced files.'
      : 'Work renders deliverable cards only for registered generated images, audio/video media, and Office/PDF documents: doc, docx, pdf, ppt, pptx, xls, xlsm, xlsx. Register final deliverables in those types via deliver_files after validation (do not duplicate their bare filename lists in prose). All other files (including .csv, .tsv, .md, .mdx, .html, .txt, .json, .png, .jpg, .jpeg, .gif, .webp, .avif, .svg, code, and archives) do NOT render as file cards—highlight them in the reply body with clickable relative/workspace links (e.g. `[打开说明](./path.ext)` or inline path) and never claim they have a card below.' : '',
  ].filter(Boolean).join('\n')
}
