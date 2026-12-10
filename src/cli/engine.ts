import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { isSourceExecution, resolveDistRoot } from '../runtime/dist-paths.js'
import { prepareRuntimeEnvironment, resolveRuntimeLaunchConfig, type RuntimeLaunchSummary, type RuntimeModelStore, type RuntimeProfile } from '../core/runtime-profile.js'
import { spawn, type ChildProcess } from 'node:child_process'
import type { CliOptions } from './args.js'
import { bindWorkspace, type WorkspaceBinding } from './workspace.js'

export interface EngineConnection {
  readonly rootUrl: string
  readonly apiUrl: string
  readonly headers: Record<string, string>
  readonly child?: ChildProcess
  readonly local?: boolean
  readonly workspaceRoot?: string
  readonly launchContract?: RuntimeLaunchSummary
  readConfig?(sessionId?: string): Promise<Record<string, unknown> | undefined>
  close(): Promise<void>
  /** Bind a session without restarting the Engine process. */
  bindWorkspace?(sessionId: string, workspaceRoot: string): Promise<WorkspaceBinding>
  /** Switch a session; local connections restart with the new allow-list. */
  switchWorkspace?(sessionId: string, workspaceRoot: string): Promise<WorkspaceBinding>
}

export class EngineConnectionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EngineConnectionError'
  }
}

function normalizeConnectionUrl(input: string): { rootUrl: string; apiUrl: string } {
  let parsed: URL
  try { parsed = new URL(input) } catch { throw new EngineConnectionError(`引擎地址无效：${input}`) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new EngineConnectionError('引擎地址必须使用 http 或 https')
  parsed.hash = ''
  parsed.search = ''
  const pathname = parsed.pathname.replace(/\/+$/, '')
  if (pathname.endsWith('/api/v1')) {
    const root = new URL(parsed.href)
    root.pathname = pathname.slice(0, -'/api/v1'.length) || '/'
    return { rootUrl: root.href.replace(/\/$/, ''), apiUrl: parsed.href.replace(/\/$/, '') }
  }
  const rootUrl = parsed.href.replace(/\/$/, '')
  return { rootUrl, apiUrl: `${rootUrl}/api/v1` }
}

async function reservePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: 0 }, () => resolvePromise())
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : undefined
  await new Promise<void>((resolvePromise, reject) => server.close(error => error ? reject(error) : resolvePromise()))
  if (!port) throw new EngineConnectionError('无法为本地引擎分配端口')
  return port
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

async function waitForHealth(rootUrl: string, child: ChildProcess | undefined, timeoutMs: number): Promise<void> {
  const started = Date.now()
  let lastError = '尚未收到健康检查响应'
  while (Date.now() - started < timeoutMs) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      throw new EngineConnectionError(`本地引擎提前退出（exit code ${child.exitCode}）：${lastError}`)
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1500)
    try {
      const response = await fetch(`${rootUrl}/health`, { signal: controller.signal })
      if (response.ok) return
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    } finally {
      clearTimeout(timer)
    }
    await sleep(150)
  }
  throw new EngineConnectionError(`等待本地引擎启动超时（${timeoutMs}ms）：${lastError}`)
}

async function readLaunchContract(rootUrl: string, headers: Record<string, string>): Promise<RuntimeLaunchSummary | undefined> {
  try {
    const response = await fetch(`${rootUrl}/meta`, { headers, redirect: 'error' })
    if (!response.ok) return undefined
    const envelope = await response.json() as { data?: { launchContract?: unknown } }
    const value = envelope.data?.launchContract
    return value && typeof value === 'object' && !Array.isArray(value) ? value as RuntimeLaunchSummary : undefined
  } catch {
    // /meta was added after the first CLI protocol. Keep old remote engines
    // usable while showing the richer contract whenever it is available.
    return undefined
  }
}


async function readProtectedConfig(apiUrl: string, headers: Record<string, string>, sessionId?: string): Promise<Record<string, unknown> | undefined> {
  try {
    const url = new URL(`${apiUrl}/config`)
    if (sessionId?.trim()) url.searchParams.set('sessionId', sessionId.trim())
    const response = await fetch(url, { headers, redirect: 'error' })
    if (!response.ok) return undefined
    const envelope = await response.json() as { data?: unknown }
    return envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data) ? envelope.data as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}
