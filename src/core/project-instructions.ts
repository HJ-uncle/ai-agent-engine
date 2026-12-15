/**
 * Layered project instructions, inspired by Codex's AGENTS.md discovery.
 *
 * Aether keeps AE.md as its canonical name, but accepts a small, explicitly
 * configured fallback list so repositories that already use AGENTS.md or
 * CLAUDE.md do not need a duplicate copy.  One file is selected per directory;
 * files are merged from the user layer and the workspace root toward the
 * active working directory.
 */
import fs from 'node:fs'
import path from 'node:path'
import { getUserAetherDir } from './aether-config.js'
import { DEFAULT_PROJECT_DOC_FALLBACK_FILENAMES, DEFAULT_PROJECT_DOC_MAX_BYTES, resolveRuntimeInstructionPolicy } from './runtime-profile.js'
import { legacyProjectDataPath, projectDataPath } from './project-storage.js'

export type ProjectInstructionScope = 'user' | 'project'

export interface ProjectInstructionSource {
  file: string
  scope: ProjectInstructionScope
  directory: string
  bytes: number
  truncated: boolean
}

export interface ProjectInstructionResult {
  text: string
  sources: ProjectInstructionSource[]
  truncated: boolean
}

export interface ProjectInstructionOptions {
  projectRoot?: string
  workingDirectory?: string
  maxBytes?: number
  fallbackFilenames?: readonly string[]
  userDir?: string
}

function isInside(base: string, target: string): boolean {
  const relative = path.relative(base, target)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

function safeFilename(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,128}\.md$/i.test(value.trim())
}

function normalizeFallbacks(value: readonly string[] | undefined): string[] {
  const values = value?.filter(safeFilename).map(value => value.trim())
  return values?.length ? [...new Set(values)] : [...DEFAULT_PROJECT_DOC_FALLBACK_FILENAMES]
}

function instructionNames(fallbacks: readonly string[]): string[] {
  const names = ['AE.override.md', 'AE.md']
  for (const fallback of fallbacks) {
    const base = fallback.replace(/\.md$/i, '')
    names.push(`${base}.override.md`, fallback)
  }
  return names
}

function readText(file: string): string | null {
  try {
    const content = fs.readFileSync(file, 'utf8').trim()
    return content || null
  } catch {
    return null
  }
}

function selectInstruction(directory: string, names: readonly string[]): { file: string; content: string } | null {
  for (const name of names) {
    const file = path.join(directory, name)
    const content = readText(file)
    if (content) return { file, content }
  }
  return null
}

function truncateUtf8(value: string, maxBytes: number): { text: string; bytes: number; truncated: boolean } {
  const buffer = Buffer.from(value, 'utf8')
  if (buffer.byteLength <= maxBytes) return { text: value, bytes: buffer.byteLength, truncated: false }
  const text = buffer.subarray(0, maxBytes).toString('utf8')
  return { text, bytes: Buffer.byteLength(text, 'utf8'), truncated: true }
}

function directoryChain(projectRoot: string, workingDirectory: string): string[] {
  const root = path.resolve(projectRoot)
  const requested = path.resolve(workingDirectory)
  const cwd = isInside(root, requested) ? requested : root
  const chain: string[] = []
  let current = cwd
  while (true) {
    chain.unshift(current)
    if (current === root) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return chain
}

/**
 * Resolve instruction files without treating arbitrary project data as a
 * second configuration database.  The resolver is read-only and bounded by a
 * byte budget so a repository cannot consume the whole prompt window.
 */
export function loadProjectInstructions(options: ProjectInstructionOptions = {}): ProjectInstructionResult {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd())
  const policy = resolveRuntimeInstructionPolicy(process.env)
  const maxBytes = Math.min(Math.max(options.maxBytes ?? policy.maxBytes ?? DEFAULT_PROJECT_DOC_MAX_BYTES, 1), 1024 * 1024)
  const fallbackFilenames = normalizeFallbacks(options.fallbackFilenames ?? policy.fallbackFilenames)
  const names = instructionNames(fallbackFilenames)
  const userDir = path.resolve(options.userDir ?? getUserAetherDir())
  const workingDirectory = path.resolve(options.workingDirectory ?? projectRoot)
  const selected: Array<{ file: string; scope: ProjectInstructionScope; directory: string; content: string }> = []

  const user = selectInstruction(userDir, names)
  if (user) selected.push({ ...user, scope: 'user', directory: userDir })

  const canonicalProject = projectDataPath(projectRoot, 'AE.md')
  const legacyProject = legacyProjectDataPath(projectRoot, 'AE.md')
  const canonicalExists = fs.existsSync(canonicalProject)
  // `.ae/AE.md` is Aether's project-local canonical document. It is an
  // additional project layer, not a reason to discard root AGENTS.md or a
  // nested override. When the canonical file has content, legacy root-level
  // AE.md is not revived; when it exists but is empty, it carries no
  // instructions and root AE.md remains a valid fallback.
  if (canonicalExists) {
    const canonical = selectInstruction(path.dirname(canonicalProject), ['AE.override.md', 'AE.md'])
    if (canonical) selected.push({ file: canonical.file, scope: 'project', directory: path.dirname(canonical.file), content: canonical.content })
    // An existing but empty `.ae/AE.md` carries no instructions; keep the
    // canonical layer alive without hiding a root-level AE.md fallback.
    const rootNames = canonical ? names.filter(name => name !== 'AE.override.md' && name !== 'AE.md') : names
    const rootSelection = selectInstruction(projectRoot, rootNames)
    if (rootSelection) selected.push({ ...rootSelection, scope: 'project', directory: projectRoot })
  } else {
    const legacyContent = readText(legacyProject)
    if (legacyContent) selected.push({ file: legacyProject, scope: 'project', directory: path.dirname(legacyProject), content: legacyContent })
    const rootSelection = selectInstruction(projectRoot, names)
    if (rootSelection) selected.push({ ...rootSelection, scope: 'project', directory: projectRoot })
  }

  // The root is already represented by the canonical/legacy selection above.
  // For nested levels, select one instruction file per directory, nearest last.
  for (const directory of directoryChain(projectRoot, workingDirectory).slice(1)) {
    const instruction = selectInstruction(directory, names)
    if (instruction) selected.push({ ...instruction, scope: 'project', directory })
  }

  const sources: ProjectInstructionSource[] = []
  const sections: string[] = []
  let remaining = maxBytes
  let truncated = false
  for (const item of selected) {
    if (remaining <= 0) { truncated = true; break }
    const bounded = truncateUtf8(item.content, remaining)
    const label = item.scope === 'user' ? 'user' : 'project'
    sections.push(`### 项目指令 (${label}: ${path.relative(projectRoot, item.file).replace(/\\/g, '/') || path.basename(item.file)})\n${bounded.text}`)
    sources.push({ file: item.file, scope: item.scope, directory: item.directory, bytes: bounded.bytes, truncated: bounded.truncated })
    remaining -= bounded.bytes
    if (bounded.truncated) { truncated = true; break }
  }

  return { text: sections.join('\n\n'), sources, truncated }
}
