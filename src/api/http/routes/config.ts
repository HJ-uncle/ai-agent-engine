import fs from 'node:fs'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { AETHER_CONFIG_CONTRACT, AETHER_CONFIG_JSON_SCHEMA } from '../../../core/config-contract.js'
import {
  AETHER_AGENT_ALLOWED_KEYS,
  AETHER_AGENTS_ALLOWED_KEYS,
  AETHER_CONFIG_ALLOWED_KEYS,
  AETHER_PROJECT_ALLOWED_KEYS,
  collectChangedStartupKeys,
  listAllowedFileConfigEnvKeys,
  sanitizeAetherConfigForRead,
  validateAetherConfigDocument,
  type EditableAetherConfigScope,
} from '../../../core/config-policy.js'
import { loadProjectInstructions } from '../../../core/project-instructions.js'
import { prepareRuntimeEnvironment, resolveRuntimeLaunchConfig, runtimeLaunchSummary } from '../../../core/runtime-profile.js'
import { loadConfiguredAgents } from '../../../core/subagent/project-agents.js'
import { projectSkillRoots } from '../../../skills/project-skills.js'
import { skillsRegistry } from '../../../skills/index.js'
import { listServers, resolveConfigReadPath, resolveGlobalConfigPath } from '../../../storage/mcp/mcp-config.js'
import { loadProjectPolicyRules } from '../../../security/project-rules.js'
import { workspaceManager } from '../../../workspace/index.js'
import { hasRoleAccess, requireRoles } from '../../../auth/guards.js'
import type { AuthContext } from '../../../auth/types.js'
import { runSerialized, writeJsonAtomic } from '../../../storage/models/file-store.js'
import { logger } from '../../../observability/index.js'
import { fail, success } from '../response.js'

/**
 * Authenticated configuration inspection for Desktop, CLI and Remote Engine.
 *
 * `/meta` intentionally stays a redacted discovery handshake.  This endpoint
 * is the protected, user-facing configuration entry: it exposes the effective
 * launch contract and instruction/resource provenance, but never returns
 * secrets or arbitrary environment variables. `includeInstructions=true` is
 * opt-in so a normal status refresh does not copy repository instructions into
 * logs/UI.
 */
