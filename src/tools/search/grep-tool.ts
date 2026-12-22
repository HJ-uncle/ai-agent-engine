/**
 * Grep 工具 — 文本内容搜索
 * 优先使用 ripgrep (rg)，降级为 Node.js 内置实现
 */
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import fs, { promises as fsPromises } from 'node:fs'
import path from 'node:path'
import type { Tool, AgentContext, ToolResult } from '../../core/agent-context/index.js'
import { workspaceManager } from '../../workspace/index.js'
import { buildOffsetPaginationMeta, normalizeOffsetLimit } from '../pagination.js'

const execFileAsync = promisify(execFile)

const DEFAULT_GREP_TIMEOUT_MS = 30_000
const MAX_FALLBACK_FILE_BYTES = 2 * 1024 * 1024

const SKIPPED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn',
  'dist', 'out', 'build', 'coverage',
  '.next', '.nuxt', '.turbo', '.cache', '.parcel-cache', '.vite',
  '.e2e-tmp', '.tmp', '.ae', '.codegraph', '.codemaker',
  '__pycache__', '.venv', 'venv', 'target',
])

const BINARY_EXTENSIONS = new Set([
  '.db', '.db-wal', '.db-shm', '.db-journal', '.sqlite', '.sqlite3',
  '.tar', '.gz', '.tgz', '.zip', '.7z', '.rar', '.xz', '.bz2',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.avif',
  '.mp3', '.mp4', '.wav', '.ogg', '.webm', '.mov', '.avi', '.flac',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.exe', '.dll', '.so', '.dylib', '.node', '.wasm', '.pyc', '.class', '.jar',
  '.o', '.a', '.lib', '.bin', '.dat', '.pak', '.asar',
])

interface GitignoreRule {
  baseDir: string
  negated: boolean
  dirOnly: boolean
  hasSlash: boolean
  regex: RegExp
}

function compileGitignorePattern(pattern: string): RegExp {
  let source = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          source += '(?:.*/)?'
          i += 2
        } else {
          source += '.*'
          i += 1
        }
      } else {
        source += '[^/]*'
      }
    } else if (ch === '?') {
      source += '[^/]'
    } else {
      source += ch.replace(/[\\^$+?.()|{}[\]]/g, '\\$&')
    }
  }
  return new RegExp(`${source}$`)
}

async function loadGitignoreRules(dir: string): Promise<GitignoreRule[]> {
  let content: string
  try {
    content = await fsPromises.readFile(path.join(dir, '.gitignore'), 'utf8')
  } catch {
    return []
  }
  const rules: GitignoreRule[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const negated = line.startsWith('!')
    let pattern = negated ? line.slice(1) : line
    if (!pattern) continue
    const dirOnly = pattern.endsWith('/')
    if (dirOnly) pattern = pattern.slice(0, -1)
    if (!pattern) continue
    const anchored = pattern.startsWith('/')
    if (anchored) pattern = pattern.slice(1)
    const hasSlash = anchored || pattern.includes('/')
    rules.push({
      baseDir: dir,
      negated,
      dirOnly,
      hasSlash,
      regex: compileGitignorePattern(pattern),
    })
  }
  return rules
}

function isIgnoredByGitignore(fullPath: string, isDir: boolean, rules: GitignoreRule[]): boolean {
  let ignored = false
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue
    const rel = path.relative(rule.baseDir, fullPath).split(path.sep).join('/')
    if (!rel || rel.startsWith('..')) continue
    const target = rule.hasSlash ? rel : path.posix.basename(rel)
    if (rule.regex.test(target)) {
      ignored = !rule.negated
    }
  }
  return ignored
}

class SearchTimeoutError extends Error {
  constructor(message = 'Search timed out') {
    super(message)
    this.name = 'SearchTimeoutError'
  }
}

interface GrepRunResult {
  lines: string[]
  timedOut: boolean
}

/** Keep the fallback search cooperative when ripgrep is unavailable. */
const yieldToEventLoop = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

let cachedRgKey: string | undefined
let cachedRgBinary: string | null | undefined

