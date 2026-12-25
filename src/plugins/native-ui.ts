import { z } from 'zod'
import { PluginError } from './types.js'

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const SAFE_BIND_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/
const SAFE_STATE_PATH_RE = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+){0,5}$/
const MAX_V2_NODES = 512

function isSafeStatePath(value: string): boolean {
  if (!SAFE_STATE_PATH_RE.test(value)) return false
  return value.split('.').every(seg => !FORBIDDEN_KEYS.has(seg))
}

const actionV1 = z.union([
  z.object({ command: z.string().min(1).max(48), args: z.record(z.unknown()).optional() }).strict(),
  z.object({ tool: z.string().min(1).max(32), args: z.record(z.unknown()).optional() }).strict(),
])

const actionV2 = z.union([
  z.object({
    command: z.string().min(1).max(48),
    args: z.record(z.unknown()).optional(),
    resultTarget: z.string().refine(isSafeStatePath, 'resultTarget 路径无效').optional(),
  }).strict(),
  z.object({
    tool: z.string().min(1).max(32),
    args: z.record(z.unknown()).optional(),
    resultTarget: z.string().refine(isSafeStatePath, 'resultTarget 路径无效').optional(),
  }).strict(),
])

const nodeV1 = z.object({
  type: z.enum(['text', 'heading', 'stack', 'row', 'divider', 'button', 'input', 'textarea', 'select', 'checkbox', 'card', 'image', 'markdown']),
  id: z.string().min(1).max(80).optional(), text: z.string().optional(), label: z.string().optional(),
  value: z.union([z.string(), z.number().finite(), z.boolean()]).optional(), bind: z.string().regex(SAFE_BIND_RE).refine(value => !FORBIDDEN_KEYS.has(value)).optional(),
  placeholder: z.string().optional(), options: z.array(z.object({ label: z.string(), value: z.string() }).strict()).optional(),
  children: z.array(z.unknown()).optional(), action: actionV1.optional(), variant: z.enum(['primary', 'secondary', 'danger']).optional(),
  src: z.string().regex(/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\r\n]+$/).optional(), alt: z.string().optional(),
}).strict()

const visibleWhenSchema = z.object({
  stateKey: z.string().refine(isSafeStatePath, 'visibleWhen.stateKey 无效'),
  equals: z.union([z.string(), z.number().finite(), z.boolean()]).optional(),
  truthy: z.boolean().optional(),
}).strict()

const nodeV2 = z.object({
  type: z.enum([
    'text', 'heading', 'stack', 'row', 'divider', 'button', 'input', 'textarea', 'select', 'checkbox', 'card', 'image', 'markdown',
    'list', 'table', 'detail', 'tabs', 'badge', 'progress', 'actionPanel', 'streamMarkdown',
  ]),
  id: z.string().min(1).max(80).optional(),
  text: z.string().optional(),
  textFrom: z.string().refine(isSafeStatePath, 'textFrom 路径无效').optional(),
  label: z.string().optional(),
  value: z.union([z.string(), z.number().finite(), z.boolean()]).optional(),
  valueFrom: z.string().refine(isSafeStatePath, 'valueFrom 路径无效').optional(),
  bind: z.string().regex(SAFE_BIND_RE).refine(value => !FORBIDDEN_KEYS.has(value)).optional(),
  placeholder: z.string().optional(),
  options: z.array(z.object({ label: z.string(), value: z.string() }).strict()).optional(),
  children: z.array(z.unknown()).optional(),
  action: actionV2.optional(),
  variant: z.enum(['primary', 'secondary', 'danger', 'neutral', 'info', 'success', 'warning']).optional(),
  src: z.string().regex(/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\r\n]+$/).optional(),
  alt: z.string().optional(),
  visibleWhen: visibleWhenSchema.optional(),
  itemsFrom: z.string().refine(isSafeStatePath, 'itemsFrom 路径无效').optional(),
  rowsFrom: z.string().refine(isSafeStatePath, 'rowsFrom 路径无效').optional(),
  titleKey: z.string().refine(isSafeStatePath, 'titleKey 路径无效').optional(),
  subtitleKey: z.string().refine(isSafeStatePath, 'subtitleKey 路径无效').optional(),
  badgeKey: z.string().refine(isSafeStatePath, 'badgeKey 路径无效').optional(),
  searchable: z.boolean().optional(),
  emptyText: z.string().max(200).optional(),
  itemAction: actionV2.optional(),
  columns: z.array(z.object({
    key: z.string().refine(isSafeStatePath, 'column.key 无效'),
    title: z.string().min(1).max(80),
    width: z.string().max(24).optional(),
  }).strict()).max(20).optional(),
  fields: z.array(z.object({
    label: z.string().min(1).max(80),
    path: z.string().refine(isSafeStatePath, 'detail field path 无效'),
  }).strict()).max(40).optional(),
  tabs: z.array(z.object({
    id: z.string().min(1).max(48),
    label: z.string().min(1).max(60),
    content: z.unknown(),
  }).strict()).min(1).max(12).optional(),
  max: z.number().finite().positive().optional(),
}).strict()

