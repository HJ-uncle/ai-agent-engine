import path from 'node:path'
import os from 'node:os'
import type { ProjectConfigMode, RuntimeProfile } from '../core/runtime-profile.js'

export type CliCommand =
  | 'chat'
  | 'models'
  | 'models-export'
  | 'session-export'
  | 'session-inspect'
  | 'session-import'
  | 'session-rollback'
  | 'peer-status'
  | 'peer-enable'
  | 'peer-disable'
  | 'peer-pair'
  | 'peer-list'
  | 'peer-diff'
  | 'peer-sync'
  | 'peer-schedule'
  | 'peer-handoff'
  | 'peer-dispatch'
  | 'peer-queue'
  | 'peer-wake'
  | 'peer-relay'
  | 'help'
export type CliToolProfile = 'code' | 'general'
export type CliModelStore = 'sqlite' | 'file' | 'file-fallback'
export type CliWorkspaceImportMode = 'auto' | 'direct-ref' | 'materialize' | 'skip'

export interface CliOptions {
  command: CliCommand
  prompt?: string
  dataDir: string
  cwd: string
  tenantId: string
  model?: string
  modelStore?: CliModelStore
  runtimeProfile?: RuntimeProfile
  configProfile?: string
  projectConfigMode?: ProjectConfigMode
  workspaceBindingEpoch?: string
  globalDir?: string
  sourceSqlite?: string
  apply?: boolean
  profile: CliToolProfile
  sessionId?: string
  showThinking: boolean
  noTools: boolean
  json: boolean
  url?: string
  instanceToken?: string
  apiKey?: string
  bundleFile?: string
  rollbackTxId?: string
  withWorkspace?: boolean
  noScratch?: boolean
  workspaceDir?: string
  workspaceMode?: CliWorkspaceImportMode
  overwriteWorkspace?: boolean
  noOverwrite?: boolean
  asCopy?: boolean
  targetSessionId?: string
  passphrase?: string
  title?: string
  peerName?: string
  peerClass?: 'desktop' | 'server' | 'iot-edge'
  peerPort?: number
  peerTags?: string[]
  peerTrust?: 'view' | 'sync' | 'dispatch'
  peerPairOpen?: boolean
  peerPairUrl?: string
  peerEndpoint?: string
  peerCode?: string
  peerTarget?: string
  peerSessionIds?: string[]
  peerDirection?: 'pull' | 'push'
  peerWorkspaceMode?: 'none' | 'delta' | 'full'
  peerRole?: string
  peerForce?: boolean
  peerEnqueueOffline?: boolean
  peerWakeOffline?: boolean
  peerWolMac?: string
  peerWebhookUrl?: string
  peerRelayUrl?: string
  peerRelayAction?: 'status' | 'connect' | 'off'
  peerQueueAction?: 'list' | 'drain'
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CliUsageError'
  }
}

export const CLI_INTERACTIVE_COMMANDS = `交互命令：
  /help                  显示交互命令帮助
  /config [show]         查看当前引擎实际采用的配置层、存储后端和优先级
  /models                刷新并列出模型；引擎可先启动、后配置模型
  /model [show|ID|default]  查看或切换当前模型
  /model add             在引擎启动后通过 CLI 配置并启用模型（也可写 /model configure，API Key 不回显）
  /jobs                  列出当前会话的后台命令任务
  /job <jobId>           查看命令任务结构化状态
  /job-output <jobId> [--tail]  分页或追踪读取命令 stdout/stderr
  /job-cancel <jobId>    取消后台命令任务
  /engine                显示引擎和管理端地址
  /workspace [show]      显示当前工作区
  /workspace list        显示工作区切换帮助
  /workspace use <目录>  切换当前会话工作区
  /session               显示当前会话 ID
  /cancel                取消当前运行中任务（任务执行中请直接按 Ctrl+C）
  /exit, /quit, :q       退出交互式 CLI`