export function resetRipgrepCache(): void {
  cachedRgKey = undefined
  cachedRgBinary = undefined
}

function buildRipgrepEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.RIPGREP_CONFIG_PATH
  if (process.platform === 'win32') {
    env.NoDefaultCurrentDirectoryInExePath = '1'
  }
  return env
}

function isStrictAbsolutePath(candidate: string): boolean {
  if (!candidate || /[\0-\x1f]/.test(candidate)) return false
  if (!path.isAbsolute(candidate)) return false
  if (process.platform === 'win32') {
    return /^[a-zA-Z]:[\\/]/.test(candidate) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(candidate)
  }
  return true
}

function getPathEnvValue(): string {
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  return process.env[key] ?? ''
}

export async function resolveRipgrepBinary(): Promise<string | null> {
  const overrideRaw = (process.env.AETHER_RG_PATH ?? '').trim()
  const cacheKey = `${overrideRaw}\0${getPathEnvValue()}`
  if (cachedRgKey === cacheKey && cachedRgBinary !== undefined) {
    return cachedRgBinary
  }

  const env = buildRipgrepEnv()
  let resolved: string | null = null

  if (overrideRaw && isStrictAbsolutePath(overrideRaw)) {
    try {
      const stat = await fsPromises.lstat(overrideRaw)
      if (stat.isFile() && !stat.isSymbolicLink()) {
        await execFileAsync(overrideRaw, ['--version'], { timeout: 3000, windowsHide: true, env })
        resolved = overrideRaw
      }
    } catch {
      // Invalid or non-runnable AETHER_RG_PATH falls through safely to PATH lookup.
    }
  }

  if (!resolved) {
    try {
      await execFileAsync('rg', ['--version'], { timeout: 3000, windowsHide: true, env })
      resolved = 'rg'
    } catch {
      resolved = null
    }
  }

  cachedRgKey = cacheKey
  cachedRgBinary = resolved
  return resolved
}

function grepWithRipgrep(
  rgBinary: string,
  args: string[],
  maxResults: number,
  options?: { cwd?: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<GrepRunResult> {
  const { cwd, signal, timeoutMs } = options ?? {}
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('Search cancelled')); return }
    const child = spawn(rgBinary, args, {
      cwd,
      env: buildRipgrepEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const lines: string[] = []
    let stderr = ''
    let commandError: Error | undefined
    let cancelled = false
    let timedOut = false
    let limited = false
    const abort = () => { cancelled = true; child.kill() }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const timer = timeoutMs !== undefined && timeoutMs > 0 ? setTimeout(() => { timedOut = true; child.kill() }, timeoutMs) : undefined
    timer?.unref?.()
    child.once('error', (error) => { commandError = error })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(0, 64_000) })
    reader.on('line', (line) => {
      if (lines.length >= maxResults) return
      lines.push(line)
      // rg's --max-count is per file; stopping this stream bounds the result set across the whole tree.
      if (lines.length === maxResults) { limited = true; child.kill() }
    })
    child.once('close', (code) => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      reader.close()
      if (commandError) { reject(commandError); return }
      if (cancelled) { reject(signal?.reason ?? new Error('Search cancelled')); return }
      if (timedOut) { resolve({ lines, timedOut: true }); return }
      // Exit 1 means no matches; exit 2 remains a command/search error even if it produced partial output.
      if (code === 0 || code === 1 || (limited && code !== 2)) { resolve({ lines, timedOut: false }); return }
      reject(new Error(stderr.trim() || `ripgrep exited with code ${String(code)}`))
    })
  })
}

// Node.js 内置实现（降级方案）
interface FallbackSearchOptions {
  maxLines: number
  filePattern?: string
  root: string
  signal?: AbortSignal
  deadline?: number
  strictRead?: boolean
}

function assertSearchAvailable(signal?: AbortSignal, deadline?: number): void {
  if (signal?.aborted) throw signal.reason ?? new Error('Search cancelled')
  if (deadline !== undefined && Date.now() >= deadline) throw new SearchTimeoutError('Search timed out')
}

