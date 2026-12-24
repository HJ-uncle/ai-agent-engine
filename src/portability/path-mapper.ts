import path from 'node:path'
import { canonicalFilePathSync } from '../shared/file-version.js'
import { PortabilityError } from './types.js'

export const TOKEN_WORKSPACE = '${WS}'
export const TOKEN_SCRATCH = '${SCRATCH}'
export const TOKEN_CHILD_SCRATCH_PREFIX = '${CHILD_SCRATCH:'
export const TOKEN_CHILD_SCRATCH_SUFFIX = '}'

export interface PathMappingRoots {
  /** Bound project directory (if session is bound to a local project). */
  workspaceRoot?: string | null
  /** Root session private scratch directory. */
  scratchRoot?: string | null
  /** Map of childSessionId -> child private scratch directory. */
  childScratchRoots?: Map<string, string>
}

interface PrefixEntry {
  token: string
  normalizedPrefix: string
  comparePrefix: string
}

function normalizeForMatch(raw: string): string {
  const unified = raw.replaceAll('\\', '/').replace(/\/+$/, '')
  return unified
}

function isCaseInsensitivePath(p: string): boolean {
  return process.platform === 'win32' || /^[A-Za-z]:\//.test(p)
}

function buildPrefixes(roots: PathMappingRoots): PrefixEntry[] {
  const entries: PrefixEntry[] = []
  const add = (token: string, root: string | null | undefined) => {
    if (!root || !root.trim()) return
    const candidates = new Set<string>([root])
    try {
      candidates.add(path.resolve(root))
      candidates.add(canonicalFilePathSync(root))
    } catch {
      /* path may not exist on this OS */
    }
    for (const candidate of candidates) {
      const normalized = normalizeForMatch(candidate)
      if (!normalized || normalized === '/') continue
      entries.push({
        token,
        normalizedPrefix: normalized,
        comparePrefix: isCaseInsensitivePath(normalized) ? normalized.toLowerCase() : normalized,
      })
    }
  }

  add(TOKEN_WORKSPACE, roots.workspaceRoot)
  add(TOKEN_SCRATCH, roots.scratchRoot)
  if (roots.childScratchRoots) {
    for (const [childId, childRoot] of roots.childScratchRoots.entries()) {
      add(`${TOKEN_CHILD_SCRATCH_PREFIX}${childId}${TOKEN_CHILD_SCRATCH_SUFFIX}`, childRoot)
    }
  }

  // Longest prefix first so nested directories (e.g. child scratch inside workspace root) match accurately.
  entries.sort((a, b) => b.normalizedPrefix.length - a.normalizedPrefix.length)
  return entries
}

/**
 * Convert a host absolute path into a portable POSIX token path (`${WS}/src/app.ts`).
 * Non-matching paths are normalized to POSIX slashes without crashing.
 */
export function toPortablePath(rawPath: string, roots: PathMappingRoots): string {
  if (!rawPath || typeof rawPath !== 'string') return rawPath
  if (rawPath.startsWith('tool-result/') || rawPath.startsWith('${')) return rawPath

  const normalized = normalizeForMatch(rawPath)
  const compare = isCaseInsensitivePath(normalized) ? normalized.toLowerCase() : normalized
  const prefixes = buildPrefixes(roots)

  for (const entry of prefixes) {
    const target = isCaseInsensitivePath(entry.normalizedPrefix) ? compare : normalized
    if (target === entry.comparePrefix) {
      return entry.token
    }
    if (target.startsWith(`${entry.comparePrefix}/`)) {
      const rest = normalized.slice(entry.normalizedPrefix.length)
      return `${entry.token}${rest}`
    }
  }

  return rawPath.replaceAll('\\', '/')
}

/**
 * Resolve a portable token path back into a target-host canonical absolute path.
 * Blocks `..` traversal escaping the resolved root.
 */