export const CLI_USAGE = `用法：aether [chat] [选项] [消息]
       aether models [选项]
       aether models export --from-sqlite <文件> [--apply]
       aether session export <sessionId> [-o <文件>] [--with-workspace] [--passphrase <口令>] [--json]
       aether session inspect <文件> [--workspace-dir <目录>] [--passphrase <口令>] [--json]
       aether session import <文件> [--workspace-mode auto|direct-ref|materialize|skip] [--workspace-dir <目录>] [--overwrite-workspace] [--as-copy] [--passphrase <口令>] [--json]
       aether session rollback <txId> [--json]
       aether peer status|enable|disable|list [--json]
       aether peer pair [open | <地址|aether://pair?...>] [--code <6位码>] [--trust view|sync|dispatch]
       aether peer diff <设备> [--json]
       aether peer sync <设备> <sessionId[,sessionId2]> [--direction pull|push] [--workspace none|delta|full] [--workspace-dir <目录>] [--as-copy] [--json]
       aether peer schedule [--tags <t1,t2>] [--class desktop|server|iot-edge] [--json]
       aether peer handoff <设备> <sessionId> [--workspace none|delta|full] [--prompt <继续指令>] [--force] [--json]
       aether peer dispatch <sessionId> --prompt <任务> [--peer <设备>] [--role <子代理角色>] [--tags <t1,t2>] [--workspace none|delta|full] [--enqueue-offline] [--wake-offline] [--json]
       aether peer queue [drain] [--peer <设备>] [--json]
       aether peer wake <设备> [--mac <AA:BB:CC:DD:EE:FF>] [--webhook <URL>] [--json]
       aether peer relay [status | <wss://...> | off] [--json]
       aether help

启动方式：
  默认                 启动一个本地引擎子进程并进入交互式 CLI
  --url <地址>         连接已经运行的引擎（不会启动子进程）

聊天选项：
  --data <文件>        引擎关联状态文件（默认 ~/.aether/state/associations.db）
  --cwd <目录>         工作区目录（默认当前目录；配合 --url 时保留远端绝对路径）
  --tenant <租户>      租户 ID（默认 default）
  --model <模型>       模型 ID 或模型记录 ID；默认先选启用模型，否则交给引擎运行时配置
  --model-store <类型>  本地引擎使用 sqlite、file 或 file-fallback（cli-lite 默认 file）
  --runtime-profile <类型>  Engine 运行 profile：full 或 cli-lite（默认 cli-lite）
  --global-dir <目录>   覆盖用户级 ~/.aether 配置目录
  --config-profile <名>  选择 ~/.aether/profiles/<名>.json 配置档案
  --project-config <模式>  本地引擎项目配置模式：trusted、instructions-only 或 disabled
  --profile <类型>     兼容参数：general 或 code（默认 general）；当前引擎统一使用 general，不切换 Agent
  --session <ID>       固定会话 ID；不传则自动生成
  --no-tools           禁用所有工具，仅进行模型对话
  --show-thinking      在 stderr 展示模型思考增量
  -p, --prompt <文本>  单次发送文本并退出；也可直接把文本写在选项后
  --instance-token     连接已保护引擎时使用的实例令牌，也可用 AETHER_INSTANCE_TOKEN
  --api-key <密钥>     连接已认证引擎时使用 X-API-Key，也可用 AETHER_API_KEY
  --json               models 命令以 JSON 输出

模型迁移选项：
  --from-sqlite <文件>  只读读取指定 SQLite 中的 models 表（必填）
  --apply               将模型合并写入 ~/.aether/models.json；默认仅预览
  --dry-run             明确执行预览，不写入文件
  -h, --help           显示帮助

${CLI_INTERACTIVE_COMMANDS}

环境：
  ENCRYPTION_KEY       启动本地引擎读取加密模型配置所需的 64 位 hex 密钥
  AETHER_CLI_ENGINE_ENTRY  覆盖本地引擎入口（高级/测试用途）
  AETHER_MODEL_STORE      sqlite、file 或 file-fallback；模型文件位于 ~/.aether/models.json
  AETHER_GLOBAL_DIR        覆盖用户级配置根目录（默认 ~/.aether）
  AETHER_SQLITE_SCHEMA     关联库 schema：coordination-only 或 full
  AETHER_PROJECT_CONFIG_MODE  项目配置模式；不影响 AE.md/AGENTS.md 指令加载
`

