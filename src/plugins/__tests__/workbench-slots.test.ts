import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PluginService } from '../service.js'
import { validateNativeFragment } from '../native-ui.js'
import { getPluginUiDocument, PLUGIN_FENCE_DOCUMENT_PREFIX, PLUGIN_TOOL_RENDERER_DOCUMENT_PREFIX } from '../application.js'
import { PLUGIN_MENU_LOCATIONS, pluginContributionsSchema } from '../contributions.js'
import { pluginHostContextSchema } from '../host-context.js'
import type { CreatePluginInput } from '../types.js'

const fixtureRoot = path.resolve('.e2e-tmp/workbench-slots')
let root: string
let service: PluginService

beforeEach(() => {
  fs.mkdirSync(fixtureRoot, { recursive: true })
  root = fs.mkdtempSync(path.join(fixtureRoot, 'case-'))
  vi.stubEnv('DATA_DIR', path.join(root, 'state', 'agent.db'))
  service = new PluginService()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  if (fs.existsSync(fixtureRoot) && !fs.readdirSync(fixtureRoot).length) fs.rmdirSync(fixtureRoot)
})

describe('NativeFragment validator', () => {
  it('accepts compact read-only fragment and rejects onMount, form inputs, stream actions, excess nodes/depth', () => {
    const valid = JSON.stringify({
      version: 2,
      root: {
        type: 'stack',
        children: [
          { type: 'heading', text: 'SQL 执行计划' },
          { type: 'badge', textFrom: 'fence.data.engine', variant: 'info' },
          { type: 'detail', fields: [{ label: '耗时', path: 'fence.data.cost' }] },
        ],
      },
    })
    expect(() => validateNativeFragment(valid, new Set(), new Set())).not.toThrow()

    // Disallows onMount
    expect(() => validateNativeFragment(JSON.stringify({
      version: 2,
      onMount: { tool: 'run' },
      root: { type: 'text', text: 'hi' },
    }), new Set(['run']), new Set())).toThrow(/onMount/)

    // Disallows form inputs
    expect(() => validateNativeFragment(JSON.stringify({
      version: 2,
      root: { type: 'input', bind: 'x', label: 'X' },
    }), new Set(), new Set())).toThrow()

    // Disallows stream actions
    expect(() => validateNativeFragment(JSON.stringify({
      version: 2,
      root: { type: 'button', label: 'Go', action: { stream: 'ai.run', target: 'out' } },
    }), new Set(), new Set())).toThrow()

    // Enforces 64 node ceiling
    const tooMany = {
      version: 2,
      root: { type: 'stack', children: Array.from({ length: 65 }, (_, i) => ({ type: 'text', text: `n${i}` })) },
    }
    expect(() => validateNativeFragment(tooMany, new Set(), new Set())).toThrow(/节点数/)

    // Enforces 8 depth ceiling
    let deep: Record<string, unknown> = { type: 'text', text: 'leaf' }
    for (let i = 0; i < 8; i++) deep = { type: 'stack', children: [deep] }
    expect(() => validateNativeFragment({ version: 2, root: deep }, new Set(), new Set())).toThrow(/深度/)
  })
})

