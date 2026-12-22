// Runs the actual ripgrep executable against isolated files, including global limits and command errors.
import { spawnSync } from 'node:child_process'
import fs, { promises as fsPromises } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentContext } from '../../../core/agent-context/types.js'
import { grepTool, resetRipgrepCache, resolveRipgrepBinary } from '../grep-tool.js'

// Keep the real workspace resolver while preventing policy DB/audit loading in this isolated test.
vi.mock('../../../security/policy-engine.js', () => ({ getSecurityMode: () => 'safe' }))

const bundledRgPath = path.resolve('..', 'aether-code', 'resources', 'toolchains', 'win32-x64', 'ripgrep', 'rg.exe')
const hasBundledRg = fs.existsSync(bundledRgPath)
const systemRgAvailable = spawnSync('rg', ['--version'], { windowsHide: true }).status === 0
const rgAvailable = systemRgAvailable || hasBundledRg
const fixtureRoot = path.resolve('.e2e-tmp')
let fixtureDir: string
let ctx: AgentContext

describe.skipIf(!rgAvailable)('grep with real ripgrep', () => {
  beforeEach(() => {
    fs.mkdirSync(fixtureRoot, { recursive: true })
    fixtureDir = fs.mkdtempSync(path.join(fixtureRoot, 'grep-search-'))
    vi.stubEnv('AUTH_ENABLED', 'false')
    if (!systemRgAvailable && hasBundledRg) {
      vi.stubEnv('AETHER_RG_PATH', bundledRgPath)
    }
    resetRipgrepCache()
    for (const file of ['first.txt', 'second.txt']) {
      fs.writeFileSync(path.join(fixtureDir, file), Array.from({ length: 40 }, (_, i) => `needle ${file} ${i}`).join('\n'))
    }
    ctx = { tenantId: 'grep-fixture', sessionId: 'grep-fixture', projectRoot: fixtureDir, cwd: fixtureDir, workspacePaths: [fixtureDir] } as AgentContext
  })
  afterEach(() => {
    if (path.dirname(fixtureDir) !== fixtureRoot || !path.basename(fixtureDir).startsWith('grep-search-')) throw new Error('Unsafe fixture cleanup path')
    fs.rmSync(fixtureDir, { recursive: true, force: true })
    vi.unstubAllEnvs()
    resetRipgrepCache()
  })

  async function assertCount(maxResults: number | undefined, expected: number): Promise<void> {
    const result = await grepTool.execute({ pattern: 'needle', ...(maxResults === undefined ? {} : { maxResults }) }, ctx)
    expect(result.success).toBe(true)
    const [heading, ...lines] = result.output.split('\n')
    expect(heading).toMatch(new RegExp(`^Found ${expected} match\\(es\\) \\[ripgrep\\]: offset=0 count=${expected} `))
    expect(lines).toHaveLength(expected)
    expect(lines.every((line) => /\.txt:\d+:needle /.test(line))).toBe(true)
  }

  it('defaults to 50 results across files', async () => { await assertCount(undefined, 50) })
  it.each([1, 7, 60])('limits the entire search to %s matching lines', async (maxResults) => { await assertCount(maxResults, maxResults) })
  it('returns all matches when fewer than the explicit limit exist', async () => { await assertCount(100, 80) })

  it('continues a broad search through offset pages with hasMore metadata', async () => {
    const first = await grepTool.execute({ pattern: 'needle', maxResults: 7 }, ctx)
    const next = await grepTool.execute({ pattern: 'needle', maxResults: 7, offset: 7 }, ctx)
    expect(first).toMatchObject({ success: true, metadata: { count: 7, hasMore: true, nextOffset: 7 } })
    expect(next).toMatchObject({ success: true, metadata: { count: 7, offset: 7, hasMore: true, nextOffset: 14 } })
    expect(first.output).not.toContain(next.output.split('\n')[1])
  })

  it('can return more than 1000 matches from one file when explicitly requested', async () => {
    fs.writeFileSync(path.join(fixtureDir, 'many.txt'), 'many matches\n'.repeat(1400))
    const result = await grepTool.execute({ pattern: 'many', path: 'many.txt', maxResults: 1200 }, ctx)
    expect(result.success).toBe(true)
    expect(result.output.split('\n')).toHaveLength(1201)
    expect(result.output).toContain('Found 1200 match(es) [ripgrep]')
  })

  it('stops a broad search without buffering more than a megabyte of discarded matches', async () => {
    fs.writeFileSync(path.join(fixtureDir, 'large.txt'), (`broad ${'x'.repeat(400)}\n`).repeat(5000))
    const result = await grepTool.execute({ pattern: 'broad', maxResults: 3 }, ctx)
    expect(result.success).toBe(true)
    expect(result.output.split('\n')).toHaveLength(4)
    expect(result.output).toContain('Found 3 match(es) [ripgrep]')
  })

  it('treats rg exit 1 as a successful empty search', async () => {
    const result = await grepTool.execute({ pattern: 'absent-pattern' }, ctx)
    expect(result).toMatchObject({ success: true, metadata: { count: 0, offset: 0, hasMore: false, nextOffset: null } })
    expect(result.output).toContain('No matches found for "absent-pattern"')
    expect(result.output).toContain('hasMore=false nextOffset=null')
  })

  it('reports a real regex command error instead of success or no matches', async () => {
    const result = await grepTool.execute({ pattern: '[' }, ctx)
    expect(result.success).toBe(false)
    expect(result.output).toMatch(/regex parse error|unclosed character class/i)
  })

  it('reports a missing path as a command error', async () => {
    const result = await grepTool.execute({ pattern: 'needle', path: 'missing-file.txt' }, ctx)
    expect(result.success).toBe(false)
    expect(result.output).toContain('missing-file.txt')
    expect(result.output).not.toContain('No matches found')
  })

  it('passes a pattern beginning with a hyphen as data', async () => {
    fs.writeFileSync(path.join(fixtureDir, 'flags.txt'), '--marker\n')
    const result = await grepTool.execute({ pattern: '--marker' }, ctx)
    expect(result.success).toBe(true)
    expect(result.output).toContain('Found 1 match(es) [ripgrep]')
  })

  it.each([0, -1, 1.5])('rejects invalid maxResults %s explicitly', async (maxResults) => {
    const result = await grepTool.execute({ pattern: 'needle', maxResults }, ctx)
    expect(result.success).toBe(false)
    expect(result.output).toContain('maxResults 必须是正整数')
  })
})

