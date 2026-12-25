import fs from 'node:fs'
import path from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { expect, vi } from 'vitest'
import * as database from '../../storage/sqlite/db.js'
import { LocalSqliteProcessClient } from '../../storage/sqlite/local-process-client.js'
import { ModelsStore } from '../../storage/sqlite/models.js'
import { tenantConfigStore } from '../../storage/sqlite/tenant-config.js'
import { activeStreams } from '../../core/stream-pipeline/stream-bus.js'
import * as modelResolver from '../../core/llm-adapter/resolve-model.js'
import { resolveCapabilities } from '../../core/model-capabilities/index.js'
import * as toolFactory from '../../tools/registry-factory.js'
import { WorkspaceManager, workspaceManager } from '../../workspace/index.js'
import { chatRoutes } from '../../api/http/routes/chat.js'
import { rootRunStore } from '../../storage/root-runs/index.js'
import {
  createAnthropicReplayFetch,
  RecordingLLMAdapter,
  ReplayLLMAdapter,
  ReplayStepLedger,
} from './adapter.js'
import type {
  NormalizedReplaySnapshot,
  NormalizedTurnSnapshot,
  PendingActionObservation,
  RecordedModelStep,
  ReplayMode,
  ScenarioSpec,
  ToolCallObservation,
} from './types.js'

const ANTHROPIC_FIXTURE_HOST = 'fixture.anthropic.invalid'
const ANTHROPIC_FIXTURE_URL = `https://${ANTHROPIC_FIXTURE_HOST}/v1`

export function getReplayMode(): ReplayMode {
  const raw = process.env.AETHER_REPLAY?.trim().toLowerCase()
  if (raw === 'refresh' || raw === 'record') return raw
  return 'replay'
}

export function loadRecordedSteps(jsonlPath: string): RecordedModelStep[] {
  if (!fs.existsSync(jsonlPath)) return []
  const raw = fs.readFileSync(jsonlPath, 'utf8')
  const steps: RecordedModelStep[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    steps.push(JSON.parse(trimmed) as RecordedModelStep)
  }
  return steps
}

export function saveRecordedSteps(jsonlPath: string, steps: readonly RecordedModelStep[]): void {
  const content = steps.map(s => JSON.stringify(s)).join('\n') + '\n'
  fs.writeFileSync(jsonlPath, content, 'utf8')
}

function copyDirectoryRecursive(src: string, dest: string): void {
  if (!fs.existsSync(src)) return
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name)
    const destPath = path.join(dest, entry.name)
    if (entry.isDirectory()) {
      copyDirectoryRecursive(srcPath, destPath)
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath)
    }
  }
}

function collectWorkspaceFiles(rootDir: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!fs.existsSync(rootDir)) return out

  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.ae' || entry.name === '.git' || entry.name === 'node_modules') {
        continue
      }
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, full).split(path.sep).join('/')
        const raw = fs.readFileSync(full, 'utf8').replaceAll('\r\n', '\n')
        out[rel] = raw
      }
    }
  }

  walk(rootDir)
  const sorted: Record<string, string> = {}
  for (const key of Object.keys(out).sort()) {
    sorted[key] = out[key]
  }
  return sorted
}

function countSpillFiles(workspaceRoot: string, sessionDirRoot: string): number {
  let count = 0
  const candidates = [
    path.join(workspaceRoot, '.ae', 'spill'),
    path.join(sessionDirRoot, '.ae', 'spill'),
  ]
  const walkCount = (dir: string): void => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walkCount(full)
      else if (entry.isFile()) count++
    }
  }
  for (const dir of candidates) walkCount(dir)
  return count
}

