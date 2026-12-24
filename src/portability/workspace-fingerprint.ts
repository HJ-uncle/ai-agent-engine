import fs from 'node:fs'
import path from 'node:path'
import { sha256Hex } from './storage-paths.js'
import type {
  ImportInspectOptions,
  SessionBundleManifest,
  WorkspaceReferenceMetadata,
  WorkspaceResolutionPlan,
} from './types.js'

export const DEFAULT_WORKSPACE_EXCLUDES: readonly string[] = [
  '.git/',
  'node_modules/',
  '.next/',
  '.nuxt/',
  'dist/',
  'dist-bundle/',
  'build/',
  'out/',
  '.cache/',
  '.e2e-tmp/',
  '.tmp/',
  '__pycache__/',
  '.venv/',
  'venv/',
  'target/',
  '*.recovery.lock',
]

export const SENSITIVE_WORKSPACE_EXCLUDES: readonly string[] = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa',
  'id_ed25519',
  '.npmrc',
  'secrets/',
]

export interface ScannedWorkspaceFile {
  relativePosixPath: string
  absolutePath: string
  size: number
  mtimeMs: number
}

export interface WorkspaceScanResult {
  files: ScannedWorkspaceFile[]
  fileCount: number
  totalBytes: number
  directoryDigest: string
  gitRemote?: string
  gitHeadCommit?: string
  excludedRules: string[]
}

/**
 * Pure-FS Git metadata probe (no child process spawn, < 2ms).
 */
export function readGitMetadataFast(workspaceDir: string): { gitRemote?: string; gitHeadCommit?: string } {
  const gitEntry = path.join(workspaceDir, '.git')
  let gitDir = gitEntry
  try {
    const stat = fs.lstatSync(gitEntry)
    if (stat.isFile()) {
      const content = fs.readFileSync(gitEntry, 'utf8').trim()
      const match = /^gitdir:\s*(.+)$/i.exec(content)
      if (!match) return {}
      gitDir = path.resolve(workspaceDir, match[1].trim())
    } else if (!stat.isDirectory()) {
      return {}
    }
  } catch {
    return {}
  }

  let gitHeadCommit: string | undefined
  try {
    const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    if (headRaw.startsWith('ref:')) {
      const refPath = headRaw.slice(4).trim()
      const refFile = path.join(gitDir, ...refPath.split('/'))
      if (fs.existsSync(refFile)) {
        gitHeadCommit = fs.readFileSync(refFile, 'utf8').trim()
      } else {
        const packed = path.join(gitDir, 'packed-refs')
        if (fs.existsSync(packed)) {
          const line = fs.readFileSync(packed, 'utf8')
            .split(/\r?\n/)
            .find(l => l.endsWith(` ${refPath}`) && !l.startsWith('#'))
          if (line) gitHeadCommit = line.split(' ')[0]
        }
      }
    } else if (/^[a-f0-9]{7,40}$/i.test(headRaw)) {
      gitHeadCommit = headRaw
    }
  } catch {
    /* ignore */
  }

  let gitRemote: string | undefined
  try {
    const config = fs.readFileSync(path.join(gitDir, 'config'), 'utf8')
    const originBlock = /\[remote\s+"origin"\]([\s\S]*?)(?=\n\[|$)/.exec(config)
    const block = originBlock?.[1] ?? config
    const urlMatch = /^\s*url\s*=\s*(.+)$/m.exec(block)
    if (urlMatch) {
      // Strip embedded credentials like https://user:token@github.com/...
      gitRemote = urlMatch[1].trim().replace(/^(https?:\/\/)[^/@]+@/i, '$1')
    }
  } catch {
    /* ignore */
  }

  return {
    ...(gitRemote ? { gitRemote } : {}),
    ...(gitHeadCommit ? { gitHeadCommit } : {}),
  }
}

interface CompiledRule {
  dirOnly: boolean
  negated: boolean
  regex: RegExp
}

function compileIgnoreRules(patterns: readonly string[]): CompiledRule[] {
  const rules: CompiledRule[] = []
  for (const raw of patterns) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const negated = trimmed.startsWith('!')
    let body = negated ? trimmed.slice(1) : trimmed
    const dirOnly = body.endsWith('/')
    if (dirOnly) body = body.slice(0, -1)
    if (!body) continue

    const anchored = body.startsWith('/')
    if (anchored) body = body.slice(1)

    const escaped = body
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '__GLOBSTAR__')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replace(/__GLOBSTAR__/g, '.*')

    const hasSlash = body.includes('/')
    const expr = anchored || hasSlash
      ? `^${escaped}(?:/.*)?$`
      : `(?:^|/)${escaped}(?:/.*)?$`

    try {
      rules.push({ dirOnly, negated, regex: new RegExp(expr, process.platform === 'win32' ? 'i' : '') })
    } catch {
      /* ignore malformed user pattern */
    }
  }
  return rules
}