export async function configRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/config/schema', async (_request, reply) => {
    return reply.type('application/schema+json; charset=utf-8').send(AETHER_CONFIG_JSON_SCHEMA)
  })

  fastify.get<{ Querystring: { includeInstructions?: string; sessionId?: string } }>('/config', async (request, reply) => {
    const tenantId = (request as any).authContext?.tenantId ?? 'default'
    const sessionId = request.query.sessionId?.trim() || undefined
    const sessionContext = sessionId ? { tenantId, sessionId } : undefined
    // A remote engine is process-scoped, but the user-facing contract is
    // session-scoped after the workspace picker has rebound a session. Resolve
    // the contract from that binding instead of accidentally reporting the
    // directory used to boot the daemon. Use a cloned environment: inspecting
    // another workspace must never mutate the live Engine bootstrap.
    const binding = sessionContext ? workspaceManager.bindingReadGuard(sessionContext) : undefined
    const launch = resolveRuntimeLaunchConfig({
      ...(binding ? { workspaceRoot: binding.snapshot.root } : {}),
      env: prepareRuntimeEnvironment(process.env),
    })
    const instructions = loadProjectInstructions({
      projectRoot: launch.workspaceRoot,
      workingDirectory: launch.workspaceRoot,
      maxBytes: launch.instructionPolicy.maxBytes,
      fallbackFilenames: launch.instructionPolicy.fallbackFilenames,
    })
    const includeInstructions = request.query.includeInstructions === 'true'
    const projectPolicy = loadProjectPolicyRules({ workspaceRoot: launch.workspaceRoot, projectConfigMode: launch.projectConfigMode })
    const configuredAgents = loadConfiguredAgents({ workspaceRoot: launch.workspaceRoot, globalDir: launch.globalDir, projectConfigMode: launch.projectConfigMode })
    const environmentSummary = launch.environmentSummary
    const environment = {
      // Keep the compact legacy names for existing Desktop clients while the
      // resolver-owned values/fields provide the complete machine contract.
      defaultSecurityMode: environmentSummary.values.DEFAULT_SECURITY_MODE ?? 'standard',
      osmMode: environmentSummary.values.OSM_MODE ?? 'balanced',
      skillsRootConfigured: Boolean(environmentSummary.values.SKILLS_ROOT),
      maxIterations: readOptionalInteger(environmentSummary.values.MAX_ITERATIONS),
      tokenBudget: readOptionalInteger(environmentSummary.values.TOKEN_BUDGET),
      contextWindowBudget: readOptionalInteger(environmentSummary.values.CONTEXT_WINDOW_BUDGET),
      historyMaxTokens: readOptionalInteger(environmentSummary.values.HISTORY_MAX_TOKENS),
      toolOutputMaxChars: readOptionalInteger(environmentSummary.values.TOOL_OUTPUT_MAX_CHARS),
      subagentEnabled: environmentSummary.values.SUBAGENT_ENABLED === undefined
        ? undefined
        : environmentSummary.values.SUBAGENT_ENABLED !== 'false',
      subagentDefaultModel: environmentSummary.values.SUBAGENT_DEFAULT_MODEL,
      subagentReasoningEffort: environmentSummary.values.SUBAGENT_REASONING_EFFORT,
      values: environmentSummary.values,
      fields: environmentSummary.fields,
      warnings: environmentSummary.warnings,
      diagnostics: environmentSummary.diagnostics,
    }

    // Resource discovery is request-scoped. This is important for a remote
    // Engine: switching a session from workspace A to B must not leave the
    // previous project's MCP or Skill list in the diagnostic response.
    const mcpServers = listServers(launch.workspaceRoot).map(server => ({
      id: server.id,
      name: server.name,
      enabled: server.enabled,
      transportType: server.transportType,
      scope: server.scope,
    }))
    const skills = skillsRegistry.getAllSkills(launch.workspaceRoot).map(skill => ({
      id: skill.id ?? skill.name,
      name: skill.name,
      enabled: skill.enabled,
      scope: skill.scope ?? (skill.builtin ? 'builtin' : 'project'),
      builtin: Boolean(skill.builtin),
      file: skill.skillMdPath,
    }))

    const data = {
      contract: AETHER_CONFIG_CONTRACT,
      launchContract: runtimeLaunchSummary(launch),
      workspace: {
        scope: sessionContext ? 'session' : 'engine',
        ...(sessionContext ? {
          sessionId,
          workspaceRoot: binding!.snapshot.root,
          bindingEpoch: binding!.snapshot.epoch,
          bound: workspaceManager.getBoundDirectory(sessionContext) !== null,
        } : { workspaceRoot: launch.workspaceRoot }),
      },
      effective: { environment },
      agents: {
        directory: configuredAgents.directory,
        userDirectory: configuredAgents.userDirectory,
        sources: configuredAgents.sources,
        items: configuredAgents.agents.map(agent => ({ id: agent.id, name: agent.name, description: agent.description, model: agent.model, reasoningEffort: agent.reasoningEffort, readOnly: agent.readOnly, skills: agent.skills, mcpServers: agent.mcpServers, knowledgeBases: agent.knowledgeBases, allowedTools: agent.allowedTools })),
      },
      policy: {
        mode: projectPolicy.mode,
        directory: projectPolicy.directory,
        sources: projectPolicy.sources,
        rules: projectPolicy.rules.map(rule => ({ name: rule.name, command: rule.command, ...(rule.commandPrefix ? { commandPrefix: rule.commandPrefix } : {}), ...(rule.commands?.length ? { commands: rule.commands } : {}), argPattern: rule.argPattern, ...(rule.justification ? { justification: rule.justification } : {}), ...(rule.match?.length ? { match: rule.match } : {}), ...(rule.notMatch?.length ? { notMatch: rule.notMatch } : {}), action: rule.action, priority: rule.priority, enabled: rule.enabled, description: rule.description, sourceFile: rule.sourceFile })),
      },
      instructions: {
        textBytes: Buffer.byteLength(instructions.text, 'utf8'),
        truncated: instructions.truncated,
        sources: instructions.sources,
        ...(includeInstructions ? { text: instructions.text } : {}),
      },
      resources: {
        mcp: {
          globalFile: resolveGlobalConfigPath(),
          projectFile: resolveConfigReadPath(launch.workspaceRoot),
          servers: mcpServers,
        },
        skills: {
          globalRoot: skillsRegistry.globalRootPath,
          projectRoots: projectSkillRoots(launch.workspaceRoot),
          items: skills,
        },
      },
    }
    // A config read may span project-file I/O. Do not return a mixed contract
    // if the user switched the workspace while it was being assembled.
    binding?.assertCurrent()
    return reply.send(success(data))
  })

  fastify.get<{ Querystring: { scope?: string; sessionId?: string } }>('/config/file', { preHandler: requireRoles('admin') }, async (request, reply) => {
    const scope = parseEditableScope(request.query.scope ?? 'user')
    if (!scope) {
      return reply.code(400).send(fail(400, 'scope must be "user" or "project"'))
    }
    const tenantId = (request as FastifyRequest & { authContext?: AuthContext }).authContext?.tenantId ?? 'default'
    const sessionId = request.query.sessionId?.trim() || undefined
    const sessionContext = sessionId ? { tenantId, sessionId } : undefined
    const binding = sessionContext ? workspaceManager.bindingReadGuard(sessionContext) : undefined
    const launch = resolveRuntimeLaunchConfig({
      ...(binding ? { workspaceRoot: binding.snapshot.root } : {}),
      env: prepareRuntimeEnvironment(process.env),
    })
    const targetFile = scope === 'project' ? launch.configFiles.project : launch.configFiles.user
    const fileState = readEditableConfigFile(targetFile)
    const canEdit = hasRoleAccess((request as FastifyRequest & { authContext?: AuthContext }).authContext, 'admin')
    binding?.assertCurrent()
    return reply.send(success({
      scope,
      file: targetFile,
      exists: fileState.exists,
      canEdit,
      projectConfigMode: launch.projectConfigMode,
      effective: scope === 'user' || launch.projectConfigMode === 'trusted',
      config: fileState.config,
      parseError: fileState.parseError,
      redactedEnvKeys: fileState.redactedEnvKeys,
      allowedKeys: scope === 'project' ? [...AETHER_PROJECT_ALLOWED_KEYS] : [...AETHER_CONFIG_ALLOWED_KEYS],
      allowedAgentKeys: [...AETHER_AGENT_ALLOWED_KEYS],
      allowedAgentsKeys: scope === 'project' ? [] : [...AETHER_AGENTS_ALLOWED_KEYS],
      allowedEnvKeys: listAllowedFileConfigEnvKeys(scope),
      diagnostics: launch.environmentSummary.diagnostics.filter(item => item.scope === scope),
    }))
  })

  fastify.put<{
    Body: {
      scope?: string
      sessionId?: string
      config?: unknown
      rawText?: string
    }
  }>('/config/file', { preHandler: requireRoles('admin') }, async (request, reply) => {
    const body = request.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send(fail(400, 'Request body must be a JSON object'))
    }
    const scope = parseEditableScope(body.scope)
    if (!scope) {
      return reply.code(400).send(fail(400, 'scope must be "user" or "project"'))
    }

    let candidate: unknown
    if (body.rawText !== undefined) {
      if (typeof body.rawText !== 'string') {
        return reply.code(400).send(fail(400, 'rawText must be a JSON string'))
      }
      const trimmed = body.rawText.trim()
      if (!trimmed) {
        candidate = {}
      } else {
        try {
          candidate = JSON.parse(trimmed) as unknown
        } catch {
          return reply.code(400).send(fail(400, 'JSON 语法无效，请检查括号、引号和逗号后重试。'))
        }
      }
    } else if (body.config !== undefined) {
      candidate = body.config
    } else {
      return reply.code(400).send(fail(400, 'Either config or rawText must be provided'))
    }

    const validation = validateAetherConfigDocument(scope, candidate)
    if (!validation.ok) {
      return reply.code(400).send(fail(400, validation.issues[0]?.message ?? 'Invalid aether.json content', {
        issues: validation.issues,
      }))
    }

    const tenantId = (request as FastifyRequest & { authContext?: AuthContext }).authContext?.tenantId ?? 'default'
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined
    const sessionContext = sessionId ? { tenantId, sessionId } : undefined
    const binding = sessionContext ? workspaceManager.bindingReadGuard(sessionContext) : undefined
    const launchBefore = resolveRuntimeLaunchConfig({
      ...(binding ? { workspaceRoot: binding.snapshot.root } : {}),
      env: prepareRuntimeEnvironment(process.env),
    })
    const targetFile = scope === 'project' ? launchBefore.configFiles.project : launchBefore.configFiles.user

    try {
      const result = await runSerialized(() => {
        binding?.assertCurrent()
        if (fs.existsSync(targetFile) && fs.lstatSync(targetFile).isSymbolicLink()) {
          throw new ConfigFileWriteError('拒绝写入符号链接目标，请直接编辑实际配置文件。')
        }
        const previous = readEditableConfigFile(targetFile)
        const previousDoc = previous.exists && !previous.parseError ? previous.config : null
        const changed = !previous.exists || previous.parseError !== null || JSON.stringify(previousDoc) !== JSON.stringify(validation.value)
        const changedStartupKeys = collectChangedStartupKeys(previousDoc, validation.value)
        writeJsonAtomic(targetFile, validation.value)
        return { changed, changedStartupKeys }
      })

      const launchAfter = resolveRuntimeLaunchConfig({
        ...(binding ? { workspaceRoot: binding.snapshot.root } : {}),
        env: prepareRuntimeEnvironment(process.env),
      })
      binding?.assertCurrent()

      logger.info({
        scope,
        file: targetFile,
        changed: result.changed,
        startupKeys: result.changedStartupKeys,
      }, 'config: updated aether.json')

      return reply.send(success({
        scope,
        file: targetFile,
        exists: true,
        canEdit: true,
        projectConfigMode: launchAfter.projectConfigMode,
        effective: scope === 'user' || launchAfter.projectConfigMode === 'trusted',
        config: validation.value,
        parseError: null,
        redactedEnvKeys: [],
        changed: result.changed,
        requiresRestart: result.changed,
        restartKeys: result.changedStartupKeys,
        diagnostics: launchAfter.environmentSummary.diagnostics.filter(item => item.scope === scope),
      }))
    } catch (error) {
      if (error instanceof ConfigFileWriteError) {
        return reply.code(400).send(fail(400, error.message))
      }
      logger.error({ scope, file: targetFile, err: error instanceof Error ? error.message : String(error) }, 'config: failed to write aether.json')
      return reply.code(500).send(fail(500, '写入 aether.json 失败，请检查文件权限。'))
    }
  })
}

class ConfigFileWriteError extends Error {}

function parseEditableScope(value: unknown): EditableAetherConfigScope | null {
  if (value === 'user' || value === 'project') return value
  return null
}

function readEditableConfigFile(file: string): {
  exists: boolean
  config: Record<string, unknown>
  parseError: string | null
  redactedEnvKeys: string[]
} {
  if (!fs.existsSync(file)) {
    return { exists: false, config: {}, parseError: null, redactedEnvKeys: [] }
  }
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
  } catch {
    return {
      exists: true,
      config: {},
      parseError: '文件不是有效的 JSON，修复并保存后将覆盖原内容。',
      redactedEnvKeys: [],
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      exists: true,
      config: {},
      parseError: 'aether.json 顶层必须是 JSON 对象。',
      redactedEnvKeys: [],
    }
  }
  const { config, redactedEnvKeys } = sanitizeAetherConfigForRead(raw as Record<string, unknown>)
  return { exists: true, config, parseError: null, redactedEnvKeys }
}

function readOptionalInteger(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}