function normalizeDynamicText(text: string, workspaceDir: string, fixtureDir: string): string {
  const replacePath = (input: string, rawPath: string, token: string): string => {
    const escapedWin = rawPath.replaceAll('\\', '\\\\')
    const doubleEscapedWin = rawPath.replaceAll('\\', '\\\\\\\\')
    const posixPath = rawPath.split(path.sep).join('/')
    return input
      .replaceAll(doubleEscapedWin, token)
      .replaceAll(escapedWin, token)
      .replaceAll(rawPath, token)
      .replaceAll(posixPath, token)
  }

  let out = text.replaceAll('\r\n', '\n')
  out = replacePath(out, workspaceDir, '<WORKSPACE>')
  out = replacePath(out, fixtureDir, '<FIXTURE>')
  return out
    .replace(/sha256:[a-f0-9]{64}/g, 'sha256:<HASH>')
    .replace(/\b[a-f0-9]{64}\b/g, '<HEX64>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
    .replace(/\.ae[\\/]+spill[\\/]+[A-Za-z0-9._-]+/g, '.ae/spill/<SPILL_FILE>')
    .trim()
}

function parseSseFrames(body: string): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = []
  for (const rawLine of body.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const parsed = JSON.parse(payload)
      if (parsed && typeof parsed === 'object') {
        frames.push(parsed as Record<string, unknown>)
      }
    } catch {
      // Ignore non-JSON SSE heartbeat lines.
    }
  }
  return frames
}

function summarizeToolResult(raw: string, workspaceDir: string, fixtureDir: string): {
  ok: boolean
  hasSpillNotice: boolean
  blocked: boolean
  summary: string
} {
  const normalized = normalizeDynamicText(raw, workspaceDir, fixtureDir)
  const hasSpillNotice =
    raw.includes('.ae/spill/') ||
    raw.includes('.ae\\spill\\') ||
    raw.includes('完整输出已保存') ||
    raw.includes('saved to')
  const blocked =
    raw.includes('被策略拒绝') ||
    raw.includes('该命令需要用户确认') ||
    (raw.includes('delete_file') && raw.includes('不允许')) ||
    raw.includes('DENIED') ||
    raw.includes('blocked') ||
    raw.includes('HASH_MISMATCH') ||
    raw.includes('EDIT_HASH_MISMATCH') ||
    raw.includes('VERSION_CONFLICT') ||
    (raw.includes('expectedHash') && raw.includes('mismatch')) ||
    raw.includes('工作区外') ||
    raw.includes('outside workspace') ||
    raw.includes('不允许在工作区外') ||
    raw.includes('超出工作区')
  const ok =
    !blocked &&
    !raw.startsWith('Error:') &&
    !raw.startsWith('File not found:') &&
    !raw.includes('TOOL_NOT_LOADED') &&
    !raw.includes('EDIT_FILE_MISSING') &&
    !raw.includes('EDIT_INVALID_ARGUMENTS') &&
    !raw.includes('PLAN_INPUT_INVALID') &&
    !raw.includes('"error":') &&
    !raw.includes('错误:') &&
    !raw.includes('失败:')

  const compact = normalized.replace(/\s+/g, ' ').slice(0, 140)
  return { ok, hasSpillNotice, blocked, summary: compact }
}

function writeExpectedWorkspace(expectedDir: string, files: Record<string, string>): void {
  if (fs.existsSync(expectedDir)) {
    fs.rmSync(expectedDir, { recursive: true, force: true })
  }
  const keys = Object.keys(files)
  if (keys.length === 0) return
  for (const rel of keys) {
    const target = path.join(expectedDir, ...rel.split('/'))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, files[rel], 'utf8')
  }
}

