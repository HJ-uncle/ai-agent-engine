import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { RepositoryProcessScope } from '../../../workspace/repository-process.js'
import type { RepositoryLeaseOwner } from '../../../workspace/repository-lease.js'
import {
  isPathInside,
  parseGitDirPointer,
  resolveCanonicalPath,
  verifyExternalLinkedWorktree,
  type ExternalCommonDirAuthorizer
} from '../../../workspace/git-worktree.js'

export interface GitWorkspace {
  base: string
  cwd: string
  repository?: { workTree: string; gitDir: string; commonDir?: string }
  assertBinding?: () => void
  processScope?: RepositoryProcessScope
  bindingResource?: RepositoryLeaseOwner['bindingLease']
  unavailable?: 'missing' | 'not-directory'
}

export interface ResolveGitWorkspaceOptions {
  allowExternalCommonDir?: ExternalCommonDirAuthorizer
}

async function bounded(base: string, target: string): Promise<string> {
  const resolved = await resolveCanonicalPath(path.resolve(target))
  if (!isPathInside(base, resolved)) throw new Error('Git repository points outside the current workspace')
  return resolved
}

async function optionalText(target: string): Promise<string | undefined> {
  try { return await fs.readFile(target, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}

async function validateObjectDirectory(base: string, target: string, visited: Set<string>): Promise<void> {
  const objects = await bounded(base, target)
  if (visited.has(objects)) return
  visited.add(objects)
  const alternatesFile = await bounded(base, path.join(objects, 'info', 'alternates'))
  const alternates = await optionalText(alternatesFile)
  for (const value of (alternates ?? '').split(/\r?\n/).filter(Boolean)) {
    // Git follows alternate chains recursively. Checking only the first hop
    // would let an internal object store delegate back to a different tenant.
    if (value.startsWith('"')) throw new Error('Quoted Git object alternates are not supported')
    await validateObjectDirectory(base, path.resolve(objects, value), visited)
  }
}

async function validateGitDirectoryEntries(boundary: string, directory: string, names: readonly string[]): Promise<void> {
  if (!(await fs.stat(directory)).isDirectory()) throw new Error('Git common directory is invalid')
  for (const name of names) {
    await bounded(boundary, path.join(directory, name))
  }
  await validateObjectDirectory(boundary, path.join(directory, 'objects'), new Set())
}

async function validateGitDirectory(base: string, gitDir: string): Promise<string> {
  if (!(await fs.stat(gitDir)).isDirectory()) throw new Error('Git directory is invalid')
  // Git follows these independently of cwd; a .git entry alone does not define
  // the repository boundary (linked worktrees share their common directory).
  const commonFile = await bounded(base, path.join(gitDir, 'commondir'))
  const common = await optionalText(commonFile)
  const commonDir = common === undefined ? gitDir : await bounded(base, path.resolve(gitDir, common.trim()))
  for (const directory of new Set([gitDir, commonDir])) {
    await validateGitDirectoryEntries(base, directory, ['HEAD', 'index', 'config', 'config.worktree', 'objects', 'refs'])
  }
  return commonDir
}

async function validateExternalWorktreeDirectories(gitDir: string, commonDir: string): Promise<void> {
  if (!(await fs.stat(gitDir)).isDirectory()) throw new Error('Git directory is invalid')
  await validateGitDirectoryEntries(gitDir, gitDir, ['HEAD', 'index', 'config', 'config.worktree', 'objects', 'refs', 'commondir', 'gitdir'])
  await validateGitDirectoryEntries(commonDir, commonDir, ['HEAD', 'index', 'config', 'config.worktree', 'objects', 'refs'])
}

export async function resolveGitWorkspace(basePath: string, cwdPath: string, options?: ResolveGitWorkspaceOptions): Promise<GitWorkspace> {
  const base = await resolveCanonicalPath(path.resolve(basePath))
  const cwd = await bounded(base, cwdPath)
  const workspace: GitWorkspace = { base, cwd }
  try {
    if (!(await fs.stat(cwd)).isDirectory()) return { ...workspace, unavailable: 'not-directory' }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...workspace, unavailable: 'missing' }
    throw error
  }
  // Do not ask Git to discover a repository: a private session commonly lives
  // below the engine checkout, whose .git is outside this session's authority.
  let candidate = cwd
  while (isPathInside(base, candidate)) {
    const marker = path.join(candidate, '.git')
    let stat
    try { stat = await fs.lstat(marker) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (stat) {
      const actualMarker = await bounded(base, marker)
      const actualStat = await fs.stat(actualMarker)
      if (actualStat.isDirectory()) {
        const commonDir = await validateGitDirectory(base, actualMarker)
        workspace.repository = { workTree: candidate, gitDir: actualMarker, commonDir }
        return workspace
      }
      const content = await fs.readFile(actualMarker, 'utf8')
      const pointer = parseGitDirPointer(content)
      if (!pointer) throw new Error('Git directory pointer is invalid')
      const rawGitDir = path.resolve(candidate, pointer)
      const resolvedGitDir = await resolveCanonicalPath(rawGitDir)
      if (isPathInside(base, resolvedGitDir)) {
        const commonDir = await validateGitDirectory(base, resolvedGitDir)
        workspace.repository = { workTree: candidate, gitDir: resolvedGitDir, commonDir }
        return workspace
      }
      const external = await verifyExternalLinkedWorktree(marker, rawGitDir, options?.allowExternalCommonDir)
      if (!external) throw new Error('Git repository points outside the current workspace')
      await validateExternalWorktreeDirectories(external.gitDir, external.commonDir)
      workspace.repository = { workTree: candidate, gitDir: external.gitDir, commonDir: external.commonDir }
      return workspace
    }
    if (candidate === base) break
    candidate = path.dirname(candidate)
  }
  return workspace
}

export function gitEnvironment(workspace: GitWorkspace): NodeJS.ProcessEnv {
  // Service launch environments may carry GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE,
  // alternates, or config injection. None may override an authenticated scope.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  env.GIT_CEILING_DIRECTORIES = path.dirname(workspace.base)
  return env
}

export function gitArguments(workspace: GitWorkspace, args: string[]): string[] {
  if (args[0] === 'clone') return ['-C', workspace.cwd, ...args]
  if (!workspace.repository) {
    if (args[0] === 'init') return ['-C', workspace.cwd, ...args]
    throw new Error('The current workspace is not a Git repository')
  }
  const { workTree, gitDir } = workspace.repository
  // Explicit work-tree also defeats a stored core.worktree pointing elsewhere.
  return ['-C', workspace.cwd, `--git-dir=${gitDir}`, `--work-tree=${workTree}`, ...args]
}

export async function resolveGitPath(workspace: GitWorkspace, relativePath: string): Promise<string> {
  return bounded(workspace.base, path.resolve(workspace.cwd, relativePath))
}

export async function resolveGitMetadataPath(workspace: GitWorkspace, name: string): Promise<string> {
  if (!workspace.repository) throw new Error('The current workspace is not a Git repository')
  if (!name || path.isAbsolute(name) || /[\\/]/.test(name) || name === '.' || name === '..') {
    throw new Error('Git metadata path is invalid')
  }
  const target = path.join(workspace.repository.gitDir, name)
  try {
    if ((await fs.lstat(target)).isSymbolicLink()) throw new Error('Git repository points outside the current workspace')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return bounded(workspace.repository.gitDir, target)
}

export async function resolveGitCloneSource(workspace: GitWorkspace, value: string): Promise<string> {
  if (!/^file:/i.test(value)) return value
  const url = new URL(value)
  if (url.hostname) throw new Error('File clone sources must be local paths inside the current workspace')
  const source = await bounded(workspace.base, fileURLToPath(url))
  return pathToFileURL(source).href
}
