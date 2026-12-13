import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export interface ExternalLinkedWorktree {
  gitDir: string
  commonDir: string
}

export type ExternalCommonDirAuthorizer = (commonDir: string) => boolean

export function isPathInside(base: string, target: string): boolean {
  const relative = path.relative(base, target)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))
}

export function isSamePath(left: string, right: string): boolean {
  return path.relative(left, right) === ''
}

export function resolveCanonicalPathSync(target: string): string {
  try { return fs.realpathSync(target) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = path.dirname(target)
    if (parent === target) return target
    return path.join(resolveCanonicalPathSync(parent), path.basename(target))
  }
}

export async function resolveCanonicalPath(target: string): Promise<string> {
  try { return await fsp.realpath(target) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const parent = path.dirname(target)
    if (parent === target) return target
    return path.join(await resolveCanonicalPath(parent), path.basename(target))
  }
}

const MAX_POINTER_BYTES = 8192

export function parseGitDirPointer(content: string): string | undefined {
  const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(content)
  return match?.[1]
}

function isDirectChildDirectory(parentDir: string, childDir: string): boolean {
  const relative = path.relative(parentDir, childDir)
  return relative.length > 0
    && !path.isAbsolute(relative)
    && relative !== '.'
    && relative !== '..'
    && !relative.includes(path.sep)
    && !relative.includes('/')
    && isSamePath(path.dirname(childDir), parentDir)
}

/**
 * Verify that an external `.git` pointer belongs to a genuine Git linked
 * worktree rather than a one-way forged pointer:
 * 1. `<workTree>/.git` is a regular file (not a symlink).
 * 2. `<gitDir>` is a real non-symlink directory located directly under
 *    `<commonDir>/worktrees/<name>`.
 * 3. `<gitDir>/commondir` and `<gitDir>/gitdir` are regular non-symlink files.
 * 4. `<gitDir>/gitdir` resolves back to the exact canonical `<workTree>/.git`.
 * 5. The caller's directory policy authorizes `<commonDir>`.
 */
export function verifyExternalLinkedWorktreeSync(
  markerPath: string,
  rawGitDir: string,
  allowExternalCommonDir?: ExternalCommonDirAuthorizer
): ExternalLinkedWorktree | undefined {
  if (!allowExternalCommonDir) return undefined
  let markerStat: fs.Stats
  try { markerStat = fs.lstatSync(markerPath) } catch { return undefined }
  if (markerStat.isSymbolicLink() || !markerStat.isFile() || markerStat.size > MAX_POINTER_BYTES) return undefined
  const canonicalMarker = fs.realpathSync(markerPath)

  const resolvedRawGitDir = path.resolve(rawGitDir)
  let gitDirLstat: fs.Stats
  try { gitDirLstat = fs.lstatSync(resolvedRawGitDir) } catch { return undefined }
  if (gitDirLstat.isSymbolicLink() || !gitDirLstat.isDirectory()) return undefined
  const gitDir = fs.realpathSync(resolvedRawGitDir)

  const commonFilePath = path.join(gitDir, 'commondir')
  let commonFileLstat: fs.Stats
  try { commonFileLstat = fs.lstatSync(commonFilePath) } catch { return undefined }
  if (commonFileLstat.isSymbolicLink() || !commonFileLstat.isFile() || commonFileLstat.size > MAX_POINTER_BYTES) return undefined
  const commonText = fs.readFileSync(commonFilePath, 'utf8').trim()
  if (!commonText) return undefined

  const resolvedCommonPath = path.resolve(gitDir, commonText)
  let commonLstat: fs.Stats
  try { commonLstat = fs.lstatSync(resolvedCommonPath) } catch { return undefined }
  if (commonLstat.isSymbolicLink() || !commonLstat.isDirectory()) return undefined
  const commonDir = fs.realpathSync(resolvedCommonPath)

  const worktreesDirPath = path.join(commonDir, 'worktrees')
  let worktreesLstat: fs.Stats
  try { worktreesLstat = fs.lstatSync(worktreesDirPath) } catch { return undefined }
  if (worktreesLstat.isSymbolicLink() || !worktreesLstat.isDirectory()) return undefined
  const worktreesDir = fs.realpathSync(worktreesDirPath)
  if (!isPathInside(commonDir, worktreesDir) || !isDirectChildDirectory(worktreesDir, gitDir)) return undefined

  const backPointerFile = path.join(gitDir, 'gitdir')
  let backPointerLstat: fs.Stats
  try { backPointerLstat = fs.lstatSync(backPointerFile) } catch { return undefined }
  if (backPointerLstat.isSymbolicLink() || !backPointerLstat.isFile() || backPointerLstat.size > MAX_POINTER_BYTES) return undefined
  const backPointerText = fs.readFileSync(backPointerFile, 'utf8').trim()
  if (!backPointerText) return undefined

  let backPointer: string
  try { backPointer = fs.realpathSync(path.resolve(gitDir, backPointerText)) } catch { return undefined }
  if (!isSamePath(backPointer, canonicalMarker)) return undefined

  if (!allowExternalCommonDir(commonDir)) return undefined
  return { gitDir, commonDir }
}

