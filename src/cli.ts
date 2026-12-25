#!/usr/bin/env node
import { createInterface, type Interface } from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { CLI_INTERACTIVE_COMMANDS, CLI_USAGE, CliUsageError, isRemoteAbsolutePath, parseCliArgs, type CliOptions } from './cli/args.js'
import { connectEngine, randomSessionId, type EngineConnection } from './cli/engine.js'
import { listModels, chooseModel, readRuntimeModel, publicModel, type CliModel } from './cli/models.js'
import { configureModel, type ModelPrompt } from './cli/model-config.js'
import { CliChatClient, type ChatEnvelope, type PendingRequest, type ToolResponse } from './cli/chat-client.js'
import { CliCommandJobsClient, commandReceiptFromEnvelope, formatCommandReceipt, type CliCommandJobSnapshot } from './cli/command-jobs.js'
import { readWorkspace, type WorkspaceBinding } from './cli/workspace.js'
import { prepareRuntimeEnvironment, resolveRuntimeLaunchConfig, runtimeLaunchSummary, type RuntimeLaunchSummary } from './core/runtime-profile.js'
import { inspectAetherConfigContract, type AetherConfigContractCheck } from './core/config-contract.js'

const PROMPT = '\n你> '

type InteractiveOptions = CliOptions & { sessionId: string }

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || /aborted|cancelled|canceled/i.test(error.message))
}

function printEnvelope(frame: ChatEnvelope, showThinking: boolean, shownPending: Set<string>, shownCommandReceipts: Set<string>): void {
  const payload = frame.payload
  if (typeof payload.content === 'string') {
    process.stdout.write(payload.content)
    return
  }
  if (showThinking && typeof payload.thinking === 'string') {
    process.stderr.write(`\x1b[90m${payload.thinking}\x1b[0m`)
    return
  }
  const tool = payload.toolCall ?? payload.toolStart
  if (tool && typeof tool === 'object' && !Array.isArray(tool)) {
    const record = tool as Record<string, unknown>
    const name = String(record.toolName ?? record.name ?? 'tool')
    process.stderr.write(`\n\x1b[90m[工具] ${name}\x1b[0m\n`)
    return
  }
  const toolResult = payload.toolResult ?? payload.toolEnd
  if (toolResult && typeof toolResult === 'object' && !Array.isArray(toolResult)) {
    const record = toolResult as Record<string, unknown>
    const name = String(record.toolName ?? record.name ?? 'tool')
    const commandReceipt = commandReceiptFromEnvelope(payload)
    if (commandReceipt) {
      const toolCallId = typeof record.toolCallId === 'string' ? record.toolCallId : ''
      const key = `${toolCallId}:${commandReceipt.jobId}:${commandReceipt.nextCursor ?? 0}:${commandReceipt.nextOffset ?? 0}`
      if (!shownCommandReceipts.has(key)) {
        shownCommandReceipts.add(key)
        process.stderr.write(formatCommandReceipt(commandReceipt))
      }
      return
    }
    const success = record.success === false ? '失败' : '完成'
    process.stderr.write(`\x1b[90m[工具${success}] ${name}\x1b[0m\n`)
    return
  }
  const pending = payload.permissionRequest ?? payload.ask_user
  if (pending && typeof pending === 'object' && !Array.isArray(pending)) {
    const record = pending as Record<string, unknown>
    const requestId = typeof record.requestId === 'string' ? record.requestId : undefined
    const toolCallId = typeof record.toolCallId === 'string' ? record.toolCallId : undefined
    const key = `${requestId ?? ''}:${toolCallId ?? ''}`
    if (key && shownPending.has(key)) return
    if (key) shownPending.add(key)
    const name = String(record.toolName ?? record.name ?? 'ask_user')
    const question = String(record.question ?? record.description ?? '需要你的输入')
    process.stderr.write(`\n\x1b[33m[需要输入] ${name}: ${question}\x1b[0m\n`)
    if (Array.isArray(record.options) && record.options.length) {
      process.stderr.write(`选项：${record.options.map(value => String(value)).join(' / ')}\n`)
    }
  }
}

