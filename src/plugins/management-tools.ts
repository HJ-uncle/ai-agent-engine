import { z } from 'zod'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { AgentContext, Tool, ToolResult, JSONSchema } from '../core/agent-context/types.js'
import { createApprovedMutationTool } from '../tools/management/approved-mutation.js'
import { PluginService, validatePluginId } from './service.js'
import { PluginImporter, type PluginImportInput } from './importer.js'
import { runPlugin } from './runtime.js'
import { assertPluginManagementAccess } from './access.js'
import { pluginSummary } from './catalogue.js'
import { extensionPolicy } from '../security/tool-policy.js'
import { PluginError, type CreatePluginInput, type PluginManifest, type PluginRecord, type PluginSnapshot } from './types.js'
import { pluginProjectCases, writePluginProject } from './project.js'
import { listPluginTemplates } from './templates.js'
import { PLUGIN_CONTRIBUTION_JSON_SCHEMA } from './contributions.js'
import { PLUGIN_CAPABILITY_JSON_SCHEMA } from './capabilities.js'
import { validatePluginArguments } from './schema.js'
import { resolvePluginCreateInput } from './create-input.js'
import { resolvePluginUpdateInput } from './update-input.js'
import { pluginReadProperties, pluginReadFailure, readManagedPlugin, readPluginTemplate } from './read-tools.js'
import { hasCompactPluginMutationResult, pluginMutationPreview, pluginMutationResult } from './mutation-receipts.js'
import { withTemporaryPluginSnapshot } from './temporary-snapshot.js'
import { getToolOutputLimit } from '../core/agent-loop/tool-output-limit.js'
import { workspaceManager } from '../workspace/index.js'

const id: JSONSchema = { type: 'string', minLength: 1, maxLength: 48, pattern: '^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$',
  description: '插件 ID；已有插件沿用 plugin_list 返回值。仅小写字母、数字、单连字符，最多48位；例如 currency-converter，不能用 currency_converter。' }
const manifest: JSONSchema = { type: 'object', additionalProperties: false,
  description: '清单。id 使用小写字母/数字/单连字符；本地 tools.name 使用字母/数字/下划线。支持 .mjs/.ts/.mts 入口、$AE.defineTools()、executionMode:"persistent" 热进程池、声明式 kind:"http" 工具、engines.aether 及纯 UI/连接器 tools:[]。',
  required: ['apiVersion', 'id', 'name', 'version', 'description', 'runtime', 'tools'], properties: {
    apiVersion: { type: 'integer', enum: [1] }, id,
    name: { type: 'string', minLength: 1, maxLength: 120 }, version: { type: 'string', minLength: 1, maxLength: 64 },
    description: { type: 'string', minLength: 1, maxLength: 2000 }, runtime: { type: 'string', enum: ['node'] },
    executionMode: { type: 'string', enum: ['ephemeral', 'persistent'] },
    engines: { type: 'object', additionalProperties: false, properties: { aether: { type: 'string', minLength: 1, maxLength: 80 } } },
    network: { type: 'object', additionalProperties: false, properties: { allowHosts: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 255 } } } },
    contributes: PLUGIN_CONTRIBUTION_JSON_SCHEMA,
    permissions: PLUGIN_CAPABILITY_JSON_SCHEMA,
    tools: { type: 'array', items: { type: 'object', additionalProperties: false,
      required: ['name', 'description', 'inputSchema'], properties: {
        name: { type: 'string', minLength: 1, maxLength: 32, pattern: '^[a-z][a-z0-9_]{0,31}$', description: '本地工具名，例如 convert_currency；不填全局plugin_前缀。' },
        description: { type: 'string', minLength: 1, maxLength: 4000 },
        inputSchema: { type: 'object', additionalProperties: true, description: '参数JSON Schema，根type必须为object；支持字段类型/required/enum/minimum等，不支持pattern/format/$ref。' },
        kind: { type: 'string', enum: ['node', 'http'] },
        entry: { type: 'string', minLength: 1, maxLength: 300, description: 'files中已有的包内相对 .mjs/.ts/.mts 入口，例如 main.ts。' },
        exportName: { type: 'string', minLength: 1, maxLength: 64 },
        executionMode: { type: 'string', enum: ['ephemeral', 'persistent'] },
        http: { type: 'object', additionalProperties: false, required: ['method', 'urlTemplate'], properties: {
          method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
          urlTemplate: { type: 'string', minLength: 1, maxLength: 2000 },
          headers: { type: 'object', additionalProperties: { type: 'string' } },
          bodyTemplate: {},
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 60000 },
        } },
      } } },
  } }
