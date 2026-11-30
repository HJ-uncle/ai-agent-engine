/**
 * Project instructions injected into the system prompt.
 *
 * AE.md is the canonical Aether name.  The underlying resolver also supports
 * Codex-style AGENTS.md (and configured fallbacks) at each directory level so
 * one repository can share its existing engineering instructions with Aether.
 */
import { loadProjectInstructions } from './project-instructions.js'

/**
 * Read global and workspace instructions in a bounded, root-to-current-dir
 * chain.  The result is intentionally rebuilt per request so a user can edit
 * instructions without restarting the Engine.
 */
export function getProjectContextBlock(
  projectRoot: string = process.cwd(),
  workingDirectory: string = projectRoot,
): string {
  const result = loadProjectInstructions({ projectRoot, workingDirectory })
  if (!result.text) return ''
  return `## 项目上下文（AE.md / AGENTS.md）\n以下是本项目/本用户的分层说明上下文，回答与执行任务时请遵循其中的约定：\n\n${result.text}`
}