function printPending(pending: PendingRequest): void {
  process.stderr.write(`\n${pending.kind === 'permission' ? '审批' : '回答'}：${pending.question ?? '请输入内容'}\n`)
  if (pending.kind === 'permission') process.stderr.write('请输入 approved 或 rejected：')
  else if (pending.options?.length) process.stderr.write(`请输入选项或回答（${pending.options.join(' / ')}）：`)
  else process.stderr.write('请输入回答：')
}

async function askPending(rl: Interface, pending: PendingRequest): Promise<string> {
  printPending(pending)
  const answer = (await rl.question('')).trim()
  if (pending.kind !== 'permission') return answer
  if (/^(y|yes|a|allow|approve|approved|允许|同意)$/i.test(answer)) return 'approved'
  if (/^(n|no|d|deny|reject|rejected|拒绝|不同意)$/i.test(answer)) return 'rejected'
  process.stderr.write('审批输入无效，按 rejected 处理。\n')
  return 'rejected'
}

async function askSecret(rl: Interface, question: string): Promise<string> {
  // Piped/non-TTY sessions cannot safely switch terminal echo off. Keep the
  // fallback useful for automation; interactive terminals use raw mode below.
  if (!input.isTTY || typeof input.setRawMode !== 'function') return (await rl.question(question)).trim()

  rl.pause()
  const dataListeners = input.listeners('data')
  // readline's own data listener is responsible for terminal echo. Temporarily
  // detach it while collecting the secret, then restore the exact listeners.
  input.removeAllListeners('data')
  const wasRaw = Boolean(input.isRaw)
  input.setRawMode(true)
  input.resume()
  output.write(question)
  return await new Promise<string>((resolvePromise, reject) => {
    let value = ''
    const finish = (error?: Error) => {
      input.off('data', onData)
      for (const listener of dataListeners) input.on('data', listener as (...args: any[]) => void)
      input.setRawMode?.(wasRaw)
      output.write('\n')
      rl.resume()
      if (error) reject(error)
      else resolvePromise(value.trim())
    }
    const onData = (chunk: Buffer | string) => {
      for (const character of String(chunk)) {
        if (character === '\u0003' || character === '\u0004') {
          const error = new Error('输入已取消')
          error.name = 'AbortError'
          finish(error)
          return
        }
        if (character === '\r' || character === '\n') {
          finish()
          return
        }
        if (character === '\u007f' || character === '\b') {
          value = value.slice(0, -1)
          continue
        }
        if (character >= ' ') value += character
      }
    }
    input.on('data', onData)
  })
}

function createModelPrompt(rl: Interface): ModelPrompt {
  return {
    ask: question => rl.question(question),
    secret: question => askSecret(rl, question),
    confirm: async (question, defaultValue) => {
      while (true) {
        const answer = (await rl.question(question)).trim().toLowerCase()
        if (!answer) return defaultValue
        if (/^(y|yes|是|同意)$/i.test(answer)) return true
        if (/^(n|no|否|不同意)$/i.test(answer)) return false
        process.stderr.write('请输入 y 或 n。\n')
      }
    },
    write: message => process.stderr.write(message),
  }
}

async function runTurn(client: CliChatClient, rl: Interface, options: InteractiveOptions, message: string): Promise<boolean> {
  const shownPending = new Set<string>()
  const shownCommandReceipts = new Set<string>()
  let toolResponse: ToolResponse | undefined
  let result: Awaited<ReturnType<CliChatClient['turn']>> | undefined
  try {
    while (true) {
      result = await client.turn(message, toolResponse, frame => printEnvelope(frame, options.showThinking, shownPending, shownCommandReceipts))
      if (!result.pending) break
      const runId = result.pending.runId ?? result.runId ?? client.activeRunId
      if (!runId) throw new Error('待处理请求缺少 runId，拒绝发送不完整的审批响应')
      const outputText = await askPending(rl, result.pending)
      toolResponse = { requestId: result.pending.requestId, toolCallId: result.pending.toolCallId, name: result.pending.name, output: outputText, runId }
    }
  } catch (error) {
    if (isAbortError(error)) {
      process.stderr.write('\n已取消当前任务。\n')
      return false
    }
    throw error
  }
  if (result?.error) process.stderr.write(`\n引擎错误：${result.error}\n`)
  if (result?.status === 'failed') process.stderr.write(`\n任务失败（run status: ${result.status}）。\n`)
  if (result?.status === 'cancelled') process.stderr.write('\n任务已取消。\n')
  process.stdout.write('\n')
  return result?.status !== 'failed' && result?.status !== 'cancelled'
}