/**
 * Determine whether a workspace path is absolute on either POSIX or Windows
 * hosts so a client on one OS can pass an absolute path to a remote engine on
 * another OS without local path resolution mangling it.
 */
export function isRemoteAbsolutePath(target: string): boolean {
  return target.startsWith('/') || /^[A-Za-z]:[\\/]/.test(target) || /^\\\\[^\\]/.test(target)
}

function value(args: readonly string[], index: number, flag: string): string {
  const next = args[index + 1]
  if (!next || next.startsWith('-')) throw new CliUsageError(`${flag} 需要一个值`)
  return next
}

function resolveDataDir(value: string | undefined): string {
  const globalDir = process.env.AETHER_GLOBAL_DIR?.trim() ? path.resolve(process.env.AETHER_GLOBAL_DIR) : path.join(os.homedir(), '.aether')
  return path.resolve(value ?? process.env.AETHER_ASSOCIATED_DB ?? process.env.DATA_DIR ?? path.join(globalDir, 'state', 'associations.db'))
}

function joinPrompt(parts: string[]): string | undefined {
  const prompt = parts.join(' ').trim()
  return prompt || undefined
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let command: CliCommand = 'chat'
  let dataDir = resolveDataDir(undefined)
  let rawCwd: string | undefined
  let tenantId = 'default'
  let model: string | undefined
  let modelStore: CliModelStore | undefined
  let runtimeProfile: RuntimeProfile | undefined
  let configProfile: string | undefined
  let projectConfigMode: ProjectConfigMode | undefined
  let globalDir: string | undefined
  let sourceSqlite: string | undefined
  let apply = false
  let applyFlag: 'apply' | 'dry-run' | undefined
  let profile: CliToolProfile = 'general'
  let sessionId: string | undefined
  let showThinking = false
  let noTools = false
  let json = false
  let url: string | undefined
  let instanceToken: string | undefined
  let apiKey: string | undefined
  let prompt: string | undefined
  let bundleFile: string | undefined
  let withWorkspace = false
  let noScratch = false
  let workspaceDir: string | undefined
  let workspaceMode: CliWorkspaceImportMode | undefined
  let overwriteWorkspace = false
  let noOverwrite = false
  let asCopy = false
  let targetSessionId: string | undefined
  let passphrase: string | undefined
  let title: string | undefined
  let sessionMode = false
  let peerMode = false
  let peerName: string | undefined
  let peerClass: 'desktop' | 'server' | 'iot-edge' | undefined
  let peerPort: number | undefined
  let peerTags: string[] | undefined
  let peerTrust: 'view' | 'sync' | 'dispatch' | undefined
  let peerCode: string | undefined
  let peerDirection: 'pull' | 'push' | undefined
  let peerWorkspaceMode: 'none' | 'delta' | 'full' | undefined
  let peerTargetFlag: string | undefined
  let peerRole: string | undefined
  let peerForce = false
  let peerEnqueueOffline = false
  let peerWakeOffline = false
  let peerWolMac: string | undefined
  let peerWebhookUrl: string | undefined
  const positional: string[] = []
  let afterSeparator = false

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (afterSeparator) {
      positional.push(arg)
      continue
    }
    if (arg === '--') {
      afterSeparator = true
      continue
    }
    if (arg === '-h' || arg === '--help' || arg === 'help') {
      command = 'help'
      continue
    }
    if (arg === 'models' && !positional.length && command === 'chat' && !sessionMode) {
      command = 'models'
      continue
    }
    if (arg === 'session' && !positional.length && command === 'chat' && !sessionMode && !peerMode) {
      sessionMode = true
      continue
    }
    if (arg === 'peer' && !positional.length && command === 'chat' && !sessionMode && !peerMode) {
      peerMode = true
      continue
    }
    if (sessionMode && !positional.length && command === 'chat') {
      if (arg === 'export') { command = 'session-export'; continue }
      if (arg === 'inspect') { command = 'session-inspect'; continue }
      if (arg === 'import') { command = 'session-import'; continue }
      if (arg === 'rollback') { command = 'session-rollback'; continue }
      throw new CliUsageError(`未知 session 子命令：${arg}（支持 export、inspect、import、rollback）`)
    }
    if (peerMode && !positional.length && command === 'chat') {
      if (arg === 'status') { command = 'peer-status'; continue }
      if (arg === 'enable') { command = 'peer-enable'; continue }
      if (arg === 'disable') { command = 'peer-disable'; continue }
      if (arg === 'pair') { command = 'peer-pair'; continue }
      if (arg === 'list') { command = 'peer-list'; continue }
      if (arg === 'diff') { command = 'peer-diff'; continue }
      if (arg === 'sync') { command = 'peer-sync'; continue }
      if (arg === 'schedule') { command = 'peer-schedule'; continue }
      if (arg === 'handoff') { command = 'peer-handoff'; continue }
      if (arg === 'dispatch') { command = 'peer-dispatch'; continue }
      if (arg === 'queue') { command = 'peer-queue'; continue }
      if (arg === 'wake') { command = 'peer-wake'; continue }
      if (arg === 'relay') { command = 'peer-relay'; continue }
      throw new CliUsageError(`未知 peer 子命令：${arg}（支持 status、enable、disable、pair、list、diff、sync、schedule、handoff、dispatch、queue、wake、relay）`)
    }
    if (arg === 'chat' && !positional.length && command === 'chat') continue
    if ((arg === 'export' || arg === 'migrate') && !positional.length && command === 'models') { command = 'models-export'; continue }
    if (arg === '--data' || arg === '--db' || arg === '--data-dir') {
      dataDir = resolveDataDir(value(argv, index, arg)); index += 1; continue
    }
    if (arg === '--cwd') {
      rawCwd = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--tenant' || arg === '--tenant-id') {
      tenantId = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--model') {
      model = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--global-dir' || arg === '--config-dir') {
      globalDir = path.resolve(value(argv, index, arg)); index += 1; continue
    }
    if (arg === '--config-profile') {
      const candidate = value(argv, index, arg)
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(candidate)) throw new CliUsageError('--config-profile 只能包含字母、数字、连字符和下划线（1-64 个字符）')
      configProfile = candidate
      index += 1
      continue
    }
    if (arg === '--project-config' || arg === '--project-config-mode') {
      const candidate = value(argv, index, arg)
      if (candidate !== 'trusted' && candidate !== 'instructions-only' && candidate !== 'disabled') {
        throw new CliUsageError('--project-config 只能是 trusted、instructions-only 或 disabled')
      }
      projectConfigMode = candidate
      index += 1
      continue
    }
    if (arg === '--from-sqlite' || arg === '--source-sqlite' || arg === '--source-db') {
      sourceSqlite = path.resolve(value(argv, index, arg)); index += 1; continue
    }
    if (arg === '--apply' || arg === '--dry-run') {
      const nextFlag = arg === '--apply' ? 'apply' : 'dry-run'
      if (applyFlag && applyFlag !== nextFlag) throw new CliUsageError('不能同时使用 --apply 和 --dry-run')
      applyFlag = nextFlag
      apply = nextFlag === 'apply'
      continue
    }
    if (arg === '--model-store') {
      const candidate = value(argv, index, arg)
      if (candidate !== 'sqlite' && candidate !== 'file' && candidate !== 'file-fallback') throw new CliUsageError('--model-store 只能是 sqlite、file 或 file-fallback')
      modelStore = candidate
      index += 1
      continue
    }
    if (arg === '--runtime-profile' || arg === '--runtime') {
      const candidate = value(argv, index, arg)
      if (candidate !== 'full' && candidate !== 'cli-lite') throw new CliUsageError('--runtime-profile 只能是 full 或 cli-lite')
      runtimeProfile = candidate
      index += 1
      continue
    }
    if (arg === '--profile') {
      const candidate = value(argv, index, arg)
      if (candidate !== 'code' && candidate !== 'general') throw new CliUsageError('--profile 只能是 code 或 general')
      profile = candidate
      index += 1
      continue
    }
    if (arg === '--session' || arg === '--session-id') {
      sessionId = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--prompt' || arg === '-p') {
      prompt = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--url') {
      url = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--instance-token') {
      instanceToken = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--api-key') {
      apiKey = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--show-thinking') { showThinking = true; continue }
    if (arg === '--no-tools') { noTools = true; continue }
    if (arg === '--json') { json = true; continue }
    if (arg === '-o' || arg === '--output') {
      bundleFile = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--with-workspace') { withWorkspace = true; continue }
    if (arg === '--no-scratch') { noScratch = true; continue }
    if (arg === '--workspace-dir') {
      workspaceDir = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--workspace-mode') {
      const candidate = value(argv, index, arg)
      if (candidate !== 'auto' && candidate !== 'direct-ref' && candidate !== 'materialize' && candidate !== 'skip') {
        throw new CliUsageError('--workspace-mode 只能是 auto、direct-ref、materialize 或 skip')
      }
      workspaceMode = candidate
      index += 1
      continue
    }
    if (arg === '--overwrite-workspace') { overwriteWorkspace = true; continue }
    if (arg === '--no-overwrite') { noOverwrite = true; continue }
    if (arg === '--as-copy') { asCopy = true; continue }
    if (arg === '--target-session') {
      targetSessionId = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--passphrase') {
      passphrase = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--title') {
      title = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--name') {
      peerName = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--class') {
      const candidate = value(argv, index, arg)
      if (candidate !== 'desktop' && candidate !== 'server' && candidate !== 'iot-edge') {
        throw new CliUsageError('--class 只能是 desktop、server 或 iot-edge')
      }
      peerClass = candidate; index += 1; continue
    }
    if (arg === '--port') {
      const parsed = Number(value(argv, index, arg))
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) throw new CliUsageError('--port 必须是 0-65535 整数')
      peerPort = parsed; index += 1; continue
    }
    if (arg === '--tags') {
      peerTags = value(argv, index, arg).split(',').map(s => s.trim()).filter(Boolean); index += 1; continue
    }
    if (arg === '--trust') {
      const candidate = value(argv, index, arg)
      if (candidate !== 'view' && candidate !== 'sync' && candidate !== 'dispatch') {
        throw new CliUsageError('--trust 只能是 view、sync 或 dispatch')
      }
      peerTrust = candidate; index += 1; continue
    }
    if (arg === '--code') {
      peerCode = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--direction') {
      const candidate = value(argv, index, arg)
      if (candidate !== 'pull' && candidate !== 'push') throw new CliUsageError('--direction 只能是 pull 或 push')
      peerDirection = candidate; index += 1; continue
    }
    if (arg === '--workspace') {
      const candidate = value(argv, index, arg)
      if (candidate !== 'none' && candidate !== 'delta' && candidate !== 'full') {
        throw new CliUsageError('--workspace 只能是 none、delta 或 full')
      }
      peerWorkspaceMode = candidate; index += 1; continue
    }
    if (arg === '--peer') {
      peerTargetFlag = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--role') {
      peerRole = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--force') { peerForce = true; continue }
    if (arg === '--enqueue-offline') { peerEnqueueOffline = true; continue }
    if (arg === '--wake-offline') { peerWakeOffline = true; continue }
    if (arg === '--mac') {
      peerWolMac = value(argv, index, arg); index += 1; continue
    }
    if (arg === '--webhook') {
      peerWebhookUrl = value(argv, index, arg); index += 1; continue
    }
    if (arg.startsWith('-')) throw new CliUsageError(`未知选项：${arg}`)
    positional.push(arg)
  }

  const cwd = url && rawCwd !== undefined ? rawCwd : path.resolve(rawCwd ?? process.cwd())

  if (command === 'help') return { command, dataDir, cwd, tenantId, modelStore, runtimeProfile, configProfile, projectConfigMode, globalDir, sourceSqlite, apply, profile, showThinking, noTools, json, url, instanceToken, apiKey }
  if (sessionMode && command === 'chat') {
    throw new CliUsageError('aether session 需要子命令：export、inspect、import 或 rollback')
  }
  if (peerMode && command === 'chat') {
    throw new CliUsageError('aether peer 需要子命令：status、enable、disable、pair、list、diff、sync、schedule、handoff、dispatch、queue、wake 或 relay')
  }
  if (command === 'peer-status' || command === 'peer-list' || command === 'peer-disable') {
    return { command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey }
  }
  if (command === 'peer-enable') {
    return { command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey, peerName, peerClass, peerPort, peerTags }
  }
  if (command === 'peer-pair') {
    const first = positional[0]
    if (!first || first === 'open') {
      return { command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey, peerPairOpen: true, peerTrust }
    }
    if (first.toLowerCase().startsWith('aether://pair')) {
      return { command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey, peerPairUrl: first, peerTrust }
    }
    return { command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey, peerEndpoint: first, peerCode: peerCode ?? positional[1], peerTrust }
  }
  if (command === 'peer-diff') {
    const target = positional[0]
    if (!target) throw new CliUsageError('aether peer diff 需要提供 <设备名称或nodeId>')
    return { command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey, peerTarget: target }
  }
  if (command === 'peer-sync') {
    const target = positional[0]
    const idsRaw = positional.slice(1).join(',')
    const ids = idsRaw.split(',').map(s => s.trim()).filter(Boolean)
    if (!target || ids.length === 0) throw new CliUsageError('aether peer sync 需要提供 <设备> 和至少一个 <sessionId>')
    return {
      command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey,
      peerTarget: target, peerSessionIds: ids, peerDirection: peerDirection ?? 'pull',
      peerWorkspaceMode: peerWorkspaceMode ?? 'none', workspaceDir, overwriteWorkspace, asCopy,
    }
  }
  if (command === 'peer-schedule') {
    return {
      command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey,
      peerTags, peerClass,
    }
  }
  if (command === 'peer-handoff') {
    const target = peerTargetFlag ?? positional[0]
    const sid = sessionId ?? positional[peerTargetFlag ? 0 : 1]
    if (!target || !sid) throw new CliUsageError('aether peer handoff 需要提供 <设备> 和 <sessionId>')
    return {
      command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey,
      peerTarget: target, sessionId: sid, peerWorkspaceMode: peerWorkspaceMode ?? 'none',
      workspaceDir, overwriteWorkspace, prompt, peerForce,
    }
  }
  if (command === 'peer-dispatch') {
    const sid = sessionId ?? positional[0]
    const taskPrompt = prompt ?? positional.slice(1).join(' ').trim()
    if (!sid || !taskPrompt) throw new CliUsageError('aether peer dispatch 需要提供 <sessionId> 和 --prompt <任务>')
    return {
      command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey,
      sessionId: sid, prompt: taskPrompt, peerTarget: peerTargetFlag, peerTags, peerClass, peerRole,
      peerWorkspaceMode: peerWorkspaceMode ?? 'none', workspaceDir,
      peerEnqueueOffline, peerWakeOffline,
    }
  }
  if (command === 'peer-queue') {
    const action = positional[0] === 'drain' ? 'drain' : 'list'
    return {
      command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey,
      peerQueueAction: action, peerTarget: peerTargetFlag,
    }
  }
  if (command === 'peer-wake') {
    const target = peerTargetFlag ?? positional[0]
    if (!target) throw new CliUsageError('aether peer wake 需要提供 <设备>')
    return {
      command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey,
      peerTarget: target, peerWolMac, peerWebhookUrl,
    }
  }
  if (command === 'peer-relay') {
    const first = positional[0]
    if (!first || first === 'status') {
      return { command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey, peerRelayAction: 'status' }
    }
    if (first === 'off' || first === 'disable') {
      return { command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey, peerRelayAction: 'off' }
    }
    return { command, dataDir, cwd, tenantId, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey, peerRelayAction: 'connect', peerRelayUrl: first }
  }
  if (command === 'session-export') {
    const resolvedSid = sessionId ?? positional[0]
    if (!resolvedSid) throw new CliUsageError('aether session export 需要提供 <sessionId>')
    return {
      command, dataDir, cwd, tenantId, globalDir, profile, sessionId: resolvedSid,
      showThinking, noTools, json, url, instanceToken, apiKey,
      bundleFile: bundleFile ?? positional[1],
      withWorkspace, noScratch, passphrase, title,
    }
  }
  if (command === 'session-inspect' || command === 'session-import') {
    const file = bundleFile ?? positional[0]
    if (!file) throw new CliUsageError(`aether session ${command === 'session-inspect' ? 'inspect' : 'import'} 需要提供 <会话包文件>`)
    return {
      command, dataDir, cwd, tenantId, globalDir, profile,
      showThinking, noTools, json, url, instanceToken, apiKey,
      bundleFile: file, workspaceDir, workspaceMode, overwriteWorkspace, noOverwrite, asCopy, targetSessionId, passphrase,
    }
  }
  if (command === 'session-rollback') {
    const txId = positional[0]
    if (!txId) throw new CliUsageError('aether session rollback 需要提供 <txId>')
    return {
      command, dataDir, cwd, tenantId, globalDir, profile,
      showThinking, noTools, json, url, instanceToken, apiKey,
      rollbackTxId: txId,
    }
  }
  if (command === 'models-export') {
    if (!sourceSqlite) throw new CliUsageError('models export 必须提供 --from-sqlite <文件>')
    if (prompt || positional.length) throw new CliUsageError('models export 不接受消息文本')
    if (url) throw new CliUsageError('models export 不能与 --url 一起使用')
    return { command, dataDir, cwd, tenantId, model, modelStore, runtimeProfile, configProfile, projectConfigMode, globalDir, sourceSqlite, apply, profile, showThinking, noTools, json, url, instanceToken, apiKey }
  }
  if (command === 'models') {
    if (prompt || positional.length) throw new CliUsageError('models 命令不接受消息文本')
    if (sourceSqlite || applyFlag) throw new CliUsageError('请使用 aether models export --from-sqlite <文件>')
    return { command, dataDir, cwd, tenantId, model, modelStore, runtimeProfile, configProfile, projectConfigMode, globalDir, profile, showThinking, noTools, json, url, instanceToken, apiKey }
  }
  if (prompt && positional.length) throw new CliUsageError('不能同时使用 --prompt 和位置消息')
  if (sourceSqlite || applyFlag) throw new CliUsageError('模型迁移选项只能用于 aether models export')
  return { command, prompt: prompt ?? joinPrompt(positional), dataDir, cwd, tenantId, model, modelStore, runtimeProfile, configProfile, projectConfigMode, globalDir, profile, sessionId, showThinking, noTools, json, url, instanceToken, apiKey }
}