describe.skipIf(!hasBundledRg)('grep with AETHER_RG_PATH bundled ripgrep', () => {
  beforeEach(() => {
    fs.mkdirSync(fixtureRoot, { recursive: true })
    fixtureDir = fs.mkdtempSync(path.join(fixtureRoot, 'grep-search-'))
    vi.stubEnv('AUTH_ENABLED', 'false')
    vi.stubEnv('AETHER_RG_PATH', bundledRgPath)
    resetRipgrepCache()
    ctx = { tenantId: 'grep-fixture', sessionId: 'grep-fixture', projectRoot: fixtureDir, cwd: fixtureDir, workspacePaths: [fixtureDir] } as AgentContext
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    resetRipgrepCache()
    if (path.dirname(fixtureDir) !== fixtureRoot || !path.basename(fixtureDir).startsWith('grep-search-')) throw new Error('Unsafe fixture cleanup path')
    fs.rmSync(fixtureDir, { recursive: true, force: true })
  })

  it('hits matches via bundled AETHER_RG_PATH without [nodejs fallback] and skips SKIPPED_DIRS without .gitignore', async () => {
    fs.writeFileSync(path.join(fixtureDir, 'app.ts'), 'export const targetToken = 42\n', 'utf8')
    for (const skipped of ['.ae', '.codegraph', '.e2e-tmp', 'node_modules']) {
      fs.mkdirSync(path.join(fixtureDir, skipped), { recursive: true })
      fs.writeFileSync(path.join(fixtureDir, skipped, 'noise.ts'), 'export const targetToken = 999\n', 'utf8')
    }

    expect(await resolveRipgrepBinary()).toBe(bundledRgPath)
    const result = await grepTool.execute({ pattern: 'targetToken' }, ctx)
    expect(result.success).toBe(true)
    expect(result.output).toContain('Found 1 match(es) [ripgrep]')
    expect(result.output).not.toContain('[nodejs fallback]')
    expect(result.output).toContain('app.ts')
    expect(result.output).not.toContain('noise.ts')
  })

  it('rejects relative path and symlink in AETHER_RG_PATH and falls back safely', async () => {
    fs.writeFileSync(path.join(fixtureDir, 'sample.txt'), 'fallback_marker_line\n', 'utf8')

    // Isolate from system PATH so rejection visibly degrades to nodejs fallback.
    // On Windows process.env is case-insensitive: stubbing both 'PATH' and 'Path' causes
    // vi.unstubAllEnvs() to restore the second empty snapshot and clobber PATH for later suites.
    const pathEnvKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    vi.stubEnv(pathEnvKey, '')
    vi.stubEnv('AETHER_RG_PATH', 'relative/rg.exe')
    resetRipgrepCache()

    expect(await resolveRipgrepBinary()).toBeNull()
    const relResult = await grepTool.execute({ pattern: 'fallback_marker_line' }, ctx)
    expect(relResult.success).toBe(true)
    expect(relResult.output).toContain('[nodejs fallback]')

    // Symlink check: try real symlink first; if OS restricts symlink creation, verify lstat symlink rejection
    const linkPath = path.join(fixtureDir, 'rg-link.exe')
    let createdRealSymlink = false
    try {
      fs.symlinkSync(bundledRgPath, linkPath)
      createdRealSymlink = true
    } catch {
      // Non-admin Windows without Developer Mode may forbid file symlinks
    }

    if (createdRealSymlink) {
      vi.stubEnv('AETHER_RG_PATH', linkPath)
      resetRipgrepCache()
      expect(await resolveRipgrepBinary()).toBeNull()
    } else {
      const realLstat = fsPromises.lstat.bind(fsPromises)
      vi.spyOn(fsPromises, 'lstat').mockImplementation(async (targetPath, opts) => {
        if (String(targetPath) === bundledRgPath) {
          return { isFile: () => false, isSymbolicLink: () => true } as unknown as fs.Stats
        }
        return realLstat(targetPath, opts as never)
      })
      vi.stubEnv('AETHER_RG_PATH', bundledRgPath)
      resetRipgrepCache()
      expect(await resolveRipgrepBinary()).toBeNull()
    }

    const linkResult = await grepTool.execute({ pattern: 'fallback_marker_line' }, ctx)
    expect(linkResult.success).toBe(true)
    expect(linkResult.output).toContain('[nodejs fallback]')
  })

  it('ignores hostile external RIPGREP_CONFIG_PATH via --no-config and env scrubbing', async () => {
    const hostileConfig = path.join(fixtureDir, 'hostile.ripgreprc')
    fs.writeFileSync(hostileConfig, '--files-with-matches\n--nonexistent-broken-flag-xyz\n', 'utf8')
    fs.writeFileSync(path.join(fixtureDir, 'clean.txt'), 'config_immunity_needle\n', 'utf8')

    vi.stubEnv('RIPGREP_CONFIG_PATH', hostileConfig)
    resetRipgrepCache()

    const result = await grepTool.execute({ pattern: 'config_immunity_needle' }, ctx)
    expect(result.success).toBe(true)
    expect(result.output).toContain('Found 1 match(es) [ripgrep]')
    expect(result.output).toContain('clean.txt:1:config_immunity_needle')
  })

  it('handles UTF-8 Chinese matching and offset pagination/truncation accurately', async () => {
    const lines = Array.from({ length: 65 }, (_, i) => `第${i + 1}行：中文检索目标_item_${i + 1}`).join('\n')
    fs.writeFileSync(path.join(fixtureDir, '中文文档.txt'), lines + '\n', 'utf8')

    const page1 = await grepTool.execute({ pattern: '中文检索目标', maxResults: 20, offset: 0 }, ctx)
    expect(page1.success).toBe(true)
    expect(page1.output).toContain('Found 20 match(es) [ripgrep]: offset=0 count=20 maxResults=20 hasMore=true nextOffset=20')
    expect(page1.metadata).toMatchObject({ count: 20, offset: 0, maxResults: 20, hasMore: true, nextOffset: 20, backend: 'ripgrep' })

    const page4 = await grepTool.execute({ pattern: '中文检索目标', maxResults: 20, offset: 60 }, ctx)
    expect(page4.success).toBe(true)
    expect(page4.output).toContain('Found 5 match(es) [ripgrep]: offset=60 count=5 maxResults=20 hasMore=false nextOffset=null')
    expect(page4.metadata).toMatchObject({ count: 5, offset: 60, maxResults: 20, hasMore: false, nextOffset: null, backend: 'ripgrep' })
  })
})