function globMatches(pattern: string | undefined, relativePath: string): boolean {
  if (!pattern) return true
  const normalized = relativePath.split(path.sep).join('/')
  const target = pattern.includes('/') ? normalized : path.posix.basename(normalized)
  let source = '^'
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]
    if (char === '*') {
      if (pattern[i + 1] === '*') { source += '.*'; i++ }
      else source += '[^/]*'
    } else if (char === '?') source += '[^/]'
    else source += char.replace(/[\\^$+?.()|{}[\]]/g, '\\$&')
  }
  return new RegExp(`${source}$`, 'i').test(target)
}

async function grepInFile(filePath: string, regex: RegExp, options: FallbackSearchOptions): Promise<string[]> {
  const results: string[] = []
  const input = fs.createReadStream(filePath, { encoding: 'utf8' })
  const reader = createInterface({ input, crlfDelay: Infinity })
  let lineNumber = 0
  try {
    // The old fallback read the whole file with readFileSync(). A large source
    // tree could therefore monopolize the engine's event loop long enough for
    // even /health to time out. readline keeps memory bounded and gives the
    // engine a scheduling point while scanning a long file.
    for await (const line of reader) {
      if ((lineNumber & 0x3ff) === 0) {
        assertSearchAvailable(options.signal, options.deadline)
        await yieldToEventLoop()
      }
      if (regex.test(line)) results.push(`${lineNumber + 1}:${line}`)
      lineNumber++
      if (results.length >= options.maxLines) break
    }
    assertSearchAvailable(options.signal, options.deadline)
    return results
  } catch (error) {
    if (options.strictRead || options.signal?.aborted || (options.deadline !== undefined && Date.now() >= options.deadline)) throw error
    return []
  } finally {
    reader.close()
    input.destroy()
  }
}

async function grepDir(dir: string, regex: RegExp, options: FallbackSearchOptions): Promise<GrepRunResult> {
  let timedOut = false
  const results: string[] = []
  const walk = async (d: string, inheritedRules: GitignoreRule[]): Promise<void> => {
    const localRules = await loadGitignoreRules(d)
    const rules = localRules.length ? [...inheritedRules, ...localRules] : inheritedRules
    assertSearchAvailable(options.signal, options.deadline)
    if (results.length >= options.maxLines) return
    // Keep deterministic traversal for the fallback, but do the directory read
    // asynchronously so a large workspace never blocks HTTP request handling.
    const names = (await fsPromises.readdir(d)).sort()
    for (const name of names) {
      assertSearchAvailable(options.signal, options.deadline)
      if (results.length >= options.maxLines) break
      await yieldToEventLoop()
      const full = path.join(d, name)
      try {
        // Never follow directory symlinks during a recursive search; a link
        // cycle would otherwise keep a long-running agent walking forever.
        const stat = await fsPromises.lstat(full)
        if (stat.isDirectory()) {
          if (SKIPPED_DIRS.has(name)) continue
          if (rules.length && isIgnoredByGitignore(full, true, rules)) continue
          await walk(full, rules)
        } else if (stat.isFile()) {
          if (stat.size > MAX_FALLBACK_FILE_BYTES) continue
          if (BINARY_EXTENSIONS.has(path.extname(name).toLowerCase())) continue
          if (rules.length && isIgnoredByGitignore(full, false, rules)) continue
          const rel = path.relative(options.root, full)
          if (!globMatches(options.filePattern, rel)) continue
          const matches = await grepInFile(full, regex, { ...options, maxLines: options.maxLines - results.length })
          for (const m of matches) results.push(`${rel}:${m}`)
        }
      } catch (error) {
        if (options.signal?.aborted || error instanceof SearchTimeoutError || (options.deadline !== undefined && Date.now() >= options.deadline)) throw error
        /* skip unreadable entries */
      }
    }
    assertSearchAvailable(options.signal, options.deadline)
  }
  try {
    await walk(dir, [])
    assertSearchAvailable(options.signal, options.deadline)
  } catch (error) {
    if (error instanceof SearchTimeoutError && !options.signal?.aborted) {
      timedOut = true
    } else {
      throw error
    }
  }
  return { lines: results, timedOut }
}