function isIgnored(relPosix: string, isDir: boolean, rules: readonly CompiledRule[]): boolean {
  let ignored = false
  for (const rule of rules) {
    if (rule.dirOnly && !isDir && !relPosix.includes('/')) {
      // Also match files inside an ignored directory via (?:/.*)?
    }
    if (rule.dirOnly && !isDir) {
      // Match only if path is inside the directory (contains /)
      if (rule.regex.test(relPosix) && relPosix.includes('/')) {
        ignored = !rule.negated
      }
      continue
    }
    if (rule.regex.test(relPosix)) {
      ignored = !rule.negated
    }
  }
  return ignored
}

function loadGitignorePatterns(workspaceDir: string): string[] {
  const file = path.join(workspaceDir, '.gitignore')
  try {
    if (!fs.existsSync(file) || fs.lstatSync(file).isSymbolicLink()) return []
    return fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0 && !line.startsWith('#'))
  } catch {
    return []
  }
}

export interface ScanWorkspaceOptions {
  excludePatterns?: string[]
  includeSensitiveFiles?: boolean
  respectGitignore?: boolean
  maxFiles?: number
}

export function scanWorkspaceDirectory(
  workspaceDir: string,
  options: ScanWorkspaceOptions = {},
): WorkspaceScanResult {
  const root = path.resolve(workspaceDir)
  const excludedRules: string[] = [
    ...DEFAULT_WORKSPACE_EXCLUDES,
    ...(options.includeSensitiveFiles ? [] : SENSITIVE_WORKSPACE_EXCLUDES),
    ...(options.excludePatterns ?? []),
  ]
  const gitignorePatterns = options.respectGitignore === false ? [] : loadGitignorePatterns(root)
  const compiled = compileIgnoreRules([...excludedRules, ...gitignorePatterns])
  const maxFiles = options.maxFiles ?? 50_000

  const files: ScannedWorkspaceFile[] = []
  let totalBytes = 0

  const walk = (currentDir: string, prefixPosix: string): void => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (files.length >= maxFiles) return
      const relPosix = prefixPosix ? `${prefixPosix}/${entry.name}` : entry.name
      const absPath = path.join(currentDir, entry.name)

      // Never follow symlinks during bundle export (prevents escaping workspace / infinite loops).
      if (entry.isSymbolicLink()) continue

      if (entry.isDirectory()) {
        if (isIgnored(relPosix, true, compiled)) continue
        walk(absPath, relPosix)
      } else if (entry.isFile()) {
        if (isIgnored(relPosix, false, compiled)) continue
        try {
          const stat = fs.lstatSync(absPath)
          if (stat.isSymbolicLink() || !stat.isFile()) continue
          files.push({
            relativePosixPath: relPosix,
            absolutePath: absPath,
            size: stat.size,
            mtimeMs: Math.trunc(stat.mtimeMs),
          })
          totalBytes += stat.size
        } catch {
          /* skip unreadable race file */
        }
      }
    }
  }

  if (fs.existsSync(root) && fs.statSync(root).isDirectory()) {
    walk(root, '')
  }

  const digestSource = files
    .map(f => `${f.relativePosixPath}\0${f.size}`)
    .join('\n')
  const directoryDigest = `sha256:${sha256Hex(digestSource)}`
  const git = readGitMetadataFast(root)

  return {
    files,
    fileCount: files.length,
    totalBytes,
    directoryDigest,
    ...git,
    excludedRules,
  }
}