function printModels(models: readonly CliModel[], writer: Pick<NodeJS.WriteStream, 'write'> = process.stderr): void {
  if (!models.length) {
    writer.write('当前没有模型；输入 /model add 在 CLI 中配置并启用模型。\n')
    return
  }
  if (!models.some(model => model.isEnabled)) writer.write('当前没有已启用模型；输入 /model add 在 CLI 中配置并启用模型。\n')
  for (const model of models) {
    writer.write(`${model.isEnabled ? '✓' : '✗'} ${model.modelId}  [${model.provider}]${model.displayName && model.displayName !== model.modelId ? `  ${model.displayName}` : ''}\n`)
  }
}

function printInteractiveHelp(): void {
  process.stderr.write(`\n${CLI_INTERACTIVE_COMMANDS}\n`)
}

async function printConfigSummary(connection: EngineConnection, options: Pick<CliOptions, 'cwd' | 'globalDir' | 'runtimeProfile' | 'modelStore' | 'configProfile' | 'projectConfigMode'> & { sessionId?: string }): Promise<void> {
  // Ask the running Engine first for every connection type. This keeps local,
  // embedded and remote diagnostics on the exact same request-scoped contract,
  // including the selected workspace's MCP/Skills/rules/Agent provenance.
  const inspected = await connection.readConfig?.(options.sessionId)
  const inspectedContract = inspected?.launchContract && typeof inspected.launchContract === 'object' && !Array.isArray(inspected.launchContract)
    ? inspected.launchContract as RuntimeLaunchSummary : undefined
  const localFallback = connection.local
    ? runtimeLaunchSummary(resolveRuntimeLaunchConfig({
      workspaceRoot: connection.workspaceRoot ?? options.cwd,
      profile: options.runtimeProfile,
      modelStore: options.modelStore,
      configProfile: options.configProfile,
      projectConfigMode: options.projectConfigMode,
      env: { ...prepareRuntimeEnvironment(process.env), ...(options.globalDir ? { AETHER_GLOBAL_DIR: options.globalDir } : {}) },
    }))
    : undefined
  const contract = inspectedContract ?? localFallback ?? connection.launchContract
  if (!contract) {
    process.stderr.write('当前引擎未提供配置握手信息；可查看 ~/.aether/aether.json，或升级引擎后重试。\n')
    return
  }
  const contractCheck = inspected ? inspectAetherConfigContract(inspected) : { status: 'compatible' as const }
  if (contractCheck.status !== 'compatible' && contractCheck.status !== 'missing') printConfigContractWarning(contractCheck)
  const view = inspected
    ? { ...inspected, launchContract: inspectedContract ?? contract }
    : { launchContract: {
      contractVersion: contract.contractVersion, configContract: contract.configContract, profile: contract.profile, configProfile: contract.configProfile,
      workspaceRoot: contract.workspaceRoot, configFiles: contract.configFiles, storage: contract.storage,
      features: contract.features, instructionPolicy: contract.instructionPolicy, projectConfigMode: contract.projectConfigMode,
      sources: contract.sources, environmentSummary: contract.environmentSummary, workspaceBindingMode: contract.workspaceBindingMode, precedence: contract.precedence,
    } }
  process.stderr.write(JSON.stringify(view, null, 2) + '\n')
}

function printConfigContractWarning(check: AetherConfigContractCheck): void {
  const detail = check.status === 'unknown-id'
    ? `id=${check.id ?? 'missing'}`
    : check.status === 'unsupported-version'
      ? `version=${check.version ?? 'missing'}`
      : `schema=${check.schema ?? 'missing'}`
  process.stderr.write(`配置合同警告：当前引擎的配置合同不兼容（${detail}），仅使用可兼容字段。\n`)
}