export function fromPortablePath(
  portablePath: string,
  targetRoots: PathMappingRoots,
  childSessionIdMap?: ReadonlyMap<string, string>,
): string {
  if (!portablePath || typeof portablePath !== 'string') return portablePath
  if (portablePath.startsWith('tool-result/')) return portablePath

  const resolveUnder = (base: string | null | undefined, rest: string): string => {
    if (!base) return portablePath
    const cleanRest = rest.replace(/^\/+/, '')
    if (!cleanRest) return safeCanonical(base)
    const segments = cleanRest.split('/').filter(Boolean)
    if (segments.some(seg => seg === '..' || seg === '.' || seg.includes('\0'))) {
      throw new PortabilityError('UNSAFE_PATH', `Unsafe path traversal in bundle path: ${portablePath}`, 400)
    }
    const baseResolved = path.resolve(base)
    const joined = path.resolve(baseResolved, ...segments)
    const baseCheck = process.platform === 'win32' ? baseResolved.toLowerCase() : baseResolved
    const joinedCheck = process.platform === 'win32' ? joined.toLowerCase() : joined
    if (joinedCheck !== baseCheck && !joinedCheck.startsWith(`${baseCheck}${path.sep}`)) {
      throw new PortabilityError('UNSAFE_PATH', `Path escapes target root: ${portablePath}`, 400)
    }
    return safeCanonical(joined)
  }

  if (portablePath === TOKEN_WORKSPACE || portablePath.startsWith(`${TOKEN_WORKSPACE}/`)) {
    return resolveUnder(targetRoots.workspaceRoot, portablePath.slice(TOKEN_WORKSPACE.length))
  }
  if (portablePath === TOKEN_SCRATCH || portablePath.startsWith(`${TOKEN_SCRATCH}/`)) {
    return resolveUnder(targetRoots.scratchRoot, portablePath.slice(TOKEN_SCRATCH.length))
  }
  if (portablePath.startsWith(TOKEN_CHILD_SCRATCH_PREFIX)) {
    const closeIdx = portablePath.indexOf(TOKEN_CHILD_SCRATCH_SUFFIX)
    if (closeIdx > TOKEN_CHILD_SCRATCH_PREFIX.length) {
      const originalChildId = portablePath.slice(TOKEN_CHILD_SCRATCH_PREFIX.length, closeIdx)
      const mappedChildId = childSessionIdMap?.get(originalChildId) ?? originalChildId
      const childBase = targetRoots.childScratchRoots?.get(mappedChildId)
      const rest = portablePath.slice(closeIdx + 1)
      return resolveUnder(childBase, rest)
    }
  }

  return portablePath
}

function safeCanonical(p: string): string {
  try {
    return canonicalFilePathSync(p)
  } catch {
    return path.resolve(p)
  }
}

/**
 * Validate a ZIP archive entry path against Zip Slip, NUL bytes, drive letters,
 * backslashes, and Windows reserved device names.
 */
export function validateSafeArchiveEntryPath(entryPath: string): string {
  if (typeof entryPath !== 'string' || !entryPath || entryPath.length > 1024) {
    throw new PortabilityError('UNSAFE_PATH', 'Archive entry path is empty or too long', 400)
  }
  if (entryPath.includes('\0') || entryPath.includes('\\')) {
    throw new PortabilityError('UNSAFE_PATH', `Archive entry contains illegal characters: ${entryPath}`, 400)
  }
  if (entryPath.startsWith('/') || /^[A-Za-z]:/.test(entryPath)) {
    throw new PortabilityError('UNSAFE_PATH', `Archive entry must be a relative POSIX path: ${entryPath}`, 400)
  }
  const normalized = entryPath.replace(/\/+$/, '')
  const segments = normalized.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new PortabilityError('UNSAFE_PATH', `Archive entry contains unsafe segment: ${entryPath}`, 400)
    }
    if (/[\u0000-\u001f]/.test(seg)) {
      throw new PortabilityError('UNSAFE_PATH', `Archive entry contains control characters: ${entryPath}`, 400)
    }
    if (process.platform === 'win32') {
      if (/[<>:"|?*]/.test(seg) || /[. ]$/.test(seg) || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(seg)) {
        throw new PortabilityError('UNSAFE_PATH', `Archive entry is invalid on Windows: ${entryPath}`, 400)
      }
    }
  }
  return normalized
}

/**
 * Detect files whose paths only differ by letter case — critical when importing
 * a bundle exported on Linux onto Windows or case-insensitive macOS APFS.
 */
export function detectCaseCollisions(posixPaths: readonly string[]): Array<{ lower: string; paths: string[] }> {
  const buckets = new Map<string, string[]>()
  for (const p of posixPaths) {
    const lower = p.toLowerCase()
    const list = buckets.get(lower)
    if (list) list.push(p)
    else buckets.set(lower, [p])
  }
  const collisions: Array<{ lower: string; paths: string[] }> = []
  for (const [lower, paths] of buckets.entries()) {
    if (paths.length > 1) collisions.push({ lower, paths })
  }
  return collisions
}

/**
 * Rewrite attachment download links embedded in message text/objects when importing
 * under a new sessionId (mirrors `rebindForkAttachmentLinks`).
 */
export function rewriteAttachmentSessionLinks<T>(value: T, oldSessionId: string, newSessionId: string): T {
  if (!oldSessionId || oldSessionId === newSessionId) return value
  const encodedOld = encodeURIComponent(oldSessionId)
  const encodedNew = encodeURIComponent(newSessionId)
  const pattern = new RegExp(
    `(/api/v1/workspace/file/download\\?[^\\s"'<>]*\\bsessionId=)(?:${escapeRegExp(encodedOld)}|${escapeRegExp(oldSessionId)})(?=([&#\\s"'<>]|$))`,
    'g',
  )

  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      if (!node.includes('/api/v1/workspace/file/download')) return node
      return node.replace(pattern, `$1${encodedNew}`)
    }
    if (Array.isArray(node)) return node.map(walk)
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = walk(v)
      }
      return out
    }
    return node
  }
  return walk(value) as T
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
