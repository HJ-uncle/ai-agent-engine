import type { FastifyInstance } from 'fastify'
import { AETHER_CONFIG_CONTRACT, AETHER_CONFIG_JSON_SCHEMA } from '../../../core/config-contract.js'
import { loadProjectInstructions } from '../../../core/project-instructions.js'
import { prepareRuntimeEnvironment, resolveRuntimeLaunchConfig, runtimeLaunchSummary } from '../../../core/runtime-profile.js'
import { loadConfiguredAgents } from '../../../core/subagent/project-agents.js'
import { projectSkillRoots } from '../../../skills/project-skills.js'
import { skillsRegistry } from '../../../skills/index.js'
import { listServers, resolveConfigReadPath, resolveGlobalConfigPath } from '../../../storage/mcp/mcp-config.js'
import { loadProjectPolicyRules } from '../../../security/project-rules.js'
import { workspaceManager } from '../../../workspace/index.js'
import { success } from '../response.js'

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
}

function readOptionalInteger(value: string | undefined): number | null {
  if (value === undefined || value.trim() === '') return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}