function modelForId(modelId: string, models: readonly CliModel[]): CliModel {
  const existing = models.find(model => model.isEnabled && (model.modelId === modelId || model.id === modelId))
  if (existing) return existing
  // The engine supports request-level model names even before a row is added;
  // keep the selection usable while the user completes post-startup setup.
  return { id: 'cli-request', tenantId: 'runtime', provider: 'engine-default', modelId, displayName: modelId, isEnabled: true }
}

function printJob(job: CliCommandJobSnapshot): void {
  const view = {
    jobId: job.jobId,
    status: job.status,
    exitCode: job.exitCode,
    signal: job.signal,
    cwd: job.cwd,
    command: job.command,
    args: job.args,
    background: job.background,
    runId: job.runId,
    cursor: job.cursor,
    earliestCursor: job.earliestCursor,
    ...(job.error ? { error: job.error } : {}),
  }
  process.stderr.write(`${JSON.stringify(view, null, 2)}\n`)
}

function printJobs(jobs: readonly CliCommandJobSnapshot[]): void {
  if (!jobs.length) {
    process.stderr.write('当前会话没有命令任务。\n')
    return
  }
  for (const job of jobs) {
    process.stderr.write(`${job.jobId}  ${job.status.padEnd(10)}  exit=${job.exitCode ?? '-'}  ${job.command ?? 'command'}${job.args?.length ? ` ${job.args.join(' ')}` : ''}\n`)
  }
}

function printJobOutput(page: Awaited<ReturnType<CliCommandJobsClient['readAllOutput']>>): void {
  const stdout = page.entries.filter(entry => entry.stream === 'stdout').map(entry => entry.text).join('')
  const stderr = page.entries.filter(entry => entry.stream === 'stderr').map(entry => entry.text).join('')
  process.stdout.write(`\n[命令输出] jobId=${page.job.jobId} status=${page.job.status} cwd=${page.job.cwd ?? '-'}\n`)
  process.stdout.write(`stdout:\n${stdout || '(empty)'}\n`)
  process.stdout.write(`stderr:\n${stderr || '(empty)'}\n`)
  if (page.hasMore) process.stderr.write(`仍有输出未读取：cursor=${page.nextCursor} offset=${page.nextOffset ?? 0}\n`)
  if (page.truncated) process.stderr.write('较早的输出已被引擎保留窗口截断。\n')
}

