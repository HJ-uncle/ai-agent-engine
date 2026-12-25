import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentContext, PendingAction } from '../core/agent-context/types.js'
import { resolveWindowsExecutable } from '../core/command-jobs/launch-plan.js'

// The UI describes this exact list. This is a distinct user choice, never a
// command prefix, a model argument or an entry in the session allow-list.
export const APPROVE_NPM_BUILD = 'approved_npm_build'
const scripts = new Set(['build', 'docs:check', 'docs:review'])

export function offersNpmBuildApproval(tool: string, action?: PendingAction): boolean {
  return tool === 'execute_cmd' && action?.type === 'confirm_command' &&
    action.policyCategory === 'sandbox_escalation' && action.guardianEligible === false &&
    typeof action.npmBuildScope === 'string' && /^[a-f0-9]{64}$/.test(action.npmBuildScope)
}

/** Bind permission to a single root turn, workspace binding, npm entry point and
 * manifest. This does NOT make the scripts or their dependencies safe to run. */
export function npmBuildIdentity(ctx: AgentContext, binding: { root: string; epoch: string }, input: {
  command: string; args?: string[]; cwd?: string; background?: boolean; interactive?: boolean; pty?: boolean
}): { scope: string; executable: string } | undefined {
  if (process.platform !== 'win32' || process.env.AETHER_DESKTOP_OWNED !== '1' || process.env.AUTH_ENABLED !== 'false' ||
    ctx.managementPrincipal?.method !== 'none' || !ctx.rootRunId || !ctx.turnId || ctx.parentSessionId ||
    ctx.rootSessionId !== ctx.sessionId || ctx.ignoreSessionCommandApproval ||
    input.background || input.interactive || input.pty || !/^(npm|npm\.cmd)$/i.test(input.command) ||
    input.args?.length !== 2 || input.args[0] !== 'run' || !scripts.has(input.args[1])) return
  const root = fs.realpathSync(binding.root)
  if (path.resolve(binding.root, input.cwd ?? '.') !== binding.root) return
  const resolved = resolveWindowsExecutable(input.command, root, process.env)
  if (!resolved || path.basename(resolved).toLowerCase() !== 'npm.cmd') return
  const executable = fs.realpathSync(resolved)
  const relative = path.relative(root, executable)
  if (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep)) return
  const manifest = path.join(root, 'package.json')
  const stat = fs.lstatSync(manifest)
  if (!stat.isFile() || stat.size > 1024 * 1024) return
  const contents = fs.readFileSync(manifest, 'utf8')
  if (typeof JSON.parse(contents)?.scripts?.[input.args[1]] !== 'string') return
  const scope = createHash('sha256').update(JSON.stringify([ctx.tenantId, ctx.sessionId, ctx.rootRunId, ctx.turnId,
    root, binding.epoch, executable, ...scripts])).update(contents).digest('hex')
  return { scope, executable }
}