interface GrepArguments {
  pattern: string
  path?: string
  filePattern?: string
  caseSensitive?: boolean
  maxResults?: number
  offset?: number
  timeoutMs?: number
}

const ARGUMENT_NAMES = ['pattern', 'path', 'filePattern', 'caseSensitive', 'maxResults', 'offset', 'timeoutMs'] as const

function validateArguments(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '参数必须是对象，并提供字符串 pattern。'
  const args = raw as Record<string, unknown>
  const unknown = Object.keys(args).filter(key => !ARGUMENT_NAMES.includes(key as typeof ARGUMENT_NAMES[number]))
  if (unknown.length) return `不支持参数 ${unknown.join(', ')}。合法参数：${ARGUMENT_NAMES.join(', ')}。分页请使用 offset 与 maxResults。`
  if (typeof args.pattern !== 'string') return 'pattern 必须是字符串。'
  if (['path', 'filePattern'].some(key => args[key] !== undefined && typeof args[key] !== 'string')) return 'path/filePattern 必须是字符串。'
  if (args.caseSensitive !== undefined && typeof args.caseSensitive !== 'boolean') return 'caseSensitive 必须是布尔值。'
  const pageArgs = normalizeOffsetLimit(args.offset, args.maxResults, { defaultLimit: 50, minLimit: 1, safeSumExtra: 1 })
  const timeoutMs = args.timeoutMs
  if (!pageArgs.ok
    || (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0))) {
    return 'maxResults 必须是正整数，offset/timeoutMs 必须是非负整数，offset + maxResults + 1 必须是安全整数。'
  }
  return undefined
}

/** Pagination must reach the model in output even when the adapter omits metadata. */
function searchPage(lines: string[], pattern: string, backend: string, offset: number, maxResults: number, timedOut = false, effectiveTimeoutMs?: number): ToolResult {
  const page = lines.slice(offset, offset + maxResults)
  const hasMore = lines.length > offset + maxResults
  const pagination = buildOffsetPaginationMeta({
    offset,
    limit: maxResults,
    count: page.length,
    hasMore,
    truncated: hasMore || timedOut,
  })
  const { nextOffset } = pagination
  const progress = `offset=${offset} count=${page.length} maxResults=${maxResults} hasMore=${hasMore} nextOffset=${nextOffset}`
  const heading = page.length
    ? `Found ${page.length} match(es) [${backend}]: ${progress}`
    : offset > 0
      ? `Search page exhausted [${backend}]: ${progress}; no further matches at this offset.`
      : `No matches found for "${pattern}" [${backend}]: ${progress}`
  return {
    success: true,
    output: (page.length ? `${heading}\n${page.join('\n')}` : heading) + (timedOut ? `\n⚠️ 搜索在 ${effectiveTimeoutMs ?? DEFAULT_GREP_TIMEOUT_MS}ms 后超时，仅返回已命中的部分结果；请缩小 path/filePattern 范围，查符号定义或调用关系时改用 codegraph。` : ''),
    metadata: { count: page.length, offset, maxResults, hasMore, nextOffset, backend, ...(timedOut ? { timedOut: true, incomplete: true, truncatedByTimeout: true } : {}) },
  }
}