function quoteTrimmedPath(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

async function validateLocalWorkspace(workspaceRoot: string): Promise<string> {
  const canonical = resolve(workspaceRoot)
  try {
    const workspace = await stat(canonical)
    if (!workspace.isDirectory()) throw new Error(`工作区不是目录：${canonical}`)
  } catch (error) {
    throw new Error(`工作区不可用：${canonical}（${error instanceof Error ? error.message : String(error)}）`)
  }
  return canonical
}

async function switchSessionWorkspace(connection: EngineConnection, sessionId: string, requestedRoot: string): Promise<WorkspaceBinding> {
  const target = connection.local ? resolve(requestedRoot) : requestedRoot
  if (connection.switchWorkspace) return connection.switchWorkspace(sessionId, target)
  if (connection.bindWorkspace) return connection.bindWorkspace(sessionId, target)
  return readWorkspace(connection, sessionId)
}

function makeChatClient(connection: EngineConnection, options: InteractiveOptions, model?: CliModel): CliChatClient {
  return new CliChatClient({
    connection,
    sessionId: options.sessionId,
    tenantId: options.tenantId,
    model: model?.modelId,
    cwd: options.cwd,
    workspaceBindingEpoch: options.workspaceBindingEpoch,
    profile: options.profile,
    noTools: options.noTools,
    showThinking: options.showThinking,
  })
}

async function runInteractive(connection: EngineConnection, options: InteractiveOptions, initialModel?: CliModel): Promise<void> {
  const rl = createInterface({ input, output, terminal: Boolean(input.isTTY) })
  let stopping = false
  let active = false
  let models = await listModels(connection, options.tenantId)
  let selectedModel = initialModel
  let client = makeChatClient(connection, options, selectedModel)
  const jobs = new CliCommandJobsClient(connection, options.sessionId, options.tenantId)

  const showWorkspace = async () => {
    try {
      const binding = await readWorkspace(connection, options.sessionId)
      options.cwd = binding.workspaceRoot
      options.workspaceBindingEpoch = binding.bindingEpoch
      process.stderr.write(`当前工作区：${binding.workspaceRoot}\n绑定版本：${binding.bindingEpoch}\n`)
    } catch (error) {
      process.stderr.write(`工作区读取失败：${error instanceof Error ? error.message : String(error)}\n当前客户端路径：${options.cwd}\n`)
    }
  }

  const changeWorkspace = async (requested: string) => {
    if (active || client.activeRunId) {
      process.stderr.write('当前任务正在运行，请先按 Ctrl+C 取消当前任务，再切换工作区。\n')
      return
    }
    const target = quoteTrimmedPath(requested)
    if (!target) {
      process.stderr.write('用法：/workspace use <目录>\n')
      return
    }
    if (!connection.local && !isRemoteAbsolutePath(target)) {
      process.stderr.write('连接远程引擎时必须使用引擎所在机器上的绝对路径。\n')
      return
    }
    let canonical: string
    try {
      canonical = connection.local ? await validateLocalWorkspace(target) : target
    } catch (error) {
      process.stderr.write(`工作区不可用：${error instanceof Error ? error.message : String(error)}\n`)
      return
    }
    const previous = { cwd: options.cwd, epoch: options.workspaceBindingEpoch }
    try {
      const binding = await switchSessionWorkspace(connection, options.sessionId, canonical)
      options.cwd = binding.workspaceRoot
      options.workspaceBindingEpoch = binding.bindingEpoch
      // The model remains the same, but the request client must carry the new
      // binding epoch so stale requests cannot cross the workspace boundary.
      client = makeChatClient(connection, options, selectedModel)
      process.stderr.write(`已切换工作区：${binding.workspaceRoot}\n绑定版本：${binding.bindingEpoch}\n`)
    } catch (error) {
      options.cwd = previous.cwd
      options.workspaceBindingEpoch = previous.epoch
      client = makeChatClient(connection, options, selectedModel)
      process.stderr.write(`工作区切换失败：${error instanceof Error ? error.message : String(error)}\n`)
    }
  }

  const stop = async () => {
    if (stopping) return
    if (active || client.activeRunId) {
      stopping = true
      process.stderr.write('\n正在取消当前任务…\n')
      try {
        await client.cancel()
      } catch (error) {
        process.stderr.write(`取消任务失败：${error instanceof Error ? error.message : String(error)}\n`)
      } finally {
        stopping = false
      }
      return
    }
    rl.close()
  }
  const onSigint = (): void => { void stop() }
  rl.on('SIGINT', onSigint)
  process.on('SIGINT', onSigint)
  try {
    process.stderr.write(`\nAether CLI · ${selectedModel?.displayName || selectedModel?.modelId || '等待模型配置'}\n工作区：${options.cwd}\n引擎：${connection.rootUrl}\n输入 /help 查看命令。\n`)
    if (!selectedModel) process.stderr.write(`当前没有已启用模型。输入 /model add 在 CLI 中配置并启用模型，或访问管理端：${connection.rootUrl}/admin/\n`)
    while (!stopping) {
      let line: string
      try {
        line = await rl.question(PROMPT)
      } catch {
        break
      }
      const text = line.trim()
      if (!text) continue
      if (text === '/exit' || text === '/quit' || text === ':q') break
      if (text === '/help') {
        printInteractiveHelp()
        continue
      }
      if (text === '/config' || text === '/config show') {
        await printConfigSummary(connection, options)
        continue
      }
      if (text === '/workspace' || text === '/workspace show') {
        await showWorkspace()
        continue
      }
      if (text === '/workspace list') {
        process.stderr.write(`当前工作区：${options.cwd}\n用法：/workspace use <目录>\n本地 CLI 会重启轻量 Engine 并重新绑定当前会话；远程 Engine 会在原进程内完成绑定。\n`)
        continue
      }
      if (text === '/workspace use' || text.startsWith('/workspace use ')) {
        await changeWorkspace(text.slice('/workspace use'.length))
        continue
      }
      if (text === '/jobs') {
        try { printJobs(await jobs.list()) }
        catch (error) { process.stderr.write(`命令任务读取失败：${error instanceof Error ? error.message : String(error)}\n`) }
        continue
      }
      if (text === '/job-output' || text.startsWith('/job-output ')) {
        const parts = text.split(/\s+/)
        const jobId = parts[1]
        if (!jobId || parts.length > 3 || parts.slice(2).some(part => part !== '--tail')) {
          process.stderr.write('用法：/job-output <jobId> [--tail]\n')
          continue
        }
        try { printJobOutput(parts.includes('--tail') ? await jobs.tail(jobId) : await jobs.readAllOutput(jobId)) }
        catch (error) { process.stderr.write(`命令输出读取失败：${error instanceof Error ? error.message : String(error)}\n`) }
        continue
      }
      if (text === '/job-cancel' || text.startsWith('/job-cancel ')) {
        const jobId = text.slice('/job-cancel'.length).trim()
        if (!jobId || /\s/.test(jobId)) {
          process.stderr.write('用法：/job-cancel <jobId>\n')
          continue
        }
        try { printJob(await jobs.cancel(jobId)) }
        catch (error) { process.stderr.write(`命令取消失败：${error instanceof Error ? error.message : String(error)}\n`) }
        continue
      }
      if (text === '/job' || text.startsWith('/job ')) {
        const jobId = text.slice('/job'.length).trim()
        if (!jobId || /\s/.test(jobId)) {
          process.stderr.write('用法：/job <jobId>\n')
          continue
        }
        try { printJob(await jobs.get(jobId)) }
        catch (error) { process.stderr.write(`命令任务读取失败：${error instanceof Error ? error.message : String(error)}\n`) }
        continue
      }
      if (text === '/models') {
        try {
          models = await listModels(connection, options.tenantId)
          printModels(models)
          if (!selectedModel || selectedModel.id === 'runtime-default') {
            selectedModel = chooseModel(models) ?? await readRuntimeModel(connection)
            client = makeChatClient(connection, options, selectedModel)
            if (selectedModel) process.stderr.write(`当前模型：${selectedModel.modelId} (${selectedModel.provider})\n`)
          }
        } catch (error) { process.stderr.write(`模型刷新失败：${error instanceof Error ? error.message : String(error)}\n`) }
        continue
      }
      if (text === '/model' || text === '/model show') {
        process.stderr.write(selectedModel ? `${selectedModel.modelId} (${selectedModel.provider})\n` : '未指定模型，将由引擎使用启动后的配置。\n')
        continue
      }
      if (text === '/model add' || text === '/model configure') {
        try {
          const configured = await configureModel(connection, options.tenantId, createModelPrompt(rl))
          if (!configured) {
            process.stderr.write('已取消模型配置。\n')
            continue
          }
          models = await listModels(connection, options.tenantId)
          selectedModel = models.find(model => model.id === configured.id) ?? configured
          client = makeChatClient(connection, options, selectedModel)
          process.stderr.write(`模型已配置并启用：${selectedModel.modelId} (${selectedModel.provider})。现在可以直接输入消息测试。\n`)
        } catch (error) {
          if (isAbortError(error)) process.stderr.write('已取消模型配置。\n')
          else process.stderr.write(`模型配置失败：${error instanceof Error ? error.message : String(error)}\n`)
        }
        continue
      }
      if (text === '/model default') {
        selectedModel = await readRuntimeModel(connection)
        client = makeChatClient(connection, options, selectedModel)
        process.stderr.write(selectedModel ? `已切换到引擎默认模型：${selectedModel.modelId}\n` : '引擎当前未返回默认模型，后续请求将不携带 model。\n')
        continue
      }
      if (text.startsWith('/model ')) {
        const modelId = text.slice('/model '.length).trim()
        if (!modelId) {
          process.stderr.write('用法：/model <模型 ID>\n')
          continue
        }
        selectedModel = modelForId(modelId, models)
        client = makeChatClient(connection, options, selectedModel)
        process.stderr.write(`已切换模型：${selectedModel.modelId}\n`)
        continue
      }
      if (text === '/engine') {
        process.stderr.write(`引擎：${connection.rootUrl}\n管理端：${connection.rootUrl}/admin/\n`)
        continue
      }
      if (text === '/session') {
        process.stderr.write(`${options.sessionId}\n`)
        continue
      }
      if (text === '/cancel') {
        if (active || client.activeRunId) {
          await stop()
        } else {
          process.stderr.write('当前没有正在运行的任务（任务执行中可按 Ctrl+C 取消；退出请输入 /exit、/quit 或 :q）。\n')
        }
        continue
      }
      active = true
      try { await runTurn(client, rl, options, text) }
      catch (error) { process.stderr.write(`\n请求失败：${error instanceof Error ? error.message : String(error)}\n`) }
      finally { active = false }
    }
  } finally {
    process.off('SIGINT', onSigint)
    rl.close()
  }
}

async function runOneShot(client: CliChatClient, options: InteractiveOptions, prompt: string): Promise<boolean> {
  const rl = createInterface({ input, output, terminal: false })
  try { return await runTurn(client, rl, options, prompt) }
  finally { rl.close() }
}

async function execute(options: CliOptions): Promise<number> {
  if (options.command === 'help') {
    process.stdout.write(CLI_USAGE)
    return 0
  }
  if (options.command === 'models-export') {
    const { runModelExport } = await import('./cli/model-export.js')
    return runModelExport(options)
  }
  if (
    options.command === 'session-export'
    || options.command === 'session-inspect'
    || options.command === 'session-import'
    || options.command === 'session-rollback'
  ) {
    const { runSessionPortabilityCli } = await import('./cli/session-portability.js')
    return runSessionPortabilityCli(options)
  }
  if (options.command.startsWith('peer-')) {
    const { runPeerCli } = await import('./cli/peer.js')
    return runPeerCli(options)
  }

  if (!options.url) options.cwd = await validateLocalWorkspace(options.cwd)
  else if (!isRemoteAbsolutePath(options.cwd)) throw new Error('连接远程引擎时 --cwd 必须是引擎所在机器上的绝对路径')

  const connection = await connectEngine(options)
  try {
    const models = await listModels(connection, options.tenantId)
    if (options.command === 'models') {
      if (options.json) process.stdout.write(JSON.stringify(models.map(publicModel), null, 2) + '\n')
      else printModels(models, process.stdout)
      return 0
    }
    const sessionId = options.sessionId ?? randomSessionId()
    const binding = await switchSessionWorkspace(connection, sessionId, options.cwd)
    const chatOptions: InteractiveOptions = { ...options, sessionId, cwd: binding.workspaceRoot, workspaceBindingEpoch: binding.bindingEpoch }
    // An empty model table is a valid post-startup state. Do not turn the
    // settings endpoint's built-in fallback name into a false "configured"
    // model; omit model and let the running engine resolve later changes.
    const model = chooseModel(models, options.model)
    const client = makeChatClient(connection, chatOptions, model)
    if (options.prompt) return (await runOneShot(client, chatOptions, options.prompt)) ? 0 : 1
    await runInteractive(connection, chatOptions, model)
    return 0
  } finally {
    await connection.close()
  }
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  try {
    const options = parseCliArgs(argv)
    return await execute(options)
  } catch (error) {
    if (error instanceof CliUsageError) {
      process.stderr.write(`${error.message}\n\n${CLI_USAGE}`)
      return 2
    }
    process.stderr.write(`aether CLI 失败：${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

if (process.argv[1]) {
  const current = new URL(`file://${process.argv[1].replaceAll('\\', '/')}`).href
  if (current === import.meta.url || process.argv[1].endsWith('cli.ts') || process.argv[1].endsWith('cli.js')) {
    process.exitCode = await main()
  }
}