function spawnSpec(): { command: string; args: string[]; root: string } {
  const distRoot = resolveDistRoot(import.meta.url)
  const sourceRoot = dirname(distRoot)
  const development = isSourceExecution(import.meta.url)
  const entry = process.env.AETHER_CLI_ENGINE_ENTRY?.trim()
    ? resolve(process.env.AETHER_CLI_ENGINE_ENTRY)
    : join(distRoot, development ? 'main.ts' : 'main.js')
  if (!development) return { command: process.execPath, args: [entry], root: sourceRoot }
  const tsx = resolve(sourceRoot, 'node_modules/tsx/dist/cli.mjs')
  return { command: process.execPath, args: [tsx, entry], root: sourceRoot }
}

function connectionHeaders(options: Pick<CliOptions, 'instanceToken' | 'apiKey'>): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'x-client-version': 'aether-cli/0.1.0',
  }
  const instanceToken = options.instanceToken ?? process.env.AETHER_INSTANCE_TOKEN
  const apiKey = options.apiKey ?? process.env.AETHER_API_KEY
  if (instanceToken) headers['x-aether-instance-token'] = instanceToken
  if (apiKey) headers['x-api-key'] = apiKey
  return headers
}

function allowedRootsFromEnvironment(initial: string): Set<string> {
  const roots = new Set<string>([resolve(initial)])
  for (const value of (process.env.AETHER_ALLOWED_WORKSPACE_ROOTS ?? '').split(process.platform === 'win32' ? ';' : ':')) {
    if (value.trim()) roots.add(resolve(value))
  }
  return roots
}

interface LocalStartResult {
  rootUrl: string
  child: ChildProcess
  stderr: string
  launchContract?: RuntimeLaunchSummary
  readConfig?: () => Promise<Record<string, unknown> | undefined>
  stop(): Promise<void>
}