const files: JSONSchema = { type: 'object', additionalProperties: { type: 'string' }, description: '相对路径→完整 UTF-8 源码。支持 Node 24 .ts/.mts/.mjs 直跑与 $AE.defineTools({ toolName: (args) => result })，也兼容旧 stdin/stdout JSON 协议。若已有完整本地工程，优先 plugin_import_preview({type:"local",path}) → plugin_import_install。' }
const expectedRevision: JSONSchema = { type: 'integer', minimum: 1, description: 'plugin_get 返回的当前 revision，防止覆盖并发编辑。' }
const testCaseSchema = z.object({ name: z.string().min(1).max(200).optional(), tool: z.string().min(1), args: z.record(z.unknown()), expected: z.unknown().optional() }).strict()
function testCases(input: Record<string, unknown>): { batched: boolean; cases: Array<z.infer<typeof testCaseSchema>> } {
  if (Object.hasOwn(input, 'cases')) {
    if (Object.hasOwn(input, 'tool') || Object.hasOwn(input, 'args')) throw new Error('cases 与 tool/args 互斥，请选择一种测试方式')
    return { batched: true, cases: z.array(testCaseSchema).min(1).parse(input.cases) }
  }
  return { batched: false, cases: [testCaseSchema.parse({ tool: input.tool, args: input.args })] }
}
function authorize(ctx: AgentContext) {
  if (ctx.parentSessionId) throw new Error('插件管理仅供主代理使用')
  assertPluginManagementAccess(ctx.tenantId, ctx.managementPrincipal)
}
function failure(error: unknown): ToolResult { const message = error instanceof Error ? error.message : String(error); return { success: false, output: message, error: message } }
function ok(value: unknown): ToolResult { return { success: true, output: JSON.stringify(value) } }
function scaffoldDirectory(ctx: AgentContext, directory: string): string {
  const root = path.resolve(workspaceManager.getWorkingDirectory(ctx)), target = path.resolve(root, directory), relative = path.relative(root, target)
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) throw new PluginError('PLUGIN_PATH', '脚手架只能创建在当前会话工作区内', 403)
  return target
}

type ScaffoldCase = { name?: string; tool: string; args: Record<string, unknown>; expected?: unknown; artifacts?: unknown }
type PluginTestSummary = { revision: number; total: number; passed: number; failed: number; cases: Array<Record<string, unknown>> }

/** Run a bounded set of business cases against an immutable snapshot. The helper is
 * shared by the one-step scaffold and the regular plugin_test path so a scaffold
 * cannot be marked complete by merely exiting zero. */
async function runPluginCases(snapshot: PluginSnapshot, cases: ScaffoldCase[], ctx: AgentContext): Promise<PluginTestSummary> {
  const results: Array<Record<string, unknown>> = []
  for (const [index, example] of cases.entries()) {
    const name = example.name ?? `case-${index + 1}`
    try {
      const output = await runPlugin(snapshot, example.tool, example.args, { signal: ctx.signal, tenantId: ctx.tenantId })
      const resultMatches = !Object.hasOwn(example, 'expected') || isDeepStrictEqual(output.result, example.expected)
      const artifactsMatch = !Object.hasOwn(example, 'artifacts') || isDeepStrictEqual(output.artifacts, example.artifacts)
      const passed = resultMatches && artifactsMatch
      results.push({ name, tool: example.tool, ...output, passed, ...(passed ? {} : { error: resultMatches ? '产物内容与 artifacts 不匹配' : '业务 result 与 expected 不匹配', expected: example.expected }) })
    } catch (error) { results.push({ name, tool: example.tool, passed: false, error: error instanceof Error ? error.message : String(error) }) }
  }
  const failed = results.filter(example => !example.passed).length
  return { revision: snapshot.revision, total: results.length, passed: results.length - failed, failed, cases: results }
}

/** Execute template examples before persisting a scaffold. The temporary directory
 * is deliberately outside plugin storage so a failed scaffold leaves no draft. */
async function testScaffoldInput(input: CreatePluginInput, cases: ScaffoldCase[], ctx: AgentContext): Promise<PluginTestSummary> {
  // Temporary preview directories are deleted right after testing; never retain them in the warm worker pool.
  const ephemeralManifest: PluginManifest = {
    ...input.manifest,
    executionMode: 'ephemeral',
    tools: input.manifest.tools.map(tool => ({ ...tool, executionMode: 'ephemeral' })),
  }
  const snapshot: PluginSnapshot = { ...input, manifest: ephemeralManifest, id: input.manifest.id, tenantId: ctx.tenantId, directory: '', hash: 'scaffold-preview', revision: 1 }
  return withTemporaryPluginSnapshot(snapshot, sealed => runPluginCases(sealed, cases, ctx))
}

