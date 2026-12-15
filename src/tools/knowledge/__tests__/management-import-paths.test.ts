import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../core/agent-context/index.js'
import { clearSecurityMode, setSecurityMode } from '../../../security/policy-engine.js'
import * as database from '../../../storage/sqlite/db.js'
import * as repository from '../../../storage/knowledge/kb-repo.js'
import { knowledgeFixture } from '../../../storage/knowledge/__tests__/fixture.js'
import { workspaceManager } from '../../../workspace/index.js'
import { createKnowledgeManagementTools } from '../management-tools.js'

let fixture: ReturnType<typeof knowledgeFixture>
let primary: string
let secondary: string
let outside: string
let baseId: string
const tools = createKnowledgeManagementTools()
const importTool = tools.find(tool => tool.name === 'knowledge_import')!

const makeCtx = (overrides: Partial<AgentContext> = {}): AgentContext => ({
  tenantId: 'default',
  sessionId: `kb-import-${path.basename(fixture.root)}`,
  cwd: primary,
  projectRoot: primary,
  workspaceDir: primary,
  workspacePaths: [primary],
  managementPrincipal: { tenantId: 'default', method: 'none' },
  managementKnowledgeScope: null,
  ...overrides,
}) as AgentContext

beforeEach(async () => {
  fixture = knowledgeFixture()
  vi.spyOn(database, 'getDb').mockReturnValue(fixture.db)
  primary = path.join(fixture.root, 'primary')
  secondary = path.join(fixture.root, 'secondary')
  outside = fs.mkdtempSync(path.join(path.dirname(fixture.root), 'kb-import-outside-'))
  fs.mkdirSync(primary, { recursive: true })
  fs.mkdirSync(secondary, { recursive: true })
  const base = await repository.createKnowledgeBase('default', 'Import Path Test KB')
  baseId = base.id
})

afterEach(async () => {
  clearSecurityMode('default', `kb-import-${path.basename(fixture.root)}`)
  vi.restoreAllMocks()
  fs.rmSync(outside, { recursive: true, force: true })
  await fixture.close()
})

describe('knowledge_import workspace path policy', () => {
  it('rejects a file outside bound workspaces in safe mode', async () => {
    const outsideFile = path.join(outside, 'external.md')
    fs.writeFileSync(outsideFile, '# External doc\n', 'utf8')
    const ctx = makeCtx()
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'safe')
    workspaceManager.bind(ctx, primary)

    const result = await importTool.preflight!({ knowledgeBaseId: baseId, path: outsideFile }, ctx)
    expect(result).toBeDefined()
    expect(result!.success).toBe(false)
    expect(result!.output).toContain('outside any bound workspace')
  })

  it('allows a valid absolute path outside the workspace in standard mode', async () => {
    const outsideFile = path.join(outside, 'reference.md')
    fs.writeFileSync(outsideFile, '# Reference doc\n', 'utf8')
    const ctx = makeCtx()
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'standard')
    workspaceManager.bind(ctx, primary)

    const result = await importTool.preflight!({ knowledgeBaseId: baseId, path: outsideFile }, ctx)
    expect(result).toBeDefined()
    expect(result!.needsConfirmation).toBe(true)
    expect(result!.pendingAction).toMatchObject({ type: 'knowledge_import' })
  })

  it('allows a file inside a secondary bound workspace in safe mode', async () => {
    const secondaryFile = path.join(secondary, 'notes.md')
    fs.writeFileSync(secondaryFile, '# Secondary workspace doc\n', 'utf8')
    const ctx = makeCtx({ workspacePaths: [primary, secondary] })
    setSecurityMode(ctx.tenantId, ctx.sessionId, 'safe')
    workspaceManager.bind(ctx, primary)

    const result = await importTool.preflight!({ knowledgeBaseId: baseId, path: secondaryFile }, ctx)
    expect(result).toBeDefined()
    expect(result!.needsConfirmation).toBe(true)
    expect(result!.pendingAction).toMatchObject({ type: 'knowledge_import' })
  })
})