export async function connectEngine(options: CliOptions): Promise<EngineConnection> {
  const headers = connectionHeaders(options)
  if (options.url) {
    const { rootUrl, apiUrl } = normalizeConnectionUrl(options.url)
    await waitForHealth(rootUrl, undefined, 10_000)
    const launchContract = await readLaunchContract(rootUrl, headers)
    let workspaceRoot = options.cwd
    const bind = async (sessionId: string, requestedRoot: string) => {
      const binding = await bindWorkspace({ apiUrl, headers }, sessionId, requestedRoot)
      workspaceRoot = binding.workspaceRoot
      return binding
    }
    return {
      rootUrl,
      apiUrl,
      headers,
      local: false,
      launchContract,
      readConfig: (sessionId?: string) => readProtectedConfig(apiUrl, headers, sessionId),
      get workspaceRoot() { return workspaceRoot },
      close: async () => undefined,
      bindWorkspace: bind,
      switchWorkspace: bind,
    }
  }

  const spec = spawnSpec()
  const dataDir = resolve(options.dataDir)
  const initialWorkspace = resolve(options.cwd)
  const configuredGlobalDir = options.globalDir ?? process.env.AETHER_GLOBAL_DIR
  // Resolve profile and model storage through the same bootstrap used by the
  // Engine process. This is intentionally a function of the *current*
  // workspace: switching from project A to project B must re-read B/.ae before
  // starting the replacement Engine, otherwise the new process would inherit
  // A's profile/model/config contract while all workspace-scoped resources
  // already point at B.
  const resolveLaunch = (workspaceRoot: string) => resolveRuntimeLaunchConfig({
    workspaceRoot,
    profile: options.runtimeProfile,
    modelStore: options.modelStore,
    configProfile: options.configProfile,
    projectConfigMode: options.projectConfigMode,
      env: {
       ...prepareRuntimeEnvironment(process.env),
      ...(configuredGlobalDir ? { AETHER_GLOBAL_DIR: configuredGlobalDir } : {}),
    },
  })
  const initialLaunch = resolveLaunch(initialWorkspace)
  // Model storage and Engine state are independent of the global configuration
  // root. All launchers must read ~/.aether (or --global-dir) for shared
  // skills, MCP and file-backed model settings.
  const globalDir = configuredGlobalDir ? resolve(configuredGlobalDir) : initialLaunch.globalDir
  const allowedRoots = allowedRootsFromEnvironment(initialWorkspace)
  let currentWorkspace = initialWorkspace
  let current: LocalStartResult | undefined
  let closed = false

  const start = async (workspace: string): Promise<LocalStartResult> => {
    if (closed) throw new EngineConnectionError('本地引擎连接已关闭')
    const launch = resolveLaunch(workspace)
    const runtimeProfile: RuntimeProfile = launch.profile
    const modelStore: RuntimeModelStore = launch.modelStore
    const port = await reservePort()
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...launch.environment,
      AETHER_ENGINE_HOST: '127.0.0.1',
      AETHER_ENGINE_PORT: String(port),
      AUTH_ENABLED: 'false',
      AETHER_DESKTOP_OWNED: '0',
      DATA_DIR: dataDir,
      WORKSPACE_ROOT: workspace,
      AETHER_ALLOWED_WORKSPACE_ROOTS: [...allowedRoots].join(process.platform === 'win32' ? ';' : ':'),
      AETHER_WORKSPACE_BINDINGS_FILE: join(resolve(launch.environment.AETHER_ASSOCIATED_DB ?? dataDir, '..'), 'workspace-bindings.json'),
      AETHER_GLOBAL_DIR: globalDir,
      AETHER_MODEL_STORE: modelStore,
      AETHER_CONFIG_STORE: launch.features.configStore,
      AETHER_RUNTIME_PROFILE: runtimeProfile,
      LOG_LEVEL: process.env.AETHER_CLI_LOG_LEVEL ?? 'warn',
    }
    // An explicit deployment path remains authoritative. Otherwise let the
    // Engine resolve project .ae/mcp.json and global ~/.aether/mcp.json for
    // whichever workspace is active.
    const explicitMcp = process.env.MCP_CONFIG_PATH?.trim()
    if (explicitMcp) env.MCP_CONFIG_PATH = explicitMcp
    else delete env.MCP_CONFIG_PATH
    delete env.AETHER_INSTANCE_TOKEN
    delete env.AETHER_ENGINE_PROJECT_ENV
    const child = spawn(spec.command, spec.args, {
      cwd: workspace,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stderr = ''
    const collect = (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8000)
    }
    child.stderr?.on('data', collect)
    if (process.env.AETHER_CLI_VERBOSE === '1') {
      child.stdout?.on('data', chunk => process.stderr.write(String(chunk)))
      child.stderr?.on('data', chunk => process.stderr.write(String(chunk)))
    }
    const rootUrl = `http://127.0.0.1:${port}`
    let launchContract: RuntimeLaunchSummary | undefined
    try {
      await waitForHealth(rootUrl, child, 45_000)
      launchContract = await readLaunchContract(rootUrl, headers)
    } catch (error) {
      child.kill('SIGTERM')
      const detail = stderr.trim().replace(/\s+/g, ' ')
      throw new EngineConnectionError(`${error instanceof Error ? error.message : String(error)}${detail ? `；引擎日志：${detail}` : ''}`)
    }
    return {
      rootUrl,
      child,
      stderr,
      launchContract,
      readConfig: (sessionId?: string) => readProtectedConfig(`${current?.rootUrl ?? ''}/api/v1`, headers, sessionId),
      stop: async () => {
        if (child.exitCode !== null) return
        child.kill('SIGTERM')
        await new Promise<void>(resolvePromise => {
          const timer = setTimeout(() => { child.kill('SIGKILL'); resolvePromise() }, 8_000)
          child.once('exit', () => { clearTimeout(timer); resolvePromise() })
        })
      },
    }
  }

  const stop = async () => {
    const previous = current
    current = undefined
    if (previous) await previous.stop()
  }

  current = await start(currentWorkspace)
  const connection: EngineConnection = {
    get rootUrl() { return current?.rootUrl ?? '' },
    get apiUrl() { return current ? `${current.rootUrl}/api/v1` : '' },
    headers,
    get child() { return current?.child },
    local: true,
    get workspaceRoot() { return currentWorkspace },
    get launchContract() { return current?.launchContract },
    close: async () => {
      if (closed) return
      closed = true
      await stop()
    },
    bindWorkspace: async (sessionId, requestedRoot) => {
      const binding = await bindWorkspace(connection, sessionId, requestedRoot)
      currentWorkspace = binding.workspaceRoot
      return binding
    },
    switchWorkspace: async (sessionId, requestedRoot) => {
      const target = resolve(requestedRoot)
      if (target === currentWorkspace) {
        const binding = await bindWorkspace(connection, sessionId, target)
        currentWorkspace = binding.workspaceRoot
        return binding
      }
      // Start the replacement before retiring the current child. A failed
      // health check or rejected workspace must not leave the CLI without an
      // Engine, and the same connection object can then keep its old URL.
      allowedRoots.add(target)
      const previous = current
      const previousWorkspace = currentWorkspace
      const replacement = await start(target)
      current = replacement
      currentWorkspace = target
      try {
        const binding = await bindWorkspace(connection, sessionId, target)
        currentWorkspace = binding.workspaceRoot
        if (previous) await previous.stop()
        return binding
      } catch (error) {
        current = previous
        currentWorkspace = previousWorkspace
        await replacement.stop().catch(() => undefined)
        throw error
      }
    },
  }
  return connection
}

export function randomSessionId(): string {
  return `cli-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
}