export async function runRecordedScenario(scenarioDir: string): Promise<NormalizedReplaySnapshot> {
  const mode = getReplayMode()
  const specPath = path.join(scenarioDir, 'scenario.json')
  const stepsPath = path.join(scenarioDir, 'model-turns.jsonl')
  const snapshotPath = path.join(scenarioDir, 'expected.snapshot.json')
  const initWorkspaceDir = path.join(scenarioDir, 'workspace.init')
  const expectedWorkspaceDir = path.join(scenarioDir, 'workspace.expected')

  const spec = JSON.parse(fs.readFileSync(specPath, 'utf8')) as ScenarioSpec
  const wireMode = spec.wireMode ?? 'adapter'
  const provider = spec.provider ?? 'openai'
  const modelName = spec.model ?? 'replay-fixture-model'

  await database.closeDb()
  const tmpParent = path.resolve('.e2e-tmp', 'session-replay')
  fs.mkdirSync(tmpParent, { recursive: true })
  const fixtureDir = fs.mkdtempSync(path.join(tmpParent, `${spec.id}-`))
  const workspaceDir = path.join(fixtureDir, 'workspace')
  fs.mkdirSync(workspaceDir, { recursive: true })
  copyDirectoryRecursive(initWorkspaceDir, workspaceDir)

  const mcpConfigPath = path.join(fixtureDir, 'mcp.json')
  if (spec.mcpServers && spec.mcpServers.length > 0) {
    fs.writeFileSync(
      mcpConfigPath,
      JSON.stringify({ servers: spec.mcpServers }, null, 2),
      'utf8',
    )
  }

  const defaultSessionId = `replay-${spec.id}`
  const scratchRoot = path.join(fixtureDir, 'scratch')
  fs.mkdirSync(scratchRoot, { recursive: true })
  const envMap: Record<string, string> = {
    DATA_DIR: path.join(fixtureDir, 'agent.db'),
    AETHER_ASSOCIATED_DB: path.join(fixtureDir, 'agent.db'),
    WORKSPACE_ROOT: scratchRoot,
    AETHER_ALLOWED_WORKSPACE_ROOTS: fixtureDir,
    AETHER_WORKSPACE_BINDINGS_FILE: path.join(fixtureDir, 'bindings.json'),
    AETHER_GLOBAL_DIR: path.join(fixtureDir, 'global'),
    SKILLS_ROOT: path.join(fixtureDir, 'skills'),
    MEMORY_DB_PATH: path.join(fixtureDir, 'memory.db'),
    MCP_CONFIG_PATH: mcpConfigPath,
    CODEGRAPH_DATA_DIR: path.join(fixtureDir, 'codegraph'),
    QA_LOG_DIR: path.join(fixtureDir, 'qa'),
    ENABLE_LONG_TERM_MEMORY: 'false',
    OSM_MODE: 'balanced',
    LOG_LEVEL: 'silent',
    QA_LOG_ENABLED: 'false',
    LLM_FALLBACK_MODEL: '',
    LLM_SUMMARIZE_MODEL: '',
    HISTORY_BACKEND: 'jsonl',
    ENCRYPTION_KEY: 'ab'.repeat(32),
    ...(spec.env ?? {}),
  }

  for (const [key, value] of Object.entries(envMap)) {
    vi.stubEnv(key, value)
  }
  fs.mkdirSync(path.join(fixtureDir, 'skills'), { recursive: true })
  fs.mkdirSync(path.join(fixtureDir, 'global'), { recursive: true })

  // 将全局 workspaceManager 定向绑定到本场景隔离目录，确保真实工具读写全部落在本场景 workspaceDir 内
  const isolatedWorkspace = new WorkspaceManager(scratchRoot)
  isolatedWorkspace.bind({ tenantId: 'default', sessionId: defaultSessionId }, workspaceDir)
  vi.spyOn(workspaceManager, 'getPaths').mockImplementation(ctx => isolatedWorkspace.getPaths(ctx))
  vi.spyOn(workspaceManager, 'getWorkingDirectory').mockImplementation(ctx =>
    isolatedWorkspace.getWorkingDirectory(ctx),
  )
  vi.spyOn(workspaceManager, 'getBindingSnapshot').mockImplementation(ctx =>
    isolatedWorkspace.getBindingSnapshot(ctx),
  )
  vi.spyOn(workspaceManager, 'getBoundDirectory').mockImplementation(ctx =>
    isolatedWorkspace.getBoundDirectory(ctx),
  )
  vi.spyOn(workspaceManager, 'bindingReadGuard').mockImplementation((ctx, expected) =>
    isolatedWorkspace.bindingReadGuard(ctx, expected),
  )
  vi.spyOn(workspaceManager, 'resolveSafePath').mockImplementation((ctx, value) =>
    isolatedWorkspace.resolveSafePath(ctx, value),
  )

  let app: FastifyInstance | null = null
  let localDb: LocalSqliteProcessClient | null = null
  let recorder: RecordingLLMAdapter | null = null

  try {
    localDb = new LocalSqliteProcessClient({
      url: 'file:' + path.join(fixtureDir, 'agent.db').replaceAll('\\', '/'),
    })
    vi.spyOn(database, 'getDb').mockImplementation(() => localDb!)
    await database.initDb()

    // 配置场景安全模式（若指定）
    if (spec.securityMode) {
      await tenantConfigStore.set('default', 'security_mode', spec.securityMode)
    }

    const steps = loadRecordedSteps(stepsPath)
    const ledger = new ReplayStepLedger(steps)

    if (mode !== 'record') {
      if (wireMode === 'anthropic-fetch') {
        vi.stubGlobal('fetch', vi.fn(createAnthropicReplayFetch(ledger, ANTHROPIC_FIXTURE_HOST)))
        await new ModelsStore().createModel({
          tenantId: 'default',
          provider: 'anthropic',
          modelId: modelName,
          apiKey: 'synthetic-keyless-replay-key',
          baseUrl: ANTHROPIC_FIXTURE_URL,
          isEnabled: true,
          capabilities: {
            thinking: spec.thinkingSupported ?? true,
            contextWindow: spec.contextWindow ?? 128_000,
          },
        })
        if (spec.thinkingSupported ?? true) {
          vi.spyOn(ModelsStore.prototype, 'getWhitelists').mockResolvedValue([
            {
              id: 1,
              provider: 'anthropic',
              modelId: modelName,
              thinkingMode: true,
              thinkingConfig: { thinking: { type: 'enabled', budget_tokens: 2048 } },
              responseThinkingField: 'thinking',
            },
          ])
        }
      } else {
        // 严格离线守卫：禁止任何逃逸外部网络请求
        vi.stubGlobal(
          'fetch',
          vi.fn(async (input: string | URL | Request) => {
            const target =
              typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
            throw new Error(`[session-replay] External fetch blocked in keyless replay: ${target}`)
          }),
        )

        vi.spyOn(modelResolver, 'resolveModelConfig').mockImplementation(async ({ model }) => ({
          model: model ?? modelName,
          provider,
          capabilities: resolveCapabilities({
            model: provider === 'anthropic' ? 'claude-sonnet-4-5' : 'gpt-4o',
            provider,
            overrides: {
              ...(spec.contextWindow ? { contextWindow: spec.contextWindow } : {}),
              ...(spec.thinkingSupported !== undefined
                ? { thinking: spec.thinkingSupported }
                : {}),
            },
          }),
          contextWindowConfigured: Boolean(spec.contextWindow),
          thinkingEnabled: Boolean(spec.thinkingSupported),
        }))

        const replayAdapter = new ReplayLLMAdapter({
          provider,
          model: modelName,
          ledger,
          contextWindow: spec.contextWindow,
          maxTokens: spec.maxTokens,
        })
        vi.spyOn(modelResolver, 'createAdapterFromResolved').mockImplementation(() => replayAdapter)
      }
    } else {
      // record 模式：包装真实上游适配器，将实际流式块脱敏写入 model-turns.jsonl
      const origCreate = modelResolver.createAdapterFromResolved
      vi.spyOn(modelResolver, 'createAdapterFromResolved').mockImplementation(cfg => {
        const real = origCreate(cfg)
        recorder = new RecordingLLMAdapter(real)
        return recorder
      })
    }

    app = Fastify()
    app.decorateRequest('authContext', null)
    app.addHook('onRequest', async (request, reply) => {
      Object.assign(request, { authContext: { tenantId: 'default' } })
      reply.raw.setTimeout = () => reply.raw
    })
    await app.register(chatRoutes)
    await app.ready()

    const turnSnapshots: NormalizedTurnSnapshot[] = []

    for (let i = 0; i < spec.turns.length; i++) {
      const turn = spec.turns[i]
      if (turn.securityMode) {
        await tenantConfigStore.set('default', 'security_mode', turn.securityMode)
      }
      if (turn.beforeTurn?.updateTenantDefaultIdentity) {
        await tenantConfigStore.set(
          'default',
          'default_identity',
          turn.beforeTurn.updateTenantDefaultIdentity,
        )
      }
      if (turn.beforeTurn?.writeWorkspaceFile) {
        const target = path.join(workspaceDir, turn.beforeTurn.writeWorkspaceFile.path)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, turn.beforeTurn.writeWorkspaceFile.content, 'utf8')
      }

      const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...(spec.toolProfile ? { 'x-aether-tool-profile': spec.toolProfile } : {}),
        ...(spec.headers ?? {}),
        ...(turn.headers ?? {}),
      }

      const res = await app.inject({
        method: 'POST',
        url: '/chat',
        headers,
        payload: {
          sessionId: turn.sessionId ?? defaultSessionId,
          message: turn.message,
          stream: true,
          model: turn.model ?? modelName,
          ...(turn.systemPrompt !== undefined ? { systemPrompt: turn.systemPrompt } : {}),
          ...(turn.thinkingMode !== undefined ? { thinkingMode: turn.thinkingMode } : {}),
          ...(turn.metadata ? { metadata: turn.metadata } : {}),
        },
      })

      const frames = parseSseFrames(res.body)
      let finalContent = ''
      const toolCallNames = new Map<string, string>()
      const toolCalls: ToolCallObservation[] = []
      const pendingActions: PendingActionObservation[] = []

      for (const frame of frames) {
        if (typeof frame.content === 'string') {
          finalContent += frame.content
        }
        const kind = typeof frame.type === 'string' ? frame.type : undefined
        if (kind === 'tool_call' || frame.toolCall) {
          const tc = (frame.toolCall ?? frame) as { id?: string; name?: string }
          if (tc.id && tc.name) toolCallNames.set(tc.id, tc.name)
        }
        if (kind === 'tool_result' || frame.toolResult) {
          const tr = (frame.toolResult ?? frame) as {
            toolCallId?: string
            id?: string
            name?: string
            toolName?: string
            result?: unknown
            content?: unknown
            output?: unknown
          }
          const name =
            tr.name ??
            tr.toolName ??
            (tr.toolCallId ? toolCallNames.get(tr.toolCallId) : undefined) ??
            (tr.id ? toolCallNames.get(tr.id) : undefined) ??
            'unknown'
          const rawOutput =
            typeof tr.result === 'string'
              ? tr.result
              : typeof tr.content === 'string'
                ? tr.content
                : typeof tr.output === 'string'
                  ? tr.output
                  : JSON.stringify(tr.result ?? tr.content ?? tr.output ?? '')
          const stats = summarizeToolResult(rawOutput, workspaceDir, fixtureDir)
          toolCalls.push({ name, ...stats })
        }
        if (kind === 'pending_action' || kind === 'approval_required' || frame.pendingAction) {
          const pa = (frame.pendingAction ?? frame) as {
            toolName?: string
            tool?: string
            category?: string
            reasonCode?: string
            sandboxEscalation?: boolean
          }
          pendingActions.push({
            toolName: pa.toolName ?? pa.tool ?? 'unknown',
            category: pa.category ?? pa.reasonCode,
            sandboxEscalation:
              Boolean(pa.sandboxEscalation) || pa.reasonCode === 'sandbox_escalation',
          })
        }
      }

      const rawObservations = ledger.drainTurnObservations()
      // 显式指定了受限 contextWindow（如 fitOutputCap 场景 04）时精确比对 maxTokens；
      // 未指定时省略易受工具耗时字符数（±1 token）影响的 500K 剩余输出估算值；
      // 并按 actor（main 在前、subagent 在后）稳定归并，消除异步子代理与主代理并发调用的微秒级交错抖动。
      const normalizedCalls = rawObservations.map(({ maxTokens, ...rest }) => ({
        ...rest,
        ...(spec.contextWindow !== undefined && maxTokens !== undefined ? { maxTokens } : {}),
      }))
      const modelCalls = [
        ...normalizedCalls.filter(call => call.actor === 'main'),
        ...normalizedCalls.filter(call => call.actor !== 'main'),
      ]

      turnSnapshots.push({
        turnIndex: i,
        httpStatus: res.statusCode,
        finalContent: normalizeDynamicText(finalContent, workspaceDir, fixtureDir),
        toolCalls,
        pendingActions,
        modelCalls,
      })
    }

    // 统计真实 Spill 落盘文件、file_changes 账本条目与子代理运行数
    const spillFileCount = countSpillFiles(workspaceDir, path.join(scratchRoot, 'default', defaultSessionId))
    let fileChangeCount = 0
    try {
      const rows = await localDb.execute({
        sql: 'SELECT COUNT(*) AS cnt FROM file_changes',
        args: [],
      })
      fileChangeCount = Number(rows.rows[0]?.cnt ?? 0)
    } catch {
      // file_changes table may not exist in minimal migration profiles.
    }

    let subagentRunCount = 0
    try {
      const runs = await rootRunStore.list('default', defaultSessionId)
      subagentRunCount = runs.length
    } catch {
      // Ignore if rootRunStore has no records for this session.
    }

    const workspaceFiles = collectWorkspaceFiles(workspaceDir)
    const snapshot: NormalizedReplaySnapshot = {
      schemaVersion: 1,
      scenarioId: spec.id,
      turns: turnSnapshots,
      spillFileCount,
      fileChangeCount,
      subagentRunCount,
      workspaceFiles,
    }

    const activeRecorder = recorder as RecordingLLMAdapter | null
    if (mode === 'record' && activeRecorder) {
      saveRecordedSteps(stepsPath, activeRecorder.recorded)
      fs.writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
      writeExpectedWorkspace(expectedWorkspaceDir, workspaceFiles)
      return snapshot
    }

    if (mode === 'refresh') {
      fs.writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
      writeExpectedWorkspace(expectedWorkspaceDir, workspaceFiles)
      return snapshot
    }

    // replay 模式：严格断言（快照 + 独立 workspace.expected 防作弊比对 + 显式特征断言）
    if (spec.assertions?.expectSpillFile) {
      expect(spillFileCount, 'Expected at least one spilled output file under .ae/spill').toBeGreaterThan(0)
    }
    if (spec.assertions?.expectRollbackJournalOrChanges) {
      expect(fileChangeCount, 'Expected persisted file_changes ledger entries').toBeGreaterThan(0)
    }
    if (spec.assertions?.expectPendingAction) {
      const totalPending = turnSnapshots.reduce((sum, t) => sum + t.pendingActions.length, 0)
      expect(totalPending, 'Expected at least one pending approval/escalation action').toBeGreaterThan(0)
    }
    if (spec.assertions?.expectSubagentRunCountAtLeast) {
      expect(subagentRunCount).toBeGreaterThanOrEqual(spec.assertions.expectSubagentRunCountAtLeast)
    }

    expect(fs.existsSync(snapshotPath), `Missing expected snapshot: ${snapshotPath}`).toBe(true)
    const expected = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as NormalizedReplaySnapshot
    expect(snapshot).toEqual(expected)

    if (fs.existsSync(expectedWorkspaceDir)) {
      const expectedFiles = collectWorkspaceFiles(expectedWorkspaceDir)
      expect(workspaceFiles).toEqual(expectedFiles)
    }

    return snapshot
  } finally {
    for (const [key, bus] of activeStreams) {
      if (bus.disconnectTimeout) clearTimeout(bus.disconnectTimeout)
      await bus.endOrdered()
      activeStreams.delete(key)
    }
    if (app) await app.close()
    await database.closeDb()
    if (localDb) {
      await localDb.closeWithReceipt().catch(() => {
        // Ignore teardown race when db was already closed.
      })
    }
    await (await import('../../storage/memory/db.js')).closeMemoryDb()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    if (path.dirname(fixtureDir) === tmpParent) {
      try {
        fs.rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 30 })
      } catch {
        // Windows SQLite WAL handle may release asynchronously after process teardown.
      }
    }
  }
}