function validateActionArgs(argumentsQueue: unknown[]): void {
  while (argumentsQueue.length) {
    const current = argumentsQueue.pop()
    if (current && typeof current === 'object') {
      for (const [key, child] of Object.entries(current)) {
        if (FORBIDDEN_KEYS.has(key)) throw new PluginError('PLUGIN_MANIFEST', 'native 动作参数包含保留字段')
        argumentsQueue.push(child)
      }
    }
  }
}

function validateActionRef(
  act: { tool?: string; command?: string; args?: Record<string, unknown> },
  tools: ReadonlySet<string>,
  commands: ReadonlySet<string>,
  argumentsQueue: unknown[],
): void {
  if ('tool' in act && act.tool && !tools.has(act.tool)) throw new PluginError('PLUGIN_MANIFEST', 'native 页面引用了未声明的工具')
  if ('command' in act && act.command && !commands.has(act.command)) throw new PluginError('PLUGIN_MANIFEST', 'native 页面引用了不存在的命令')
  if (act.args) argumentsQueue.push(act.args)
}

/** Validate each node iteratively, so deeper documents do not exhaust the validator stack. */
export function validateNativePluginDocument(source: string, tools: ReadonlySet<string>, commands: ReadonlySet<string>): void {
  let value: unknown
  try { value = JSON.parse(source) } catch { throw new PluginError('PLUGIN_MANIFEST', 'native 页面需要有效 JSON') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PluginError('PLUGIN_MANIFEST', 'native 页面需要 version:1 或 version:2 与 root 组件')
  }
  const version = (value as Record<string, unknown>).version
  if (version === 1) {
    const document = z.object({ version: z.literal(1), root: z.unknown() }).strict().safeParse(value)
    if (!document.success) throw new PluginError('PLUGIN_MANIFEST', 'native 页面需要 version:1 和 root 组件')
    const queue: unknown[] = [document.data.root], argumentsQueue: unknown[] = [], binds = new Set<string>()
    while (queue.length) {
      const parsed = nodeV1.safeParse(queue.pop())
      if (!parsed.success) throw new PluginError('PLUGIN_MANIFEST', 'native 页面组件或属性不受支持：' + parsed.error.issues[0]?.path.join('.'))
      const current = parsed.data
      if (current.bind) {
        if (binds.has(current.bind)) throw new PluginError('PLUGIN_MANIFEST', 'native 页面表单字段标识重复')
        binds.add(current.bind)
      }
      if (current.action) validateActionRef(current.action, tools, commands, argumentsQueue)
      for (const child of current.children ?? []) queue.push(child)
    }
    validateActionArgs(argumentsQueue)
    return
  }

  if (version === 2) {
    const document = z.object({
      version: z.literal(2),
      initialState: z.record(z.unknown()).optional(),
      onMount: actionV2.optional(),
      root: z.unknown(),
    }).strict().safeParse(value)
    if (!document.success) {
      throw new PluginError('PLUGIN_MANIFEST', 'native v2 页面结构无效：' + document.error.issues[0]?.path.join('.'))
    }
    const queue: unknown[] = [document.data.root], argumentsQueue: unknown[] = [], binds = new Set<string>()
    if (document.data.initialState) argumentsQueue.push(document.data.initialState)
    if (document.data.onMount) validateActionRef(document.data.onMount, tools, commands, argumentsQueue)
    let visited = 0
    while (queue.length) {
      if (++visited > MAX_V2_NODES) throw new PluginError('PLUGIN_MANIFEST', `native v2 页面节点数超过上限（${MAX_V2_NODES}）`)
      const parsed = nodeV2.safeParse(queue.pop())
      if (!parsed.success) {
        throw new PluginError('PLUGIN_MANIFEST', 'native v2 页面组件或属性不受支持：' + parsed.error.issues[0]?.path.join('.'))
      }
      const current = parsed.data
      if (current.bind) {
        if (binds.has(current.bind)) throw new PluginError('PLUGIN_MANIFEST', 'native 页面表单字段标识重复')
        binds.add(current.bind)
      }
      if (current.action) validateActionRef(current.action, tools, commands, argumentsQueue)
      if (current.itemAction) validateActionRef(current.itemAction, tools, commands, argumentsQueue)
      for (const child of current.children ?? []) queue.push(child)
      for (const tab of current.tabs ?? []) queue.push(tab.content)
    }
    validateActionArgs(argumentsQueue)
    return
  }

  throw new PluginError('PLUGIN_MANIFEST', 'native 页面需要 version:1 或 version:2 和 root 组件')
}