export function buildWorkspaceReference(workspaceDir: string, scan: WorkspaceScanResult): WorkspaceReferenceMetadata {
  const resolved = path.resolve(workspaceDir)
  return {
    originalPath: resolved,
    normalizedName: path.basename(resolved) || 'workspace',
    ...(scan.gitRemote ? { gitRemote: scan.gitRemote } : {}),
    ...(scan.gitHeadCommit ? { gitHeadCommit: scan.gitHeadCommit } : {}),
    directoryDigest: scan.directoryDigest,
    fileCount: scan.fileCount,
    totalBytes: scan.totalBytes,
    excludedRules: scan.excludedRules,
  }
}

/**
 * Resolve optimal workspace import strategy:
 * - L1 (`local-direct-ref`): Same machine & original local directory exists -> ZERO-COPY direct bind!
 * - L2 (`smart-relink`): Original path missing, but a registered local project matches the same gitRemote.
 * - L3 (`materialize`): Cross-machine / remote server -> extract bundle workspace into target directory.
 * - `scratch-only`: Managed private sandbox session (`work-home-*`) -> restore into engine scratch dir.
 */
export function resolveWorkspaceStrategy(
  manifest: SessionBundleManifest,
  currentMachineFingerprint: string,
  defaultMaterializeDir: string,
  options: ImportInspectOptions = {},
): WorkspaceResolutionPlan {
  const requestedMode = options.workspaceMode ?? 'auto'
  const sameMachine = !options.isRemoteTarget && manifest.source.machineFingerprint === currentMachineFingerprint
  const ref = manifest.workspace.reference

  if (requestedMode === 'skip') {
    return {
      kind: 'skip',
      reason: '已跳过工作区绑定与文件导入，仅恢复会话上下文。',
      targetPath: null,
      sameMachine,
      canDirectRef: false,
      canMaterialize: manifest.workspace.included,
      willOverwriteWorkspaceFiles: false,
    }
  }

  if (manifest.workspace.mode === 'managed-scratch') {
    return {
      kind: 'scratch-only',
      reason: manifest.workspace.scratchIncluded
        ? '独立托管会话：将恢复私有沙箱工作区与附件。'
        : '独立托管会话：仅恢复上下文（包内不含工作区文件）。',
      targetPath: null,
      sameMachine,
      canDirectRef: false,
      canMaterialize: manifest.workspace.scratchIncluded,
      willOverwriteWorkspaceFiles: manifest.workspace.scratchIncluded,
    }
  }

  // Bound project session
  const originalPath = ref?.originalPath
  const originalExistsLocally = !options.isRemoteTarget
    && !!originalPath
    && path.isAbsolute(originalPath)
    && isExistingDirectory(originalPath)

  const canDirectRefOriginal = sameMachine && originalExistsLocally

  // L2: Check registered local project paths for gitRemote match
  let matchedRelinkPath: string | null = null
  if (!options.isRemoteTarget && ref?.gitRemote && options.registeredProjectPaths?.length) {
    const normalizedTargetRemote = normalizeGitRemote(ref.gitRemote)
    for (const candidate of options.registeredProjectPaths) {
      if (!candidate || !isExistingDirectory(candidate)) continue
      const git = readGitMetadataFast(candidate)
      if (git.gitRemote && normalizeGitRemote(git.gitRemote) === normalizedTargetRemote) {
        matchedRelinkPath = path.resolve(candidate)
        break
      }
    }
  }

  // Explicit direct-ref mode
  if (requestedMode === 'direct-ref') {
    const chosen = options.targetWorkspaceDir && isExistingDirectory(options.targetWorkspaceDir)
      ? path.resolve(options.targetWorkspaceDir)
      : (originalExistsLocally ? path.resolve(originalPath!) : matchedRelinkPath)

    if (chosen) {
      return {
        kind: 'local-direct-ref',
        reason: `本地直接引用目录 ${chosen}（零拷贝，极速完成）。`,
        targetPath: chosen,
        sameMachine,
        canDirectRef: true,
        canMaterialize: manifest.workspace.included,
        willOverwriteWorkspaceFiles: Boolean(options.overwriteWorkspaceFiles && manifest.workspace.included),
      }
    }
  }

  // Explicit materialize mode
  if (requestedMode === 'materialize') {
    const dest = path.resolve(options.targetWorkspaceDir ?? defaultMaterializeDir)
    return {
      kind: 'materialize',
      reason: manifest.workspace.included
        ? `将工作区文件落盘至 ${dest} 并绑定会话。`
        : `包内未包含工作区文件，将绑定目标目录 ${dest}。`,
      targetPath: dest,
      sameMachine,
      canDirectRef: canDirectRefOriginal || Boolean(matchedRelinkPath),
      canMaterialize: manifest.workspace.included,
      willOverwriteWorkspaceFiles: manifest.workspace.included,
    }
  }

  // Auto mode: L1 -> L2 -> L3
  if (canDirectRefOriginal) {
    return {
      kind: 'local-direct-ref',
      reason: options.overwriteWorkspaceFiles && manifest.workspace.included
        ? `检测到本机原工作区 ${path.resolve(originalPath!)}，将绑定并用包内工作区快照差量覆盖。`
        : `检测到本机原工作区 ${path.resolve(originalPath!)}，将直接引用（零复制，极速完成）。`,
      targetPath: path.resolve(originalPath!),
      sameMachine: true,
      canDirectRef: true,
      canMaterialize: manifest.workspace.included,
      willOverwriteWorkspaceFiles: Boolean(options.overwriteWorkspaceFiles && manifest.workspace.included),
    }
  }

  if (matchedRelinkPath) {
    return {
      kind: 'smart-relink',
      reason: `按 Git 仓库自动匹配到本机项目 ${matchedRelinkPath}，直接引用无需解压复制。`,
      targetPath: matchedRelinkPath,
      sameMachine,
      canDirectRef: true,
      canMaterialize: manifest.workspace.included,
      willOverwriteWorkspaceFiles: Boolean(options.overwriteWorkspaceFiles && manifest.workspace.included),
    }
  }

  if (options.targetWorkspaceDir) {
    const dest = path.resolve(options.targetWorkspaceDir)
    return {
      kind: manifest.workspace.included ? 'materialize' : 'local-direct-ref',
      reason: manifest.workspace.included
        ? `将工作区内容落盘至指定目录 ${dest} 并绑定会话。`
        : `包内不含工作区文件，将直接绑定指定目录 ${dest}。`,
      targetPath: dest,
      sameMachine,
      canDirectRef: isExistingDirectory(dest),
      canMaterialize: manifest.workspace.included,
      willOverwriteWorkspaceFiles: manifest.workspace.included,
    }
  }

  if (manifest.workspace.included) {
    const dest = path.resolve(defaultMaterializeDir)
    return {
      kind: 'materialize',
      reason: `跨设备/跨服务器导入：将解压工作区内容至 ${dest} 并绑定会话。`,
      targetPath: dest,
      sameMachine,
      canDirectRef: false,
      canMaterialize: true,
      willOverwriteWorkspaceFiles: true,
    }
  }

  return {
    kind: 'scratch-only',
    reason: '原本地目录在当前机器不存在且包内未携带项目工作区文件，将以独立会话方式导入上下文（后续可随时重新绑定目录）。',
    targetPath: null,
    sameMachine,
    canDirectRef: false,
    canMaterialize: false,
    willOverwriteWorkspaceFiles: false,
  }
}

function isExistingDirectory(dir: string): boolean {
  try {
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}

export function normalizeGitRemote(remote: string): string {
  return remote
    .trim()
    .replace(/\.git$/i, '')
    .replace(/^git@([^:]+):/i, 'https://$1/')
    .replace(/^ssh:\/\/git@([^/]+)\//i, 'https://$1/')
    .toLowerCase()
}