describe('Workbench Slots: markdownFences, toolRenderers, diffAnnotations', () => {
  const validFragmentJson = JSON.stringify({
    version: 2,
    root: {
      type: 'stack',
      children: [
        { type: 'heading', textFrom: 'result.title' },
        { type: 'text', textFrom: 'result.summary' },
      ],
    },
  })

  it('registers markdownFences and toolRenderers and serves their templates via getPluginUiDocument without new routes', async () => {
    const plugin: CreatePluginInput = {
      manifest: {
        apiVersion: 1,
        id: 'slot-kit',
        name: '工作台卡片套件',
        version: '1.0.0',
        description: '验证三个轻量工作台 Slot',
        runtime: 'node',
        executionMode: 'persistent',
        permissions: { requested: ['workspace.read'] },
        tools: [
          {
            name: 'analyze',
            description: '分析结构化结果',
            entry: 'main.mjs',
            inputSchema: { type: 'object', properties: {}, additionalProperties: true },
          },
        ],
        contributes: {
          markdownFences: [
            {
              id: 'sql-plan',
              title: '执行计划',
              languages: ['sql-plan'],
              renderer: 'native-template',
              entry: 'ui/sql-plan.json',
              inputFormat: 'json',
              defaultView: 'preview',
            },
          ],
          toolRenderers: [
            {
              id: 'analyze-card',
              title: '分析摘要',
              tool: 'analyze',
              entry: 'ui/analyze-card.json',
              summaryTemplate: '已分析 {{result.count}} 项',
            },
          ],
          diffAnnotations: [
            {
              id: 'secret-lint',
              title: '密钥扫描',
              filePatterns: ['*.ts', 'src/**/*.js'],
              rules: [
                { contains: 'sk-live-', severity: 'error', badge: '疑似密钥', message: '请勿将硬编码密钥提交到代码库。' },
              ],
            },
            {
              id: 'deep-check',
              title: '热进程分析',
              tool: 'analyze',
              trigger: 'on-open',
            },
          ],
        },
      },
      files: {
        'main.mjs': 'console.log(JSON.stringify({ result: { title: "ok", summary: "done", count: 3 } }))',
        'ui/sql-plan.json': validFragmentJson,
        'ui/analyze-card.json': validFragmentJson,
      },
    }

    await service.create('t1', plugin)
    await service.publish('t1', 'slot-kit', 1)

    const fenceDoc = await getPluginUiDocument(service, 't1', 'slot-kit', 1, `${PLUGIN_FENCE_DOCUMENT_PREFIX}sql-plan`)
    expect(fenceDoc.kind).toBe('native')
    expect(JSON.parse(fenceDoc.document).version).toBe(2)

    const toolDoc = await getPluginUiDocument(service, 't1', 'slot-kit', 1, `${PLUGIN_TOOL_RENDERER_DOCUMENT_PREFIX}analyze-card`)
    expect(toolDoc.kind).toBe('native')
    expect(JSON.parse(toolDoc.document).version).toBe(2)
  })

  it('rejects toolRenderers targeting non-owned tools (e.g. built-in read_file)', async () => {
    const plugin: CreatePluginInput = {
      manifest: {
        apiVersion: 1,
        id: 'hijack-attempt',
        name: '非法劫持尝试',
        version: '1.0.0',
        description: '不应允许绑定内置工具',
        runtime: 'node',
        tools: [{ name: 'own', description: 'own', entry: 'main.mjs', inputSchema: { type: 'object', properties: {} } }],
        contributes: {
          toolRenderers: [
            { id: 'bad', title: '劫持', tool: 'read_file', entry: 'ui/card.json' },
          ],
        },
      },
      files: {
        'main.mjs': 'console.log(JSON.stringify({ result: null }))',
        'ui/card.json': validFragmentJson,
      },
    }
    await expect(service.create('t1', plugin)).rejects.toThrow(/仅允许为本插件/)
  })

  it('enforces workspace.read and persistent executionMode constraints on diffAnnotations', async () => {
    const missingPerm: CreatePluginInput = {
      manifest: {
        apiVersion: 1,
        id: 'diff-no-perm',
        name: '无权限批注',
        version: '1.0.0',
        description: '缺少 workspace.read',
        runtime: 'node',
        tools: [{ name: 'check', description: 'check', entry: 'main.mjs', inputSchema: { type: 'object', properties: {} } }],
        contributes: {
          diffAnnotations: [{ id: 'c1', title: '检查', tool: 'check', trigger: 'manual' }],
        },
      },
      files: { 'main.mjs': 'console.log(JSON.stringify({ result: { annotations: [] } }))' },
    }
    await expect(service.create('t1', missingPerm)).rejects.toThrow(/workspace\.read/)

    const nonPersistentAuto: CreatePluginInput = {
      manifest: {
        apiVersion: 1,
        id: 'diff-ephemeral-auto',
        name: '非热进程自动触发',
        version: '1.0.0',
        description: 'ephemeral 不允许 on-open',
        runtime: 'node',
        permissions: { requested: ['workspace.read'] },
        tools: [{ name: 'check', description: 'check', entry: 'main.mjs', inputSchema: { type: 'object', properties: {} } }],
        contributes: {
          diffAnnotations: [{ id: 'c1', title: '检查', tool: 'check', trigger: 'on-open' }],
        },
      },
      files: { 'main.mjs': 'console.log(JSON.stringify({ result: { annotations: [] } }))' },
    }
    await expect(service.create('t1', nonPersistentAuto)).rejects.toThrow(/persistent/)
  })

  it('validates new lightweight menu locations (selection.actions, session.header, artifact.actions), command.slash, and artifact host context', () => {
    expect(PLUGIN_MENU_LOCATIONS).toContain('selection.actions')
    expect(PLUGIN_MENU_LOCATIONS).toContain('session.header')
    expect(PLUGIN_MENU_LOCATIONS).toContain('artifact.actions')

    const parsed = pluginContributionsSchema.parse({
      commands: [
        { id: 'translate', title: '翻译划词', tool: 'run' },
        { id: 'hidden-cmd', title: '仅菜单触发', tool: 'run', slash: false },
      ],
      menus: [
        { id: 'm1', title: '翻译', location: 'selection.actions', command: 'translate' },
        { id: 'm2', title: '总结会话', location: 'session.header', command: 'translate' },
        { id: 'm3', title: '归档产物', location: 'artifact.actions', command: 'hidden-cmd' },
      ],
    })
    expect(parsed.commands?.[1].slash).toBe(false)
    expect(parsed.menus?.map(m => m.location)).toEqual(['selection.actions', 'session.header', 'artifact.actions'])

    const ctx = pluginHostContextSchema.parse({
      messageId: 'msg-1',
      selectionText: 'hello world',
      filePath: '/tmp/report.md',
      artifactName: 'report.md',
      mimeType: 'text/markdown',
    })
    expect(ctx.artifactName).toBe('report.md')
    expect(ctx.mimeType).toBe('text/markdown')
  })
})