export const grepTool: Tool = {
  name: 'grep',
  displayName: 'Grep 内容搜索',
  description: '在文件中搜索文本或正则（支持 ripgrep）；查符号/调用链优先用 codegraph。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      pattern: { type: 'string' },
      path: { type: 'string', description: '搜索路径，默认当前工作区' },
      filePattern: { type: 'string', description: '文件过滤，如 *.ts' },
      caseSensitive: { type: 'boolean' },
      maxResults: { type: 'integer', minimum: 1, description: '本页最大匹配行数，默认 50' },
      offset: { type: 'integer', minimum: 0, description: '分页偏移量' },
      timeoutMs: { type: 'integer', minimum: 0, description: '超时毫秒数，默认 30000，0 不限' },
    },
    required: ['pattern'],
  },
  async execute(rawArgs: unknown, ctx: AgentContext): Promise<ToolResult> {
    const invalid = validateArguments(rawArgs)
    if (invalid) return { success: false, error: 'INVALID_ARGUMENTS', output: `grep: ${invalid}`, metadata: { status: 'failed', error: 'INVALID_ARGUMENTS' } }
    const { pattern, path: searchPath = '.', filePattern, caseSensitive = false, maxResults = 50, offset = 0, timeoutMs } =
      rawArgs as GrepArguments
    let backend: string | undefined
    try {
      assertSearchAvailable(ctx.signal)
      const basePath = workspaceManager.resolveReadPath(ctx, searchPath)
      const rgBinary = await resolveRipgrepBinary()

      const effectiveTimeoutMs = timeoutMs === undefined ? DEFAULT_GREP_TIMEOUT_MS : timeoutMs > 0 ? timeoutMs : undefined
      if (rgBinary) {
        // 使用 ripgrep
        const fetchCount = offset + maxResults + 1
        backend = 'ripgrep'
        const baseStat = await fsPromises.stat(basePath).catch(() => null)
        const isDir = Boolean(baseStat?.isDirectory())
        const args = ['--no-config', '--line-number', '--no-heading', '--color=never', '--sort=path', '--max-count', String(fetchCount)]
        if (!caseSensitive) args.push('--ignore-case')
        // Positive filePattern must precede negative SKIPPED_DIRS globs so skipped directories remain excluded.
        if (filePattern) args.push('--glob', filePattern)
        if (isDir) {
          for (const dir of SKIPPED_DIRS) {
            args.push('--glob', `!${dir}`, '--glob', `!${dir}/**`, '--glob', `!**/${dir}/**`)
          }
          args.push('--', pattern, '.')
        } else {
          args.push('--', pattern, basePath)
        }

        const { lines, timedOut } = await grepWithRipgrep(rgBinary, args, fetchCount, {
          cwd: isDir ? basePath : undefined,
          signal: ctx.signal,
          timeoutMs: effectiveTimeoutMs,
        })
        return searchPage(lines, pattern, backend, offset, maxResults, timedOut, effectiveTimeoutMs)
      }

      // 降级：Node.js 实现
      backend = 'nodejs fallback'
      const flags = caseSensitive ? '' : 'i'
      let regex: RegExp
      try {
        regex = new RegExp(pattern, flags)
      } catch (error) {
        // Never silently degrade an invalid regex into a literal search: the caller
        // would receive a successful-looking result for a different query.
        const message = error instanceof Error ? error.message : String(error)
        return {
          success: false,
          error: 'INVALID_REGEX',
          output: `grep: 无效的正则表达式 ${JSON.stringify(pattern)}（${message}）。nodejs fallback 需要合法正则；若只需字面量匹配，请转义元字符。`,
          metadata: { status: 'failed', error: 'INVALID_REGEX', offset, maxResults, backend },
        }
      }
      const deadline = effectiveTimeoutMs !== undefined ? Date.now() + effectiveTimeoutMs : undefined
      assertSearchAvailable(ctx.signal, deadline)
      const options = { maxLines: offset + maxResults + 1, filePattern, root: basePath, signal: ctx.signal, deadline }
      const stat = await fsPromises.stat(basePath)
      const { lines: results, timedOut } = stat.isDirectory() ? await grepDir(basePath, regex, options)
        : stat.isFile() ? { lines: await grepInFile(basePath, regex, { ...options, strictRead: true }), timedOut: false }
        : (() => { throw new Error('grep: path must be a file or directory') })()
      return searchPage(results, pattern, backend, offset, maxResults, timedOut, effectiveTimeoutMs)
    } catch (err) {
      return {
        success: false,
        error: 'SEARCH_FAILED',
        output: err instanceof Error ? err.message : 'Unknown error',
        metadata: {
          status: 'failed',
          error: 'SEARCH_FAILED',
          offset,
          maxResults,
          backend,
          ...(err instanceof SearchTimeoutError ? { incomplete: true, truncatedByTimeout: true } : {}),
        },
      }
    }
  },
}