export function createPluginManagementTools(service = new PluginService()): Tool[] {
  const importer = new PluginImporter(service)
  const specs: Array<{ name: string; title: string; description: string; required: string[]; properties: Record<string, JSONSchema> }> = [
    { name: 'plugin_create', title: '创建插件', description: '创建可编辑插件草稿。匹配内置模板的需求优先使用 {templateId,id,name?,description?}，例如 {templateId:"currency-converter",id:"my-currency",name:"货币换算器"}；宿主直接复制已验证的完整工程，保留算法和测试，不要复录或重写源码。templateId 是已知模板ID，id 是新插件ID，两者独立；不允许同时提交 manifest/files，不会对未知模板静默回退。先用 plugin_get_template 发现模板和理解协议；只有模板不适用、需要自定义实现时才提交完整 {manifest,files}。随后 plugin_test 验收再 plugin_publish。已有完整本地工程时优先 plugin_import_preview({type:"local",path}) → plugin_import_install。返回精确 globalToolNames/toolNameMap；草稿 selectionId=null，发布后才可选。manifest.contributes 可声明导航、工作区标签、自定义HTML页面及宿主服务；完整能力目录与bridge协议由 plugin_get_template 返回。服务可在页面关闭后继续显示状态，仅在桌面仍打开时调度完成，不支持跨重启后台提醒。', required: [], properties: {
      templateId: { type: 'string', enum: listPluginTemplates().map(template => template.id), description: '从 plugin_get_template 发现的内置模板ID。填写后宿主复制完整实现，无需且禁止传manifest/files；与新插件id不同。' },
      id: { ...id, description: '模板创建时必填的新插件ID，与templateId独立，例如 my-currency；仅小写字母、数字、单连字符。' },
      name: { type: 'string', minLength: 1, maxLength: 120, description: '模板创建时可选的新插件显示名称；省略则沿用模板名称。' },
      description: { type: 'string', minLength: 1, maxLength: 2000, description: '模板创建时可选的插件说明，不改变模板功能或实现。' },
      manifest, files,
    } },
    { name: 'plugin_update', title: '编辑插件', description: '编辑插件并产生新版本，已有发布版继续运行。先读取 plugin_get 获取当前 expectedRevision。默认 fileMode:"replace" 必须提交完整 manifest/files，未提交的文件会移除。推荐局部修改显式使用 fileMode:"merge"：files 仅提供新增/修改文件的完整源码，未列文件保留；manifest 可省略沿用当前完整清单，deleteFiles 可列出要删除的已有路径。id、expectedRevision、files 始终必填。merge 拒绝空操作、删除/写入同路径和版本冲突。审批前将增量解析并校验为完整源码快照，批准后只执行该快照；审批期间插件变化会拒绝，不会重新合并。', required: ['id', 'files', 'expectedRevision'], properties: {
      id, expectedRevision,
      fileMode: { type: 'string', enum: ['replace', 'merge'], description: '省略为 replace（完整替换，必须提供manifest）；merge 仅编辑显式列出的文件，可省略manifest。' },
      manifest: { ...manifest, description: manifest.description + ' replace 模式必填；merge 模式省略时沿用读取修订的完整清单，提供时仍必须是完整清单。' },
      files: { ...files, description: files.description + ' replace 为完整工程；merge 为新增/修改文件，每个值仍是该文件完整内容，不能传补丁片段。' },
      deleteFiles: { type: 'array', uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 300 }, description: '仅merge可用。要删除的已有包内相对路径，使用准确大小写；不得与files中的写入路径重复。删除后完整工程仍须有效。' },
    } },
    { name: 'plugin_publish', title: '发布插件', description: '发布当前草稿并启用，返回精确 selectionId、globalToolNames 与 toolNameMap。发布后用户可从插件列表打开操作页，按参数字段直接使用。发布前用 plugin_test 验收；发布不会把工具自动加入当前聊天请求范围，也不能靠 load_tools 扩权。用户通过 @ 选择返回的 selectionId 后，后续请求才可调用这些工具；当前管理会话继续用 plugin_test 测试。', required: ['id', 'expectedRevision'], properties: { id, expectedRevision } },
    { name: 'plugin_set_enabled', title: '启停插件', description: '启停已发布插件。停用立即阻止后续调用。', required: ['id', 'enabled'], properties: { id, enabled: { type: 'boolean' } } },
    { name: 'plugin_delete', title: '删除插件', description: '移除插件目录与版本；不删除用户工作区产物。', required: ['id'], properties: { id } },
    { name: 'plugin_test', title: '测试插件', description: '在独立 Node 进程测试草稿，返回结果与产物预览，不写工作区。多用例优先 cases:[{name?,tool,args,expected?}] 顺序运行，普通模式只需一次批准，本会话完全访问时自动执行；expected 精确比较业务result，任一失败整体失败。cases 与旧式 tool/args 互斥。必须检查业务result，不得发布诊断版。进程不是操作系统沙箱。', required: ['id'], properties: { id, revision: { type: 'integer', minimum: 1 }, tool: { type: 'string' }, args: { type: 'object' },
      cases: { type: 'array', minItems: 1, items: { type: 'object', properties: { name: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object' }, expected: {} }, required: ['tool', 'args'], additionalProperties: false } } } },
    { name: 'plugin_import_install', title: '安装插件', description: '安装已预览的不可变导入作业，返回草稿。Remark 适配依赖安装禁用生命周期脚本。随后测试和发布。', required: ['jobId'], properties: { jobId: { type: 'string' } } },
  ]
  const mutations = specs.map(spec => createApprovedMutationTool({
    name: spec.name, displayName: spec.title, description: spec.description,
    parameters: { type: 'object', properties: spec.properties, required: spec.required, additionalProperties: false,
      ...(spec.name === 'plugin_create' ? { oneOf: [
        { required: ['templateId', 'id'], not: { anyOf: [{ required: ['manifest'] }, { required: ['files'] }] } },
        { required: ['manifest', 'files'], not: { anyOf: ['templateId', 'id', 'name', 'description'].map(key => ({ required: [key] })) } },
      ] } : {}),
    },
    async prepare(raw, ctx) {
      authorize(ctx)
      let input = z.record(z.unknown()).parse(raw)
      if (spec.name === 'plugin_create') input = resolvePluginCreateInput(input) as unknown as Record<string, unknown>
      if (spec.name === 'plugin_test' || spec.name === 'plugin_import_install') { const denied = extensionPolicy(ctx); if (denied) throw new Error(denied.output) }
      const record = spec.name === 'plugin_create' || spec.name === 'plugin_import_install' ? undefined : await service.get(ctx.tenantId, validatePluginId(input.id))
      if ((spec.name === 'plugin_update' || spec.name === 'plugin_publish') && record?.revision !== input.expectedRevision) throw new Error('插件版本已变化，请重新读取')
      if (spec.name === 'plugin_update') input = resolvePluginUpdateInput(input, record!) as unknown as Record<string, unknown>
      if (spec.name === 'plugin_set_enabled') z.boolean().parse(input.enabled)
      if (spec.name === 'plugin_test') {
        input.revision = z.number().int().positive().parse(input.revision ?? record?.revision)
        const snapshot = await service.snapshot(ctx.tenantId, String(input.id), Number(input.revision), { allowDraft: true })
        for (const example of testCases(input).cases) {
          const tool = snapshot.manifest.tools.find(tool => tool.name === example.tool)
          if (!tool) throw new Error('插件工具不存在：' + example.tool)
          validatePluginArguments(tool.inputSchema, example.args)
        }
      }
      const job = spec.name === 'plugin_import_install' ? await importer.getImport(ctx.tenantId, z.string().parse(input.jobId)) : undefined
      const preview = pluginMutationPreview(spec.name, spec.title, input, record,
        spec.name === 'plugin_create' || spec.name === 'plugin_update' ? input as unknown as CreatePluginInput : undefined, ctx)
      return { version: 1 as const, tenantId: ctx.tenantId, action: spec.name, input: JSON.parse(JSON.stringify(input)) as Record<string, unknown>,
        ...(record ? { expectedRevision: record.revision, expectedUpdatedAt: record.updatedAt } : {}),
        ...(preview === undefined ? {} : { preview }),
        ...(job ? { source: job.source, requirements: job.requirements } : {}) }
    },
    preview: operation => operation.preview ?? operation,
    async apply(operation, ctx) {
      authorize(ctx)
      if (operation.action !== spec.name) throw new Error('插件批准操作不匹配')
      const input = operation.input
      if (operation.expectedRevision !== undefined) {
        const current = await service.get(ctx.tenantId, String(input.id))
        if (current.revision !== operation.expectedRevision || current.updatedAt !== operation.expectedUpdatedAt) throw new Error('批准期间插件已变化，请重新发起操作')
      }
      let result: unknown
      switch (spec.name) {
        case 'plugin_create': result = await service.create(ctx.tenantId, { manifest: input.manifest, files: input.files } as CreatePluginInput); break
        case 'plugin_update': result = await service.update(ctx.tenantId, String(input.id), { manifest: input.manifest, files: input.files, expectedRevision: input.expectedRevision } as Parameters<PluginService['update']>[2]); break
        case 'plugin_publish': result = await service.publish(ctx.tenantId, String(input.id), Number(input.expectedRevision)); break
        case 'plugin_set_enabled': result = await service.setEnabled(ctx.tenantId, String(input.id), Boolean(input.enabled), operation.expectedRevision); break
        case 'plugin_delete': await service.remove(ctx.tenantId, String(input.id), operation.expectedRevision); result = { deleted: true, id: input.id }; break
        case 'plugin_test': {
          const denied = extensionPolicy(ctx); if (denied) return denied
          const snapshot = await service.snapshot(ctx.tenantId, String(input.id), Number(input.revision), { allowDraft: true })
          const examples = testCases(input)
          if (!examples.batched) { result = await runPlugin(snapshot, examples.cases[0].tool, examples.cases[0].args, { signal: ctx.signal, tenantId: ctx.tenantId }); break }
          const summary = await runPluginCases(snapshot, examples.cases, ctx)
          return { success: summary.failed === 0, output: JSON.stringify(summary), ...(summary.failed ? { error: `${summary.failed} 个插件测试用例失败，请检查业务结果后修复再发布` } : {}) }
        }
        case 'plugin_import_install': {
          const denied = extensionPolicy(ctx); if (denied) return denied
          result = await importer.installImport(ctx.tenantId, String(input.jobId), ctx.signal); break
        }
      }
      const resourceChange = spec.name === 'plugin_test' ? undefined : { kind: 'plugin', action: spec.name.slice(7), id: (result as { id?: string })?.id ?? input.id }
      const response = hasCompactPluginMutationResult(spec.name) ? pluginMutationResult(spec.name, result as PluginRecord, ctx) : ok(result)
      return { ...response, ...(resourceChange ? { metadata: { ...response.metadata, resourceChange } } : {}) }
    },
  }))
  const scaffold = createApprovedMutationTool({
    name: 'plugin_scaffold', displayName: '创建并验证插件',
    description: '从内置模板生成并测试完整工程。自定义开发优先带 directory（工作区内的新目录），返回 projectPath，可直接编辑并用开发模式打开，无需安装发布或复录模板。省略 directory 则创建安装草稿。plugin_get_template → plugin_scaffold 即可了解SDK并获得脚手架；只有模板已覆盖的需求可再 plugin_publish 完成，自定义功能必须继续实现与验证。自动执行内置案例，cases 可补充业务 result 断言；失败不创建工程。',
    parameters: { type: 'object', required: ['templateId', 'id'], additionalProperties: false, properties: {
      templateId: { type: 'string', enum: listPluginTemplates().map(template => template.id), description: '内置模板 ID。由 plugin_get_template 返回，不能填写路径或未知值。' },
      id: { ...id, description: '新插件 ID，与模板 ID 独立。' },
      name: { type: 'string', minLength: 1, maxLength: 120 },
      description: { type: 'string', minLength: 1, maxLength: 2000 },
      directory: { type: 'string', minLength: 1, maxLength: 4096, description: '可选：在当前会话工作区内生成可直接开发的完整本地工程，目标目录必须不存在、父目录必须已存在。返回 projectPath，可由本地开发模式打开；不同时安装草稿。省略时创建已测试安装草稿。' },
      cases: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false, required: ['tool', 'args'], properties: { name: { type: 'string', minLength: 1, maxLength: 200 }, tool: { type: 'string', minLength: 1 }, args: { type: 'object' }, expected: {} } } },
    } },
    async prepare(raw, ctx) {
      authorize(ctx)
      const denied = extensionPolicy(ctx); if (denied) throw new Error(denied.output)
      const parsed = z.object({ templateId: z.string().min(1).max(64), id: z.unknown(), name: z.string().trim().min(1).max(120).optional(), description: z.string().trim().min(1).max(2000).optional(), directory: z.string().min(1).max(4096).optional(), cases: z.array(testCaseSchema).min(1).optional() }).strict().parse(raw)
      const { cases: authoredCases, directory, ...templateArgs } = parsed
      const projectPath = directory === undefined ? undefined : scaffoldDirectory(ctx, directory)
      if (projectPath && (fs.existsSync(projectPath) || !fs.existsSync(path.dirname(projectPath)))) throw new PluginError('PLUGIN_EXISTS', '目标目录必须不存在，且父目录必须已存在', 409)
      const project = resolvePluginCreateInput(templateArgs)
      const cases = [...pluginProjectCases(project), ...authoredCases ?? []]
      for (const example of cases) {
        const tool = project.manifest.tools.find(item => item.name === example.tool)
        if (!tool) throw new PluginError('PLUGIN_TOOL', '插件模板工具不存在：' + example.tool)
        validatePluginArguments(tool.inputSchema, example.args)
      }
      return { version: 1 as const, tenantId: ctx.tenantId,
        input: { ...project, cases, ...(projectPath ? { projectPath } : {}) },
        preview: { action: 'plugin_scaffold', id: project.manifest.id, name: project.manifest.name, version: project.manifest.version,
          fileCount: Object.keys(project.files).length, totalBytes: Object.values(project.files).reduce((total, source) => total + Buffer.byteLength(source, 'utf8'), 0),
          tests: cases.map(example => ({ name: example.name, tool: example.tool })),
          ...(projectPath ? { projectPath } : {}), note: '批准后先在临时快照运行以上案例；全部通过才创建完整工程。' } }
    },
    preview: operation => operation.preview,
    async apply(operation, ctx) {
      authorize(ctx)
      const denied = extensionPolicy(ctx); if (denied) return denied
      const input = operation.input as CreatePluginInput & { cases: Array<z.infer<typeof testCaseSchema>>; projectPath?: string }
      const project = { manifest: input.manifest, files: input.files }
      const test = await testScaffoldInput(project, input.cases, ctx)
      if (test.failed) return { success: false, status: 'failed', output: JSON.stringify({ test }), error: `${test.failed} 个模板案例失败，未创建草稿` }
      const testSummary = { revision: test.revision, total: test.total, passed: test.passed, failed: test.failed }
      if (input.projectPath) {
        const projectPath = scaffoldDirectory(ctx, input.projectPath)
        if (projectPath !== input.projectPath) throw new PluginError('PLUGIN_CONFLICT', '批准期间工作区已变化，请重新创建工程', 409)
        writePluginProject(projectPath, project)
        return { success: true, output: JSON.stringify({ id: project.manifest.id, projectPath, test: testSummary,
          next: '在插件开发模式打开 projectPath，在源码上实现需求并刷新验证；完成后导入、测试、发布。' }), metadata: { resourceChange: { kind: 'plugin-project', action: 'scaffold', id: project.manifest.id, path: projectPath } } }
      }
      const created = await service.create(ctx.tenantId, project)
      const receipt = pluginMutationResult('plugin_create', created, ctx)
      const output = JSON.stringify({ plugin: JSON.parse(receipt.output), test: testSummary })
      return { ...receipt, output: output.length <= getToolOutputLimit(ctx.toolProfile, ctx) ? output : receipt.output,
        metadata: { ...receipt.metadata, test: testSummary, resourceChange: { kind: 'plugin', action: 'scaffold', id: created.id } } }
    },
  })
  const deliver = createApprovedMutationTool({
    name: 'plugin_deliver',
    displayName: '生成并交付插件',
    description: '原子完成「生成/更新 → 自动跑测试用例 → 发布并可选启用」的一次性审批闭环，输出对话内可立即打开或一键撤销的交付卡片。支持传 {templateId,id,name?,description?} 或自定义 {manifest,files}，可选 cases、mode("enable"|"draft")、grantedPermissions、allowAiAutoInvoke。测试用例任一失败时不落盘脏数据。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        templateId: { type: 'string', enum: listPluginTemplates().map(template => template.id) },
        id: { ...id },
        name: { type: 'string', minLength: 1, maxLength: 120 },
        description: { type: 'string', minLength: 1, maxLength: 2000 },
        manifest,
        files,
        cases: { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false, required: ['tool', 'args'], properties: { name: { type: 'string', minLength: 1, maxLength: 200 }, tool: { type: 'string', minLength: 1 }, args: { type: 'object' }, expected: {} } } },
        mode: { type: 'string', enum: ['draft', 'enable'], description: '默认 enable：测试全部通过后原子发布并启用；传 draft 仅保存为草稿。' },
        grantedPermissions: { type: 'array', items: { type: 'string' }, description: '可选：本次批准同步授予的清单内权限子集。' },
        allowAiAutoInvoke: { type: 'boolean', description: '可选：是否允许对话通过 load_tools 按需自动发现调用此插件。' },
      },
      oneOf: [
        { required: ['templateId', 'id'], not: { anyOf: [{ required: ['manifest'] }, { required: ['files'] }] } },
        { required: ['manifest', 'files'], not: { anyOf: ['templateId', 'id', 'name', 'description'].map(key => ({ required: [key] })) } },
      ],
    },
    async prepare(raw, ctx) {
      authorize(ctx)
      const denied = extensionPolicy(ctx); if (denied) throw new Error(denied.output)
      const input = z.record(z.unknown()).parse(raw)
      const mode = input.mode === 'draft' ? 'draft' : 'enable'
      const grantedPermissions = input.grantedPermissions === undefined ? undefined : z.array(z.string()).parse(input.grantedPermissions)
      const allowAiAutoInvoke = input.allowAiAutoInvoke === undefined ? undefined : z.boolean().parse(input.allowAiAutoInvoke)
      const authoredCases = input.cases === undefined ? [] : z.array(testCaseSchema).min(1).parse(input.cases)
      const createArgs: Record<string, unknown> = input.templateId
        ? { templateId: input.templateId, id: input.id, ...(input.name !== undefined ? { name: input.name } : {}), ...(input.description !== undefined ? { description: input.description } : {}) }
        : { manifest: input.manifest, files: input.files }
      const project = resolvePluginCreateInput(createArgs)
      const cases = [...(input.templateId ? pluginProjectCases(project) : []), ...authoredCases]
      for (const example of cases) {
        const tool = project.manifest.tools.find(item => item.name === example.tool)
        if (!tool) throw new PluginError('PLUGIN_TOOL', '插件工具不存在：' + example.tool)
        validatePluginArguments(tool.inputSchema, example.args)
      }
      let existing: PluginRecord | undefined
      try { existing = await service.get(ctx.tenantId, project.manifest.id) } catch { existing = undefined }
      return {
        version: 1 as const,
        tenantId: ctx.tenantId,
        action: 'plugin_deliver',
        input: { project, cases, mode, grantedPermissions, allowAiAutoInvoke },
        ...(existing ? { expectedRevision: existing.revision, expectedUpdatedAt: existing.updatedAt, previousPublishedRevision: existing.publishedRevision ?? null } : {}),
        preview: {
          action: 'plugin_deliver',
          id: project.manifest.id,
          name: project.manifest.name,
          version: project.manifest.version,
          description: project.manifest.description,
          mode,
          isUpgrade: Boolean(existing),
          ...(existing ? { existingVersion: existing.manifest.version, existingRevision: existing.revision } : {}),
          tools: project.manifest.tools.map(t => t.name),
          pages: (project.manifest.contributes?.pages ?? []).map(p => ({ id: p.id, title: p.title, kind: p.kind })),
          skills: (project.manifest.contributes?.skills ?? []).map(s => ({ id: s.id, title: s.title })),
          connectors: (project.manifest.contributes?.connectors ?? []).map(c => ({ id: c.id, title: c.title, url: c.url })),
          requestedPermissions: project.manifest.permissions?.requested ?? [],
          grantedPermissions: grantedPermissions ?? [],
          allowAiAutoInvoke: allowAiAutoInvoke ?? false,
          fileCount: Object.keys(project.files).length,
          tests: cases.map(example => ({ name: example.name ?? example.tool, tool: example.tool })),
        },
      }
    },
    preview: operation => operation.preview,
    async apply(operation, ctx) {
      authorize(ctx)
      const denied = extensionPolicy(ctx); if (denied) return denied
      const { project, cases, mode, grantedPermissions, allowAiAutoInvoke } = operation.input as {
        project: CreatePluginInput
        cases: Array<z.infer<typeof testCaseSchema>>
        mode: 'draft' | 'enable'
        grantedPermissions?: string[]
        allowAiAutoInvoke?: boolean
      }
      if (operation.expectedRevision !== undefined) {
        const current = await service.get(ctx.tenantId, project.manifest.id)
        if (current.revision !== operation.expectedRevision || current.updatedAt !== operation.expectedUpdatedAt) {
          throw new PluginError('PLUGIN_CONFLICT', '批准期间插件已变化，请重新发起交付', 409)
        }
      }
      let testSummary: { total: number; passed: number; failed: number } = { total: 0, passed: 0, failed: 0 }
      if (cases.length > 0) {
        const test = await testScaffoldInput(project, cases, ctx)
        if (test.failed > 0) {
          return { success: false, status: 'failed', output: JSON.stringify({ test }), error: `${test.failed} 个插件测试用例失败，未保存插件` }
        }
        testSummary = { total: test.total, passed: test.passed, failed: test.failed }
      }
      const createdNew = operation.expectedRevision === undefined
      const delivered = await service.installOrUpgradeAndPublish(ctx.tenantId, project, {
        mode,
        allowUpgrade: !createdNew,
        ...(grantedPermissions !== undefined ? { grantedPermissions: grantedPermissions as Parameters<PluginService['setPermissionGrants']>[2] } : {}),
        ...(allowAiAutoInvoke !== undefined ? { allowAiAutoInvoke } : {}),
      })
      const primaryPage = delivered.manifest.contributes?.pages?.[0]
      const card = {
        pluginId: delivered.id,
        name: delivered.name,
        version: delivered.manifest.version,
        description: delivered.description,
        revision: delivered.revision,
        publishedRevision: delivered.publishedRevision ?? null,
        enabled: delivered.enabled,
        primaryPageId: primaryPage?.id ?? null,
        primaryPageKind: primaryPage?.kind ?? null,
        tools: delivered.manifest.tools.map(t => t.name),
        testSummary,
        rollback: {
          createdNew,
          previousRevision: operation.expectedRevision ?? null,
          previousPublishedRevision: operation.previousPublishedRevision ?? null,
        },
      }
      const receipt = pluginMutationResult(createdNew ? 'plugin_create' : 'plugin_update', delivered, ctx)
      return {
        ...receipt,
        metadata: {
          ...receipt.metadata,
          test: testSummary,
          pluginDeliveryCard: card,
          resourceChange: { kind: 'plugin', action: createdNew ? 'deliver_create' : 'deliver_upgrade', id: delivered.id },
        },
      }
    },
  })
  return [
    ...(process.env.AETHER_PLUGIN_DELIVER_ENABLED === '0' ? [] : [deliver]),
    scaffold,
    { name: 'plugin_get_template', displayName: '插件工程模板', description: '只读发现标准模板和真实工程协议；大结果返回紧凑目录，不截断源码。无id发现模板，传id读模板；用section:manifest读精确清单JSON，section:file+file读原始源码，section:protocol+protocol读uiBridge/uiTheme/download等单字段，section:contributions读完整能力目录。分页返回content/offset/nextOffset/totalChars/revision，连续拼接content至nextOffset=null，续读携带同一revision；不要猜未读取的协议或源码。匹配模板时用plugin_scaffold({templateId:模板id,id:新插件id})直接生成并验证完整工程，不必逐文件读取或复录。desktop-timer不支持跨重启提醒。',
      parameters: { type: 'object', properties: { id: { type: 'string', description: '模板 ID：json-tool、markdown-report、time-calculator、currency-converter、desktop-timer；省略则发现模板及读取公共协议。' }, ...pluginReadProperties }, additionalProperties: false },
      async execute(raw, ctx) { try { authorize(ctx); return readPluginTemplate(raw, ctx) } catch (error) { return pluginReadFailure(error, ctx) } } },
    { name: 'plugin_list', displayName: '插件目录', description: '列出本租户插件，包括草稿、停用插件和发布版本；返回准确 globalToolNames/toolNameMap、selectionId 与 publishedSelectionId。selectionId 只对应当前已发布修订，草稿为null。发布不会自动扩大当前请求的工具范围。', parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute(_raw, ctx) { try { authorize(ctx); return ok({ plugins: (await service.list(ctx.tenantId)).map(pluginSummary) }) } catch (error) { return failure(error) } } },
    { name: 'plugin_get', displayName: '插件详情', description: '只读本租户插件；大结果返回文件目录与读取提示。编辑前用section:manifest读精确清单JSON、section:file+file读所需原始源码、section:metadata读准确globalToolNames/toolNameMap和发布选择ID。每页返回content/offset/nextOffset/totalChars/revision；连续拼接content至nextOffset=null，续读固定revision，版本变化明确报错。不能把目录当完整源码重写。section:protocol+protocol可读uiBridge/uiTheme/download等协议。小结果保持完整详情。', parameters: { type: 'object', properties: { id, ...pluginReadProperties }, required: ['id'], additionalProperties: false },
      async execute(raw, ctx) { try { authorize(ctx); return await readManagedPlugin(service, raw, ctx) } catch (error) { return pluginReadFailure(error, ctx) } } },
    { name: 'plugin_import_preview', displayName: '预览插件导入', description: '检查原生插件或GitHub Remark插件，不执行插件。支持 {type:"local",path}、{type:"zip",path或base64}、{type:"github",repository:"https://github.com/owner/repo",ref?,subdirectory?,format:"native"或"remark"}；原生包需要 aether-plugin.json。已生成本地工程时，传工程绝对路径预览后用 plugin_import_install(jobId) 安装，避免逐个读回并复录源码；随后 plugin_test、plugin_publish。返回jobId用于安装。',
      parameters: { type: 'object', required: ['type'], properties: { type: { type: 'string', enum: ['local', 'zip', 'github'] }, path: { type: 'string' }, base64: { type: 'string' }, repository: { type: 'string' }, ref: { type: 'string' }, subdirectory: { type: 'string' }, format: { type: 'string', enum: ['native', 'remark'] } } },
      async execute(raw, ctx) { try { authorize(ctx); const job = await importer.previewImport(ctx.tenantId, raw as PluginImportInput, ctx.signal); const { files: _files, ...summary } = job; return ok(summary) } catch (error) { return failure(error) } } },
    ...mutations,
  ]
}