export async function verifyExternalLinkedWorktree(
  markerPath: string,
  rawGitDir: string,
  allowExternalCommonDir?: ExternalCommonDirAuthorizer
): Promise<ExternalLinkedWorktree | undefined> {
  if (!allowExternalCommonDir) return undefined
  let markerStat: fs.Stats
  try { markerStat = await fsp.lstat(markerPath) } catch { return undefined }
  if (markerStat.isSymbolicLink() || !markerStat.isFile() || markerStat.size > MAX_POINTER_BYTES) return undefined
  const canonicalMarker = await fsp.realpath(markerPath)

  const resolvedRawGitDir = path.resolve(rawGitDir)
  let gitDirLstat: fs.Stats
  try { gitDirLstat = await fsp.lstat(resolvedRawGitDir) } catch { return undefined }
  if (gitDirLstat.isSymbolicLink() || !gitDirLstat.isDirectory()) return undefined
  const gitDir = await fsp.realpath(resolvedRawGitDir)

  const commonFilePath = path.join(gitDir, 'commondir')
  let commonFileLstat: fs.Stats
  try { commonFileLstat = await fsp.lstat(commonFilePath) } catch { return undefined }
  if (commonFileLstat.isSymbolicLink() || !commonFileLstat.isFile() || commonFileLstat.size > MAX_POINTER_BYTES) return undefined
  const commonText = (await fsp.readFile(commonFilePath, 'utf8')).trim()
  if (!commonText) return undefined

  const resolvedCommonPath = path.resolve(gitDir, commonText)
  let commonLstat: fs.Stats
  try { commonLstat = await fsp.lstat(resolvedCommonPath) } catch { return undefined }
  if (commonLstat.isSymbolicLink() || !commonLstat.isDirectory()) return undefined
  const commonDir = await fsp.realpath(resolvedCommonPath)

  const worktreesDirPath = path.join(commonDir, 'worktrees')
  let worktreesLstat: fs.Stats
  try { worktreesLstat = await fsp.lstat(worktreesDirPath) } catch { return undefined }
  if (worktreesLstat.isSymbolicLink() || !worktreesLstat.isDirectory()) return undefined
  const worktreesDir = await fsp.realpath(worktreesDirPath)
  if (!isPathInside(commonDir, worktreesDir) || !isDirectChildDirectory(worktreesDir, gitDir)) return undefined

  const backPointerFile = path.join(gitDir, 'gitdir')
  let backPointerLstat: fs.Stats
  try { backPointerLstat = await fsp.lstat(backPointerFile) } catch { return undefined }
  if (backPointerLstat.isSymbolicLink() || !backPointerLstat.isFile() || backPointerLstat.size > MAX_POINTER_BYTES) return undefined
  const backPointerText = (await fsp.readFile(backPointerFile, 'utf8')).trim()
  if (!backPointerText) return undefined

  let backPointer: string
  try { backPointer = await fsp.realpath(path.resolve(gitDir, backPointerText)) } catch { return undefined }
  if (!isSamePath(backPointer, canonicalMarker)) return undefined

  if (!allowExternalCommonDir(commonDir)) return undefined
  return { gitDir, commonDir }
}
